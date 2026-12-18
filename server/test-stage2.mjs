import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { WorkspaceStore } from './workspace-store.mjs';
import { buildProviderContext, contextToPrompt } from './context-builder.mjs';
import { MockQwenProvider, QwenProvider, ProviderRegistry } from './providers.mjs';
import { GatewayEventBus, GatewayWebSocketHub, eventEnvelope } from './gateway-events.mjs';
import { AigcService, sanitizeToolResult } from './aigc.mjs';
import { createGateway } from './server.mjs';
import { CanvasStore } from './canvas-store.mjs';

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-stage2-'));
const cleanup = dir => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {} };

test('shared workspace migration is idempotent and survives reopen', () => {
  const dir = tmpdir();
  const db = path.join(dir, 'state.sqlite');
  try {
    const store = new WorkspaceStore(db);
    const ws = store.createWorkspace({ name: 'P1', active_provider: 'mock-qwen', metadata: { project: 'x' } });
    const conv = store.createConversation({ workspace_id: ws.workspace_id, title: '验收会话' });
    for (let i = 1; i <= 4; i++) {
      store.appendMessage({ conversation_id: conv.conversation_id, role: i % 2 ? 'user' : 'assistant', content: `消息${i}`, provider: i % 2 ? null : 'mock-qwen' });
    }
    store.db.prepare('INSERT INTO assets(asset_id,name,type,width,height) VALUES(?,?,?,?,?)').run('asset-1', 'A.png', 'image', 1024, 1024);
    store.selectAssets(ws.workspace_id, ['asset-1']);
    store.setProviderSession({ provider_id: 'qwen', workspace_id: ws.workspace_id, conversation_id: conv.conversation_id, external_session_id: 'session-test-1' });
    store.close();

    const reopened = new WorkspaceStore(db);
    const got = reopened.getWorkspace(ws.workspace_id);
    assert.equal(got.active_provider, 'mock-qwen');
    assert.equal(got.selected_assets.length, 1);
    assert.equal(got.selected_assets[0].asset.asset_id, 'asset-1');
    assert.equal(reopened.listMessages({ conversation_id: conv.conversation_id }).messages.length, 4);
    const migrations = reopened.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
    assert.deepEqual(migrations.map(r => r.version), [1, 5, 6, 7, 8, 9]);
    const cols = reopened.db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
    assert.ok(!cols.includes('story_id') && !cols.includes('character_id'));
    assert.equal(reopened.getProviderSession('qwen', conv.conversation_id).external_session_id, 'session-test-1');
    reopened.close();
  } finally {
    cleanup(dir);
  }
});

test('database upgrades missing migration records once', () => {
  const dir = tmpdir();
  const db = path.join(dir, 'state.sqlite');
  try {
    const initial = new WorkspaceStore(db);
    const ws = initial.createWorkspace({ name: 'Migration fixture' });
    initial.db.exec('DROP TABLE prompt_presets; DROP TABLE hidden_creation_jobs;');
    initial.db.prepare('DELETE FROM schema_migrations WHERE version IN (6,7,9)').run();
    initial.close();

    const upgraded = new WorkspaceStore(db);
    assert.deepEqual(upgraded.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(r => r.version), [1, 5, 6, 7, 8, 9]);
    assert.ok(upgraded.db.prepare('PRAGMA table_info(prompt_presets)').all().some(row => row.name === 'active'));
    upgraded.db.prepare('INSERT INTO prompt_presets(id,workspace_id,name,prompt,scope,apply_mode,created_at,updated_at,active) VALUES(?,?,?,?,?,?,?,?,?)')
      .run('preset-1', ws.workspace_id, 'Saved', 'prompt', 'image', 'append', new Date().toISOString(), new Date().toISOString(), 1);
    upgraded.close();

    const reopened = new WorkspaceStore(db);
    assert.equal(reopened.db.prepare('SELECT COUNT(*) count FROM schema_migrations').get().count, 6);
    assert.equal(reopened.db.prepare('SELECT active FROM prompt_presets WHERE id=?').get('preset-1').active, 1);
    reopened.close();
  } finally {
    cleanup(dir);
  }
});

