import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createStage2Router, mapCreationInput, videoResolutionDims } from './stage2-router.mjs';
import http from 'node:http';
import { CanvasStore } from './canvas-store.mjs';
import { FFMPEG_BIN } from './runtime.mjs';
import { AssetIndex, publicJobs, publicRequestSnapshot } from './assets.mjs';
import { buildKrea2T2IGraph, buildQwen21EditGraph, buildQwen21T2IGraph, buildSeedVR2VideoUpscaleGraph, buildVOSR2UpscaleGraph, buildWan22I2VGraph, getModelPipeline, GPU_JOB_TYPES, AigcService, validate, validateImageReferences } from './aigc.mjs';
import { buildFastVideoUpscaleGraph, buildMMAudioVideoGraph, buildWan22CinemaHybridGraph, buildWan22FunCameraGraph, buildWan22S2VGraph, DEFAULT_MMAUDIO_NEGATIVE_PROMPT,
  DEFAULT_WAN22_ANIME_NEGATIVE_PROMPT, DEFAULT_WAN22_NEGATIVE_PROMPT, resolveWan22NegativePrompt } from './graphs/builders.mjs';
import { KREA_LORA_REGISTRY, KREA_MODEL_REGISTRY, listKreaLoraRegistry, modelSupportsLora, normalizeKreaLoraSelections } from './krea-registry.mjs';
import { createGateway } from './server.mjs';
import { GpuLeaseManager } from './gpu-lease.mjs';
import { MODELS, MODEL_CATALOG, evaluateModelReadiness, qwenTtsModelDir, QWEN_TTS_PYTHON } from './models/registry.mjs';
import { applyComfyEvent, inferGraphTotalSteps } from './generation-observer.mjs';
import { concatVideos, ffmpeg, probeVideo } from './video-chain.mjs';

const ffmpegAvailable = spawnSync(FFMPEG_BIN, ['-version'], { windowsHide: true, timeout: 5000 }).status === 0;
const ffmpegSkip = ffmpegAvailable ? false : 'ffmpeg not found; set FFMPEG_PATH to run';

function withTempLoraEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-lora-fixture-'));
  const root = path.join(dir, 'comfy');
  const lorasDir = path.join(root, 'models', 'loras');
  fs.mkdirSync(path.join(lorasDir, 'krea2'), { recursive: true });
  const writeWeight = (rel, content) => {
    const file = path.join(lorasDir, rel);
    fs.writeFileSync(file, content);
    return { file, bytes: fs.statSync(file).size, sha256: createHash('sha256').update(content).digest('hex').toUpperCase() };
  };
  const krea = writeWeight('krea2/krea_demo.safetensors', 'krea-demo-weight');
  const qwen = writeWeight('qwen_demo.safetensors', 'qwen-demo-weight');
  const config = path.join(dir, 'loras.json');
  fs.writeFileSync(config, JSON.stringify({ version: 1, loras: [
    { id: 'krea_demo', display_name: 'Cinematic Lighting Demo', category: '光影', filename: 'krea_demo.safetensors', comfy_name: 'krea2/krea_demo.safetensors', base_model: 'Krea 2', compatible_models: ['krea2_turbo'], creator: 'local-test', source: 'local', version: '1.0', version_id: 1, bytes: krea.bytes, sha256: krea.sha256, default_strength: 0.7, min_strength: 0.4, max_strength: 1.0, strength_step: 0.05 },
    { id: 'qwen_demo', display_name: 'Ink Wash Demo', category: '风格', filename: 'qwen_demo.safetensors', comfy_name: 'qwen_demo.safetensors', base_model: 'Qwen Image 2.1', compatible_models: ['qwen21_stock_t2i', 'qwen21_stock_edit'], creator: 'local-test', source: 'local', version: '1.0', version_id: 1, bytes: qwen.bytes, sha256: qwen.sha256, default_strength: 0.8, min_strength: 0.4, max_strength: 1.2, strength_step: 0.05 },
  ] }, null, 2));
  const previous = { config: process.env.STAGEDESK_LORA_CONFIG, root: process.env.COMFYUI_ROOT };
  process.env.STAGEDESK_LORA_CONFIG = config;
  process.env.COMFYUI_ROOT = root;
  return {
    config, root, krea, qwen,
    cleanup() {
      if (previous.config === undefined) delete process.env.STAGEDESK_LORA_CONFIG; else process.env.STAGEDESK_LORA_CONFIG = previous.config;
      if (previous.root === undefined) delete process.env.COMFYUI_ROOT; else process.env.COMFYUI_ROOT = previous.root;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('speech and audio mux map REST input and report their local dependencies', () => {
  const design = mapCreationInput('generate_speech', { text: '  你回来了。 ', speaker_name: '林雾', voice_instruct: '清冷女声' });
  assert.deepEqual([design.text, design.language, design.model_id, design.request_snapshot.voice_mode],
    ['你回来了。', 'Chinese', 'qwen3_tts', 'voice_design']);
  const clone = mapCreationInput('generate_speech', { text: '进来吧。', ref_audio_asset_id: 'anchor', ref_text: '' });
  assert.deepEqual([clone.ref_audio_asset_id, clone.ref_text, clone.request_snapshot.voice_mode], ['anchor', '', 'voice_clone']);
  for (const text of ['', '  ', '字'.repeat(1001)]) {
    assert.throws(() => mapCreationInput('generate_speech', { text }), { code: 'INVALID_SPEECH_TEXT' });
  }
  const mux = mapCreationInput('mux_video_audio', { video_asset_id: 'vid', audio_asset_id: 'voice', ambience_video_asset_id: 'ambience' });
  assert.deepEqual([mux.ambience_volume_db, mux.model_id, mux.request_snapshot.video_asset_id, mux.request_snapshot.audio_asset_id,
    mux.request_snapshot.ambience_video_asset_id], [-14, 'video_audio_mux', 'vid', 'voice', 'ambience']);
  assert.throws(() => mapCreationInput('mux_video_audio', { video_asset_id: 'vid' }), { code: 'SPEECH_AUDIO_REQUIRED' });
  const files = new Set([QWEN_TTS_PYTHON, ...['voice_design', 'voice_clone'].map(mode => path.join(qwenTtsModelDir(mode), 'model.safetensors'))]);
  const options = { existsSync: file => files.has(file), ffmpegReady: true };
  assert.equal(evaluateModelReadiness({}, options).routes.generate_speech.available, true);
  files.delete(path.join(qwenTtsModelDir('voice_clone'), 'model.safetensors'));
  const missing = evaluateModelReadiness({}, options);
  assert.equal(missing.routes.generate_speech.available, false);
  assert.match(missing.catalog.find(m => m.model_id === 'qwen3_tts').missing_weights[0], /1.7B-Base\/model.safetensors/);
  assert.equal(missing.routes.mux_video_audio.available, true);
  assert.equal(evaluateModelReadiness({}, { ttsReady: true, ffmpegReady: false }).routes.mux_video_audio.available, false);
});

test('Wan S2V maps 16fps video and builds native first-frame, audio conditioning and MP4 graph', async () => {
  const input = { model_id: 'wan22_s2v', prompt: '少女轻抬头', aspect_ratio: '4:3', style_snapshot: { name: '奶油国漫', prompt: '二维国漫' } };
  assert.throws(() => mapCreationInput('generate_video', input), { code: 'FIRST_FRAME_REQUIRED' });
  const withFrame = { ...input, source_asset_id: 'frame' };
  assert.throws(() => mapCreationInput('generate_video', withFrame), { code: 'SPEECH_AUDIO_REQUIRED' });
  const mapped = mapCreationInput('generate_video', { ...withFrame, audio_asset_id: 'dialogue' });
  assert.deepEqual([mapped.model_id, mapped.asset_id, mapped.audio_asset_id, mapped.resolution, mapped.width, mapped.height, mapped.fps, mapped.steps],
    ['wan22_s2v', 'frame', 'dialogue', '480p', 640, 480, 16, 6]);
  assert.equal(mapped.request_snapshot.audio_asset_id, 'dialogue');
  for (const [resolution, height] of [['360p', 352], ['720p', 720]]) {
    const fast = mapCreationInput('generate_video', { ...withFrame, audio_asset_id: 'dialogue', resolution, quality: 'fast' });
    assert.deepEqual([fast.height, fast.steps, fast.fps], [height, 4, 16]);
  }
  const staged = [];
  const job = { type: 'generate_video', job_id: 's2v', request: mapped };
  const graph = await getModelPipeline(job).buildGraph(job, { stageAsset(id) {
    staged.push(id);
    return id === 'frame' ? { relativePath: 'AgentGateway/frame.png', asset: { type: 'image' } }
      : { relativePath: 'AgentGateway/dialogue.wav', asset: { type: 'audio', duration: 3.42 } };
  } });
  assert.deepEqual(staged, ['frame', 'dialogue']);
  assert.deepEqual(['unet', 'lora', 'audio_load', 'audio_enc_loader', 'audio_enc', 's2v', 'save'].map(id => graph[id].class_type),
    ['UNETLoader', 'LoraLoaderModelOnly', 'LoadAudio', 'AudioEncoderLoader', 'AudioEncoderEncode', 'WanSoundImageToVideo', 'VHS_VideoCombine']);
  assert.deepEqual(graph.s2v.inputs.audio_encoder_output, ['audio_enc', 0]);
  assert.deepEqual(graph.s2v.inputs.ref_image, ['first_frame', 0]);
  assert.deepEqual(graph.unload_before_sample, { class_type: 'WanStageMemoryUnload', inputs: { latent: ['s2v', 2], enabled: true } });
  assert.deepEqual(graph.sample_model.inputs, { model: ['shift', 0], stage_ready: ['unload_before_sample', 0], enabled: false });
  assert.deepEqual(graph.sample.inputs.latent_image, ['unload_before_sample', 0]);
  assert.deepEqual(graph.unload_before_decode, { class_type: 'WanStageMemoryUnload', inputs: { latent: ['sample', 0], enabled: true } });
  assert.deepEqual(graph.decode, { class_type: 'VAEDecodeTiled', inputs: {
    samples: ['unload_before_decode', 0], vae: ['vae', 0], tile_size: 1024, overlap: 64, temporal_size: 256, temporal_overlap: 8
  } });
  assert.deepEqual(graph.save.inputs.images, ['decode', 0]);
  assert.deepEqual(graph.save.inputs.audio, ['audio_load', 0]);
  assert.deepEqual([graph.s2v.inputs.length, graph.sample.inputs.cfg, graph.neg.inputs.text], [53, 1, DEFAULT_WAN22_ANIME_NEGATIVE_PROMPT]);
  const graphOptions = { imageRelativePath: 'image.png', audioRelativePath: 'speech.wav', fast: true };
  assert.equal(buildWan22S2VGraph(graphOptions, 'fallback').s2v.inputs.length, 81);
  assert.equal(buildWan22S2VGraph({ ...graphOptions, audioDuration: 30 }, 'long').s2v.inputs.length, 113);
  const short = buildWan22S2VGraph({ ...graphOptions, audioDuration: 0.3 }, 'short');
  assert.deepEqual([short.s2v.inputs.length, short.sample.inputs.steps], [33, 4]);
  assert.throws(() => buildWan22S2VGraph({}, 'missing'), /FIRST_FRAME_REQUIRED/);
  assert.throws(() => buildWan22S2VGraph({ imageRelativePath: 'i.png' }, 'missing'), /SPEECH_AUDIO_REQUIRED/);
  const w = MODELS.wan22_s2v;
  const loader = (key, value) => ({ input: { required: { [key]: [[value]] } } });
  const info = { UNETLoader: loader('unet_name', w.unet), LoraLoaderModelOnly: loader('lora_name', w.lora_fast),
    CLIPLoader: loader('clip_name', w.clip), VAELoader: loader('vae_name', w.vae), LoadAudio: {}, VHS_VideoCombine: {},
    AudioEncoderLoader: loader('audio_encoder_name', w.audio_encoder), AudioEncoderEncode: {}, WanSoundImageToVideo: {},
    WanStageMemoryUnload: {}, WanSequentialCFGPatch: {} };
  const options = { ttsReady: false, ffmpegReady: true };
  assert.equal(evaluateModelReadiness(info, options).routes.wan22_s2v.available, true);
  info.AudioEncoderLoader = loader('audio_encoder_name', 'other');
  assert.deepEqual(evaluateModelReadiness(info, options).catalog.find(m => m.model_id === 'wan22_s2v').missing_weights,
    ['audio_encoder:' + w.audio_encoder]);
});

test('Comfy unloads at video model-family transitions and still accepts prompts after /free fails', async () => {
  const calls = [];
  let freeStatus = 200;
  const service = new AigcService(os.tmpdir(), { fetcher: async (url, options) => {
    const route = new URL(url).pathname;
    const body = JSON.parse(options.body);
    calls.push({ route, body });
    if (route === '/free') return new Response(null, { status: freeStatus });
    assert.equal(route, '/prompt');
    return Response.json({ prompt_id: 'prompt-' + body.client_id });
  } });
  const jobs = new Map();
  service.load = async id => ({ ...jobs.get(id) });
  service.save = async job => { jobs.set(job.job_id, { ...job }); };
  service.observer.watch = async () => {};
  service.watchJob = async () => {};
  service.stageAsset = async () => ({ asset: { type: 'video', duration: 5 }, relativePath: 'fixture.mp4' });
  assert.equal(service.lastComfyJobType, null);

  for (const [type, request, expectedFree] of [
    ['generate_image', { prompt: 'still frame' }, false],
    ['generate_video', { prompt: 'camera pans', model_id: 'minimax_h3_standard' }, true],
    ['generate_video', { prompt: 'camera pans', model_id: 'minimax_h3_standard' }, false],
    ['add_video_audio', { prompt: 'footsteps', asset_id: 'video' }, true],
    ['add_video_audio', { prompt: 'footsteps', asset_id: 'video' }, false],
    ['generate_video', { prompt: 'camera pans', model_id: 'minimax_h3_standard' }, true],
    ['generate_image', { prompt: 'another still frame' }, false],
    ['generate_video', { prompt: 'camera pans', model_id: 'minimax_h3_standard' }, true]
  ]) {
    const job_id = 'transition-' + jobs.size;
    const job = { job_id, type, request, status: 'submitting' };
    jobs.set(job_id, { ...job });
    calls.length = 0;
    if (jobs.size >= 5) freeStatus = 404;
    await service.dispatchJobToComfy(job);
    assert.deepEqual(calls.map(call => call.route), expectedFree ? ['/free', '/prompt'] : ['/prompt']);
    if (expectedFree) assert.deepEqual(calls[0].body, { unload_models: true, free_memory: true });
    assert.equal(jobs.get(job_id).prompt_id, 'prompt-aigc-' + job_id);
    assert.equal(jobs.get(job_id).status, 'queued');
    assert.equal(service.lastComfyJobType, type);
  }
});

test('REST queues mock speech in order and produces a CPU-muxed MP4 with audio and full video duration', { skip: ffmpegSkip }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-speech-cpu-'));
  const fixtures = path.join(temp, 'fixtures');
  fs.mkdirSync(fixtures, { recursive: true });
  const filesToRemove = new Set();
  const jobs = path.join(temp, 'jobs');
  const dbFile = path.join(temp, 'assets.sqlite');
  const wave = path.join(fixtures, 'speech.wav'), silent = path.join(fixtures, 'silent.mp4'), ambient = path.join(fixtures, 'ambient.mp4');
  const shortWave = path.join(fixtures, 'short.wav'), mp3 = path.join(fixtures, 'speech.mp3');
  const sessionEvents = [], comfyCalls = [], speechCalls = [];
  let releaseSpeech;
  const holdFirstSpeech = new Promise(resolve => { releaseSpeech = resolve; });
  const service = new AigcService(jobs, { dbFile, live: true, outputsDir: fixtures, inputsDir: fixtures, onEvent: event => sessionEvents.push(event),
    fetcher: async (url, options) => {
      const route = new URL(url).pathname;
      comfyCalls.push(route);
      if (route === '/queue') return Response.json({ queue_pending: [], queue_running: [] });
      assert.equal(route, '/free');
      assert.deepEqual(JSON.parse(options.body), { unload_models: true, free_memory: true });
      return new Response(null, { status: speechCalls.length ? 200 : 503 });
    },
    speechRunner: async (request, { signal }) => {
      speechCalls.push(request);
      if (speechCalls.length === 1) await holdFirstSpeech;
      if (request.text === '请中止。') {
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
      }
      fs.copyFileSync(wave, request.output_path);
      return { ok: true, sample_rate: 24000, duration_sec: 1, output_path: request.output_path };
    } });
  // The test clocks the production scheduler explicitly and never uses a real provider.
  service.wakeScheduler = () => {};
  service.lastComfyJobType = 'generate_video';
  const router = createStage2Router({ store: {}, events: { publish() {} }, aigcSvc: service, dbFile, assetRoots: [fixtures], inputsDir: fixtures,
    canvasStore: new CanvasStore(path.join(temp, 'canvases')) });
  const server = http.createServer((req, res) => {
    router(req, res, new URL(req.url, 'http://localhost')).catch(error => {
      res.writeHead(error.status || 500);
      res.end(JSON.stringify({ code: error.code, message: error.message }));
    });
  });
  t.after(async () => {
    releaseSpeech();
    service.stopScheduler();
    while (service.localMediaJobs.size) await new Promise(resolve => setTimeout(resolve, 10));
    router.canvasPipeline.close();
    await new Promise(resolve => server.close(resolve));
    for (const file of filesToRemove) fs.rmSync(file, { force: true });
    if (path.dirname(temp) !== os.tmpdir() || !path.basename(temp).startsWith('stagedesk-speech-cpu-')) throw new Error('unsafe fixture cleanup');
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await Promise.all([
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=16:d=1', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', silent]),
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=24000:duration=1', '-c:a', 'pcm_s16le', wave])
  ]);
  await Promise.all([
    ffmpeg(['-i', silent, '-f', 'lavfi', '-i', 'sine=frequency=220:duration=1', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-shortest', ambient]),
    ffmpeg(['-i', wave, '-t', '0.25', shortWave]),
    ffmpeg(['-i', wave, mp3])
  ]);
  const index = new AssetIndex(dbFile, [fixtures]);
  const videoMeta = { width: 64, height: 64, duration: 1, source_scope: 'system_test' };
  let silentId, ambientId, shortId, mp3Id;
  try {
    silentId = await index.indexFile(silent, videoMeta);
    ambientId = await index.indexFile(ambient, videoMeta);
    shortId = await index.indexFile(shortWave);
    mp3Id = await index.indexFile(mp3);
    assert.equal((await index.get(shortId)).duration, 0.25);
    const compressed = await index.get(mp3Id);
    assert.equal(compressed.type, 'audio');
    assert.ok(compressed.duration >= 1 && compressed.duration < 1.2);
  } finally { index.close(); }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const postJob = async (tool, input) => {
    const response = await fetch(base + '/api/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, input, scope: 'system_test' }) });
    const accepted = await response.json();
    assert.equal(response.status, 202, JSON.stringify(accepted));
    if (tool !== 'generate_video') filesToRemove.add(path.join(fixtures, 'AgentGateway',
      accepted.job_id + (tool === 'generate_speech' ? '.wav' : '.mp4')));
    return accepted.job_id;
  };
  const waitFor = async (id, state) => {
    for (let i = 0; i < 250; i++) {
      const job = await service.load(id);
      if (job.status === state) return job;
      if (['completed', 'failed', 'cancelled', 'persistence_error'].includes(job.status)) {
        assert.fail(`Expected ${state}, got ${job.status}: ${job.error}`);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('fixture scheduler timeout');
  };
  const readOutput = async id => {
    await waitFor(id, 'completed');
    const { outputs } = await service.output(id);
    assert.equal(outputs.length, 1);
    return outputs[0];
  };
  const first = await postJob('generate_speech', { text: '你回来了。', speaker_name: '林雾', voice_instruct: '清冷' });
  await service.triggerQueueScheduler();
  await waitFor(first, 'running');
  const second = await postJob('mux_video_audio', { video_asset_id: silentId, audio_asset_id: shortId });
  await service.triggerQueueScheduler();
  assert.equal((await service.load(second)).status, 'queued');
  releaseSpeech();
  const anchor = await readOutput(first);
  assert.equal(service.lastComfyJobType, 'generate_video');
  assert.deepEqual([anchor.type, anchor.duration], ['audio', 1]);
  assert.deepEqual([speechCalls[0].mode, speechCalls[0].model_dir, speechCalls[0].language, speechCalls[0].instruct],
    ['voice_design', qwenTtsModelDir('voice_design'), 'Chinese', '清冷']);
  const served = await fetch(base + `/api/assets/${anchor.asset_id}/file`);
  assert.equal(served.headers.get('content-type'), 'audio/wav');
  assert.equal(Buffer.from(await served.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');
  const compressed = await fetch(base + `/api/assets/${mp3Id}/file`, { method: 'HEAD' });
  assert.equal(compressed.headers.get('content-type'), 'audio/mpeg');
  const staged = await service.stageAsset(anchor.asset_id);
  filesToRemove.add(staged.targetFile);
  assert.equal(staged.relativePath, `AgentGateway/${anchor.asset_id}.wav`);
  assert.deepEqual(fs.readFileSync(staged.targetFile), fs.readFileSync(wave));

  const muxStart = performance.now();
  await service.triggerQueueScheduler();
  const dry = await readOutput(second);
  t.diagnostic('CPU mux and Gateway persistence (64×64, 1s): ' + Math.round(performance.now() - muxStart) + ' ms');
  const render = await probeVideo(dry.path);
  assert.deepEqual([render.audio, render.width, render.height, render.duration], [true, 64, 64, 1]);
  let resident = true, stops = 0;
  const lease = new GpuLeaseManager({
    detectLlmRunning: () => resident,
    stopLlm: () => { resident = false; stops++; },
    freeComfy: signal => service.api('/free', { unload_models: true, free_memory: true }, signal)
  });
  service.gpuLease = lease;
  t.after(() => lease.stop());
  const clone = await postJob('generate_speech', { text: '进来吧。', ref_audio_asset_id: anchor.asset_id });
  await service.triggerQueueScheduler();
  const clonedAudio = await readOutput(clone);
  assert.deepEqual([stops, lease.status().owner], [1, 'idle']);
  assert.equal(service.lastComfyJobType, null);
  assert.deepEqual([speechCalls[1].mode, speechCalls[1].model_dir, speechCalls[1].ref_audio_path, speechCalls[1].ref_text],
    ['voice_clone', qwenTtsModelDir('voice_clone'), anchor.path, '你回来了。']);
  assert.equal(publicRequestSnapshot((await service.load(clone)).request).ref_text, '你回来了。');
  const mixed = await postJob('mux_video_audio', { video_asset_id: ambientId, audio_asset_id: anchor.asset_id });
  await service.triggerQueueScheduler();
  const result = await readOutput(mixed);
  assert.equal((await probeVideo(result.path)).audio, true);
  const tone = async (file, tag, hz) => {
    const pcm = path.join(fixtures, tag + '.pcm');
    await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', pcm]);
    const data = fs.readFileSync(pcm);
    // Use a 0.5 s window to avoid AAC priming and endpoint transients.
    let re = 0, im = 0;
    for (let i = 2400; i < 14400; i++) {
      const phase = 2 * Math.PI * i * hz / 24000;
      const sample = data.readInt16LE(i * 2);
      re += sample * Math.cos(phase);
      im += sample * Math.sin(phase);
    }
    return Math.hypot(re, im);
  };
  const [originalGain, reducedGain, dialogueGain] = await Promise.all([
    tone(ambient, 'amb-original', 220), tone(result.path, 'amb-mixed', 220), tone(result.path, 'speech-mixed', 880)
  ]);
  assert.ok(Math.abs(20 * Math.log10(reducedGain / originalGain) + 14) < 1);
  assert.ok(dialogueGain > reducedGain * 3);
  const check = new AssetIndex(dbFile, [fixtures]);
  try {
    const lineage = assetId => check.db.prepare('SELECT parent_asset_id FROM asset_lineage WHERE asset_id=?').get(assetId).parent_asset_id;
    assert.deepEqual([lineage(clonedAudio.asset_id), lineage(result.asset_id)], [anchor.asset_id, ambientId]);
    const meta = await check.get(result.asset_id);
    assert.deepEqual([meta.width, meta.height, meta.duration], [64, 64, 1]);
    assert.equal((await check.get(clonedAudio.asset_id)).prompt, '进来吧。');
  } finally { check.close(); }
  const cancelledId = await postJob('generate_speech', { text: '请中止。' });
  await service.triggerQueueScheduler();
  await waitFor(cancelledId, 'running');
  assert.equal((await service.cancel(cancelledId)).cancel_method, 'local_worker_abort');
  await waitFor(cancelledId, 'cancelled');
  assert.equal(lease.status().owner, 'idle');
  assert.equal(sessionEvents.filter(event => event.type === 'asset.created').length, 4);
  assert.equal(sessionEvents.filter(event => event.type === 'job.completed').length, 4);
  assert.equal(sessionEvents.filter(event => event.type === 'job.cancelled').length, 1);
  assert.ok(comfyCalls.every(route => ['/queue', '/free'].includes(route)));
});
test('HTTP single-asset retirement ignores historical references, blocks active GPU use and publishes deletion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-root-delete-'));
  const root = path.join(dir, 'outputs'); fs.mkdirSync(root);
  const posterRoot = path.join(dir, 'posters'); fs.mkdirSync(posterRoot);
  const file = path.join(root, 'work.png'); fs.writeFileSync(file, 'fixture');
  const poster = path.join(posterRoot, 'work.jpg'); fs.writeFileSync(poster, 'cached');
  const dbFile = path.join(dir, 'state.sqlite'), index = new AssetIndex(dbFile, [root]);
  index.db.prepare('INSERT INTO assets(asset_id,path,path_key,name,type,source_scope) VALUES(?,?,?,?,?,?)').run('work', file, file.toLowerCase(), 'work.png', 'image', 'work');
  index.recordJob({ job_id: 'consumer', tool: 'generate_video', input_asset_ids: ['work'] });
  const canvases = new CanvasStore(path.join(dir, 'canvases'));
  const doc = { title: 'root delete', viewport: { x: 0, y: 0, zoom: 1 }, nodes: [
    { id: 'output', type: 'image', x: 0, y: 0, assetId: 'work' },
    { id: 'derived', type: 'video', x: 500, y: 0, sourceAssetId: 'work' }
  ], edges: [{ id: 'wire', sourceId: 'output', targetId: 'derived', kind: 'derive' }] };
  await canvases.save('one', doc); await canvases.save('two', doc);
  const events = [];
  const router = createStage2Router({ store: {}, dbFile, canvasStore: canvases, events: { publish: (...args) => events.push(args) }, projectAssetOptions: { managedRoots: [root], backupRoot: path.join(dir, 'backups'), posterRoot } });
  const server = http.createServer((req, res) => { router(req, res, new URL(req.url, 'http://localhost')).catch(e => { res.writeHead(e.status || 500); res.end(JSON.stringify({ code: e.code })); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const state of ['queued', 'running']) {
      index.updateJob('consumer', { state });
      const response = await fetch(base + '/api/assets/work?canvasId=one&nodeId=output', { method: 'DELETE' });
      assert.equal(response.status, 409); assert.equal((await response.json()).code, 'GENERATION_BUSY');
      assert.equal((await canvases.load('one')).nodes.length, 2);
      assert.ok(fs.existsSync(file)); assert.equal(events.length, 0);
    }
    index.updateJob('consumer', { state: 'completed' });
    index.recordLineage({ asset_id: 'derived-video', parent_asset_id: 'work', operation: 'video', model: 'fixture' });
    const response = await fetch(base + '/api/assets/work/library', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'retire', confirm: true }) });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).pruned_canvas_ids.sort(), ['one', 'two']);
    assert.equal(fs.existsSync(file), false); assert.equal(fs.existsSync(poster), false);
    assert.equal(index.db.prepare("SELECT missing FROM assets WHERE asset_id='work'").get().missing, 1);
    assert.deepEqual((await (await fetch(base + '/api/assets')).json()).assets, []);
    for (const id of ['one', 'two']) {
      const saved = await canvases.load(id);
      assert.deepEqual(saved.nodes.map(n => n.id), ['derived']);
      assert.equal(saved.nodes[0].sourceAssetId, undefined); assert.deepEqual(saved.edges, []);
    }
    assert.equal(events.length, 1); assert.equal(events[0][0], 'asset.deleted'); assert.equal(events[0][1].asset_id, 'work');
  } finally {
    await new Promise(resolve => server.close(resolve)); index.close();
    if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith('stagedesk-root-delete-')) throw new Error('unsafe fixture cleanup');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP uploaded asset stays file-addressable, is opt-in in lists, and preserves original bytes/type and emits safe ASCII plus UTF-8 filenames for GET and HEAD', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-attachment-'));
  const dbFile = path.join(dir, 'state.sqlite'), file = path.join(dir, 'original.png');
  fs.writeFileSync(file, 'fixture-original');
  const index = new AssetIndex(dbFile, [dir]);
  const stat = fs.statSync(file);
  index.db.prepare('INSERT INTO assets(asset_id,path,path_key,name,type,source_scope,bytes,mtime) VALUES(?,?,?,?,?,?,?,?)').run('attachment', file, file.toLowerCase(), 'original.png', 'image', 'work', stat.size, stat.mtimeMs);
  await index.indexFile(file, { workflow: 'mobile-upload', workflow_source: 'mobile_upload', source_scope: 'work' }, 'mobile_upload');
  assert.equal((await index.get('attachment')).source, 'upload');
  await index.indexFile(file); // Rescanning must retain upload provenance.
  assert.equal(index.db.prepare("SELECT source FROM assets WHERE asset_id='attachment'").get().source, 'upload');
  index.close();
  const router = createStage2Router({ store: {}, dbFile, inputsDir: dir, assetRoots: [dir], canvasStore: new CanvasStore(path.join(dir, 'canvases')) });
  const server = http.createServer((req, res) => { router(req, res, new URL(req.url, 'http://localhost')).catch(e => { res.writeHead(e.status || 500); res.end(String(e.stack)); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    assert.deepEqual((await (await fetch(endpoint + '/api/assets')).json()).assets, []);
    assert.equal((await (await fetch(endpoint + '/api/assets?include_uploads=1')).json()).assets[0].asset_id, 'attachment');
    const base = endpoint + '/api/assets/attachment/file';
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(base + '?download=1&filename=' + encodeURIComponent('../原图"\r\n.png'), { method });
      assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
      assert.equal(response.headers.get('content-type'), 'image/png');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const disposition = response.headers.get('content-disposition');
      assert.match(disposition, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
      assert.ok(disposition.endsWith(encodeURIComponent('原图___.png')));
      assert.ok(!/[\r\n]/.test(disposition));
      assert.equal(await response.text(), method === 'HEAD' ? '' : 'fixture-original');
    }
    const preview = await fetch(base);
    assert.equal(preview.headers.get('content-disposition'), null);
    await preview.arrayBuffer();
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith('stagedesk-attachment-')) throw new Error('unsafe fixture cleanup');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
test('canvas image, edit, video and batch-child origin survives persisted public snapshot without changing chat snapshots', () => {
  for (const tool of ['generate_image', 'edit_image', 'generate_video']) {
    const input = { prompt: 'canvas', source_surface: 'canvas', canvas_id: 'board_1', canvas_title: '分镜', source_asset_id: 'reference', model_id: tool === 'generate_video' ? 'minimax_h3_standard' : tool === 'edit_image' ? 'qwen21_stock_edit' : 'krea2_turbo' };
    const mapped = mapCreationInput(tool, input);
    const snapshot = publicRequestSnapshot(JSON.parse(JSON.stringify(mapped)));
    assert.equal(snapshot.source_surface, 'canvas');
    assert.equal(snapshot.canvas_id, 'board_1');
    assert.equal(snapshot.canvas_title, '分镜');
    const { source_surface, canvas_id, canvas_title, ...chatInput } = input;
    assert.equal('source_surface' in publicRequestSnapshot(mapCreationInput(tool, chatInput)), false);
  }
});

test('HTTP Job list/detail expose the same snapshot from persisted request_payload', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-request-snapshot-'));
  const index = new AssetIndex(path.join(dir, 'state.sqlite'));
  index.close();
  const gateway = createGateway({ port: 0, dbFile: path.join(dir, 'state.sqlite'), runDir: path.join(dir, 'runs'), live: false, qwenMode: 'offline',
    stage2Options: { canvasStore: new CanvasStore(path.join(dir, 'canvases')) } });
  try {
    await gateway.listen();
    const base = `http://127.0.0.1:${gateway.server.address().port}`;
    const session = await (await fetch(base + '/api/session?scope=work')).json();
    const jobId = randomUUID();
    const request = mapCreationInput('generate_image', { prompt: '旧风格\n原文', user_prompt: '原文', model_id: 'qwen21_stock_t2i', aspect_ratio: '16:9', quality: 'hd', count: 4, reference_asset_ids: ['ref-id'], style_snapshot: { id: 'style-a', name: '旧风格', prompt: '旧风格', scope: 'image', apply_mode: 'append' } });
    await gateway.aigcSvc.save({ job_id: jobId, type: 'generate_image', status: 'completed', request, workspace_id: session.workspace.workspace_id, source_scope: 'work', output_asset_ids: ['out-id'] });
    gateway.store.addActiveJob(session.workspace.workspace_id, jobId);
    const listed = await (await fetch(base + `/api/jobs?workspace_id=${session.workspace.workspace_id}`)).json();
    const detail = await (await fetch(base + `/api/jobs/${jobId}`)).json();
    const fromList = listed.jobs.find(job => job.job_id === jobId);
    assert.equal(fromList.request_snapshot.user_prompt, '原文');
    assert.deepEqual(detail.job.request_snapshot, fromList.request_snapshot);
    assert.equal('request_payload' in fromList, false);
    assert.equal('request' in detail.job, false);
  } finally {
    await gateway.shutdown().catch(() => {});
    // Windows can retain a SQLite handle for a short interval after close.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); break; }
      catch (error) {
        if (attempt === 9) break;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
  }
});

test('Krea product name is recovered from the persisted model snapshot when the job cache is absent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-krea-name-'));
  const dbFile = path.join(dir, 'state.sqlite');
  const index = new AssetIndex(dbFile);
  index.close();
  const gateway = createGateway({ port: 0, dbFile, runDir: path.join(dir, 'runs'), live: false, qwenMode: 'offline',
    stage2Options: { canvasStore: new CanvasStore(path.join(dir, 'canvases')) } });
  const jobId = randomUUID();
  try {
    await gateway.listen();
    const session = await (await fetch(`http://127.0.0.1:${gateway.server.address().port}/api/session?scope=work`)).json();
    await gateway.aigcSvc.save({
      job_id: jobId,
      type: 'generate_image',
      status: 'completed',
      request: { model_id: 'krea2_turbo', request_snapshot: { version: 2, mode: 'image', model_id: 'krea2_turbo', aspect_ratio: '3:4' } },
      workspace_id: session.workspace.workspace_id,
      source_scope: 'work',
      output_asset_ids: []
    });
    fs.unlinkSync(path.join(gateway.aigcSvc.dir, `${jobId}.json`));
    gateway.store.addActiveJob(session.workspace.workspace_id, jobId);

    const base = `http://127.0.0.1:${gateway.server.address().port}`;
    const list = await (await fetch(`${base}/api/jobs?workspace_id=${session.workspace.workspace_id}`)).json();
    const detail = await (await fetch(`${base}/api/jobs/${jobId}`)).json();
    assert.equal(list.jobs.find(job => job.job_id === jobId).model_name, 'Krea 2 Turbo');
    assert.equal(detail.job.model_name, 'Krea 2 Turbo');
  } finally {
    await gateway.shutdown().catch(() => {});
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 }); break; }
      catch (error) { if (attempt === 9) break; await new Promise(resolve => setTimeout(resolve, 150)); }
    }
  }
});

