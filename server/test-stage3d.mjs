import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { AssetIndex } from './assets.mjs';
import { AigcService } from './aigc.mjs';
import { CanvasStore } from './canvas-store.mjs';
import { GatewayEventBus } from './gateway-events.mjs';
import { FFMPEG_BIN } from './runtime.mjs';
import { createStage2Router, mapCreationInput } from './stage2-router.mjs';
import { actorOpenPoseJoints, bakeStage3DAssets, openPoseFrame } from './stage3d-renderer.mjs';
import { coerceStage3DSpec, convertBlockingWorkbenchDraft, defaultStage3DSpec, normalizeStage3DSpec, stageCameraAt } from './stage3d-spec.mjs';
import { dispatchDirector } from './canvas-agent/orchestrator.mjs';
import { defaultMemory } from './canvas-agent/memory-store.mjs';

const execute = promisify(execFile);
const ffmpegAvailable = spawnSync(FFMPEG_BIN, ['-version'], { windowsHide: true, timeout: 5000 }).status === 0;
const ffmpegSkip = ffmpegAvailable ? false : 'ffmpeg not found; set FFMPEG_PATH to run';
const document = (nodes, edges = []) => ({ title: '排练', viewport: { x: 0, y: 0, zoom: 1 }, nodes, edges });
const stage = { id: 'stage', type: 'stage3d', x: 0, y: 0 };
const spec = { scene: 'empty_stage', actors: [{ pose: 'walk', position: [-1, 0, 0], endPosition: [1, 0, 0], endRotationY: 90 }],
  props: [{ kind: 'chair', position: [-2, 0, -1] }], camera: { preset: 'orbit_left', from: [4, 3, 8] } };
const signature = png => [png.subarray(0, 8).toString('hex'), png.readUInt32BE(16), png.readUInt32BE(20)];

test('Stage3D normalizes finite inputs, caps entities, and evaluates camera presets deterministically', () => {
  const defaults = defaultStage3DSpec();
  assert.deepEqual([defaults.duration, defaults.fps, defaults.aspectRatio], [5, 16, '16:9']);
  assert.equal(defaults.controlMode, 'pose');
  for (const mode of ['openpose', 'skeleton', '骨骼']) assert.equal(normalizeStage3DSpec({ controlMode: mode }).controlMode, 'pose');
  assert.equal(normalizeStage3DSpec({ controlMode: '深度' }).controlMode, 'depth');
  assert.equal(coerceStage3DSpec({ control_mode: '深度' }).spec.controlMode, 'depth');
  const normalized = normalizeStage3DSpec({ ...spec, duration: 99, fps: 0, aspect_ratio: '9:16',
    actors: Array.from({ length: 10 }, () => ({ position: [-999, 0, 0], rotationY: 810 })), props: Array.from({ length: 30 }, () => ({ scale: [0, 9, 1] })),
    camera: { preset: 'push_in', from: [0, 2, 8], lookAtFrom: [0, 2, 0], fov: 100 } });
  assert.deepEqual(normalizeStage3DSpec(normalized), normalized);
  assert.deepEqual([normalized.duration, normalized.fps, normalized.aspectRatio, normalized.actors.length, normalized.props.length], [7, 8, '9:16', 8, 24]);
  assert.deepEqual([normalized.actors[0].position, normalized.actors[0].rotationY, normalized.props[0].scale], [[-40, 0, 0], 360, [.15, 5, 1]]);
  assert.equal(normalized.camera.fov, 90);
  assert.deepEqual(normalized.camera.to, [0, 2, 5.28]);
  const orbit = normalizeStage3DSpec({ camera: { preset: 'orbit_right', from: [0, 1, 9], lookAtFrom: [0, 1, 0] } }).camera;
  const mid = stageCameraAt(orbit, .5).position;
  assert.ok(mid[0] > 0 && Math.abs(Math.hypot(mid[0], mid[2]) - 9) < 1e-6);
  const custom = normalizeStage3DSpec({ camera: { preset: 'pull_out', to: [2, 2, 3] } });
  assert.deepEqual(custom.camera.to, [2, 2, 3]);
  for (const value of [null, [], 'bad', { actors: {} }, { props: [null] }, { camera: { from: [0, NaN, 0] } }, { camera: { to: null } },
    { camera: { fov: '50' } }, { scene: 'unknown' }, { duration: Infinity }, { aspect_ratio: '4:5' }]) {
    assert.throws(() => normalizeStage3DSpec(value), { status: 400, code: 'INVALID_STAGE3D_SPEC' });
  }
});