test('provider switch keeps conversation, messages and selected assets', async () => {
  const dir = tmpdir();
  const db = path.join(dir, 'state.sqlite');
  try {
    const store = new WorkspaceStore(db);
    const ws = store.createWorkspace({ name: 'P1' });
    const conv = store.createConversation({ workspace_id: ws.workspace_id });
    for (let i = 1; i <= 4; i++) {
      store.appendMessage({ conversation_id: conv.conversation_id, role: i % 2 ? 'user' : 'assistant', content: `消息${i}`, provider: i % 2 ? null : 'mock-qwen' });
    }
    store.db.prepare('INSERT INTO assets(asset_id,name,type) VALUES(?,?,?)').run('asset-lineage-1', 'A.png', 'image');
    store.selectAssets(ws.workspace_id, ['asset-lineage-1']);

    const ctx = await buildProviderContext({
      store,
      workspaceId: ws.workspace_id,
      conversationId: conv.conversation_id,
      providerId: 'qwen',
      userIntent: '切换到本地 Qwen'
    });
    const switched = store.setActiveProvider(ws.workspace_id, 'qwen', { reason: 'test', context: ctx });
    const after = store.getWorkspace(ws.workspace_id);
    assert.equal(after.active_provider, 'qwen');
    assert.equal(after.last_provider, 'mock-qwen');
    assert.equal(after.selected_assets[0].asset.asset_id, 'asset-lineage-1');
    assert.equal(store.getConversation(conv.conversation_id).conversation_id, conv.conversation_id);
    assert.equal(store.listMessages({ conversation_id: conv.conversation_id }).messages.length, 4);
    assert.equal(switched.handoff.context.selected_assets[0].asset_id, 'asset-lineage-1');
    store.close();
  } finally {
    cleanup(dir);
  }
});

test('provider-neutral context contains mock history and never contains physical paths', async () => {
  const dir = tmpdir();
  const db = path.join(dir, 'state.sqlite');
  try {
    const store = new WorkspaceStore(db);
    const ws = store.createWorkspace({ name: '路径测试' });
    const conv = store.createConversation({ workspace_id: ws.workspace_id });
    store.appendMessage({ conversation_id: conv.conversation_id, role: 'user', content: 'D:\\workspace\\outputs\\secret.png 请不要返回路径' });
    store.appendMessage({ conversation_id: conv.conversation_id, role: 'assistant', content: '已收到', provider: 'mock-qwen' });
    store.db.prepare('INSERT INTO assets(asset_id,name,type) VALUES(?,?,?)').run('asset-safe', 'safe.png', 'image');
    store.selectAssets(ws.workspace_id, ['asset-safe']);

    const ctx = await buildProviderContext({
      store,
      workspaceId: ws.workspace_id,
      conversationId: conv.conversation_id,
      providerId: 'qwen',
      userIntent: 'test intent'
    });
    const serialized = JSON.stringify(ctx);
    assert.ok(!/[A-Za-z]:[\\/]/.test(serialized), 'context leaked an absolute path');
    assert.ok(!serialized.includes('"path"'), 'context leaked a path key');
    assert.equal(ctx.selected_assets[0].asset_id, 'asset-safe');
    assert.ok(ctx.recent_messages.length >= 2);
    assert.equal(ctx.handoff.to_provider, 'qwen');
    assert.ok(contextToPrompt(ctx).includes('asset-safe'));
    store.close();
  } finally {
    cleanup(dir);
  }
});

test('mock qwen chats and streams; qwen offline never blocks startup or chat contract', async () => {
  const mock = new MockQwenProvider();
  const registry = new ProviderRegistry().register(mock).register(new QwenProvider({ baseUrl: 'http://127.0.0.1:9/v1', mode: 'auto', timeoutMs: 200 }));
  const mockHealth = await mock.health();
  assert.equal(mockHealth.state, 'mock');
  const ctx = {
    workspace: { workspace_id: 'w1' },
    conversation: { conversation_id: 'c1' },
    selected_assets: [{ asset_id: 'a1' }],
    recent_messages: [],
    handoff: { from_provider: null, to_provider: 'mock-qwen' },
    schema_version: '1.0'
  };
  const chat = await mock.chat({ context: ctx, userMessage: '你好' });
  assert.match(chat.content, /mock-qwen/);
  const deltas = [];
  for await (const part of mock.streamChat({ context: ctx, userMessage: '流式' })) deltas.push(part);
  assert.equal(deltas.at(-1).done, true);
  const qwenHealth = await registry.health('qwen');
  assert.equal(qwenHealth.ready, false);
  await assert.rejects(
    registry.get('qwen').chat({ context: ctx, userMessage: 'x' }),
    (e) => e.code === 'QWEN_NOT_READY' && /LOCAL_LLM_NOT_READY/.test(e.message),
    'an unready local provider must reject with the stable QWEN_NOT_READY code'
  );
});

test('event envelope always carries stable routing fields', () => {
  const ev = eventEnvelope('job.completed', { workspace_id: 'w', job_id: 'j', provider: 'qwen' });
  assert.ok(ev.event_id);
  assert.ok(ev.timestamp);
  assert.equal(ev.workspace_id, 'w');
  assert.equal(ev.job_id, 'j');
  assert.equal(ev.conversation_id, null);
  assert.equal(ev.asset_id, null);
});