test('manual image request retains reference IDs and immutable user/style snapshot', () => {
  const mapped = mapCreationInput('generate_image', {
    prompt: '旧画风\n一只猫', user_prompt: '一只猫', quality: 'hd', aspect_ratio: '16:9', count: 4,
    model_id: 'qwen21_stock_t2i', reference_asset_ids: ['asset-a', 'asset-b'],
    style_snapshot: { id: 'old-style', name: '旧画风', prompt: '旧画风', scope: 'image', apply_mode: 'append', active: true, secret: 'discard' }
  });
  assert.deepEqual(mapped.reference_asset_ids, ['asset-a', 'asset-b']);
  assert.equal(mapped.request_snapshot.user_prompt, '一只猫');
  assert.equal(mapped.request_snapshot.aspect_ratio, '16:9');
  assert.equal(mapped.request_snapshot.quality, 'hd');
  assert.equal(mapped.request_snapshot.count, 4);
  assert.deepEqual(mapped.request_snapshot.reference_asset_ids, ['asset-a', 'asset-b']);
  assert.equal(mapped.request_snapshot.style_snapshot.id, 'old-style');
  assert.equal('secret' in mapped.request_snapshot.style_snapshot, false);
  const [listed] = publicJobs([{ job_id: 'j', tool: 'generate_image', request_payload: mapped }]);
  assert.deepEqual(listed.request_snapshot, publicRequestSnapshot(mapped));
  assert.equal('request_payload' in listed, false);
});

test('legacy job has no invented versioned request snapshot', () => {
  assert.equal(publicRequestSnapshot({ prompt: 'old', width: 1024 }), null);
});

test('edit snapshot retains original source, preset contents and mask without leaking arbitrary fields', () => {
  const mask = { version: 1, source_asset_id: 'source-a', width: 500, height: 500, brush_size: 32, strokes: [], updated_at: '2026-09-01', path: 'D:/secret.png' };
  const mapped = mapCreationInput('edit_image', { prompt: 'change coat', source_asset_id: 'source-a', model_id: 'qwen21_stock_edit', aspect_ratio: '3:4', quality: 'hd', edit_mode: 'local', mask,
    preset_snapshot: { id: 'old-preset', name: 'coat', prompt: 'change coat', scope: 'edit', apply_mode: 'replace' } });
  const publicSnapshot = publicRequestSnapshot(mapped);
  assert.equal(publicSnapshot.source_asset_id, 'source-a');
  assert.equal(publicSnapshot.model_id, 'qwen21_stock_edit');
  assert.equal(publicSnapshot.preset_snapshot.id, 'old-preset');
  assert.equal(publicSnapshot.mask.path, undefined);
});

test('video snapshot records existing workflow fields and source asset without exposing raw request', () => {
  const mapped = mapCreationInput('generate_video', { prompt: 'move', source_asset_id: 'first-frame', model_id: 'minimax_h3_standard', aspect_ratio: '9:16', quality: 'fast' });
  const snapshot = publicRequestSnapshot(mapped);
  assert.equal(snapshot.source_asset_id, 'first-frame');
  assert.equal(snapshot.aspect_ratio, '9:16');
  assert.equal(snapshot.frames, 124);
  assert.equal(snapshot.fps, 24);
  assert.equal(snapshot.width, 352);
  assert.equal(snapshot.height, 608);
  assert.equal(snapshot.resolution, '360p');
  assert.equal(snapshot.duration_sec, 5);

  // Test 480p HD and 7s duration
  const mappedHd = mapCreationInput('generate_video', { prompt: 'move', source_asset_id: 'first-frame', aspect_ratio: '16:9', resolution: '480p', duration_sec: 7 });
  const snapshotHd = publicRequestSnapshot(mappedHd);
  assert.equal(snapshotHd.aspect_ratio, '16:9');
  assert.equal(snapshotHd.width, 864);
  assert.equal(snapshotHd.height, 480);
  assert.equal(snapshotHd.frames, 113);
  assert.equal(snapshotHd.resolution, '480p');
  assert.equal(snapshotHd.duration_sec, 7);
});

test('Qwen reference graph connects every staged image to text encoder and VAE', () => {
  const graph = buildQwen21T2IGraph({ prompt: 'cat', referenceImagePaths: ['AgentGateway/a.png', 'AgentGateway/b.png'] }, 'job');
  assert.deepEqual(graph.text.inputs['images.image_1'], ['reference_1', 0]);
  assert.deepEqual(graph.text.inputs['images.image_2'], ['reference_2', 0]);
  assert.deepEqual(graph.text.inputs.vae, ['vae', 0]);
  assert.equal(graph.reference_1.inputs.image, 'AgentGateway/a.png');
  assert.equal(graph.reference_2.inputs.image, 'AgentGateway/b.png');
});

test('reference asset validation rejects missing, video, unsupported model and excess count', async () => {
  const assets = new Map([['image-id', { type: 'image' }], ['video-id', { type: 'video' }]]);
  const lookup = async id => assets.get(id) || null;
  await validateImageReferences(['image-id'], true, lookup);
  await assert.rejects(validateImageReferences(['missing'], true, lookup), /ASSET_NOT_FOUND/);
  await assert.rejects(validateImageReferences(['video-id'], true, lookup), /REFERENCE_ASSET_NOT_IMAGE/);
  await assert.rejects(validateImageReferences(['image-id'], false, lookup), /REFERENCE_MODEL_UNSUPPORTED/);
  await assert.rejects(validateImageReferences(Array(7).fill('image-id'), true, lookup), /INVALID_REFERENCE_ASSETS/);
});

