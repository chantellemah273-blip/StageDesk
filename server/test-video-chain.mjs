import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { AssetIndex, publicAsset } from './assets.mjs';
import { FFMPEG_BIN } from './runtime.mjs';
import { cleanupStaleVideoProxies, cleanupVideoProxies, ensureVideoProxy, exportTimelineVideo, ffmpeg, probeVideo } from './video-chain.mjs';
import { createStage2Router, createStage2ErrorHandler } from './stage2-router.mjs';
import { CanvasStore } from './canvas-store.mjs';

const ffmpegAvailable = spawnSync(FFMPEG_BIN, ['-version'], { windowsHide: true, timeout: 5000 }).status === 0;
const ffmpegSkip = ffmpegAvailable ? false : 'ffmpeg not found; set FFMPEG_PATH to run';

async function fixture(run, planOptions = {}) {
  const parent = os.tmpdir();
  const directory = await fs.mkdtemp(path.join(parent, 'stagedesk-video-chain-test-'));
  const dbFile = path.join(directory, 'test.sqlite');
  const index = new AssetIndex(dbFile, [directory]);
  const canvases = new CanvasStore(path.join(directory, 'canvases'));
  const router = createStage2Router({ store: {}, dbFile, canvasStore: canvases, inputsDir: directory, assetRoots: [directory], projectAssetOptions: { managedRoots: [directory], backupRoot: path.join(directory, 'backups') }, videoChainOptions: { projectRoot: directory, ...planOptions } });
  const handleError = createStage2ErrorHandler();
  const server = http.createServer((req, res) => { router(req, res, new URL(req.url, 'http://localhost')).catch(e => handleError(e, req, res)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = (route, init) => fetch(`http://127.0.0.1:${server.address().port}${route}`, init);
  const call = async (route, body, status = 200, method = body === undefined ? 'GET' : 'POST') => {
    const response = await request(route, body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if ((route.endsWith('/poster') || route.endsWith('/thumbnail')) && status === 200) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'image/jpeg');
      assert.equal(response.headers.get('cache-control'), 'public, max-age=3600');
      return Buffer.from(await response.arrayBuffer());
    }
    if (route.endsWith('/file')) { assert.equal(response.status, status); return Buffer.from(await response.arrayBuffer()); }
    const data = await response.json(); assert.equal(response.status, status, JSON.stringify(data)); return data;
  };
  const synthetic = async (name, duration = 1, size = '64x48', rate = 8, audio = false) => {
    const file = path.join(directory, name + '.mp4');
    await ffmpeg(['-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=${duration}`, ...(audio ? ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`, '-c:a', 'aac'] : []), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    return { file, id: await index.indexFile(file, { source_scope: 'work' }) };
  };
  try { await run({ directory, index, request, call, synthetic, canvases }); }
  finally {
    await new Promise(resolve => server.close(resolve)); index.close();
    const resolved = path.resolve(directory);
    assert.equal(path.dirname(resolved), path.resolve(parent));
    assert.ok(path.basename(resolved).startsWith('stagedesk-video-chain-test-'));
    // Only this test's isolated DB and synthetic media are physically removed.
    await fs.rm(resolved, { recursive: true, force: true });
  }
}

test('HTTP last-frame is strictly the last decoded frame for 0.125s, 1s and 5s clips; PNG stays hidden but readable', { skip: ffmpegSkip }, async () => fixture(async ({ directory, index, call, synthetic }) => {
  for (const duration of [.125, 1, 5]) {
    const video = await synthetic('last-' + duration, duration);
    const { asset } = await call(`/api/assets/${video.id}/extract-last-frame`, {});
    assert.equal(asset.source, 'upload'); assert.equal(asset.type, 'image'); assert.equal(asset.path, undefined);
    const png = await call(`/api/assets/${asset.asset_id}/file`);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(png.length > 24); assert.equal(png.readUInt32BE(16), 64); assert.equal(png.readUInt32BE(20), 48);
    const sourceRaw = path.join(directory, 'source.rgb'), pngRaw = path.join(directory, 'frame.rgb');
    await ffmpeg(['-y', '-i', video.file, '-map', '0:v:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', sourceRaw]);
    const frame = await index.get(asset.asset_id, { withPath: true });
    await ffmpeg(['-y', '-i', frame.path, '-pix_fmt', 'rgb24', '-f', 'rawvideo', pngRaw]);
    assert.deepEqual(await fs.readFile(pngRaw), (await fs.readFile(sourceRaw)).subarray(-64 * 48 * 3), 'PNG equals strict final decoded RGB frame');
    const listed = await call('/api/assets');
    assert.ok(!listed.assets.some(a => a.asset_id === asset.asset_id));
  }
}));

test('HTTP concat trims exactly one seam frame, normalizes dimensions and records durable canvas origin', { skip: ffmpegSkip }, async () => fixture(async ({ directory, index, call, synthetic, canvases }) => {
  const a = await synthetic('one'), b = await synthetic('two', 1, '80x64');
  const { asset } = await call('/api/assets/concat-videos', { asset_ids: [a.id, b.id], canvas_id: 'chain-canvas', canvas_title: '续拍测试', prompt: '平滑运镜' });
  assert.equal(asset.type, 'video'); assert.equal(asset.source, 'outputs'); assert.equal(asset.prompt, '平滑运镜');
  const row = await index.get(asset.asset_id, { withPath: true });
  const info = await probeVideo(row.path);
  assert.equal(info.width, 64); assert.equal(info.height, 48); assert.equal(info.fps, 8);
  const raw = path.join(directory, 'merged.rgb');
  await ffmpeg(['-y', '-i', row.path, '-map', '0:v:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', raw]);
  assert.equal((await fs.stat(raw)).size / (64 * 48 * 3), 15, '8 + 8 - 1 frames at the seam');
  assert.ok(Math.abs(info.duration - 15 / 8) < .02);
  assert.ok((await call(`/api/assets/${asset.asset_id}/file`)).length > 0);
  const listed = (await call('/api/assets')).assets.find(a => a.asset_id === asset.asset_id);
  assert.equal(listed.origin_type, 'canvas'); assert.equal(listed.origin_id, 'chain-canvas'); assert.equal(listed.origin_title, '续拍测试');
  // Even before the frontend binds a result node, the existing project cleanup
  // can recover ownership from the completed local media operation.
  const jobs = index.db.prepare("SELECT request_payload,output_asset_ids,state FROM jobs WHERE tool='concat_videos'").all();
  assert.equal(jobs[0].state, 'completed'); assert.equal(JSON.parse(jobs[0].request_payload).canvas_id, 'chain-canvas');
  assert.deepEqual(JSON.parse(jobs[0].output_asset_ids), [asset.asset_id]);
  await canvases.save('chain-canvas', { title: '续拍测试', viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [] });
  const deleted = await call('/api/canvases/chain-canvas?delete_assets=1', undefined, 200, 'DELETE');
  assert.ok(deleted.deleted_asset_ids.includes(asset.asset_id));
  await assert.rejects(fs.access(row.path), { code: 'ENOENT' });
  await fs.access(a.file); await fs.access(b.file);

}));

test('concat accepts mixed fps and mixed audio without dropping the soundtrack', { skip: ffmpegSkip }, async () => fixture(async ({ index, call, synthetic }) => {
  const a = await synthetic('silent', 1, '64x48', 8), b = await synthetic('sound', 1, '80x64', 12, true);
  const { asset } = await call('/api/assets/concat-videos', { asset_ids: [a.id, b.id] });
  const row = await index.get(asset.asset_id, { withPath: true });
  assert.equal((await probeVideo(row.path)).audio, true);
}));

const exportRoute = '/api/assets/export-timeline';
const cut = (asset_id, trim_start, trim_end) => ({ asset_id, trim_start, trim_end });

test('video proxies fit 480p in both orientations, preserve audio and reuse a fresh cache', { skip: ffmpegSkip }, () => fixture(async ({ directory, index, synthetic }) => {
  const options = { projectRoot: directory };
  const landscape = await synthetic('landscape-proxy', .6, '1920x1080', 30, true);
  const source = await index.get(landscape.id, { withPath: true });
  const original = await fs.readFile(landscape.file);
  const [file, sameFile] = await Promise.all([ensureVideoProxy(source, options), ensureVideoProxy(source, options)]);
  assert.equal(file, path.join(directory, 'cache', 'proxies', `${source.asset_id}.mp4`));
  assert.equal(file, sameFile);
  const info = await probeVideo(file);
  assert.ok(info.width <= 854 && info.height === 480 && info.width % 2 === 0);
  assert.ok(Math.abs(info.width / info.height - 16 / 9) < .005);
  assert.equal(info.audio, true);
  assert.equal(info.fps, 30);
  const cached = await fs.stat(file);
  assert.equal(await ensureVideoProxy(source, options), file);
  assert.equal((await fs.stat(file)).mtimeMs, cached.mtimeMs);
  await fs.utimes(file, new Date(0), new Date(0));
  assert.equal(await ensureVideoProxy(source, options), file);
  assert.ok((await fs.stat(file)).mtimeMs > 0);
  assert.deepEqual(await fs.readFile(landscape.file), original);

  const portrait = await synthetic('portrait-proxy', .25, '720x1280', 8);
  const portraitFile = await ensureVideoProxy(await index.get(portrait.id, { withPath: true }), options);
  const portraitInfo = await probeVideo(portraitFile);
  assert.ok(portraitInfo.width === 480 && portraitInfo.height <= 854 && portraitInfo.height % 2 === 0);
  assert.ok(Math.abs(portraitInfo.width / portraitInfo.height - 9 / 16) < .005);
  assert.equal(portraitInfo.audio, false);
  assert.equal(index.db.prepare('SELECT count(*) AS count FROM assets').get().count, 2);
}));

test('proxy cleanup deletes selected files and fences an in-flight transcode', { skip: ffmpegSkip }, () => fixture(async ({ directory, index, synthetic }) => {
  const options = { projectRoot: directory };
  const video = await synthetic('cleanup-video', .25, '64x48', 8);
  const source = await index.get(video.id, { withPath: true });
  const file = await ensureVideoProxy(source, options);
  const neighbor = path.join(path.dirname(file), 'unrelated.mp4');
  const outside = path.join(directory, 'cache', 'do-not-delete.mp4');
  await Promise.all([fs.writeFile(neighbor, 'neighbor'), fs.writeFile(outside, 'outside')]);
  await assert.rejects(cleanupVideoProxies([video.id, '../do-not-delete'], options), { code: 'INVALID_PROXY_ASSET_IDS' });
  await fs.access(file);
  assert.deepEqual(await cleanupVideoProxies([video.id, video.id, 'absent'], options), { removed: 1 });
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  const processing = ensureVideoProxy(source, options);
  const settled = processing.catch(error => error.code);
  await cleanupVideoProxies([video.id], options);
  assert.equal(await settled, 'VIDEO_PROXY_CLEANED');
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['unrelated.mp4']);
  assert.equal(await fs.readFile(outside, 'utf8'), 'outside');
  assert.deepEqual(await cleanupVideoProxies(undefined, { ...options, all: true }), { removed: 1 });
  await fs.access(video.file);
}));

test('stale proxy cleanup removes only old MP4 entries in the proxy directory', () => fixture(async ({ directory }) => {
  const proxies = path.join(directory, 'cache', 'proxies');
  await fs.mkdir(proxies, { recursive: true });
  for (const name of ['old.mp4', 'old.123.tmp.mp4', 'recent.mp4', 'notes.txt']) {
    const file = path.join(proxies, name);
    await fs.writeFile(file, 'fixture');
    if (name !== 'recent.mp4') await fs.utimes(file, new Date(0), new Date(0));
  }
  assert.deepEqual(await cleanupStaleVideoProxies({ projectRoot: directory }), { removed: 2 });
  assert.deepEqual((await fs.readdir(proxies)).sort(), ['notes.txt', 'recent.mp4']);
}));

test('proxy HTTP GET, HEAD, ranges and text/plain cleanup share the same temporary file', { skip: ffmpegSkip }, () => fixture(async ({ request, directory, synthetic, call }) => {
  const video = await synthetic('http-proxy');
  const route = `/api/assets/${video.id}/proxy`;
  const cleanupRoute = '/api/assets/timeline-proxy-cleanup';
  const response = await request(route);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'video/mp4');
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(response.headers.get('cache-control'), 'private, max-age=3600');
  const bytes = Buffer.from(await response.arrayBuffer());
  const head = await request(route, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const partial = await request(route, { headers: { range: 'bytes=2-9' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 2-9/${bytes.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(2, 10));
  const suffix = await request(route, { headers: { range: 'bytes=-8' } });
  assert.equal(suffix.status, 206);
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), bytes.subarray(-8));
  const invalid = await request(route, { headers: { range: `bytes=${bytes.length}-` } });
  assert.equal(invalid.status, 416);
  await invalid.arrayBuffer();
  for (const asset_ids of [null, 'bad', ['../bad'], Array(201).fill('a')]) await call(cleanupRoute, { asset_ids }, 400);
  await call('/api/assets/absent/proxy', undefined, 404);
  const cleared = await request(cleanupRoute, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: JSON.stringify({ asset_ids: [video.id] }) });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await cleared.json(), { ok: true, removed: 1 });
  await assert.rejects(fs.access(path.join(directory, 'cache', 'proxies', `${video.id}.mp4`)), { code: 'ENOENT' });
  assert.deepEqual(await call(cleanupRoute, {}), { ok: true, removed: 0 });
}));

test('exports a single trimmed, audible clip with exact frame-aligned duration and canvas origin', { skip: ffmpegSkip }, () => fixture(async ({ index, directory, synthetic, call }) => {
  const source = await synthetic('long', 3, '64x48', 20, true);
  const { asset } = await call(exportRoute, { clips: [cut(source.id, .5, 1.75)], canvas_id: 'edit', canvas_title: '试剪' });
  assert.equal(asset.has_audio, true);
  assert.equal(asset.path, undefined);
  assert.equal(asset.workflow_source, 'canvas_timeline');
  assert.equal(asset.prompt, '剪辑导出 · 试剪');
  const row = await index.get(asset.asset_id, { withPath: true });
  assert.equal(path.dirname(row.path), path.join(directory, 'outputs', 'AgentGateway'));
  const info = await probeVideo(row.path);
  assert.deepEqual(info, { width: 64, height: 48, fps: 20, duration: 1.25, audio: true });
  assert.ok((await call(`/api/assets/${asset.asset_id}/file`)).length > 0);
  const listed = (await call('/api/assets')).assets.find(v => v.asset_id === asset.asset_id);
  assert.deepEqual([listed.origin_type, listed.origin_id, listed.origin_title], ['canvas', 'edit', '试剪']);
  const jobs = index.db.prepare("SELECT state,input_asset_ids,output_asset_ids,request_payload FROM jobs WHERE tool='export_timeline'").all();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].state, 'completed');
  assert.deepEqual(JSON.parse(jobs[0].input_asset_ids), [source.id]);
  assert.deepEqual(JSON.parse(jobs[0].output_asset_ids), [asset.asset_id]);
  assert.deepEqual(JSON.parse(jobs[0].request_payload).clips, [cut(source.id, .5, 1.75)]);
}));