const draft = {
  schemaVersion: 2, editor: { playheadMs: 6500 },
  timeline: { tracks: [
    { assetType: 'scene', visible: true, clips: [{ id: 'dorm', label: '宿舍', assetType: 'scene', startMs: 0, durationMs: 11000, scene: { spaceType: 'indoor' } }] },
    { assetType: 'camera', visible: true, clips: [
      { assetType: 'camera', startMs: 0, durationMs: 5000, transform: { position: [0, 3, 9] } },
      { assetType: 'camera', startMs: 5000, durationMs: 5000, camera: { focalLength: 35 },
        transform: { position: [0, 2, 7], rotation: [0, 0, 0] },
        keyframes: [{ property: 'position', timeMs: 5000, value: [1, 2, 6] }, { property: 'position', timeMs: 0, value: [0, 2, 7] }] },
    ] },
    { assetType: 'actor', visible: true, clips: [
      { assetType: 'actor', startMs: 5000, durationMs: 5000, sceneClipId: 'dorm', actor: { name: '林', height: 1.7 },
        transform: { position: [0, 0, 0], rotation: [0, 90, 0] },
        keyframes: [{ property: 'position', timeMs: 0, value: [0, 0, 0] }, { property: 'position', timeMs: 5000, value: [2, 0, 0] }],
        actions: [{ actionType: 'sit-on-chair', localStartMs: 0, durationMs: 3000 }] },
      { assetType: 'actor', visible: false, startMs: 5000, durationMs: 5000 },
    ] },
    { assetType: 'prop', clips: [{ assetType: 'prop', startMs: 0, durationMs: 11000, prop: { propType: 'loft-bed-desk' }, transform: { position: [2, 0, 1] } }] },
  ] }
};

test('white blocking workbench V2 imports the active camera and visible actor/prop timeline clips', () => {
  const result = convertBlockingWorkbenchDraft(JSON.stringify(draft));
  assert.equal(result.scene, 'dorm_room');
  assert.deepEqual([result.duration, result.camera.from, result.camera.to, result.camera.lookAtFrom, result.camera.focalLength],
    [5, [0, 2, 7], [1, 2, 6], [0, 2, 2], 35]);
  assert.deepEqual(result.actors.map(actor => [actor.name, actor.pose, actor.position, actor.endPosition, actor.rotationY]),
    [['林', 'sit_chair', [0, 0, 0], [2, 0, 0], 90]]);
  assert.deepEqual(result.props.map(prop => [prop.kind, prop.position]), [['bunk_bed', [2, 0, 1]]]);
  assert.throws(() => convertBlockingWorkbenchDraft('invalid'), { status: 400, code: 'INVALID_STAGE3D_SPEC' });
});