test('WebSocket hub filters workspace subscriptions', async () => {
  const { createServer } = await import('node:http');
  const server = createServer((_req, res) => res.end('ok'));
  const bus = new GatewayEventBus();
  const hub = new GatewayWebSocketHub({ server, bus });
  hub.attach();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?workspace_id=ws-1`);
  const received = [];
  ws.on('message', raw => received.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  bus.publish('job.queued', { workspace_id: 'ws-1', conversation_id: 'c1' });
  bus.publish('job.queued', { workspace_id: 'ws-2', conversation_id: 'c2' });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(received.length, 1);
  assert.equal(received[0].type, 'job.queued');
  ws.close();
  hub.close();
  await new Promise(resolve => server.close(resolve));
});

test('AigcService emits normalized job events and tool results never expose paths', async () => {
  const dir = tmpdir();
  const db = path.join(dir, 'jobs.sqlite');
  try {
    const events = [];
    const svc = new AigcService(path.join(dir, 'runs'), {
      live: false,
      dbFile: db,
      onEvent: evt => events.push(evt)
    });
    const jobId = randomUUID();
    await svc.save({ job_id: jobId, type: 'generate_image', status: 'queued', request: { prompt: 'x' } });
    await svc.save({ job_id: jobId, type: 'generate_image', status: 'completed', request: { prompt: 'x' }, outputs: [] });
    assert.ok(events.some(e => e.type === 'job.completed' && e.job_id === jobId));

    const asset = sanitizeToolResult('get_asset', {
      ok: true, asset_id: 'a1', path: 'D:\\workspace\\outputs\\x.png', path_key: 'd:\\workspace\\outputs\\x.png', type: 'image'
    });
    assert.equal(asset.path, undefined);
    assert.equal(asset.path_key, undefined);
    const output = sanitizeToolResult('get_output', {
      ok: true, job_id: 'j1', outputs: [{ asset_id: 'a2', path: 'D:\\workspace\\outputs\\y.mp4', type: 'video' }]
    });
    assert.equal(output.outputs[0].path, undefined);
  } finally {
    cleanup(dir);
  }
});

test('HTTP contract end-to-end: workspace provider switch and restart persistence', async () => {
  const dir = tmpdir();
  const db = path.join(dir, 'gateway.sqlite');
  try {
    const gw = createGateway({
      port: 0,
      dbFile: db,
      runDir: path.join(dir, 'runs'),
      stage2Options: { canvasStore: new CanvasStore(path.join(dir, 'canvases')) },
      live: false,
      qwenMode: 'offline'
    });
    await gw.listen();
    const base = `http://127.0.0.1:${gw.server.address().port}`;
    assert.equal((await fetch(base + '/api/assets')).status, 200);
    assert.equal((await fetch(base + '/api/assets', {headers: {origin: 'https://example.org'}})).status, 403);
    const req = async (method, p, body) => {
      const res = await fetch(base + p, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch { json = text; }
      return { status: res.status, json };
    };

    const ws = (await req('POST', '/api/workspaces', { name: '手机验收' })).json.workspace;
    const conv = (await req('POST', '/api/conversations', { workspace_id: ws.workspace_id })).json.conversation;
    assert.ok(conv.conversation_id);

    const switched = await req('POST', `/api/workspaces/${ws.workspace_id}/provider`, { provider: 'qwen', reason: '验收切换' });
    assert.equal(switched.status, 200);
    assert.equal(switched.json.workspace.active_provider, 'qwen');
    assert.equal(switched.json.context.handoff.from_provider, 'mock-qwen');
    assert.equal(switched.json.context.handoff.to_provider, 'qwen');

    const after = (await req('GET', `/api/workspaces/${ws.workspace_id}`)).json.workspace;
    assert.equal(after.active_provider, 'qwen');
    assert.equal(after.selected_assets.length, 0);

    const back = await req('POST', `/api/workspaces/${ws.workspace_id}/provider`, { provider: 'mock-qwen' });
    assert.equal(back.json.workspace.active_provider, 'mock-qwen');
    assert.equal(back.json.context.handoff.from_provider, 'qwen');

    const providers = (await req('GET', '/api/providers')).json.providers;
    assert.ok(providers.some(p => p.id === 'mock-qwen' && p.health.state === 'mock'));
    assert.ok(providers.some(p => p.id === 'qwen' && !p.health.ready));

    await gw.shutdown();

    // Service restart: same sqlite file, same ids.
    const gw2 = createGateway({
      port: 0,
      dbFile: db,
      runDir: path.join(dir, 'runs2'),
      stage2Options: { canvasStore: new CanvasStore(path.join(dir, 'canvases')) },
      live: false,
      qwenMode: 'offline'
    });
    await gw2.listen();
    const base2 = `http://127.0.0.1:${gw2.server.address().port}`;
    const restored = await (await fetch(base2 + `/api/workspaces/${ws.workspace_id}`)).json();
    assert.equal(restored.workspace.active_provider, 'mock-qwen');
    const messages = await (await fetch(base2 + `/api/messages?conversation_id=${conv.conversation_id}`)).json();
    assert.deepEqual(messages.messages, []);
    await gw2.shutdown();
  } finally {
    cleanup(dir);
  }
});