test('reuses the same input for split clips and keeps a silent export silent', { skip: ffmpegSkip }, () => fixture(async ({ index, directory, synthetic }) => {
  const source = await synthetic('shared', 2, '64x48', 20);
  const asset = await exportTimelineVideo(index, { clips: [cut(source.id, 1, 1.5), cut(source.id, 0, .75)] }, { projectRoot: directory });
  const output = await index.get(asset.asset_id, { withPath: true });
  assert.equal(asset.has_audio, false);
  assert.deepEqual(await probeVideo(output.path), { width: 64, height: 48, fps: 20, duration: 1.25, audio: false });
}));

test('joins mixed fps, sizes and audio, padding the silent clip while preserving the audible clip', { skip: ffmpegSkip }, () => fixture(async ({ index, synthetic, call }) => {
  const a = await synthetic('muted', 2, '64x48', 20);
  const b = await synthetic('audible', 2, '80x64', 12, true);
  const { asset } = await call(exportRoute, { clips: [cut(a.id, .25, 1.25), cut(b.id, .5, 1.5)] });
  const output = await index.get(asset.asset_id, { withPath: true });
  assert.deepEqual(await probeVideo(output.path), { width: 64, height: 48, fps: 20, duration: 2, audio: true });
  const volume = async start => (await ffmpeg(['-ss', String(start), '-i', output.path, '-t', '0.5', '-vn', '-af', 'volumedetect', '-f', 'null', '-'])).stderr;
  assert.match(await volume(.25), /max_volume: -91\.0 dB/);
  const audible = (await volume(1.25)).match(/max_volume: (-[\d.]+) dB/);
  assert.ok(audible && Number(audible[1]) > -40);
}));