test('fresh image and edit default to stock Qwen models; Krea Turbo remains mapped for historical jobs', () => {
  const fresh = mapCreationInput('generate_image', { prompt: 'portrait' });
  assert.equal(fresh.model_id, 'qwen21_stock_t2i');
  assert.equal(fresh.use_qwen21, true);
  assert.equal(fresh.request_snapshot.model_id, 'qwen21_stock_t2i');
  assert.equal(fresh.aspect_ratio, '3:4');
  assert.deepEqual([fresh.width, fresh.height], [960, 1280]);
  assert.deepEqual([fresh.request_snapshot.width, fresh.request_snapshot.height], [960, 1280]);
  assert.equal(fresh.request_snapshot.steps, 16);
  assert.equal(fresh.request_snapshot.quality, 'standard');
  assert.deepEqual(fresh.request_snapshot.loras, []);
  assert.doesNotThrow(() => validate('generate_image', fresh));
  const krea = mapCreationInput('generate_image', { prompt: 'portrait', model_id: 'krea2_turbo' });
  assert.equal(krea.model_id, 'krea2_turbo');
  assert.equal(krea.use_qwen21, false);
  assert.equal(krea.request_snapshot.model_id, 'krea2_turbo');
  assert.equal(krea.request_snapshot.steps, 8);
  assert.equal(krea.request_snapshot.quality, null);
  assert.equal(KREA_MODEL_REGISTRY.krea2_turbo.encoder, 'qwen3vl_4b_fp8_scaled.safetensors');
});
test('Regenerate preserves a historical Krea Turbo request and LoRA snapshot while creating a new seed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-krea-turbo-regenerate-'));
  const dbFile = path.join(dir, 'state.sqlite');
  const index = new AssetIndex(dbFile, [dir]);
  index.close();
  const loraEnv = withTempLoraEnv();
  const gateway = createGateway({ port: 0, dbFile, runDir: path.join(dir, 'runs'), live: false, qwenMode: 'offline',
    stage2Options: { canvasStore: new CanvasStore(path.join(dir, 'canvases')) } });
  const jobId = randomUUID();
  const regeneratedJobId = randomUUID();
  let submitted = null;
  try {
    await gateway.listen();
    const session = await (await fetch(`http://127.0.0.1:${gateway.server.address().port}/api/session?scope=work`)).json();
    const original = mapCreationInput('generate_image', {
      prompt: 'adult person, fully clothed', user_prompt: 'adult person, fully clothed', model_id: 'krea2_turbo', aspect_ratio: '3:4', count: 1,
      loras: [{ id: 'krea_demo', strength: 0.7 }],
    });
    original.seed = 246813579;
    original.request_snapshot.seed = 246813579;
    await gateway.aigcSvc.save({ job_id: jobId, type: 'generate_image', status: 'completed', request: original, workspace_id: session.workspace.workspace_id, source_scope: 'work', output_asset_ids: ['original-asset'] });
    gateway.store.addActiveJob(session.workspace.workspace_id, jobId);
    gateway.aigcSvc.generate = async (args, ctx) => { submitted = { args, ctx }; return { job_id: regeneratedJobId }; };

    const response = await fetch(`http://127.0.0.1:${gateway.server.address().port}/api/jobs/${jobId}/regenerate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspace_id: session.workspace.workspace_id }),
    });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).job_id, regeneratedJobId);
    assert.equal(submitted.args.model_id, 'krea2_turbo');
    assert.equal(submitted.args.request_snapshot.model_id, 'krea2_turbo');
    assert.deepEqual(submitted.args.request_snapshot.loras, original.request_snapshot.loras);
    assert.deepEqual(submitted.args.loras, original.loras);
    assert.notEqual(submitted.args.seed, original.seed);
    assert.equal(submitted.args.request_snapshot.seed, submitted.args.seed);
  } finally {
    await gateway.shutdown().catch(() => {});
    loraEnv.cleanup();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); break; }
      catch (error) { if (attempt === 9) break; await new Promise(resolve => setTimeout(resolve, 150)); }
    }
  }
});
test('Custom Krea LoRA selections snapshot their exact fingerprint and use native model-only loader', async () => {
  const loraEnv = withTempLoraEnv();
  try {
    const entries = await listKreaLoraRegistry();
    assert.equal(KREA_LORA_REGISTRY.length, 0);
    assert.deepEqual(entries.map(entry => entry.id).sort(), ['krea_demo', 'qwen_demo']);
    const better = entries.find(item => item.id === 'krea_demo');
    assert.equal(better.available, true);
    const selection = { id: better.id, strength: better.default_strength };
    const mapped = mapCreationInput('generate_image', { prompt: 'adult portrait, fully clothed', model_id: 'krea2_turbo', loras: [selection] });
    const snapshot = publicRequestSnapshot(mapped);
    assert.equal(snapshot.version, 2);
    assert.deepEqual(snapshot.loras, [{
      id: better.id, display_name: better.display_name, filename: better.filename,
      strength: better.default_strength, sha256: better.sha256, version: better.version, version_id: better.version_id,
    }]);
    assert.throws(() => normalizeKreaLoraSelections([{ id: better.id, strength: better.max_strength + 0.1 }], 'krea2_turbo'), /LORA_STRENGTH_OUT_OF_RANGE/);
    assert.throws(() => normalizeKreaLoraSelections([selection], 'qwen21_stock_edit'), /LORA_MODEL_UNSUPPORTED/);
    const graph = buildKrea2T2IGraph({ model_id: 'krea2_turbo', prompt: 'adult portrait, fully clothed', width: 768, height: 1024, loras: [
      { ...normalizeKreaLoraSelections([selection], 'krea2_turbo')[0] },
    ] }, 'krea-test');
    assert.equal(graph.krea_lora_1.class_type, 'LoraLoaderModelOnly');
    assert.equal(graph.krea_lora_1.inputs.lora_name, 'krea2/krea_demo.safetensors');
    assert.equal(graph.krea_lora_1.inputs.strength_model, better.default_strength);
    assert.deepEqual(graph.sample.inputs.model, ['krea_lora_1', 0]);
    assert.deepEqual([graph.latent.inputs.width, graph.latent.inputs.height], [768, 1024]);
    assert.equal(graph.unet.inputs.unet_name, KREA_MODEL_REGISTRY.krea2_turbo.unet);
    assert.equal(graph.clip.inputs.clip_name, KREA_MODEL_REGISTRY.krea2_turbo.encoder);
    const offGraph = buildKrea2T2IGraph({ model_id: 'krea2_turbo', prompt: 'portrait', loras: [] }, 'krea-off');
    assert.equal(Object.keys(offGraph).some(key => key.startsWith('krea_lora_')), false);
    assert.deepEqual(offGraph.sample.inputs.model, ['unet', 0]);
    assert.deepEqual(Object.keys(KREA_MODEL_REGISTRY).sort(), ['krea2_turbo']);
  } finally { loraEnv.cleanup(); }
});
test('fresh edit defaults to stock Qwen Image 2.1 at 3:4 and the edit graph applies those dimensions', () => {
  const mapped = mapCreationInput('edit_image', { prompt: 'change coat', source_asset_id: 'source-a' });
  assert.equal(mapped.model_id, 'qwen21_stock_edit');
  assert.equal(mapped.aspect_ratio, '3:4');
  assert.deepEqual([mapped.width, mapped.height], [960, 1280]);
  assert.doesNotThrow(() => validate('edit_image', mapped));
  const graph = buildQwen21EditGraph({ imageRelativePath: 'AgentGateway/source.png', prompt: 'change coat', width: mapped.width, height: mapped.height }, 'edit');
  assert.deepEqual(graph.image_ratio.inputs, { image: ['image', 0], upscale_method: 'lanczos', width: 960, height: 1280, crop: 'center' });
  assert.deepEqual(graph.text.inputs['images.image_1'], ['image_ratio', 0]);
  assert.equal(graph.text.inputs.resolution, 0);
});
test('Custom LoRA registry presents metadata, availability, fingerprints and model compatibility', async () => {
  const loraEnv = withTempLoraEnv();
  try {
    assert.deepEqual(Object.keys(KREA_MODEL_REGISTRY).sort(), ['krea2_turbo']);
    assert.equal(KREA_MODEL_REGISTRY.krea2_turbo.encoder, 'qwen3vl_4b_fp8_scaled.safetensors');
    const entries = await listKreaLoraRegistry();
    assert.deepEqual(entries.map(entry => entry.id).sort(), ['krea_demo', 'qwen_demo']);
    const krea = entries.find(entry => entry.id === 'krea_demo');
    assert.equal(krea.display_name, 'Cinematic Lighting Demo');
    assert.equal(krea.default_strength, 0.7);
    assert.deepEqual(krea.compatible_models, ['krea2_turbo']);
    assert.equal(krea.compatibility_status.krea2_turbo, 'LOAD PASS / EFFECT NOT VERIFIED');
    assert.equal('comfy_name' in krea, false);
    const qwen = entries.find(entry => entry.id === 'qwen_demo');
    assert.deepEqual(qwen.compatible_models, ['qwen21_stock_t2i', 'qwen21_stock_edit']);
    assert.equal(qwen.compatibility_status.qwen21_stock_t2i, 'LOAD PASS / EFFECT NOT VERIFIED');
    for (const entry of entries) {
      assert.ok(entry.display_name && entry.creator && entry.source && entry.filename);
      assert.equal(entry.sha256.length, 64);
      assert.equal(entry.available, true);
      assert.ok(Array.isArray(entry.compatible_models) && entry.compatible_models.length > 0);
      assert.ok(entry.compatibility_status && typeof entry.compatibility_status === 'object');
    }
  } finally { loraEnv.cleanup(); }
});
test('VOSR2 upscale builds correct graphs for 2x and 4x with clean snapshot round-trip', () => {
  const mapped2x = mapCreationInput('upscale_image', { source_asset_id: 'asset-img-1', scale: 2 });
  assert.equal(mapped2x.scale, 2);
  assert.equal(mapped2x.target_resolution, 1024);
  assert.equal(mapped2x.upscaler, 'vosr2');
  assert.equal(mapped2x.request_snapshot.mode, 'upscale');
  assert.equal(mapped2x.request_snapshot.operation, 'upscale_image');
  assert.equal(mapped2x.request_snapshot.scale, 2);
  assert.equal(mapped2x.request_snapshot.target_resolution, 1024);
  assert.equal(mapped2x.request_snapshot.engine, 'vosr2');

  const snapshot2x = publicRequestSnapshot({ request_snapshot: mapped2x.request_snapshot });
  assert.equal(snapshot2x.mode, 'upscale');
  assert.equal(snapshot2x.operation, 'upscale_image');
  assert.equal(snapshot2x.scale, 2);
  assert.equal(snapshot2x.target_resolution, 1024);
  assert.equal(snapshot2x.engine, 'vosr2');

  const graph2x = buildVOSR2UpscaleGraph({ imageRelativePath: 'AgentGateway/test.png', scale: 2, seed: 42 }, 'upscale-2x');
  assert.equal(graph2x.upscale.class_type, 'VOSR2Upscale');
  assert.equal(graph2x.upscale.inputs.upscale, 2);
  assert.equal(graph2x.upscale.inputs.seed, 42);
  assert.equal(graph2x.upscale.inputs.color_alignment, 'wavelet');
  assert.deepEqual(graph2x.upscale.inputs.model, ['loader', 0]);
  assert.deepEqual(graph2x.upscale.inputs.image, ['img', 0]);

  const mapped4x = mapCreationInput('upscale_image', { source_asset_id: 'asset-img-1', scale: 4 });
  assert.equal(mapped4x.scale, 4);
  assert.equal(mapped4x.target_resolution, 2048);
  assert.equal(mapped4x.request_snapshot.scale, 4);
  assert.equal(mapped4x.request_snapshot.target_resolution, 2048);

  const snapshot4x = publicRequestSnapshot({ request_snapshot: mapped4x.request_snapshot });
  assert.equal(snapshot4x.scale, 4);
  assert.equal(snapshot4x.target_resolution, 2048);

  const graph4x = buildVOSR2UpscaleGraph({ imageRelativePath: 'AgentGateway/test.png', scale: 4, seed: 99 }, 'upscale-4x');
  assert.equal(graph4x.upscale.inputs.upscale, 4);
  assert.equal(graph4x.upscale.inputs.seed, 99);
});

test('SeedVR2 video upscale builds correct graph, registers tool and pipeline, and snapshots correctly', () => {
  // 1. Tool validation
  assert.doesNotThrow(() => validate('upscale_video', { asset_id: 'asset-video-1', scale: 2 }));
  assert.doesNotThrow(() => validate('upscale_video', { asset_id: 'asset-video-1', scale: 4, target_resolution: 1440 }));
  assert.throws(() => validate('upscale_video', {}), /MISSING_ARGUMENT/);

  // 2. GPU Job Type
  assert.equal(GPU_JOB_TYPES.includes('upscale_video'), true);

  // 3. Pipeline matching
  const pipeline = getModelPipeline({ type: 'upscale_video', request: { asset_id: 'asset-video-1' } });
  assert.notEqual(pipeline, null);
  assert.equal(pipeline.id, 'seedvr2_video');

  // 4. Graph structure
  const graph = buildSeedVR2VideoUpscaleGraph({
    videoRelativePath: 'AgentGateway/test_video.mp4',
    target_resolution: 720,
    seed: 12345,
    has_audio: true
  }, 'job_test_vid');

  assert.equal(graph.load.class_type, 'VHS_LoadVideo');
  assert.equal(graph.load.inputs.video, 'AgentGateway/test_video.mp4');
  assert.equal(graph.info.class_type, 'VHS_VideoInfoLoaded');
  assert.deepEqual(graph.info.inputs.video_info, ['load', 3]);
  assert.equal(graph.dit.class_type, 'SeedVR2LoadDiTModel');
  assert.equal(graph.dit.inputs.model, 'seedvr2_ema_3b-Q4_K_M.gguf');
  assert.equal(graph.vae.class_type, 'SeedVR2LoadVAEModel');
  assert.equal(graph.vae.inputs.model, 'ema_vae_fp16.safetensors');
  assert.equal(graph.upscale.class_type, 'SeedVR2VideoUpscaler');
  assert.deepEqual(graph.upscale.inputs.image, ['load', 0]);
  assert.deepEqual(graph.upscale.inputs.dit, ['dit', 0]);
  assert.deepEqual(graph.upscale.inputs.vae, ['vae', 0]);
  assert.equal(graph.upscale.inputs.resolution, 720);
  assert.equal(graph.upscale.inputs.seed, 12345);
  assert.equal(graph.save.class_type, 'VHS_VideoCombine');
  assert.deepEqual(graph.save.inputs.images, ['upscale', 0]);
  assert.deepEqual(graph.save.inputs.audio, ['load', 2]);
  assert.deepEqual(graph.save.inputs.frame_rate, ['info', 0]);
  assert.equal(graph.save.inputs.filename_prefix, 'AgentGateway/job_test_vid');
  assert.equal(graph.save.inputs.format, 'video/h264-mp4');

  const graphNoAudio = buildSeedVR2VideoUpscaleGraph({
    videoRelativePath: 'AgentGateway/test_video.mp4',
    target_resolution: 720,
    seed: 12345,
    has_audio: false
  }, 'job_test_vid');
  assert.equal(graphNoAudio.save.inputs.audio, undefined);

  // 5. Stage2 router mapping: direct upscale_video
  const mappedVideo = mapCreationInput('upscale_video', {
    source_asset_id: 'asset_vid_1',
    scale: 2
  });
  assert.equal(mappedVideo.asset_id, 'asset_vid_1');
  assert.equal(mappedVideo.scale, 2);
  assert.equal(mappedVideo.target_resolution, 720);
  assert.equal(mappedVideo.request_snapshot.mode, 'upscale');
  assert.equal(mappedVideo.request_snapshot.operation, 'upscale_video');
  assert.equal(mappedVideo.request_snapshot.engine, 'seedvr2');
  assert.equal(mappedVideo.request_snapshot.scale, 2);

  // 6. Stage2 router mapping: unified upscale with kind: 'video'
  const mappedUnified = mapCreationInput('upscale', {
    source_asset_id: 'asset_vid_2',
    scale: 4,
    kind: 'video'
  });
  assert.equal(mappedUnified.asset_id, 'asset_vid_2');
  assert.equal(mappedUnified.scale, 4);
  assert.equal(mappedUnified.target_resolution, 1440);
  assert.equal(mappedUnified.request_snapshot.operation, 'upscale_video');
  assert.equal(mappedUnified.request_snapshot.scale, 4);
});

test('Wan 2.2 14B Lightning NVFP4 video builds dual-expert 4-step I2V graph and 16fps 81-frame snapshot', () => {
  const mapped = mapCreationInput('generate_video', {
    prompt: 'camera slowly orbits the subject as wind moves hair',
    model_id: 'wan22_i2v_lightning',
    source_asset_id: 'asset-frame-1',
    aspect_ratio: '16:9',
    duration_sec: 5
  });
  assert.equal(mapped.model_id, 'wan22_i2v_lightning');
  assert.equal(mapped.resolution, '480p');
  assert.equal(mapped.width, 864);
  assert.equal(mapped.height, 480);
  assert.equal(mapped.fps, 16);
  assert.equal(mapped.frames, 81);
  assert.equal(mapped.steps, 4);
  assert.equal(mapped.request_snapshot.model_id, 'wan22_i2v_lightning');
  assert.equal(mapped.request_snapshot.fps, 16);
  assert.equal(mapped.request_snapshot.duration_sec, 5);
  assert.doesNotThrow(() => validate('generate_video', mapped));

  const pipeline = getModelPipeline({ type: 'generate_video', request: mapped });
  assert.equal(pipeline?.id, 'wan22_i2v');

  const graph = buildWan22I2VGraph({ ...mapped, imageRelativePath: 'AgentGateway/frame1.png' }, 'wan22-test');
  assert.equal(graph.unet_high.inputs.unet_name, 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-high-nvfp4.safetensors');
  assert.equal(graph.unet_low.inputs.unet_name, 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors');
  assert.equal(graph.lora_high.inputs.lora_name, 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-high-nvfp4-r64-lora.safetensors');
  assert.equal(graph.lora_low.inputs.lora_name, 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4-r64-lora.safetensors');
  assert.equal(graph.attn_high.class_type, 'ModelAttentionBackend');
  assert.equal(graph.attn_high.inputs.attention, 'comfy kitchen attention');
  assert.equal(graph.attn_low.class_type, 'ModelAttentionBackend');
  assert.equal(graph.attn_low.inputs.attention, 'comfy kitchen attention');
  assert.equal(graph.shift_high.inputs.shift, 5.0);
  assert.deepEqual(graph.shift_high.inputs.model, ['attn_high', 0]);
  assert.deepEqual(graph.shift_low.inputs.model, ['attn_low', 0]);
  assert.equal(graph.clip.inputs.type, 'wan');
  assert.equal(graph.i2v.class_type, 'WanImageToVideo');
  assert.deepEqual(graph.i2v.inputs.start_image, ['first_frame', 0]);
  assert.equal(graph.sample_high.inputs.start_at_step, 0);
  assert.equal(graph.sample_high.inputs.end_at_step, 2);
  assert.equal(graph.sample_low.inputs.start_at_step, 2);
  assert.equal(graph.sample_low.inputs.end_at_step, 4);
  assert.equal(graph.decode.class_type, 'VAEDecodeTiled');
  assert.equal(graph.decode.inputs.tile_size, 1024);
  assert.equal(graph.decode.inputs.temporal_size, 256);
  assert.equal(graph.create_video.inputs.fps, 16);

  // Native 720p unlocked for Wan 2.2 (16-aligned 1280x720 and 816x1088 pass schema validation)
  const mapped720 = mapCreationInput('generate_video', {
    prompt: 'cinematic close-up',
    model_id: 'wan22_i2v_lightning',
    source_asset_id: 'asset-frame-1',
    aspect_ratio: '16:9',
    resolution: '720p',
    duration_sec: 5
  });
  assert.equal(mapped720.resolution, '720p');
  assert.equal(mapped720.width, 1280);
  assert.equal(mapped720.height, 720);
  assert.equal(mapped720.request_snapshot.resolution, '720p');
  assert.doesNotThrow(() => validate('generate_video', mapped720));

  const mapped720Portrait = mapCreationInput('generate_video', {
    prompt: 'portrait motion',
    model_id: 'wan22_i2v_lightning',
    source_asset_id: 'asset-frame-1',
    aspect_ratio: '3:4',
    resolution: '720p',
    duration_sec: 5
  });
  assert.equal(mapped720Portrait.width, 816);
  assert.equal(mapped720Portrait.height, 1088);
  assert.doesNotThrow(() => validate('generate_video', mapped720Portrait));

  // MiniMax H3 clamps 720p safely down to 480p
  const h3Clamped = mapCreationInput('generate_video', {
    prompt: 'move',
    model_id: 'minimax_h3_standard',
    source_asset_id: 'asset-frame-1',
    aspect_ratio: '16:9',
    resolution: '720p',
    duration_sec: 5
  });
  assert.equal(h3Clamped.resolution, '480p');
  assert.equal(h3Clamped.width, 864);
  assert.equal(h3Clamped.height, 480);

  // GenerationObserver accumulates dual-expert Wan 2.2 steps (0->2 + 2->4 => 1..4 / 4) and preserves tiled decode phase
  assert.equal(inferGraphTotalSteps(graph), 4);
  const obs = { phase: 'preparing', step: 0, total: inferGraphTotalSteps(graph), current_node: null };
  applyComfyEvent(obs, graph, { type: 'executing', data: { node: 'i2v', prompt_id: 'p1' } }, 'p1');
  assert.equal(obs.phase, 'encoding');
  applyComfyEvent(obs, graph, { type: 'executing', data: { node: 'sample_high', prompt_id: 'p1' } }, 'p1');
  applyComfyEvent(obs, graph, { type: 'progress', data: { node: 'sample_high', value: 1, max: 2, prompt_id: 'p1' } }, 'p1');
  assert.deepEqual({ phase: obs.phase, step: obs.step, total: obs.total }, { phase: 'sampling', step: 1, total: 4 });
  applyComfyEvent(obs, graph, { type: 'progress', data: { node: 'sample_high', value: 2, max: 2, prompt_id: 'p1' } }, 'p1');
  assert.deepEqual({ phase: obs.phase, step: obs.step, total: obs.total }, { phase: 'sampling', step: 2, total: 4 });
  applyComfyEvent(obs, graph, { type: 'executing', data: { node: 'sample_low', prompt_id: 'p1' } }, 'p1');
  applyComfyEvent(obs, graph, { type: 'progress', data: { node: 'sample_low', value: 1, max: 2, prompt_id: 'p1' } }, 'p1');
  assert.deepEqual({ phase: obs.phase, step: obs.step, total: obs.total }, { phase: 'sampling', step: 3, total: 4 });
  applyComfyEvent(obs, graph, { type: 'progress', data: { node: 'sample_low', value: 2, max: 2, prompt_id: 'p1' } }, 'p1');
  assert.deepEqual({ phase: obs.phase, step: obs.step, total: obs.total }, { phase: 'sampling', step: 4, total: 4 });
  applyComfyEvent(obs, graph, { type: 'executing', data: { node: 'decode', prompt_id: 'p1' } }, 'p1');
  assert.equal(obs.phase, 'decoding');
  applyComfyEvent(obs, graph, { type: 'progress', data: { node: 'decode', value: 3, max: 8, prompt_id: 'p1' } }, 'p1');
  assert.deepEqual({ phase: obs.phase, step: obs.step, total: obs.total }, { phase: 'decoding', step: 3, total: 8 });
  applyComfyEvent(obs, graph, { type: 'executing', data: { node: 'create_video', prompt_id: 'p1' } }, 'p1');
  assert.equal(obs.phase, 'saving');

  // Wan 2.2 I2V rejects empty first-frame requests instead of silently generating zero-conditioned gray noise
  assert.throws(
    () => mapCreationInput('generate_video', { prompt: 'flying sword', model_id: 'wan22_i2v_lightning', aspect_ratio: '16:9', duration_sec: 5 }),
    (err) => err?.code === 'FIRST_FRAME_REQUIRED'
  );
});

test('Wan speed combo preserves duration snapshots, dimensions and native float fps through both graphs', async () => {
  for (const model_id of ['wan22_i2v_lightning']) {
    for (const [duration_sec, quality, frames, fps] of [
      [3.5, 'standard', 57, 16], [4, 'standard', 57, 16],
      [5, 'standard', 81, 16], [7, 'standard', 113, 16],
      [3.5, 'fast', 37, 10.5], [4, 'fast', 37, 10.5], [5, 'fast', 53, 10.5],
      [3.5, 'hd', 57, 16], [5, 'hd', 81, 16],
      [7, 'fast', 73, 10.5], [7, 'hd', 113, 16],
    ]) {
      const mapped = mapCreationInput('generate_video', { model_id, source_asset_id: 'frame', prompt: 'motion', duration_sec, quality, resolution: '360p' });
      assert.equal(mapped.frames, frames);
      assert.equal(mapped.fps, fps);
      assert.equal(mapped.steps, 4);
      assert.equal(mapped.request_snapshot.duration_sec, duration_sec === 4 ? 3.5 : duration_sec);
      assert.equal(mapped.request_snapshot.quality, quality);
      assert.equal(mapped.request_snapshot.frames, frames);
      assert.equal(mapped.request_snapshot.fps, fps);
      assert.doesNotThrow(() => validate('generate_video', mapped));
      const graph = await getModelPipeline({ type: 'generate_video', request: mapped }).buildGraph(
        { job_id: 'speed-combo', request: mapped }, { stageAsset: async () => ({ relativePath: 'frame.png' }) });
      assert.equal(graph.create_video.inputs.fps, fps);
      assert.equal(graph.i2v.inputs.length, frames);
      assert.equal(graph.sample_high.inputs.end_at_step, mapped.steps / 2);
      assert.equal(graph.sample_low.inputs.end_at_step, mapped.steps);
      assert.equal(graph.save.class_type, 'SaveVideo');
    }
  }
  for (const [resolution, aspect_ratio, width, height] of [
    ['360p', '3:4', 416, 544], ['360p', '1:1', 464, 464],
    ['360p', '16:9', 608, 352], ['360p', '9:16', 352, 608],
    ['480p', '3:4', 576, 768], ['480p', '1:1', 640, 640],
    ['720p', '3:4', 816, 1088], ['720p', '1:1', 960, 960],
  ]) {
    const mapped = mapCreationInput('generate_video', { model_id: 'wan22_i2v_lightning', source_asset_id: 'frame', resolution, aspect_ratio });
    assert.deepEqual([mapped.width, mapped.height], [width, height]);
  }
});
test('H3 fast toggle reduces steps independently of resolution', () => {
  for (const quality of ['fast', 'standard', 'hd']) {
    const mapped = mapCreationInput('generate_video', { model_id: 'minimax_h3_standard', quality });
    assert.equal(mapped.steps, quality === 'fast' ? 6 : quality === 'hd' ? 12 : 9);
    assert.equal(mapped.request_snapshot.quality, quality);
  }
});


test('Missing and retired video model IDs use the default Wan 2.2 Cinema model with the correct snapshot and graph', async () => {
  for (const model_id of [undefined, 'wan22_ti2v_5b', 'wan21_vace_1_3b']) {
    if (model_id) {
      assert.equal(Object.hasOwn(MODELS, model_id), false);
      assert.equal(MODEL_CATALOG.some(model => model.model_id === model_id), false);
    }
    const mapped = mapCreationInput('generate_video', {
      model_id, source_asset_id: 'reference', prompt: 'slow pan', quality: 'standard', resolution: '720p', duration_sec: 3.5,
    });
    assert.equal(mapped.model_id, 'wan22_cinema_i2v');
    assert.equal(mapped.request_snapshot.model_id, 'wan22_cinema_i2v');
    assert.equal(mapped.request_snapshot.duration_sec, 3.5);
    assert.equal(mapped.steps, 12);
    assert.equal(mapped.frames, 57);
    assert.doesNotThrow(() => validate('generate_video', mapped));
    const pipeline = getModelPipeline({ type: 'generate_video', request: mapped });
    assert.equal(pipeline.id, 'wan22_cinema');
    const staged = [];
    await pipeline.buildGraph({ job_id: 'cinema-migration', request: mapped }, {
      stageAsset: async id => { staged.push(id); return { relativePath: 'reference.png' }; },
    });
    assert.deepEqual(staged, ['reference']);
    const legacy = { prompt: 'slow pan', first_frame_asset_id: 'reference', request_snapshot: { version: 1, model_id } };
    if (model_id) legacy.model_id = model_id;
    const request = await AigcService.prototype.video.call({
      live: true, enqueueGpuJob: (_type, request) => request,
    }, legacy);
    assert.equal(request.model_id, 'wan22_cinema_i2v');
    assert.equal(request.request_snapshot.model_id, 'wan22_cinema_i2v');
    assert.equal(request.asset_id, 'reference');
  }
});
test('Custom Qwen edit LoRA normalization, handler validation, snapshots and pipeline chaining agree', async () => {
  const loraEnv = withTempLoraEnv();
  try {
    const entries = await listKreaLoraRegistry();
    const entry = entries.find(item => item.id === 'qwen_demo');
    assert.ok(entry?.available);
    const mapped = mapCreationInput('edit_image', { source_asset_id: 'reference', prompt: 'portrait', model_id: 'qwen21_stock_edit', loras: [{ id: entry.id, strength: String(entry.default_strength) }] });
    assert.equal(mapped.loras[0].strength, entry.default_strength);
    assert.equal(mapped.loras[0].filename, entry.filename);
    assert.deepEqual(mapped.request_snapshot.loras, mapped.loras);
    assert.equal(publicRequestSnapshot(mapped).loras[0].id, entry.id);
    const graph = buildQwen21EditGraph({ ...mapped, imageRelativePath: 'reference.png' }, 'edit-lora');
    assert.equal(graph.qwen_lora_1.class_type, 'LoraLoaderModelOnly');
    assert.equal(graph.qwen_lora_1.inputs.lora_name, 'qwen_demo.safetensors');
    assert.deepEqual(graph.qwen_lora_1.inputs.model, ['unet', 0]);
    assert.deepEqual(graph.cache.inputs.model, ['qwen_lora_1', 0]);
    for (const loras of ['invalid', [{ id: 'krea_demo', strength: .7 }], [{ id: 'qwen_demo', strength: 99 }]]) {
      assert.throws(() => mapCreationInput('edit_image', { model_id: 'qwen21_stock_edit', source_asset_id: 'reference', prompt: 'portrait', loras }), /lora/i);
    }
    assert.throws(() => mapCreationInput('edit_image', { model_id: 'flux_klein_4b', source_asset_id: 'reference', prompt: 'portrait', loras: [{ id: 'qwen_demo', strength: .8 }] }), e => e.code === 'LORA_MODEL_UNSUPPORTED');
    const fake = { live: true, enqueueGpuJob: async (type, request) => ({ type, request }) };
    const args = mapCreationInput('edit_image', { model_id: 'qwen21_stock_edit', source_asset_id: 'reference', prompt: 'portrait', loras: [{ id: 'qwen_demo', strength: .8 }] });
    const result = await AigcService.prototype.edit.call(fake, args);
    assert.deepEqual(result.request.loras, result.request.request_snapshot.loras);
    assert.equal(result.request.loras[0].id, 'qwen_demo');
    assert.equal(publicRequestSnapshot(result.request).loras[0].id, 'qwen_demo');
    const pipelineGraph = await getModelPipeline({ type: 'edit_image', request: result.request }).buildGraph({ job_id: 'pipeline-edit', request: result.request }, { stageAsset: async () => ({ relativePath: 'reference.png' }) });
    assert.deepEqual(pipelineGraph.cache.inputs.model, ['qwen_lora_1', 0]);
    const direct = await AigcService.prototype.edit.call(fake, { asset_id: 'reference', prompt: 'portrait', model_id: 'qwen21_stock_edit', loras: [{ id: 'qwen_demo', strength: .8 }] });
    assert.equal(publicRequestSnapshot(direct.request).loras[0].id, 'qwen_demo');
    await assert.rejects(AigcService.prototype.edit.call(fake, { asset_id: 'reference', prompt: 'portrait', model_id: 'flux_klein_4b', loras: [{ id: 'qwen_demo', strength: .8 }] }), /LORA_MODEL_UNSUPPORTED/);
  } finally { loraEnv.cleanup(); }
});

test('A registered FLUX LoRA never makes flux_klein_4b LoRA-capable or reroutes edit to Qwen 2.1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-flux-lora-guard-'));
  const comfyRoot = path.join(dir, 'comfy');
  const lorasDir = path.join(comfyRoot, 'models', 'loras');
  fs.mkdirSync(lorasDir, { recursive: true });
  const weight = Buffer.from('flux-demo-weight');
  const weightFile = path.join(lorasDir, 'flux_demo.safetensors');
  fs.writeFileSync(weightFile, weight);
  const config = path.join(dir, 'loras.json');
  fs.writeFileSync(config, JSON.stringify({ version: 1, loras: [{
    id: 'flux_demo',
    display_name: 'FLUX Demo',
    filename: 'flux_demo.safetensors',
    comfy_name: 'flux_demo.safetensors',
    base_model: 'FLUX.2 Klein 4B',
    compatible_models: ['flux_klein_4b'],
    bytes: weight.length,
    sha256: createHash('sha256').update(weight).digest('hex').toUpperCase(),
    default_strength: 0.8,
    min_strength: 0.4,
    max_strength: 1.2,
    strength_step: 0.05,
  }] }));
  const previous = { config: process.env.STAGEDESK_LORA_CONFIG, root: process.env.COMFYUI_ROOT };
  process.env.STAGEDESK_LORA_CONFIG = config;
  process.env.COMFYUI_ROOT = comfyRoot;
  try {
    const registry = await listKreaLoraRegistry();
    assert.equal(registry.find(entry => entry.id === 'flux_demo')?.available, true, 'FLUX metadata entry stays listed and verifiable');
    assert.equal(modelSupportsLora('flux_klein_4b'), false, 'FLUX graph has no user LoRA loader');
    assert.equal(modelSupportsLora('krea2_turbo'), true);
    assert.equal(modelSupportsLora('qwen21_stock_t2i'), true);
    assert.equal(modelSupportsLora('qwen21_stock_edit'), true);

    const mapped = mapCreationInput('edit_image', { model_id: 'flux_klein_4b', source_asset_id: 'reference', prompt: 'portrait' });
    assert.equal(mapped.use_qwen21, false);
    assert.throws(() => mapCreationInput('edit_image', { model_id: 'flux_klein_4b', source_asset_id: 'reference', prompt: 'portrait', loras: [{ id: 'flux_demo', strength: 0.8 }] }),
      e => e.code === 'LORA_MODEL_UNSUPPORTED');

    const fake = { live: true, enqueueGpuJob: async (type, request) => ({ type, request }) };
    const direct = await AigcService.prototype.edit.call(fake, { asset_id: 'reference', prompt: 'portrait', model_id: 'flux_klein_4b' });
    assert.equal(direct.request.use_qwen21, false);
    assert.equal(getModelPipeline({ type: 'edit_image', request: direct.request }).id, 'klein_edit');
    await assert.rejects(AigcService.prototype.edit.call(fake, { asset_id: 'reference', prompt: 'portrait', model_id: 'flux_klein_4b', loras: [{ id: 'flux_demo', strength: 0.8 }] }), /LORA_MODEL_UNSUPPORTED/);
    const staleFlag = await AigcService.prototype.edit.call(fake, { asset_id: 'reference', prompt: 'portrait', model_id: 'flux_klein_4b', use_qwen21: true });
    assert.equal(staleFlag.request.use_qwen21, false);
    assert.equal(getModelPipeline({ type: 'edit_image', request: staleFlag.request }).id, 'klein_edit');
  } finally {
    if (previous.config === undefined) delete process.env.STAGEDESK_LORA_CONFIG; else process.env.STAGEDESK_LORA_CONFIG = previous.config;
    if (previous.root === undefined) delete process.env.COMFYUI_ROOT; else process.env.COMFYUI_ROOT = previous.root;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
test('all image aspect ratios map to high-resolution presets and pass tool validation', () => {
  const requests = [
    ['generate_image', { prompt: 'portrait', model_id: 'qwen21_stock_t2i' }],
    ['edit_image', { prompt: 'change coat', model_id: 'qwen21_stock_edit', source_asset_id: 'source-a' }]
  ];
  const presets = [
    ['1:1', [1280, 1280]],
    ['3:4', [960, 1280]],
    ['9:16', [896, 1600]],
    ['16:9', [1600, 896]]
  ];
  for (const [tool, input] of requests) {
    for (const [aspect_ratio, dimensions] of presets) {
      const mapped = mapCreationInput(tool, { ...input, aspect_ratio });
      assert.deepEqual([mapped.width, mapped.height], dimensions, tool + ' ' + aspect_ratio);
      validate(tool, mapped);
    }
  }
});

test('omitted ratios default image, edit and video to 3:4 while explicit landscape stays intact', () => {
  for (const type of ['generate_image', 'edit_image', 'generate_video']) {
    const mapped = mapCreationInput(type, { prompt: 'default', source_asset_id: 'frame' });
    assert.equal(mapped.aspect_ratio, '3:4');
    assert.equal(mapped.request_snapshot.aspect_ratio, '3:4');
    if (type === 'generate_video') assert.deepEqual([mapped.width, mapped.height], [576, 768]);
    const landscape = mapCreationInput(type, { prompt: 'landscape', source_asset_id: 'frame', aspect_ratio: '16:9' });
    assert.equal(landscape.aspect_ratio, '16:9');
    assert.equal(landscape.request_snapshot.aspect_ratio, '16:9');
    if (type === 'generate_video') assert.deepEqual([landscape.width, landscape.height], [864, 480]);
  }
  for (const [resolution, dimensions] of [['360p', [416, 544]], ['480p', [576, 768]], ['720p', [816, 1088]]]) {
    assert.deepEqual(videoResolutionDims(undefined, resolution), dimensions);
    assert.deepEqual(videoResolutionDims('invalid', resolution), dimensions);
  }
});

test('wan22_cinema_i2v builds hybrid undistilled high-noise CFG 3.5 + low-noise LightX2V graph and fast dual-LoRA mode', () => {
  assert.throws(
    () => mapCreationInput('generate_video', { prompt: 'gentle wind', model_id: 'wan22_cinema_i2v', aspect_ratio: '9:16', duration_sec: 5 }),
    err => err.code === 'FIRST_FRAME_REQUIRED'
  );
  const mapped = mapCreationInput('generate_video', {
    prompt: 'she turns slowly under moonlight',
    source_asset_id: 'frame-1',
    model_id: 'wan22_cinema_i2v',
    aspect_ratio: '9:16',
    resolution: '480p',
    duration_sec: 5
  });
  assert.equal(mapped.model_id, 'wan22_cinema_i2v');
  assert.equal(mapped.steps, 12);
  assert.equal(mapped.fast, false);
  assert.deepEqual([mapped.width, mapped.height], [480, 864]);
  const pipeline = getModelPipeline({ type: 'generate_video', request: mapped });
  assert.equal(pipeline?.id, 'wan22_cinema');

  const hybrid = buildWan22CinemaHybridGraph({
    prompt: mapped.prompt,
    imageRelativePath: 'AgentGateway/frame.png',
    width: 480,
    height: 864,
    frames: 81,
    steps: 12,
    fast: false,
    seed: 7
  }, 'job_cinema_1');
  assert.equal(hybrid.unet_high.class_type, 'UnetLoaderGGUF');
  assert.equal(hybrid.unet_high.inputs.unet_name, MODELS.wan22_cinema.unet_high);
  assert.equal(hybrid.unet_low.class_type, 'UNETLoader');
  assert.equal(hybrid.unet_low.inputs.unet_name, MODELS.wan22_cinema.unet_low);
  assert.equal(hybrid.lora_high, undefined);
  assert.deepEqual(hybrid.shift_high.inputs.model, ['unet_high', 0]);
  assert.deepEqual(hybrid.cfg_guard_high, { class_type: 'WanSequentialCFGPatch', inputs: {
    model: ['shift_high', 0], enabled: true, stage_ready: ['unload_before_high', 0]
  } });
  assert.deepEqual(hybrid.sample_high.inputs.model, ['cfg_guard_high', 0]);
  assert.equal(hybrid.lora_low.inputs.lora_name, MODELS.wan22_cinema.lora_low);
  assert.equal(hybrid.sample_high.inputs.cfg, 3.5);
  assert.equal(hybrid.sample_high.inputs.end_at_step, 4);
  assert.equal(hybrid.sample_low.inputs.cfg, 1);
  assert.equal(hybrid.sample_low.inputs.start_at_step, 4);
  assert.equal(hybrid.sample_low.inputs.end_at_step, 12);
  assert.equal(hybrid.neg.inputs.text, DEFAULT_WAN22_NEGATIVE_PROMPT);

  const fastMapped = mapCreationInput('generate_video', {
    prompt: 'quick preview',
    source_asset_id: 'frame-1',
    model_id: 'wan22_cinema_i2v',
    quality: 'fast'
  });
  assert.equal(fastMapped.steps, 6);
  assert.equal(fastMapped.fast, true);
  const fastGraph = buildWan22CinemaHybridGraph({
    prompt: 'quick preview',
    imageRelativePath: 'AgentGateway/frame.png',
    steps: 6,
    fast: true,
    seed: 9
  }, 'job_cinema_fast');
  assert.equal(fastGraph.lora_high.inputs.lora_name, MODELS.wan22_cinema.lora_high);
  assert.equal(fastGraph.cfg_guard_high.inputs.enabled, false);
  assert.deepEqual(fastGraph.cfg_guard_high.inputs.model, ['shift_high', 0]);
  assert.deepEqual(fastGraph.sample_high.inputs.model, ['cfg_guard_high', 0]);
  assert.equal(fastGraph.sample_high.inputs.cfg, 1);
});

test('Wan motion scaling is opt-in for API callers and only uses the new node with a first frame', async () => {
  const service = { stageAsset: async () => ({ relativePath: 'AgentGateway/frame.png' }) };
  for (const model_id of ['wan22_cinema_i2v', 'wan22_i2v_lightning']) {
    const input = { model_id, prompt: 'motion', source_asset_id: 'frame' };
    for (const motion_amplitude of [undefined, null, 1, 1.304]) {
      const request = mapCreationInput('generate_video', { ...input, motion_amplitude });
      const expected = motion_amplitude === 1.304 ? 1.3 : motion_amplitude ?? undefined;
      assert.equal(request.motion_amplitude, expected);
      assert.equal(request.request_snapshot.motion_amplitude, expected);
      assert.equal(publicRequestSnapshot(request).motion_amplitude, expected);
      validate('generate_video', request);
      const job = { type: 'generate_video', job_id: 'motion', request };
      const graph = await getModelPipeline(job).buildGraph(job, service);
      assert.equal(graph.i2v.class_type, expected > 1 ? 'Wan22MotionImageToVideo' : 'WanImageToVideo');
      assert.equal(graph.i2v.inputs.motion_amplitude, expected > 1 ? expected : undefined);
    }
    for (const motion_amplitude of [0.8, 2, '1.3', Infinity, NaN]) {
      assert.throws(() => mapCreationInput('generate_video', { ...input, motion_amplitude }), { code: 'INVALID_MOTION_AMPLITUDE' });
    }
  }
});

test('cinema HD shares one explicit sigma schedule across the 6/10 split', async () => {
  const input = { model_id: 'wan22_cinema_i2v', prompt: 'motion', source_asset_id: 'frame', quality: 'hd' };
  const request = mapCreationInput('generate_video', { ...input, motion_amplitude: 1.3 });
  assert.deepEqual([request.steps, request.high_steps, request.fast], [16, 6, false]);
  assert.deepEqual([publicRequestSnapshot(request).quality, publicRequestSnapshot(request).high_steps], ['hd', 6]);
  const job = { type: 'generate_video', job_id: 'cinema_hd', request };
  const service = { stageAsset: async () => ({ relativePath: 'frame.png' }) };
  const graph = await getModelPipeline(job).buildGraph(job, service);
  const direct = buildWan22CinemaHybridGraph({ imageRelativePath: 'frame.png', steps: 16, motionAmplitude: 1.3 }, 'cinema_hd');
  assert.equal(direct.i2v.class_type, 'Wan22MotionImageToVideo');
  assert.equal(graph.i2v.inputs.motion_amplitude, direct.i2v.inputs.motion_amplitude);
  assert.deepEqual([graph.sample_high.inputs.end_at_step, graph.sample_high.inputs.cfg], [6, 3.5]);
  assert.deepEqual([graph.sample_low.inputs.start_at_step, graph.sample_low.inputs.end_at_step], [6, 16]);
  assert.equal(graph.sample_high.class_type, 'Wan22CinemaSamplerAdvanced');
  assert.equal(graph.sample_low.class_type, 'Wan22CinemaSamplerAdvanced');
  assert.deepEqual(graph.sample_high.inputs.sigmas, ['cinema_sigmas', 0]);
  assert.deepEqual(graph.sample_low.inputs.sigmas, ['cinema_sigmas', 0]);
  const schedule = graph.cinema_sigmas.inputs.sigmas.split(', ').map(Number);
  assert.equal(schedule.length, 17);
  assert.equal(schedule[6], 0.893);
  assert.equal(schedule.at(-1), 0);
  assert.ok(schedule.slice(1).every((sigma, index) => sigma < schedule[index]));
  assert.deepEqual([graph.shift_high.inputs.shift, graph.shift_low.inputs.shift], [5, 5]);
  assert.deepEqual([graph.decode.inputs.tile_size, graph.decode.inputs.temporal_size], [1024, 256]);
  const fast = mapCreationInput('generate_video', { ...input, fast: true });
  assert.deepEqual([fast.steps, fast.high_steps, fast.request_snapshot.quality], [6, undefined, 'fast']);
  const baseline = await getModelPipeline(job).buildGraph({ ...job, request: { ...request, steps: undefined, high_steps: undefined } }, service);
  assert.equal(baseline.sample_low.inputs.end_at_step, 12);
  assert.equal(baseline.cinema_sigmas, undefined);
});

test('nomos2x_video builds fast GPU 2x/4x video upscale graph while keeping SeedVR2 available', () => {
  const mappedFast = mapCreationInput('upscale_video', {
    source_asset_id: 'vid-1',
    scale: 2,
    upscaler: 'nomos2x'
  });
  assert.equal(mappedFast.upscaler, 'nomos2x');
  assert.equal(mappedFast.request_snapshot.engine, 'nomos2x');
  assert.equal(getModelPipeline({ type: 'upscale_video', request: mappedFast })?.id, 'nomos2x_video');
  const g2 = buildFastVideoUpscaleGraph({ videoRelativePath: 'AgentGateway/v.mp4', scale: 2, has_audio: true }, 'job_nomos_2x');
  assert.equal(g2.upscale_model.class_type, 'UpscaleModelLoader');
  assert.equal(g2.upscale_model.inputs.model_name, MODELS.upscale_video_fast.model);
  assert.equal(g2.upscale_1.class_type, 'ImageUpscaleWithModel');
  assert.equal(g2.upscale_2, undefined);
  assert.deepEqual(g2.save.inputs.images, ['upscale_1', 0]);
  assert.deepEqual(g2.save.inputs.audio, ['load', 2]);
  const g4 = buildFastVideoUpscaleGraph({ videoRelativePath: 'AgentGateway/v.mp4', scale: 4, has_audio: false }, 'job_nomos_4x');
  assert.equal(g4.upscale_2.class_type, 'ImageUpscaleWithModel');
  assert.deepEqual(g4.save.inputs.images, ['upscale_2', 0]);
  assert.equal(g4.save.inputs.audio, undefined);
  const gRife = buildFastVideoUpscaleGraph({ videoRelativePath: 'AgentGateway/v.mp4', scale: 2, has_audio: true, interpolate: true, source_fps: 16 }, 'job_nomos_rife');
  assert.equal(gRife.interp_model.class_type, 'FrameInterpolationModelLoader');
  assert.equal(gRife.interp_model.inputs.model_name, 'rife_v4.26.safetensors');
  assert.equal(gRife.interpolate.class_type, 'FrameInterpolate');
  assert.deepEqual(gRife.interpolate.inputs.images, ['upscale_1', 0]);
  assert.equal(gRife.interpolate.inputs.multiplier, 2);
  assert.deepEqual(gRife.save.inputs.images, ['interpolate', 0]);
  assert.equal(gRife.save.inputs.frame_rate, 32);
  assert.deepEqual(gRife.save.inputs.audio, ['load', 2]);
});

test('Wan Fun Control snapshots and stages independent image/video assets in both sampling modes', async () => {
  const model_id = 'wan22_fun_control';
  const { capabilities } = MODEL_CATALOG.find(model => model.model_id === model_id);
  assert.equal(capabilities.end_frame, true);
  assert.equal(capabilities.reference_image, true);
  assert.equal(capabilities.max_reference_images, 3);
  assert.throws(() => mapCreationInput('generate_video', { prompt: 'orbit', model_id, control_video_asset_id: ' ' }),
    { status: 400, code: 'CONTROL_VIDEO_REQUIRED' });
  assert.throws(() => mapCreationInput('generate_video', { model_id, control_video_asset_id: 'depth', duration_sec: 10 }),
    { status: 400, code: 'CONTROL_VIDEO_DURATION_UNSUPPORTED' });
  assert.throws(() => mapCreationInput('generate_video', { model_id, control_video_asset_id: 'depth', end_frame_asset_id: ' ' }),
    { status: 400, code: 'INVALID_END_FRAME' });
  for (const fast of [false, true]) {
    const request = mapCreationInput('generate_video', { prompt: 'orbit', model_id, control_video_asset_id: ' depth ',
      first_frame_asset_id: 'first', end_frame_asset_id: ' last ', ref_image_asset_id: 'look',
      lock_start_frame: true, aspect_ratio: '16:9', duration_sec: 5, fast, control_strength: .8 });
    assert.doesNotThrow(() => validate('generate_video', request));
    const snapshot = publicRequestSnapshot(request);
    assert.deepEqual([snapshot.control_video_asset_id, snapshot.source_asset_id, snapshot.duration_sec, snapshot.fast, snapshot.control_strength],
      ['depth', 'first', 5, fast, .8]);
    assert.deepEqual([snapshot.end_frame_asset_id, snapshot.ref_image_asset_id, snapshot.lock_start_frame], ['last', 'look', true]);
    assert.deepEqual([request.frames, request.fps, request.steps], [81, 16, fast ? 6 : 8]);
    const pipeline = getModelPipeline({ type: 'generate_video', request });
    assert.equal(pipeline.id, model_id);
    const staged = [];
    const service = { stageAsset: async id => {
      staged.push(id);
      const type = id === 'depth' ? 'video' : 'image';
      return { asset: { type }, relativePath: 'AgentGateway/' + id + (type === 'video' ? '.mp4' : '.png') };
    } };
    const graph = await pipeline.buildGraph({ job_id: 'test_control', request }, service);
    assert.deepEqual(staged, ['depth', 'first', 'look', 'last']);
    assert.deepEqual(graph.control_video_load, { class_type: 'VHS_LoadVideo', inputs: {
      video: 'AgentGateway/depth.mp4', force_rate: 16, custom_width: 864, custom_height: 480,
      frame_load_cap: 81, skip_first_frames: 0, select_every_nth: 1, format: 'None'
    } });
    assert.deepEqual(graph.fun_control, { class_type: 'Wan22FunControlStartImageToVideo', inputs: {
      positive: ['pos', 0], negative: ['neg', 0], vae: ['vae', 0], width: 864, height: 480,
      length: 81, batch_size: 1, start_image: ['first_frame', 0], end_image: ['last_frame', 0],
      control_video: ['control_video_load', 0], ref_image: ['ref_image', 0]
    } });
    assert.equal(graph.ref_image.inputs.image, 'AgentGateway/look.png');
    assert.equal(graph.first_frame.inputs.image, 'AgentGateway/first.png');
    assert.deepEqual(graph.last_frame, { class_type: 'LoadImage', inputs: { image: 'AgentGateway/last.png' } });
    assert.equal(graph.unet_high.inputs.unet_name, MODELS.wan22_fun_control.unet_high);
    assert.equal(graph.unet_low.inputs.unet_name, MODELS.wan22_fun_control.unet_low);
    assert.equal(graph.neg.inputs.text, DEFAULT_WAN22_NEGATIVE_PROMPT);
    assert.deepEqual([graph.shift_high.inputs.model[0], graph.shift_high.inputs.shift, graph.shift_low.inputs.shift],
      [fast ? 'lora_high' : 'unet_high', 5, 5]);
    assert.equal(graph.lora_low.inputs.lora_name, MODELS.wan22_fun_control.lora_low);
    assert.equal(graph.lora_high?.inputs.lora_name, fast ? MODELS.wan22_fun_control.lora_high : undefined);
    assert.deepEqual(graph.cfg_guard_high, {
      class_type: 'WanSequentialCFGPatch', inputs: { model: ['shift_high', 0], enabled: !fast, stage_ready: ['unload_before_high', 0] }
    });
    assert.deepEqual(graph.sample_high.inputs.model, ['cfg_guard_high', 0]);
    assert.deepEqual([graph.sample_high.inputs.steps, graph.sample_high.inputs.cfg, graph.sample_high.inputs.end_at_step,
      graph.sample_low.inputs.cfg, graph.sample_low.inputs.start_at_step, graph.sample_low.inputs.end_at_step],
    [fast ? 6 : 8, fast ? 1 : 3.5, 3, 1, 3, fast ? 6 : 8]);
    assert.deepEqual(graph.sample_high.inputs.latent_image, ['unload_before_high', 0]);
    assert.deepEqual(graph.unload_before_high.inputs.latent, ['fun_control', 2]);
    assert.deepEqual(graph.sample_low.inputs.positive, ['fun_control', 0]);
    assert.deepEqual(graph.sample_low.inputs.negative, ['fun_control', 1]);
    assert.deepEqual(graph.decode.inputs.samples, ['unload_before_decode', 0]);
    assert.deepEqual(graph.create_video.inputs.images, ['decode', 0]);
    assert.deepEqual(graph.save.inputs.video, ['create_video', 0]);
    const { end_frame_asset_id, ...withoutTail } = request;
    const controlOnly = await pipeline.buildGraph({ job_id: 'test_control', request: { ...withoutTail, asset_id: '', first_frame_asset_id: undefined, ref_image_asset_id: undefined } }, service);
    assert.equal(controlOnly.fun_control.inputs.ref_image, undefined);
    assert.equal(controlOnly.ref_image, undefined);
    const oneFrame = await pipeline.buildGraph({ job_id: 'test_control', request: { ...withoutTail, ref_image_asset_id: undefined, lock_start_frame: undefined } }, service);
    assert.deepEqual(oneFrame.fun_control.inputs.start_image, ['first_frame', 0]);
    assert.deepEqual(oneFrame.fun_control.inputs.ref_image, ['first_frame', 0]);
    const refOnly = await pipeline.buildGraph({ request: { ...withoutTail, asset_id: '', first_frame_asset_id: undefined } }, service);
    assert.equal(refOnly.fun_control.inputs.start_image, undefined);
    assert.equal(refOnly.fun_control.inputs.end_image, undefined);
    assert.deepEqual(refOnly.fun_control.inputs.ref_image, ['ref_image', 0]);
    const unlocked = await pipeline.buildGraph({ job_id: 'test_control', request: { ...withoutTail, lock_start_frame: false } }, service);
    assert.equal(unlocked.fun_control.class_type, 'Wan22FunControlToVideo');
    assert.equal(unlocked.fun_control.inputs.start_image, undefined);
    assert.deepEqual(unlocked.fun_control.inputs.ref_image, ['ref_image', 0]);
    const unlockedWithTail = await pipeline.buildGraph({ request: { ...request, lock_start_frame: false } }, service);
    assert.equal(unlockedWithTail.fun_control.class_type, 'Wan22FunControlStartImageToVideo');
    assert.deepEqual(unlockedWithTail.fun_control.inputs.end_image, ['last_frame', 0]);
    await assert.rejects(pipeline.buildGraph({ request: { ...request, end_frame_asset_id: 'depth' } }, service), /INVALID_END_FRAME/);
    await assert.rejects(pipeline.buildGraph({ request: { ...request, control_video_asset_id: '' } }, service), /CONTROL_VIDEO_REQUIRED/);
  }
});

test('Wan Control-Camera maps Stage3D trajectory and first frame into two DynamicVRAM UNET stages', async () => {
  const model_id = 'wan22_fun_camera';
  const camera_spec = { from: [0, 1.45, 3.6], to: [1.8, 1.8, 3], lookAtFrom: [0, 1.35, 0], lookAtTo: [0, 1.35, 0], fov: 43, fovTo: 50 };
  const input = { model_id, camera_spec, camera_speed: 0, source_asset_id: 'first', aspect_ratio: '16:9',
    resolution: '480p', duration_sec: 3.5, prompt: '奶油厚涂国漫插画，向右缓转，衣角轻拂。' };
  assert.throws(() => mapCreationInput('generate_video', { ...input, source_asset_id: '' }), { code: 'FIRST_FRAME_REQUIRED' });
  assert.throws(() => mapCreationInput('generate_video', { ...input, duration_sec: 10 }), { code: 'CONTROL_VIDEO_DURATION_UNSUPPORTED' });
  assert.throws(() => buildWan22FunCameraGraph({ cameraSpec: camera_spec }, 'x'), /FIRST_FRAME_REQUIRED/);
  const request = mapCreationInput('generate_video', input);
  validate('generate_video', request);
  assert.deepEqual([request.width, request.height, request.frames, request.steps, request.fps], [864, 480, 57, 8, 16]);
  assert.deepEqual(publicRequestSnapshot(request).camera_spec, camera_spec);
  assert.equal(publicRequestSnapshot(request).camera_speed, 0);
  const pipeline = getModelPipeline({ type: 'generate_video', request });
  const graph = await pipeline.buildGraph({ job_id: 'camera-job', request }, { stageAsset: async id => {
    assert.equal(id, 'first');
    return { asset: { type: 'image' }, relativePath: 'first.png' };
  } });
  for (const level of ['high', 'low']) {
    assert.deepEqual(graph['unet_' + level], { class_type: 'UNETLoader',
      inputs: { unet_name: MODELS.wan22_fun_camera['unet_' + level], weight_dtype: 'default' } });
  }
  assert.deepEqual(graph.camera_embed, { class_type: 'Stage3DCameraEmbedding', inputs: {
    width: 864, height: 480, length: 57, speed: 0, camera_spec_json: JSON.stringify(camera_spec)
  } });
  assert.equal(graph.camera_i2v.class_type, 'WanCameraImageToVideo');
  assert.deepEqual(graph.camera_i2v.inputs.start_image, ['first_frame', 0]);
  assert.deepEqual(graph.camera_i2v.inputs.camera_conditions, ['camera_embed', 0]);
  assert.equal(graph.lora_high, undefined);
  assert.deepEqual(graph.shift_high.inputs.model, ['unet_high', 0]);
  assert.deepEqual(graph.cfg_guard_high, { class_type: 'WanSequentialCFGPatch', inputs: {
    model: ['shift_high', 0], enabled: true, stage_ready: ['unload_before_high', 0]
  } });
  assert.deepEqual(graph.sample_high.inputs.model, ['cfg_guard_high', 0]);
  assert.deepEqual([graph.sample_high.inputs.cfg, graph.sample_high.inputs.end_at_step, graph.sample_low.inputs.cfg, graph.sample_low.inputs.end_at_step],
    [3.5, 3, 1, 8]);
  assert.equal(graph.neg.inputs.text, DEFAULT_WAN22_ANIME_NEGATIVE_PROMPT);
  assert.doesNotMatch(graph.neg.inputs.text, /画作|风格|作品/);
  assert.equal(graph.save.inputs.filename_prefix, 'AgentGateway/camera-job');
  const fast = buildWan22FunCameraGraph({ imageRelativePath: 'first.png', cameraPreset: 'Pan Left', fast: true }, 'fast');
  assert.equal(fast.camera_embed.inputs.camera_pose, 'Pan Left');
  assert.equal(fast.lora_high.inputs.lora_name, MODELS.wan22_fun_camera.lora_high);
  assert.equal(fast.cfg_guard_high.inputs.enabled, false);
  assert.deepEqual(fast.sample_high.inputs.model, ['cfg_guard_high', 0]);
  assert.deepEqual([fast.sample_high.inputs.cfg, fast.sample_high.inputs.end_at_step, fast.sample_low.inputs.end_at_step], [1, 3, 6]);
});

test('camera end frame maps through the snapshot, stages a second image, and orders all three unloads', async () => {
  const input = { prompt: '环绕露脸', model_id: 'wan22_fun_camera', first_frame_asset_id: 'back',
    end_frame_asset_id: ' face ', camera_preset: 'Pan Left', priority: 50 };
  const request = mapCreationInput('generate_video', input);
  validate('generate_video', request);
  assert.deepEqual([request.asset_id, request.end_frame_asset_id, publicRequestSnapshot(request).end_frame_asset_id, request.priority],
    ['back', 'face', 'face', 50]);
  assert.throws(() => mapCreationInput('generate_video', { ...input, end_frame_asset_id: ' ' }), { code: 'INVALID_END_FRAME' });
  const job = { job_id: 'camera-pair', type: 'generate_video', request };
  const pipeline = getModelPipeline(job);
  const staged = [];
  const graph = await pipeline.buildGraph(job, { stageAsset(id) {
    staged.push(id);
    return { asset: { type: 'image' }, relativePath: id + '.png' };
  } });
  assert.deepEqual(staged, ['back', 'face']);
  assert.equal(graph.last_frame.inputs.image, 'face.png');
  assert.equal(graph.camera_i2v.class_type, 'WanCameraFirstLastToVideo');
  assert.deepEqual(graph.camera_i2v.inputs.start_image, ['first_frame', 0]);
  assert.deepEqual(graph.camera_i2v.inputs.end_image, ['last_frame', 0]);
  assert.deepEqual(graph.camera_i2v.inputs.camera_conditions, ['camera_embed', 0]);
  for (const [barrier, upstream, output, consumer, inputName] of [
    ['unload_before_high', 'camera_i2v', 2, 'sample_high', 'latent_image'],
    ['unload_before_low', 'sample_high', 0, 'sample_low', 'latent_image'],
    ['unload_before_decode', 'sample_low', 0, 'decode', 'samples']
  ]) {
    assert.deepEqual(graph[barrier], { class_type: 'WanStageMemoryUnload', inputs: { latent: [upstream, output], enabled: true } });
    assert.deepEqual(graph[consumer].inputs[inputName], [barrier, 0]);
  }
  assert.deepEqual(graph.sample_low_model.inputs, { model: ['shift_low', 0], enabled: false, stage_ready: ['unload_before_low', 0] });
  await assert.rejects(pipeline.buildGraph(job, { stageAsset: id => ({ asset: { type: id === 'face' ? 'video' : 'image' } }) }),
    /INVALID_END_FRAME/);
});

test('Wan negative prompts preserve explicit terms and detect 2D via the style snapshot across engines', () => {
  const styleSnapshot = { name: 'Creamy illustration', prompt: '' };
  assert.equal(resolveWan22NegativePrompt('portrait', 'my own negative', styleSnapshot), 'my own negative');
  for (const build of [buildWan22I2VGraph, buildWan22CinemaHybridGraph]) {
    const graph = build({ prompt: 'portrait', styleSnapshot }, '2d');
    assert.equal(graph.neg.inputs.text, DEFAULT_WAN22_ANIME_NEGATIVE_PROMPT);
  }
});

test('MMAudio maps and stages source video with separate original and Synchformer streams and checks readiness', async () => {
  const type = 'add_video_audio';
  assert.throws(() => mapCreationInput(type, { source_asset_id: ' ' }), { code: 'VIDEO_ASSET_REQUIRED' });
  const request = mapCreationInput(type, { source_asset_id: 'source', prompt: 'light rain and soft footsteps', seed: 16 });
  validate(type, request);
  assert.ok(GPU_JOB_TYPES.includes(type));
  assert.deepEqual([request.asset_id, request.model_id, request.steps, request.cfg, request.seed], ['source', 'mmaudio_v2a', 25, 4.5, 16]);
  assert.equal(publicRequestSnapshot(request).operation, type);
  const pipeline = getModelPipeline({ type, request });
  const service = { stageAsset: async id => {
    assert.equal(id, 'source');
    return { asset: { type: 'video', duration: 6.24 }, relativePath: 'source.mp4' };
  } };
  const build = options => pipeline.buildGraph({ job_id: 'audio-job', request: { ...request, ...options } }, service);
  const graph = await build();
  assert.deepEqual([graph.video_orig.class_type, graph.video_sync.class_type], ['VHS_LoadVideo', 'VHS_LoadVideo']);
  assert.deepEqual([graph.video_orig.inputs.force_rate, graph.video_sync.inputs.force_rate], [0, 25]);
  assert.deepEqual(graph.info.inputs.video_info, ['video_orig', 3]);
  assert.equal(graph.mmaudio_sample.class_type, 'MMAudioSampler');
  assert.equal(graph.mmaudio_sample.inputs.duration, 6.24);
  assert.equal(graph.mmaudio_sample.inputs.negative_prompt, DEFAULT_MMAUDIO_NEGATIVE_PROMPT);
  assert.deepEqual(graph.mmaudio_sample.inputs.images, ['video_sync', 0]);
  assert.deepEqual(graph.save.inputs.images, ['video_orig', 0]);
  assert.deepEqual(graph.save.inputs.audio, ['mmaudio_sample', 0]);
  assert.deepEqual(graph.save.inputs.frame_rate, ['info', 0]);
  assert.equal(graph.save.inputs.trim_to_audio, false);
  assert.equal((await build({ duration_sec: 3.5, negative_prompt: 'music' })).mmaudio_sample.inputs.duration, 3.5);
  assert.match((await build({ negative_prompt: 'music' })).mmaudio_sample.inputs.negative_prompt, /\bbgm, background music\b/);

  const audioSpec = MODEL_CATALOG.find(model => model.model_id === 'mmaudio_v2a');
  const info = Object.fromEntries(audioSpec.weights.nodes.map(node => [node, {}]));
  info.MMAudioModelLoader = { input: { required: { mmaudio_model: [Object.values(MODELS.video_audio)] } } };
  assert.equal(evaluateModelReadiness(info).routes.add_video_audio.available, true);
  const missing = evaluateModelReadiness({ ...info, MMAudioSampler: undefined });
  assert.equal(missing.routes.add_video_audio.available, false);
  assert.deepEqual(missing.catalog.find(model => model.model_id === 'mmaudio_v2a').missing_weights, ['node:MMAudioSampler']);
  info.MMAudioModelLoader.input.required.mmaudio_model[0].pop();
  const missingWeight = evaluateModelReadiness(info);
  assert.equal(missingWeight.routes.add_video_audio.available, false);
  assert.deepEqual(missingWeight.catalog.find(model => model.model_id === 'mmaudio_v2a').missing_weights, ['mmaudio_model:' + MODELS.video_audio.clip]);
});

test('MMAudio always suppresses music with default and custom negative prompts', () => {
  const terms = value => value.split(',').map(term => term.trim());
  const readNegative = negativePrompt => buildMMAudioVideoGraph({ videoRelativePath: 'shot.mp4', negativePrompt }, 'scene-audio')
    .mmaudio_sample.inputs.negative_prompt;
  for (const term of ['music', 'bgm', 'background music', 'cello', 'synth']) {
    assert.ok(terms(DEFAULT_MMAUDIO_NEGATIVE_PROMPT).includes(term), term);
  }
  for (const negative of [undefined, '', ' \t ']) assert.equal(readNegative(negative), DEFAULT_MMAUDIO_NEGATIVE_PROMPT);
  for (const custom of ['wind noise', 'wind noise, BGM', 'wind noise, background music']) {
    const negative = readNegative(custom);
    assert.ok(negative.startsWith(custom + ', '));
    for (const term of ['music', 'bgm', 'background music', 'soundtrack', 'score', 'melody', 'musical instruments', 'orchestral', 'synth', 'singing']) {
      assert.ok(terms(negative).includes(term), term);
    }
  }
  assert.equal(readNegative('wind noise, BACKGROUND MUSIC, BGM'), 'wind noise, BACKGROUND MUSIC, BGM');
});

test('FFmpeg hard cuts preserve the next shot’s first frame and normalize its audio', { skip: ffmpegSkip }, async t => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-hard-cut-test-'));
  const index = new AssetIndex(path.join(projectRoot, 'fixture.sqlite'), [projectRoot]);
  t.after(() => {
    index.close();
    if (path.dirname(projectRoot) !== os.tmpdir() || !path.basename(projectRoot).startsWith('stagedesk-hard-cut-test-')) throw new Error('unsafe fixture cleanup');
    fs.rmSync(projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const a = path.join(projectRoot, 'silent.mp4'), b = path.join(projectRoot, 'sound.mp4');
  await ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:r=8:d=1', '-pix_fmt', 'yuv420p', a]);
  await ffmpeg(['-y', '-f', 'lavfi', '-i', "color=c=blue:s=80x64:r=8:d=1,drawbox=w=iw:h=ih:color=lime:t=fill:enable='eq(n,0)'",
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1', '-c:a', 'aac', '-pix_fmt', 'yuv420p', b]);
  const asset_ids = [await index.indexFile(a), await index.indexFile(b)];
  for (const [trim_first_frame, expectedFrames] of [[undefined, 15], [false, 16]]) {
    const output = await concatVideos(index, { asset_ids, trim_first_frame }, { projectRoot });
    const row = await index.get(output.asset_id, { withPath: true });
    const { width, height, fps, audio } = await probeVideo(row.path);
    assert.deepEqual([width, height, fps, audio], [64, 48, 8, true]);
    const rgb = path.join(projectRoot, `${expectedFrames}.rgb`);
    const { stderr } = await ffmpeg(['-y', '-i', row.path, '-an', '-vf', 'crop=2:2:32:24', '-pix_fmt', 'rgb24', '-f', 'rawvideo', rgb]);
    assert.match(stderr, /Audio:.*48000 Hz, stereo/);
    const pixels = fs.readFileSync(rgb);
    assert.equal(pixels.length, expectedFrames * 12);
    const [r, g, bb] = pixels.subarray(8 * 12, 8 * 12 + 3);
    assert.ok(r < 20 && (trim_first_frame === false ? g > 200 && bb < 20 : bb > 200 && g < 20), 'hard cut keeps the green opening frame');
  }
});