async function temporary(t, root, prefix) {
  const dir = await fs.mkdtemp(path.join(root, prefix));
  t.after(async () => {
    // Only remove the fresh directory returned by mkdtemp inside this root.
    const parent = await fs.realpath(root);
    const resolved = await fs.realpath(dir);
    assert.equal(path.dirname(resolved), parent);
    assert.ok(path.basename(resolved).startsWith(prefix));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return dir;
}

test('COCO-18 joints share Stage3D walk motion, preserve body sides and clip behind the camera', () => {
  const close = normalizeStage3DSpec({ actors: [{ pose: 'walk', endPosition: [.6, 0, 0] }],
    camera: { from: [0, 1.45, 3.6], lookAtFrom: [0, 1.2, 0] } });
  const joints = actorOpenPoseJoints(close.actors[0], 0, close.duration);
  assert.equal(joints.length, 18);
  assert.ok(joints[2][0] < 0 && joints[5][0] > 0, 'stage actor right is -x when facing +z');
  assert.ok(joints[0][2] > joints[14][2] && joints[14][2] > joints[16][2]);
  assert.notDeepEqual(actorOpenPoseJoints(close.actors[0], .1, close.duration), joints);
  assert.ok(openPoseFrame(close, 0, 432, 240).some(value => value > 0));
  const behind = normalizeStage3DSpec({ ...close, camera: { from: [0, 1.45, 3.6], lookAtFrom: [0, 1.45, 6] } });
  assert.ok(openPoseFrame(behind, 0, 432, 240).every(value => value === 0));
});

test('HTTP CPU bake defaults to an 81-frame colorful OpenPose H.264 MP4 and serves the clay PNG', { skip: ffmpegSkip }, async t => {
  const temp = await temporary(t, os.tmpdir(), 'stage3d-api-');
  const outputDir = await temporary(t, os.tmpdir(), 'stage3d-output-');
  const dbFile = path.join(temp, 'isolated.sqlite');
  const canvasStore = new CanvasStore(path.join(temp, 'canvases'));
  const events = new GatewayEventBus(), published = [];
  events.on('canvas.updated', event => published.push(event.data));
  await canvasStore.save('stage-board', document([stage, { id: 'ordinary', type: 'image', x: 1, y: 0 }]));
  const aigcSvc = new AigcService(path.join(temp, 'runs'), { dbFile, live: true, outputsDir: temp, inputsDir: temp, assetRoots: [temp, outputDir], fetcher: () => { throw new Error('Unexpected ComfyUI call'); } });
  aigcSvc.wakeScheduler = () => {};
  const router = createStage2Router({ store: {}, dbFile, canvasStore, events, aigcSvc, inputsDir: temp, assetRoots: [temp, outputDir], canvasAgentOptions: { runnerOptions: {
    stage3dOutputDir: outputDir,
    bakeStage3D: async options => {
      const start = performance.now();
      const result = await bakeStage3DAssets(options);
      const elapsed = performance.now() - start;
      t.diagnostic('81-frame CPU bake including AssetIndex: ' + elapsed.toFixed(0) + ' ms');
      assert.ok(elapsed < 5000, '81-frame bake finished within 5s');
      return result;
    },
  } } });
  const server = http.createServer((req, res) => {
    router(req, res, new URL(req.url, 'http://localhost')).catch(error => {
      res.writeHead(error.status || 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error_code: error.code }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const route = '/api/canvases/stage-board/nodes/stage/stage3d-bake';
  const post = (url, value, extra = {}) => fetch(base + url, { method: 'POST',
    headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(value) });
  let cpu;
  try {
    assert.equal((await post(route, { stage3dSpec: spec }, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post(route.replace('/stage/', '/missing/'), {})).status, 404);
    assert.equal((await post(route.replace('/stage/', '/ordinary/'), {})).status, 400);
    assert.equal((await post(route, { stage3dSpec: { camera: 'bad' } })).status, 400);
    const response = await post(route, { stage3dSpec: spec });
    cpu = await response.json();
    assert.equal(response.status, 200, JSON.stringify(cpu));
    assert.deepEqual([cpu.node.refCode, cpu.node.assetId, cpu.node.controlVideoAssetId, cpu.node.status, cpu.node.pipelineState],
      ['S01', cpu.preview_asset_id, cpu.control_video_asset_id, 'completed', 'completed']);
    assert.equal(cpu.node.stage3dSpec.controlMode, 'pose');
    assert.equal(published.at(-1).reason, 'stage3d_baked');

    const png = await fetch(base + '/api/assets/' + cpu.preview_asset_id + '/file');
    assert.equal(png.status, 200);
    assert.equal(png.headers.get('content-type'), 'image/png');
    const preview = Buffer.from(await png.arrayBuffer());
    assert.deepEqual(signature(preview), ['89504e470d0a1a0a', 864, 480]);
    const mp4 = await fetch(base + '/api/assets/' + cpu.control_video_asset_id + '/file');
    assert.equal(mp4.status, 200);
    assert.equal(mp4.headers.get('content-type'), 'video/mp4');
    const pose = Buffer.from(await mp4.arrayBuffer());
    assert.equal(pose.subarray(4, 8).toString(), 'ftyp');
    assert.ok(pose.length > 0);
    const index = new AssetIndex(dbFile, [temp, outputDir]);
    try {
      const metadata = await index.get(cpu.control_video_asset_id, { withPath: true, touch: false });
      assert.match(path.basename(metadata.path), /_pose_/);
      assert.deepEqual([metadata.type, metadata.width, metadata.height, metadata.source_scope], ['video', 864, 480, 'work']);
      const { stdout, stderr } = await execute(FFMPEG_BIN, ['-hide_banner', '-i', metadata.path,
        '-an', '-vf', 'scale=108:60', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024 });
      assert.match(stderr.toString(), /Video: h264.*yuv420p.*864x480.*16 fps/);
      const pixels = 108 * 60 * 3;
      assert.equal(stdout.length, 81 * pixels);
      const first = stdout.subarray(0, pixels);
      let black = 0, chromatic = 0;
      for (let i = 0; i < pixels; i += 3) {
        const r = first[i], g = first[i + 1], b = first[i + 2];
        if (Math.max(r, g, b) <= 3) black++;
        if (Math.max(r, g, b) - Math.min(r, g, b) > 20) chromatic++;
      }
      assert.ok(black > 6000 && chromatic >= 8);
      assert.notDeepEqual(first, stdout.subarray(-pixels));

      const files = [path.join(outputDir, 'webgl.png'), path.join(outputDir, 'webgl.mp4')];
      await Promise.all([fs.writeFile(files[0], preview), fs.writeFile(files[1], pose)]);
      const uploaded = await Promise.all(files.map(file => index.indexFile(file, { source: 'upload', source_scope: 'work' }, 'mobile_upload')));
      const bind = await post(route, { stage3dSpec: { scene: 'studio' }, preview_asset_id: uploaded[0], control_video_asset_id: uploaded[1] });
      const result = await bind.json();
      assert.equal(bind.status, 200, JSON.stringify(result));
      assert.deepEqual([result.node.stage3dSpec.scene, result.preview_asset_id, result.control_video_asset_id], ['studio', ...uploaded]);
      assert.notEqual(result.node.stage3dBakeHash, cpu.node.stage3dBakeHash);
      assert.equal((await post(route, { preview_asset_id: uploaded[1], control_video_asset_id: uploaded[0] })).status, 400);
      assert.equal((await canvasStore.load('stage-board')).nodes[0].assetId, uploaded[0]);
      const imported = await post('/api/stage3d/import-blocking-draft', draft);
      assert.equal(imported.status, 200);
      assert.equal((await imported.json()).stage3dSpec.actors[0].name, '林');

      const input = { model_id: 'wan22_fun_control', control_video_asset_id: uploaded[1], source_asset_id: uploaded[0], prompt: 'push in' };
      const wrong = await post('/api/jobs', { tool: 'generate_video', input: { ...input, control_video_asset_id: uploaded[0] } });
      assert.equal(wrong.status, 400);
      assert.equal((await wrong.json()).error_code, 'INVALID_CONTROL_VIDEO');
      const queued = await post('/api/jobs', { tool: 'generate_video', input });
      const queuedBody = await queued.json();
      assert.equal(queued.status, 202, JSON.stringify(queuedBody));
      const { job_id } = queuedBody;
      const stored = index.db.prepare('SELECT input_asset_ids,request_payload FROM jobs WHERE job_id=?').get(job_id);
      assert.deepEqual(JSON.parse(stored.input_asset_ids), uploaded);
      assert.equal(JSON.parse(stored.request_payload).control_video_asset_id, uploaded[1]);
      const camera = { model_id: 'wan22_fun_camera', source_asset_id: uploaded[0], prompt: 'orbit' };
      const noTrajectory = await post('/api/jobs', { tool: 'generate_video', input: camera });
      assert.equal(noTrajectory.status, 400);
      assert.equal((await noTrajectory.json()).error_code, 'CAMERA_SPEC_REQUIRED');
      const queuedCamera = await post('/api/jobs', { tool: 'generate_video', input: { ...camera, camera_spec: cpu.node.stage3dSpec.camera, duration_sec: 3.5 } });
      assert.equal(queuedCamera.status, 202);
      const cameraJob = await aigcSvc.load((await queuedCamera.json()).job_id);
      assert.deepEqual(cameraJob.request.camera_spec, cpu.node.stage3dSpec.camera);
      assert.equal(cameraJob.request.frames, 57);

      const wrongAudio = await post('/api/jobs', { tool: 'add_video_audio', input: { source_asset_id: uploaded[0] } });
      assert.equal(wrongAudio.status, 400);
      assert.equal((await wrongAudio.json()).error_code, 'VIDEO_ASSET_REQUIRED');
      const audio = await post('/api/jobs', { tool: 'add_video_audio',
        input: { source_asset_id: cpu.control_video_asset_id, prompt: 'soft footsteps' } });
      assert.equal(audio.status, 202);
      const audioJob = await aigcSvc.load((await audio.json()).job_id);
      assert.deepEqual([audioJob.type, audioJob.request.asset_id, audioJob.request.duration_sec, audioJob.request.request_snapshot.duration_sec],
        ['add_video_audio', cpu.control_video_asset_id, 5, 5]);
    } finally { index.close(); }
  } finally {
    await router.canvasPipeline.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Stage3D retains explicit grayscale depth video baking', { skip: ffmpegSkip }, async t => {
  const outputDir = await temporary(t, os.tmpdir(), 'stage3d-depth-');
  const result = await bakeStage3DAssets({ spec: { ...spec, controlMode: 'depth', duration: 3.5 }, outputDir, index: { indexFile: file => file } });
  assert.equal(result.spec.controlMode, 'depth');
  assert.match(result.controlVideoAssetId, /_depth_/);
  const { stdout, stderr } = await execute(FFMPEG_BIN, ['-hide_banner', '-i', result.controlVideoAssetId,
    '-frames:v', '1', '-vf', 'scale=108:60', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { encoding: 'buffer' });
  assert.match(stderr.toString(), /Video: h264.*yuv420p/);
  assert.ok(stdout.some(channel => channel > 100));
  for (let i = 0; i < stdout.length; i += 3) {
    assert.equal(stdout[i], stdout[i + 1]);
    assert.equal(stdout[i + 1], stdout[i + 2]);
  }
});

test('Director vision tools inspect S01 and send its preview as a user image', { skip: ffmpegSkip }, async t => {
  const directory = await temporary(t, os.tmpdir(), 'stage3d-vision-');
  const baked = await bakeStage3DAssets({ spec: { ...spec, duration: 3.5 }, outputDir: directory, index: { indexFile: file => file } });
  const doc = { id: 'board', ...document([
    { ...stage, refCode: 'S01', status: 'completed', assetId: 'preview', controlVideoAssetId: 'depth', stage3dSpec: defaultStage3DSpec() },
    { id: 'video', type: 'video', refCode: 'V01', x: 2, y: 0, controlVideoAssetId: 'depth' },
  ], [{ id: 'control-edge', sourceId: 'stage', targetId: 'video', kind: 'reference', role: 'control_video' }]) };
  const mockAsset = { type: 'image', asset_id: 'preview', path: baked.previewAssetId };
  let turns = 0;
  const call = (name, args) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const result = await dispatchDirector({ config: { api_key: 'mock', base_url: 'https://example.test', model: 'deepseek-flash' },
    doc, selected: ['S01'], task: '查看 @S01 的构图', skills: [], memory: defaultMemory('board'), catalog: [], loras: [], presets: [],
    previewOptions: { projectRoot: directory },
    openIndex: () => ({ get: async id => { assert.equal(id, 'preview'); return mockAsset; }, close() {} }),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (turns++ === 0) {
        assert.ok(body.messages[1].content.includes('S01 | STAGE3D'));
        const inspect = body.tools.find(item => item.function.name === 'inspect_nodes');
        assert.ok(inspect);
        return Response.json({ choices: [{ message: { tool_calls: [call('inspect_nodes', { refs: ['S01', 'V01'] }), call('view_nodes', { refs: ['S01'] })] } }] });
      }
      const inspect = JSON.parse(body.messages.find(message => message.tool_call_id === 'inspect_nodes').content);
      assert.equal(inspect[0].stage3d_spec.scene, 'studio');
      assert.equal(inspect[1].control_video_available, true);
      assert.equal(inspect[1].control_ref, 'S01');
      assert.ok(body.messages.at(-1).content.some(part => part.type === 'image_url'));
      return Response.json({ choices: [{ message: { content: '白模构图已查看。' } }] });
    } });
  assert.equal(result.reply, '白模构图已查看。');
});