test('clamps a trim past EOF to the frame covering the last 50ms', { skip: ffmpegSkip }, () => fixture(async ({ index, synthetic, call }) => {
  const source = await synthetic('low-fps', 1, '64x48', 8);
  const { asset } = await call(exportRoute, { clips: [cut(source.id, 5, 6)] });
  const output = await index.get(asset.asset_id, { withPath: true });
  assert.equal((await probeVideo(output.path)).duration, .13);
}));

test('timeline export validates clip count, identifiers, time ranges and canvas metadata at the same route', () => fixture(async ({ call }) => {
  for (const clips of [[], null, [null], [cut('', 0, 1)], [cut('../path', 0, 1)], [cut('a', -.5, 1)],
    [cut('a', 1, 1)], [cut('a', '0', 1)], [cut('a', 0, Infinity)], Array(65).fill(cut('a', 0, 1))]) {
    assert.equal((await call(exportRoute, { clips }, 400)).error_code, 'INVALID_TIMELINE_CLIPS');
  }
  assert.equal((await call(exportRoute, { clips: [cut('a', 0, 1)], canvas_id: '../bad' }, 400)).error_code, 'INVALID_CANVAS_ID');
  assert.equal((await call(exportRoute, { clips: [cut('a', 0, 1)], canvas_title: 'x'.repeat(161) }, 400)).error_code, 'INVALID_CHAIN_METADATA');
  assert.equal((await call(exportRoute, { clips: [cut('missing', 0, 1)] }, 404)).error_code, 'ASSET_NOT_FOUND');
}));

