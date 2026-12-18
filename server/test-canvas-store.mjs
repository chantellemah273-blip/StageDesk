import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CanvasStore, routeCanvas, CANVAS_LIMIT } from './canvas-store.mjs';
import { createStage2Router } from './stage2-router.mjs';
import { AssetIndex } from './assets.mjs';
import { createGateway } from './server.mjs';
import { CreationConversations } from './creation-conversations.mjs';

test('HTTP project origins, canvas/conversation cascade deletes exclusive files and preserves cross-project references', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stagedesk-project-assets-'));
  const roots = [path.join(directory, 'inputs'), path.join(directory, 'outputs')];
  for (const root of roots) await fs.mkdir(root);
  const dbFile = path.join(directory, 'state.sqlite');
  const index = new AssetIndex(dbFile, roots); index.close();
  const gateway = createGateway({ port: 0, dbFile, runDir: path.join(directory, 'runs'), live: false, qwenMode: 'offline' });
  const canvases = new CanvasStore(path.join(directory, 'canvases'));
  const router = createStage2Router({ store: gateway.store, dbFile, aigcSvc: gateway.aigcSvc, events: gateway.events, canvasStore: canvases, projectAssetOptions: { managedRoots: roots, backupRoot: path.join(directory, 'backups') } });
  const server = http.createServer((req, res) => { router(req, res, new URL(req.url, 'http://localhost')).catch(e => { res.writeHead(e.status || 500); res.end(JSON.stringify({ error: e.message })); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, method = 'GET', body) => {
    const response = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const data = await response.json(); assert.equal(response.status, 200, JSON.stringify(data)); return data;
  };
  const db = new AssetIndex(dbFile, roots);
  try {
    const workspace = gateway.store.createWorkspace({ name: 'Project isolation', scope: 'work' });
    const ws = workspace.workspace_id, conversations = new CreationConversations(gateway.store);
    assert.deepEqual(conversations.list(ws), [], 'empty workspace does not create a default project');
    const chat = conversations.createNamed(ws, '对话 A'), other = conversations.createNamed(ws, '对话 B');
    const add = async id => {
      const file = path.join(roots[1], `${id}.png`); await fs.writeFile(file, 'fixture-only');
      db.db.prepare('INSERT INTO assets(asset_id,path,path_key,name,type,source_scope,created_at) VALUES(?,?,?,?,?,?,?)').run(id, file, file.toLowerCase(), id, 'image', 'work', new Date().toISOString());
    };
    for (const id of ['canvas-own','legacy-output','legacy-upload','canvas-in-other-canvas','canvas-in-chat','chat-own','chat-in-canvas','chat-in-other-chat','attachment','library-delete']) await add(id);
    const job = (id, outputs, inputs = [], canvasId) => {
      db.recordJob({ job_id: id, tool: 'generate_image', workspace_id: ws, input_asset_ids: inputs, request_payload: canvasId ? { request_snapshot: { version: 2, source_surface: 'canvas', canvas_id: canvasId, canvas_title: '画布 A' } } : {} });
      db.updateJob(id, { state: 'completed', output_asset_ids: outputs }); gateway.store.addActiveJob(ws, id);
    };
    job('canvas-job', ['canvas-own','canvas-in-other-canvas','canvas-in-chat'], [], 'canvas-a');
    job('chat-job', ['chat-own','chat-in-canvas','chat-in-other-chat'], ['attachment','canvas-in-chat']);
    job('other-chat-job', [], ['chat-in-other-chat']);
    conversations.attach(ws, chat.conversation_id, 'chat-job', 'chat');
    conversations.attach(ws, other.conversation_id, 'other-chat-job', 'other');
    await canvases.save('canvas-a', { ...document(), title: '画布 A', nodes: [
      { id: 'legacy', type: 'image', x: 0, y: 0, assetId: 'legacy-output' },
      { id: 'upload', type: 'image', x: 0, y: 0, assetId: 'legacy-upload' }
    ], edges: [] });
    await canvases.save('canvas-b', { ...document(), title: '画布 B', nodes: [{ id: 'shared', type: 'image', x: 0, y: 0, assetId: 'canvas-in-other-canvas', sourceAssetId: 'chat-in-canvas' }], edges: [] });
    db.db.prepare("UPDATE assets SET source='upload' WHERE asset_id='legacy-upload'").run();
    assert.ok(!(await call('/api/assets?limit=50')).assets.some(a => a.asset_id === 'legacy-upload'));
    assert.ok((await call('/api/assets?include_uploads=1&limit=50')).assets.some(a => a.asset_id === 'legacy-upload'));
    assert.equal((await canvases.load('canvas-a')).nodes[1].assetId, 'legacy-upload');
    const assets = (await call('/api/assets?limit=50')).assets;
    assert.equal(assets.find(a => a.asset_id === 'canvas-own').origin_type, 'canvas');
    assert.equal(assets.find(a => a.asset_id === 'canvas-own').origin_title, '画布 A');
    assert.equal(assets.find(a => a.asset_id === 'chat-own').origin_type, 'conversation');
    assert.equal(assets.find(a => a.asset_id === 'chat-own').origin_title, '对话 A');
    assert.ok((await call('/api/assets?origin_type=canvas')).assets.every(a => a.origin_type === 'canvas'));
    assert.ok(!(await call(`/api/creation-conversations?workspace_id=${ws}`)).conversations.some(c => c.job_ids.includes('canvas-job')), 'canvas not adopted by default chat');
    const allJobs = await call(`/api/jobs?workspace_id=${ws}`);
    assert.ok(allJobs.jobs.some(j => j.job_id === 'canvas-job' && j.request_snapshot.source_surface === 'canvas'), 'canvas poller retains its jobs');
    db.updateJob('canvas-job', { state: 'queued' });
    assert.equal((await fetch(base + '/api/canvases/canvas-a?delete_assets=1', { method: 'DELETE' })).status, 409, 'pending generation prevents late orphan outputs');
    await fs.access(path.join(roots[1], 'canvas-own.png'));
    await canvases.load('canvas-a');
    db.updateJob('canvas-job', { state: 'completed' });
    const deleted = await call('/api/canvases/canvas-a?delete_assets=1', 'DELETE');
    assert.deepEqual(deleted.deleted_asset_ids.sort(), ['canvas-own','legacy-output','legacy-upload']);
    assert.deepEqual(deleted.skipped_shared_asset_ids.sort(), ['canvas-in-chat','canvas-in-other-canvas']);
    await assert.rejects(fs.access(path.join(roots[1], 'canvas-own.png')));
    await assert.rejects(canvases.load('canvas-a'), { code: 'CANVAS_DELETED' });
    assert.equal((await put(base, 'canvas-a', document())).status, 404, 'another device cannot resurrect a deleted canvas with a stale PUT');
    assert.equal(db.db.prepare('SELECT missing FROM assets WHERE asset_id=?').get('canvas-own').missing, 1);
    assert.ok(!(await call('/api/assets?limit=50')).assets.some(a => ['canvas-own','legacy-output','legacy-upload'].includes(a.asset_id)), 'tagged and legacy outputs immediately disappear from library');
    const removed = await call(`/api/creation-conversations/${chat.conversation_id}?delete_assets=1`, 'DELETE', { workspace_id: ws });
    assert.deepEqual(removed.deleted_asset_ids.sort(), ['attachment','canvas-in-chat','chat-own']);
    assert.deepEqual(removed.skipped_shared_asset_ids.sort(), ['chat-in-canvas','chat-in-other-chat']);
    for (const id of ['canvas-in-other-canvas','chat-in-canvas','chat-in-other-chat']) await fs.access(path.join(roots[1], `${id}.png`));
    assert.ok(db.getJob('chat-job'), 'job snapshot remains with tombstoned output IDs');
    assert.ok((await fs.readdir(path.join(directory, 'backups'))).length >= 4, 'existing recovery backups retained');
    // Library deletion deliberately prunes references instead of rejecting historical ownership.
    job('library-history', ['library-delete']);
    conversations.attach(ws, other.conversation_id, 'library-history', 'history');
    await canvases.save('library-view', { ...document(), nodes: [
      { id: 'image', type: 'image', x: 0, y: 0, assetId: 'library-delete' },
      { id: 'hub', type: 'batch_hub', x: 1, y: 0, batchAssetIds: ['library-delete','keep'] },
      { id: 'next', type: 'video', x: 2, y: 0, sourceAssetId: 'library-delete' }
    ], edges: [{ id: 'wire', sourceId: 'image', targetId: 'next', kind: 'derive' }] });
    await canvases.save('other-library-view', { ...document(), nodes: [
      { id: 'other', type: 'batch_hub', x: 0, y: 0, assetId: 'library-delete' }
    ], edges: [] });
    job('derived-history', [], ['library-delete']);
    const libraryDeleted = await call('/api/assets/library-delete?canvasId=library-view&nodeId=image&jobId=library-history', 'DELETE');
    assert.equal(libraryDeleted.physical_delete, true);
    assert.deepEqual(libraryDeleted.pruned_canvas_ids.sort(), ['library-view', 'other-library-view']);
    assert.equal((await canvases.load('other-library-view')).nodes.length, 0);
    assert.equal(db.db.prepare('SELECT missing FROM assets WHERE asset_id=?').get('library-delete').missing, 1);
    const pruned = await canvases.load('library-view');
    assert.deepEqual(pruned.nodes.map(n => n.id), ['hub','next']);
    assert.deepEqual(pruned.nodes[0].batchAssetIds, ['keep']);
    assert.equal(pruned.nodes[1].sourceAssetId, undefined);
    assert.deepEqual(pruned.edges, []);
    const stalePut = await call('/api/canvases/library-view', 'PUT', { ...document(), nodes: [
      { id: 'stale', type: 'image', x: 0, y: 0, assetId: 'library-delete' },
      { id: 'stale-hub', type: 'batch_hub', x: 1, y: 0, assetId: 'library-delete' },
      { id: 'hub', type: 'batch_hub', x: 1, y: 0, sourceAssetId: 'library-delete', batchAssetIds: ['library-delete','keep'] }
    ], edges: [{ id: 'wire', sourceId: 'stale', targetId: 'hub', kind: 'derive' }] });
    assert.deepEqual(stalePut.canvas.nodes.map(n => n.id), ['hub'], 'stale documents cannot restore retired outputs');
    assert.deepEqual(stalePut.canvas.nodes[0].batchAssetIds, ['keep']);
    assert.equal(stalePut.canvas.nodes[0].sourceAssetId, undefined);
    assert.ok(!(await call('/api/assets?limit=50')).assets.some(a => a.asset_id === 'library-delete'));
    await assert.rejects(fs.access(path.join(roots[1], 'library-delete.png')));
    const historical = (await call(`/api/jobs?workspace_id=${ws}`)).jobs.find(j => j.job_id === 'library-history');
    assert.deepEqual(historical.retired_output_asset_ids, ['library-delete']);
    // Scoped single-card delete removes the exclusive generated media, not uploads or live jobs.
    await add('single-output'); job('single-producer', ['single-output']);
    await canvases.save('single-board', { ...document(), nodes: [{ id: 'single-node', type: 'image', x: 0, y: 0, assetId: 'single-output', jobId: 'single-producer' }], edges: [] });
    const singleRoute = '/api/assets/single-output?canvasId=single-board&nodeId=single-node&jobId=single-producer';
    db.updateJob('single-producer', { state: 'running' });
    assert.equal((await fetch(base + singleRoute, { method: 'DELETE' })).status, 409);
    assert.equal((await canvases.load('single-board')).nodes.length, 1, 'blocked deletion rolls back document pruning');
    await fs.access(path.join(roots[1], 'single-output.png'));
    db.updateJob('single-producer', { state: 'completed' });
    const singleDeleted = await call(singleRoute, 'DELETE');
    assert.equal(singleDeleted.physical_delete, true);
    assert.equal((await canvases.load('single-board')).nodes.length, 0);
    await assert.rejects(fs.access(path.join(roots[1], 'single-output.png')));
    await add('single-reference');
    db.db.prepare("UPDATE assets SET source='upload' WHERE asset_id='single-reference'").run();
    assert.equal((await call('/api/assets/single-reference?canvasId=single-board&nodeId=input', 'DELETE')).physical_delete, true);
    await assert.rejects(fs.access(path.join(roots[1], 'single-reference.png')));
    // A corrupt remaining document blocks deletion before any physical side effect.
    await fs.writeFile(path.join(canvases.directory, 'broken.json'), '{');
    const blocked = await fetch(base + '/api/canvases/canvas-b?delete_assets=1', { method: 'DELETE' });
    assert.equal(blocked.status, 500);
    await fs.access(path.join(roots[1], 'chat-in-canvas.png'));
    await canvases.load('canvas-b');
  } finally {
    db.close(); await new Promise(resolve => server.close(resolve)); await gateway.shutdown();
    if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith('stagedesk-project-assets-')) throw new Error('unsafe fixture cleanup');
    await fs.rm(directory, { recursive: true, force: true });
  }
});

const document = () => ({ title: '共享画布', viewport: { x: 20, y: -4, zoom: .75 }, nodes: [{ id: 'image_1', type: 'image', x: 1, y: 2, assetId: 'asset-1', prompt: '测试' }, { id: 'video_1', type: 'video', x: 500, y: 2, jobId: 'job-1' }], edges: [{ id: 'edge_1', sourceId: 'image_1', targetId: 'video_1', kind: 'derive' }] });
async function fixture(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'minimax-canvas-'));
  const store = new CanvasStore(directory);
  const server = http.createServer(async (req, res) => {
    if (!await routeCanvas(req, res, new URL(req.url, 'http://localhost'), store)) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run({ base, store, directory }); }
  finally {
    await new Promise(resolve => server.close(resolve));
    // Only the fixture directory created above is removed. Never project canvas data.
    await fs.rm(directory, { recursive: true, force: true });
  }
}
const put = (base, id, doc) => fetch(`${base}/api/canvases/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(doc) });
const timelineClip = (id, assetId = id) => ({ id, assetId, sourceNodeId: 'video_1', refCode: 'V01', trimStart: .5, trimEnd: 2, sourceDuration: 3 });

test('persists independent timeline state on each canvas, including zoom and playhead', () => fixture(async ({ base, directory }) => {
  const a = { clips: [timelineClip('a'), timelineClip('b')], playhead: .6, zoom: 72, updatedAt: new Date().toISOString() };
  const b = { clips: [timelineClip('c')], playhead: 1, zoom: 140 };
  assert.equal((await put(base, 'edit-a', { ...document(), timeline: a })).status, 200);
  assert.equal((await put(base, 'edit-b', { ...document(), timeline: b })).status, 200);
  assert.equal((await put(base, 'legacy', document())).status, 200);
  const reader = new CanvasStore(directory);
  assert.deepEqual((await reader.load('edit-a')).timeline, a);
  assert.deepEqual((await reader.load('edit-b')).timeline, b);
  assert.equal((await reader.load('legacy')).timeline, undefined);
}));

test('rejects invalid timeline documents without overwriting the saved timeline', () => fixture(async ({ base, store }) => {
  const clip = timelineClip('a'), good = { clips: [clip], zoom: 72 };
  await store.save('edit', { ...document(), timeline: good });
  for (const timeline of [null, [], {}, { clips: null }, { clips: [null] }, { clips: [clip, clip] }, { clips: [{}] },
    { clips: [{ ...clip, id: ' ' }] }, { clips: [{ ...clip, assetId: 7 }] }, { clips: [{ ...clip, sourceDuration: 1 }] }, { clips: [{ ...clip, refCode: {} }] },
    { clips: [{ ...clip, trimStart: -1 }] }, { clips: [{ ...clip, trimEnd: .5 }] }, { clips: [{ ...clip, trimEnd: Infinity }] },
    { clips: Array.from({ length: 201 }, (_, i) => timelineClip('clip-' + i)) }, { ...good, playhead: -1 }, { ...good, zoom: 221 }]) {
    const response = await put(base, 'edit', { ...document(), timeline });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error_code, 'INVALID_CANVAS_TIMELINE');
  }
  assert.deepEqual((await store.load('edit')).timeline, good);
}));

test('prunes repeated timeline-only asset references, clamps playhead, and rolls back on retirement failure', () => fixture(async ({ store }) => {
  const keep = timelineClip('keep');
  const timeline = { clips: [timelineClip('a', 'obsolete'), keep, timelineClip('b', 'obsolete')], playhead: 4, zoom: 80 };
  await store.save('edit-a', { ...document(), timeline });
  await store.save('edit-b', { ...document(), timeline: { clips: [keep], playhead: 1 } });
  const before = await store.load('edit-a');
  await assert.rejects(store.pruneAsset('obsolete', () => { throw new Error('rollback'); }), /rollback/);
  assert.deepEqual(await store.load('edit-a'), before);
  const result = await store.pruneAsset('obsolete', () => ({ asset_id: 'obsolete' }));
  assert.deepEqual(result.pruned_canvas_ids, ['edit-a']);
  assert.deepEqual((await store.load('edit-a')).timeline, { clips: [keep], playhead: 1.5, zoom: 80 });
  assert.equal((await store.load('edit-b')).timeline.playhead, 1);
}));

test('HTTP GET/PUT/DELETE round-trip, summaries, fresh store reload and absent document', () => fixture(async ({ base, store, directory }) => {
  assert.deepEqual(await (await fetch(`${base}/api/canvases`)).json(), { ok: true, canvases: [] });
  const saved = await (await put(base, 'default', document())).json();
  assert.equal(saved.ok, true);
  assert.equal(saved.canvas.id, 'default');
  assert.ok(saved.canvas.updated_at);
  assert.deepEqual((await (await fetch(`${base}/api/canvases/default`)).json()).canvas, saved.canvas);
  assert.deepEqual(await new CanvasStore(directory).load('default'), saved.canvas);
  const list = await (await fetch(`${base}/api/canvases`)).json();
  assert.deepEqual(list.canvases[0], { id: 'default', title: '共享画布', updated_at: saved.canvas.updated_at, node_count: 2 });
  assert.deepEqual(await (await fetch(`${base}/api/canvases/default`, { method: 'DELETE' })).json(), { ok: true, deleted: 'default' });
  assert.equal((await fetch(`${base}/api/canvases/default`)).status, 404);
  assert.deepEqual(await store.list(), []);
}));
test('rejects traversal, encoded slash, invalid IDs without creating outside files', () => fixture(async ({ base, store, directory }) => {
  for (const id of ['..%2fescape', '%2E%2E%5Cescape', 'a.b', 'bad%20id', '%00', 'a'.repeat(65), '%ZZ']) {
    const response = await put(base, id, document());
    assert.equal(response.status, 400, id);
    assert.equal((await response.json()).error_code, 'INVALID_CANVAS_ID');
  }
  await assert.rejects(store.save('../escape', document()), { code: 'INVALID_CANVAS_ID' });
  assert.deepEqual(await fs.readdir(directory), []);
}));
test('rejects malformed JSON, arrays, null and invalid document/graph shapes', () => fixture(async ({ base }) => {
  for (const doc of [null, [], {}, { ...document(), viewport: { x: 0, y: 0, zoom: 9 } }, { ...document(), nodes: [{ id: 'x', type: 'image', x: null, y: 0 }] }, { ...document(), edges: [{ id: 'e', sourceId: 'missing', targetId: 'video_1', kind: 'derive' }] }]) assert.equal((await put(base, 'bad', doc)).status, 400);
  assert.equal((await fetch(`${base}/api/canvases/bad`, { method: 'PUT', body: '{bad' })).status, 400);
}));
test('enforces 2MB body limit and leaves previous document intact', () => fixture(async ({ base, store }) => {
  await store.save('stable', document());
  assert.equal((await put(base, 'stable', { ...document(), payload: 'x'.repeat(CANVAS_LIMIT) })).status, 413);
  assert.equal((await store.load('stable')).title, '共享画布');
}));
test('atomic parallel saves always leave a complete JSON document and no temp files', () => fixture(async ({ store, directory }) => {
  await Promise.all(Array.from({ length: 12 }, (_, i) => store.save('same', { ...document(), title: `版本 ${i}` })));
  const canvas = await store.load('same');
  assert.match(canvas.title, /^版本 \d+$/);
  assert.equal(canvas.nodes.length, 2);
  assert.deepEqual(await fs.readdir(directory), ['same.json']);
}));
test('invalid files do not hide healthy canvas summaries', () => fixture(async ({ store, directory }) => {
  await store.save('good', document());
  await fs.writeFile(path.join(directory, 'corrupt.json'), 'not json');
  assert.equal((await store.list()).length, 1);
}));
test('stage2 router mounts canvas endpoints without consulting database or generation services', async () => {
  const router = createStage2Router({ store: {}, dbFile: 'NOT-OPENED' });
  let status, body;
  const res = { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } };
  await router({ method: 'GET' }, res, new URL('http://localhost/api/canvases/invalid.id'));
  assert.equal(status, 400);
  assert.equal(body.error_code, 'INVALID_CANVAS_ID');
});

test('Stage3D S numbers are permanent and project retirement protects a depth asset used only as a control', async () => {
  await fixture(async ({ store, directory }) => {
    const file = path.join(directory, 'depth.mp4');
    const db = new AssetIndex(path.join(directory, 'isolated.sqlite'), [directory]);
    const stage = { id: 'stage', type: 'stage3d', x: 0, y: 0, stage3dSpec: { duration: 5 }, controlVideoAssetId: 'depth' };
    const video = { id: 'control-user', type: 'video', x: 1, y: 2, controlVideoAssetId: 'depth' };
    try {
      await fs.writeFile(file, 'depth fixture');
      db.db.prepare("INSERT INTO assets(asset_id,path,path_key,name,type,source,source_scope,workflow_source,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run('depth', file, file.toLowerCase(), 'depth.mp4', 'video', 'outputs', 'work', 'stage3d', new Date().toISOString());
      const legacy = await store.save('stage-own', { ...document(), nodes: [stage], edges: [], refCounters: { I: 1, V: 0, B: 0 } });
      assert.equal(legacy.nodes[0].refCode, 'S01');
      assert.equal(legacy.nodes[0].stage3dSpec.aspectRatio, '16:9');
      assert.equal(legacy.refCounters.S, 1);
      await store.save('stage-consumer', { ...document(), nodes: [video], edges: [] });
      const { retireProjectAssets } = await import('./project-assets.mjs');
      const result = retireProjectAssets(db, [legacy, await store.load('stage-consumer')], {
        canvasId: 'stage-own', managedRoots: [directory], backupRoot: path.join(directory, 'backups')
      });
      assert.deepEqual(result.skipped_shared_asset_ids, ['depth']);
      assert.equal(db.db.prepare("SELECT missing FROM assets WHERE asset_id='depth'").get().missing, 0);
      await fs.access(file);
      const rewritten = await store.patch('stage-own', doc => ({ ...doc, nodes: [{ ...stage, id: 'second-stage' }, video],
        edges: [{ id: 'motion', sourceId: 'second-stage', targetId: video.id, kind: 'reference', role: 'control_video' }] }));
      assert.deepEqual(rewritten.nodes.map(node => node.refCode), ['S02', 'V01']);
      assert.equal(rewritten.edges[0].role, 'control_video');
      await assert.rejects(store.patch('stage-own', doc => ({ ...doc, nodes: [{ ...stage, stage3dSpec: [] }], edges: [] })),
        { code: 'INVALID_STAGE3D_SPEC' });
      await assert.rejects(store.patch('stage-own', doc => ({ ...doc, edges: [{ ...doc.edges[0], role: 'bogus' }] })),
        { code: 'INVALID_CANVAS_EDGE' });
    } finally { db.close(); }
  });
});