test('v8 edit and image directives merge losslessly and migration v9 is idempotent', () => {
  const dir = tmpdir(), file = path.join(dir, 'legacy.sqlite');
  try {
    let store = new WorkspaceStore(file);
    const ws = store.createWorkspace({ name: 'legacy directives' });
    store.db.exec("DROP TABLE prompt_presets; DELETE FROM schema_migrations WHERE version=9; CREATE TABLE prompt_presets(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),name TEXT NOT NULL,prompt TEXT NOT NULL,scope TEXT NOT NULL CHECK(scope IN ('all','image','edit')),apply_mode TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 0);");
    for (let i = 0; i < 20; i++) store.db.prepare('INSERT INTO prompt_presets VALUES(?,?,?,?,?,?,?,?,?)').run(
      'legacy-' + i, ws.workspace_id, 'saved ' + i, 'user content ' + i,
      i < 3 ? 'edit' : 'image', i < 3 ? 'replace' : 'append', '2026-01-01', '2026-02-02', i === 0 ? 1 : 0);
    const before = store.db.prepare('SELECT * FROM prompt_presets ORDER BY id').all();
    store.close();
    store = new WorkspaceStore(file);
    const after = store.db.prepare('SELECT * FROM prompt_presets ORDER BY id').all();
    assert.equal(after.length, 20);
    assert.deepEqual(after.map(p => ({ ...p })), before.map(p => ({ ...p, scope: 'image', apply_mode: 'append' })));
    assert.equal(store.listPromptPresets(ws.workspace_id).filter(p => p.active).length, 1);
    store.close();
    store = new WorkspaceStore(file);
    assert.deepEqual(store.db.prepare('SELECT * FROM prompt_presets ORDER BY id').all(), after);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM schema_migrations WHERE version=9').get().n, 1);
    store.close();
  } finally { cleanup(dir); }
});

test('video directives CRUD and activation are isolated from the all/image/edit group', () => {
  const dir = tmpdir();
  try {
    const store = new WorkspaceStore(path.join(dir, 'directives.sqlite'));
    const ws = store.createWorkspace({ name: 'directives' });
    const other = store.createWorkspace({ name: 'other' });
    const make = (scope, workspace = ws) => store.createPromptPreset(workspace.workspace_id, { name: scope, prompt: scope + ' prompt', scope, apply_mode: 'append', active: true });
    const image = make('image'), video = make('video'), otherImage = make('image', other);
    const states = () => new Map(store.listPromptPresets(ws.workspace_id).map(p => [p.id, p.active]));
    assert.equal(states().get(image.id), true);
    assert.equal(states().get(video.id), true);
    for (const scope of ['edit', 'all', 'image']) {
      const selected = make(scope);
      assert.deepEqual(store.listPromptPresets(ws.workspace_id).filter(p => p.active && p.scope !== 'video').map(p => p.id), [selected.id]);
      assert.equal(states().get(video.id), true);
    }
    const video2 = make('video');
    assert.equal(states().get(video.id), false);
    assert.equal(states().get(video2.id), true);
    const updated = store.updatePromptPreset(ws.workspace_id, video.id, { name: 'updated video', prompt: 'camera move', scope: 'video', active: true });
    assert.equal(updated.scope, 'video');
    assert.equal(updated.prompt, 'camera move');
    assert.equal(states().get(video.id), true);
    assert.equal(states().get(video2.id), false);
    assert.equal(store.listPromptPresets(ws.workspace_id).filter(p => p.active && p.scope !== 'video').length, 1);
    store.clearActivePresets(ws.workspace_id, 'video');
    assert.equal(store.listPromptPresets(ws.workspace_id).filter(p => p.active).length, 1);
    assert.equal(store.listPromptPresets(other.workspace_id).find(p => p.id === otherImage.id).active, true);
    store.deletePromptPreset(ws.workspace_id, video2.id);
    assert.ok(!states().has(video2.id));
    store.close();
  } finally { cleanup(dir); }
});