test('public assets expose only the boolean audio flag from probe metadata', () => {
  assert.equal(publicAsset({ audio: false }).has_audio, false);
  const metadata = publicAsset({ metadata_json: JSON.stringify({ audio: true, path: 'internal' }) });
  assert.equal(metadata.has_audio, true);
  assert.equal(metadata.metadata_json, undefined);
  assert.equal(publicAsset({ metadata: { audio: 'false' } }).has_audio, undefined);
});

test('HTTP media operations reject invalid chains, missing assets, images and unreadable videos', { skip: ffmpegSkip }, async () => fixture(async ({ index, call, synthetic }) => {
  await call('/api/assets/concat-videos', { asset_ids: [] }, 400);
  await call('/api/assets/concat-videos', { asset_ids: 'invalid' }, 400);
  await call('/api/assets/absent/extract-last-frame', {}, 404);
  const a = await synthetic('valid');
  const { asset } = await call(`/api/assets/${a.id}/extract-last-frame`, {});
  await call(`/api/assets/${asset.asset_id}/extract-last-frame`, {}, 400);
  await call('/api/assets/concat-videos', { asset_ids: [a.id, asset.asset_id] }, 400);
  await call('/api/assets/concat-videos', { asset_ids: [a.id, 'missing'] }, 404);
  await fs.unlink(a.file);
  await call(`/api/assets/${a.id}/extract-last-frame`, {}, 404);
}));

