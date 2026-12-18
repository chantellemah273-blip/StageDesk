import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { AssetIndex } from './assets.mjs';
import { assetDeletionInfo, changeAssetLibrary, retireConversationOutputs, retireWorkAsset } from './asset-library.mjs';
import { mapCreationInput } from './stage2-router.mjs';
import { buildQwen21T2IGraph, buildQwen21EditGraph } from './aigc.mjs';
import { CanvasStore } from './canvas-store.mjs';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-asset-library-'));
  const roots = ['inputs', 'outputs'].map(name => path.join(dir, name));
  roots.forEach(root => fs.mkdirSync(root));
  const index = new AssetIndex(path.join(dir, 'db.sqlite'), roots);
  const id = randomUUID();
  const file = path.join(roots[0], 'source.png');
  fs.writeFileSync(file, 'test-only-file');
  index.db.prepare('INSERT INTO assets(asset_id,path,path_key,name,type,missing,source_scope) VALUES(?,?,?,?,?,0,?)').run(id, file, file.toLowerCase(), 'source.png', 'image', 'work');
  const options = { managedRoots: roots, backupRoot: path.join(dir, 'backups'), posterRoot: path.join(dir, 'posters') };
  return { id, file, index, options, close() { index.close(); if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith('stagedesk-asset-library-')) throw new Error('unsafe test cleanup'); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('remove survives rescan, keeps referenced file reachable, and restore returns membership', async () => {
  const f = fixture();
  try {
    f.index.recordJob({ job_id: randomUUID(), tool: 'generate_image', input_asset_ids: [f.id] });
    assert.equal(assetDeletionInfo(f.index, f.id).can_permanently_delete, false);
    changeAssetLibrary(f.index, f.id, 'remove', f.options);
    assert.equal(f.index.search().assets.length, 0);
    assert.equal(f.index.search({ removed: true }).assets.length, 1);
    assert.ok(f.index.db.prepare('SELECT * FROM assets WHERE asset_id=?').get(f.id));
    assert.ok(fs.existsSync(f.file));
    assert.throws(() => changeAssetLibrary(f.index, f.id, 'permanent', f.options), /仍被创作记录引用/);
    changeAssetLibrary(f.index, f.id, 'restore', f.options);
    assert.equal(f.index.search().assets.length, 1);
  } finally { f.close(); }
});

test('permanent deletion removes file, canonical row, tags and membership with integrity preserved', () => {
  const f = fixture();
  try {
    f.index.db.prepare('INSERT INTO tags VALUES(?,?)').run(f.id, 'test');
    f.index.db.prepare('INSERT INTO canonical_assets VALUES(?,?,?)').run('hash', f.id, new Date().toISOString());
    changeAssetLibrary(f.index, f.id, 'remove', f.options);
    changeAssetLibrary(f.index, f.id, 'permanent', f.options);
    assert.equal(fs.existsSync(f.file), false);
    for (const table of ['assets', 'tags', 'canonical_assets', 'asset_library_removed']) assert.equal(f.index.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
    assert.deepEqual(f.index.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { f.close(); }
});

test('failed database delete rolls back physical deletion and membership', () => {
  const f = fixture();
  try {
    f.index.db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT,'test failure'); END");
    assert.throws(() => changeAssetLibrary(f.index, f.id, 'permanent', f.options), /test failure/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'test-only-file');
    assert.equal(f.index.search().assets.length, 1);
  } finally { f.close(); }
});

test('system content, live jobs, descendants and external paths prevent physical deletion', () => {
  const f = fixture();
  try {
    f.index.db.prepare("UPDATE assets SET source_scope='system' WHERE asset_id=?").run(f.id);
    assert.throws(() => changeAssetLibrary(f.index, f.id, 'remove', f.options), /系统正在管理/);
    f.index.db.prepare("UPDATE assets SET source_scope='work' WHERE asset_id=?").run(f.id);
    const job = randomUUID();
    f.index.recordJob({ job_id: job, tool: 'generate_image' });
    assert.throws(() => changeAssetLibrary(f.index, f.id, 'permanent', f.options), /等待生成/);
    f.index.db.prepare("UPDATE jobs SET state='completed'").run();
    f.index.recordLineage({ asset_id: 'child', parent_asset_id: f.id, operation: 'edit', model: 'test' });
    assert.equal(assetDeletionInfo(f.index, f.id).references[0].label, '衍生作品');
    f.index.db.prepare('DELETE FROM asset_lineage').run();
    assert.throws(() => changeAssetLibrary(f.index, f.id, 'permanent', { ...f.options, managedRoots: [f.options.managedRoots[1]] }), /管理的素材目录/);
    assert.ok(fs.existsSync(f.file));
  } finally { f.close(); }
});

test('retiring a referenced work image removes the file, keeps the job, and hides the asset', () => {
  const f = fixture();
  try {
    const jobId = randomUUID();
    f.index.recordJob({ job_id: jobId, tool: 'generate_image' });
    f.index.updateJob(jobId, { state: 'completed', output_asset_ids: [f.id] });
    fs.mkdirSync(f.options.posterRoot);
    const poster = path.join(f.options.posterRoot, `${f.id}.jpg`);
    fs.writeFileSync(poster, 'poster');
    f.index.db.prepare('INSERT INTO canonical_assets VALUES(?,?,?)').run('hash', f.id, new Date().toISOString());
    const result = retireWorkAsset(f.index, f.id, f.options);
    assert.equal(fs.existsSync(poster), false);
    assert.ok(f.index.db.prepare('SELECT 1 FROM asset_library_removed WHERE asset_id=?').get(f.id));
    assert.equal(f.index.db.prepare('SELECT count(*) AS n FROM canonical_assets').get().n, 0);
    assert.equal(result.image_deleted, true);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(f.index.db.prepare('SELECT missing FROM assets WHERE asset_id=?').get(f.id).missing, 1);
    assert.ok(f.index.getJob(jobId));
    assert.equal(f.index.search().assets.length, 0);
    const again = retireWorkAsset(f.index, f.id, f.options);
    assert.equal(again.already_retired, true);
  } finally { f.close(); }
});

test('canvas prune removes outputs, edges, batch references and sources; failed retirement restores documents', async () => {
  const f = fixture();
  const store = new CanvasStore(path.join(path.dirname(f.options.backupRoot), 'canvases'));
  try {
    const doc = { title: 'prune', viewport: { x: 0, y: 0, zoom: 1 }, nodes: [
      { id: 'output', type: 'image', x: 0, y: 0, assetId: f.id },
      { id: 'video', type: 'video', x: 1, y: 0, assetId: f.id },
      { id: 'hub', type: 'batch_hub', x: 2, y: 0, batchAssetIds: [f.id, 'keep'] },
      { id: 'child', type: 'video', x: 3, y: 0, sourceAssetId: f.id }
    ], edges: [{ id: 'edge', sourceId: 'output', targetId: 'child', kind: 'derive' }] };
    const original = await store.save('a', doc);
    await store.save('b', { ...doc, nodes: [], edges: [] });
    f.index.db.exec("CREATE TRIGGER reject_retire BEFORE UPDATE OF missing ON assets BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
    await assert.rejects(store.pruneAsset(f.id, () => retireWorkAsset(f.index, f.id, f.options)), /fixture rollback/);
    assert.deepEqual(await store.load('a'), original);
    assert.ok(fs.existsSync(f.file));
    f.index.db.exec('DROP TRIGGER reject_retire');
    // Unrelated queued work must not block this asset's deletion.
    f.index.recordJob({ job_id: randomUUID(), tool: 'generate_image', input_asset_ids: [f.id + '-different'] });
    const result = await store.pruneAsset(f.id, () => retireWorkAsset(f.index, f.id, f.options));
    assert.deepEqual(result.pruned_canvas_ids, ['a']);
    const pruned = await store.load('a');
    assert.deepEqual(pruned.nodes.map(n => n.id), ['hub', 'child']);
    assert.deepEqual(pruned.nodes[0].batchAssetIds, ['keep']);
    assert.equal(pruned.nodes[1].sourceAssetId, undefined);
    assert.deepEqual(pruned.edges, []);
    assert.equal(f.index.search().assets.length, 0);
    assert.equal(fs.existsSync(f.file), false);
  } finally { f.close(); }
});

test('live request snapshot references block retirement, completed history does not', () => {
  const f = fixture();
  try {
    f.index.recordJob({ job_id: 'live-snapshot', tool: 'generate_image', request_payload: { request_snapshot: { source_asset_id: f.id } } });
    for (const state of ['queued', 'running']) {
      f.index.updateJob('live-snapshot', { state });
      assert.throws(() => retireWorkAsset(f.index, f.id, f.options), { code: 'GENERATION_BUSY' });
    }
    assert.ok(fs.existsSync(f.file));
    f.index.updateJob('live-snapshot', { state: 'completed' });
    retireWorkAsset(f.index, f.id, f.options);
    assert.equal(f.index.search().assets.length, 0);
  } finally { f.close(); }
});

test('deleting a conversation retires its own outputs and leaves an image another open conversation still uses', () => {
  const f = fixture();
  try {
    f.index.db.exec(`
      CREATE TABLE creation_conversations (conversation_id TEXT PRIMARY KEY, workspace_id TEXT, deleted_at TEXT);
      CREATE TABLE creation_job_conversations (workspace_id TEXT, job_id TEXT PRIMARY KEY, conversation_id TEXT);
    `);
    const shared = path.join(f.options.managedRoots[0], 'shared.png');
    const sharedId = randomUUID();
    fs.writeFileSync(shared, 'shared');
    f.index.db.prepare('INSERT INTO assets(asset_id,path,path_key,name,type,missing,source_scope) VALUES(?,?,?,?,?,0,?)').run(sharedId, shared, shared.toLowerCase(), 'shared.png', 'image', 'work');
    const ownJob = randomUUID();
    const sharedJob = randomUUID();
    const otherJob = randomUUID();
    f.index.recordJob({ job_id: ownJob, tool: 'generate_image' });
    f.index.recordJob({ job_id: sharedJob, tool: 'generate_image' });
    f.index.recordJob({ job_id: otherJob, tool: 'generate_image' });
    f.index.updateJob(ownJob, { state: 'completed', output_asset_ids: [f.id] });
    f.index.updateJob(sharedJob, { state: 'completed', output_asset_ids: [sharedId] });
    f.index.updateJob(otherJob, { state: 'completed', output_asset_ids: [sharedId] });
    f.index.db.prepare('INSERT INTO creation_conversations VALUES(?,?,NULL)').run('conv-a', 'ws');
    f.index.db.prepare('INSERT INTO creation_conversations VALUES(?,?,NULL)').run('conv-b', 'ws');
    f.index.db.prepare("UPDATE creation_conversations SET deleted_at='now' WHERE conversation_id='conv-a'").run();
    for (const [job, conv] of [[ownJob, 'conv-a'], [sharedJob, 'conv-a'], [otherJob, 'conv-b']]) {
      f.index.db.prepare('INSERT INTO creation_job_conversations VALUES(?,?,?)').run('ws', job, conv);
    }
    const result = retireConversationOutputs(f.index, 'ws', 'conv-a', f.options);
    assert.deepEqual(result.retired, [f.id]);
    assert.deepEqual(result.kept, [sharedId]);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(fs.readFileSync(shared, 'utf8'), 'shared');
    assert.ok(f.index.getJob(ownJob));
  } finally { f.close(); }
});

test('Qwen quality intent, snapshot and executed graphs agree for generation and editing', () => {
  for (const [quality, steps] of [['fast',12], ['standard',16], ['hd',20]]) {
    const image = mapCreationInput('generate_image', { prompt: 'mug', model_id: 'qwen21_stock_t2i', quality });
    const edit = mapCreationInput('edit_image', { prompt: 'blue mug', model_id: 'qwen21_stock_edit', source_asset_id: 'source', quality });
    assert.equal(image.request_snapshot.steps, steps);
    assert.equal(edit.request_snapshot.steps, steps);
    assert.equal(buildQwen21T2IGraph(image, 'test').sample.inputs.steps, steps);
    assert.equal(buildQwen21EditGraph(edit, 'test').sample.inputs.steps, steps);
  }
  assert.throws(() => mapCreationInput('generate_image', { prompt: 'mug', model_id: 'missing-model' }), /重新选择模型/);
  const stock = mapCreationInput('generate_image', { prompt: 'mug', model_id: 'qwen21_stock_t2i' });
  assert.equal(stock.use_qwen21, true);
});

test('uploaded references are excluded before pagination without deleting their index or file', () => {
  const f = fixture();
  try {
    const stat = fs.statSync(f.file);
    f.index.db.prepare("UPDATE assets SET source='upload', bytes=?, mtime=? WHERE asset_id=?").run(stat.size, stat.mtimeMs, f.id);
    assert.deepEqual(f.index.search().assets, []);
    assert.equal(f.index.search({ include_uploads: true }).assets[0].asset_id, f.id);
    assert.equal(f.index.db.prepare('SELECT source FROM assets WHERE asset_id=?').get(f.id).source, 'upload');
    f.index.db.prepare("INSERT INTO assets(asset_id,path,path_key,name,type,source_scope,source) VALUES('generated','other.png','other.png','other.png','image','work','comfyui')").run();
    // Old uploads must disappear immediately, without a migration or rescan.
    f.index.db.prepare("UPDATE assets SET source='inputs',workflow='mobile-upload' WHERE asset_id=?").run(f.id);
    assert.equal(f.index.search({ include_uploads: true }).assets.find(a => a.asset_id === f.id).source, 'upload');
    const page = f.index.search({ limit: 1 });
    assert.equal(page.assets[0].asset_id, 'generated');
    assert.equal(page.next_offset, null);
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'test-only-file');
  } finally { f.close(); }
});