async function localPlanner(handler, run) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}/v1`); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('HTTP storyboard planning uses the served local Qwen model and exact sequential prompts', async () => {
  const prompts = ['女孩在暖光房间抬手', '同一女孩承接抬手结束姿态，转身', '承接转身结束姿态，走向门口'];
  await localPlanner(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'served-qwen' }] }));
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.equal(request.model, 'served-qwen');
    assert.equal(request.temperature, 0.4);
    assert.equal(request.max_tokens, 800);
    assert.deepEqual(request.chat_template_kwargs, { enable_thinking: false });
    assert.match(request.messages[0].content, /exactly 3 sequential 5-second/);
    assert.match(request.messages[0].content, /NEVER repeating earlier beats/);
    assert.equal(request.messages[1].content, '暖光房间的女孩抬手，然后转身，最后走向门口');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ prompts }) } }] }));
  }, qwenBaseUrl => fixture(async ({ call }) => {
    assert.deepEqual(await call('/api/video-chain/plan-prompts', { prompt: '暖光房间的女孩抬手，然后转身，最后走向门口', segments: 3, segment_duration_sec: 5 }), { ok: true, mode: 'llm', prompts });
  }, { qwenBaseUrl }));
});

test('HTTP storyboard fallback splits Chinese/English beats, preserves anchors and clamps count when unreachable', async () => fixture(async ({ call }) => {
  for (const [prompt, beats] of [['暖光房间的女孩抬手，然后转身，最后走向门口', ['抬手', '转身', '走向门口']], ['A woman in a red dress raises her hand, then turns, next walks to the door', ['raises', 'turns', 'walks']]]) {
    const plan = await call('/api/video-chain/plan-prompts', { prompt, segments: 3 });
    assert.equal(plan.mode, 'fallback'); assert.equal(plan.prompts.length, 3);
    plan.prompts.forEach((p, i) => { assert.ok(p.includes(beats[i])); if (i) assert.match(p, /承接上一画面|Continuing smoothly/); });
    assert.ok(!plan.prompts[1].includes(beats[0]));
    assert.ok(plan.prompts.every(p => p.includes(prompt.startsWith('暖') ? '暖光房间的女孩' : 'A woman in a red dress')));
  }
  for (const [segments, expected] of [[0, 2], [100, 8], [-2, 2]]) {
    const plan = await call('/api/video-chain/plan-prompts', { prompt: '一个女孩抬手', segments });
    assert.equal(plan.prompts.length, expected); assert.ok(plan.prompts.every(p => p.trim()));
  }
  await call('/api/video-chain/plan-prompts', { prompt: '', segments: 3 }, 400);
}, { qwenBaseUrl: 'http://127.0.0.1:1/v1' }));

test('HTTP storyboard timeout and invalid JSON both fall back without failing generation', async () => {
  for (const invalid of ['timeout', 'syntax', 'count']) await localPlanner((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [] }));
    if (invalid !== 'timeout') res.end(JSON.stringify({ choices: [{ message: { content: invalid === 'syntax' ? 'not valid JSON' : '{"prompts":["wrong count"]}' } }] }));
    // Otherwise deliberately leave the response pending until the timeout aborts it.
  }, qwenBaseUrl => fixture(async ({ call }) => {
    const at = Date.now();
    const plan = await call('/api/video-chain/plan-prompts', { prompt: '人物抬手，然后转身，最后走开', segments: 3 });
    assert.equal(plan.mode, 'fallback'); assert.equal(plan.prompts.length, 3);
    assert.match(plan.prompts[1], /承接上一画面.*转身/);
    assert.ok(Date.now() - at < 2000);
  }, { qwenBaseUrl, planTimeoutMs: 80 }));
});

 test('HTTP poster returns a cached JPEG, refreshes stale cache and supports HEAD; rejects missing/image assets', { skip: ffmpegSkip }, async () => fixture(async ({ directory, call, synthetic }) => {
  const video = await synthetic('poster', 1, '800x600');
  const route = `/api/assets/${video.id}/poster`;
  const jpeg = await call(route);
  assert.equal(jpeg.subarray(0, 2).toString('hex'), 'ffd8');
  const cache = path.join(directory, 'cache', 'posters', `${video.id}.jpg`);
  assert.deepEqual(await fs.readFile(cache), jpeg);
  const stat = await fs.stat(cache);
  assert.deepEqual(await call(route), jpeg);
  assert.equal((await fs.stat(cache)).mtimeMs, stat.mtimeMs, 'cache hit does not rewrite JPEG');
  assert.equal((await call(route, undefined, 200, 'HEAD')).length, 0);
  await fs.utimes(cache, new Date(0), new Date(0));
  await call(route);
  assert.ok((await fs.stat(cache)).mtimeMs >= (await fs.stat(video.file)).mtimeMs);
  assert.deepEqual((await fs.readdir(path.dirname(cache))), [`${video.id}.jpg`], 'no partial files remain');
  const { asset } = await call(`/api/assets/${video.id}/extract-last-frame`, {});
  await call(`/api/assets/${asset.asset_id}/poster`, undefined, 404);
  const thumbnail = `/api/assets/${asset.asset_id}/thumbnail`;
  const [first, second] = await Promise.all([call(thumbnail), call(thumbnail)]);
  assert.equal(first.subarray(0, 2).toString('hex'), 'ffd8');
  assert.deepEqual(first, second);
  await call(`/api/assets/${video.id}/thumbnail`, undefined, 404);
  await call('/api/assets/absent/poster', undefined, 404);
}));

for (const prefix of ['<think>reasoning {"fake":true}</think>\n', '<think>unfinished reasoning\n']) {
  test(`storyboard strips ${prefix.includes('</think>') ? 'closed' : 'unclosed'} thinking before JSON parsing`, async () => {
    const prompts = ['开场抬手', '承接抬手结束姿态转身'];
    await localPlanner((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url.endsWith('/models') ? { data: [] } : { choices: [{ message: { content: prefix + JSON.stringify({ prompts }) } }] }));
    }, qwenBaseUrl => fixture(async ({ call }) => {
      assert.deepEqual(await call('/api/video-chain/plan-prompts', { prompt: '女孩抬手然后转身', segments: 2 }), { ok: true, mode: 'llm', prompts });
    }, { qwenBaseUrl }));
  });
}
