import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDirectRun, PROJECT_ROOT, ROOT } from './runtime.mjs';
import { createGateway } from './server.mjs';
import { CanvasStore } from './canvas-store.mjs';
import { GpuLeaseManager } from './gpu-lease.mjs';
import { evaluateModelReadiness, resolveModelForTool, MODEL_CATALOG, MODELS } from './models/registry.mjs';

test('isDirectRun resolves direct path and a junction to the same entry point identically', () => {
  const realScript = path.join(ROOT, 'server.mjs');
  const originalArgv1 = process.argv[1];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-junction-'));
  try {
    process.argv[1] = realScript;
    assert.equal(isDirectRun(pathToFileURL(realScript).href), true);

    const junctionDir = path.join(dir, 'server-link');
    fs.symlinkSync(ROOT, junctionDir, 'junction');
    const junctionScript = path.join(junctionDir, 'server.mjs');
    process.argv[1] = junctionScript;
    assert.equal(isDirectRun(pathToFileURL(realScript).href), true);
  } finally {
    process.argv[1] = originalArgv1;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('Gateway health and provider registry expose only supported providers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-arch-'));
  let resident = true;
  let stops = 0;
  const lease = new GpuLeaseManager({
    llmIdleMs: 900,
    detectLlmRunning: () => resident,
    startLlm: () => { resident = true; return { served: 'qwen' }; },
    stopLlm: () => { stops += 1; resident = false; },
  });
  const gw = createGateway({
    port: 0,
    dbFile: path.join(dir, 'assets.sqlite'),
    runDir: path.join(dir, 'runs'),
    stage2Options: { canvasStore: new CanvasStore(path.join(dir, 'canvases')) },
    gpuLease: lease,
    live: false,
    qwenMode: 'offline',
  });
  gw.aigcSvc.fetcher = async () => Response.json({});
  try {
    await gw.listen();
    await lease.switchLock;
    assert.equal(stops, 1);
    assert.equal(resident, false);
    const base = `http://127.0.0.1:${gw.server.address().port}`;
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.product, 'StageDesk');
    assert.deepEqual(health.gpu_lease, { owner: 'idle', llm_idle_ms: 900, llm_sleep_scheduled: false });

    const providers = (await (await fetch(`${base}/api/providers`)).json()).providers;
    assert.deepEqual(providers.map(p => p.id).sort(), ['mock-qwen', 'qwen']);

    assert.equal((await lease.acquireForLocalLlm()).acquired, true);
    lease.touchLlm();
  } finally {
    await gw.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
  assert.equal(stops, 2);
  assert.equal(resident, false);
});

test('Unified model registry evaluates full catalog readiness for stock models', () => {
  const mockInfo = {
    UNETLoader: {
      input: {
        required: {
          unet_name: [[
            'krea2_turbo_fp8_scaled.safetensors',
            'qwen_image_2.1_int8_convrot.safetensors',
            'z_image_turbo_nvfp4.safetensors',
            'flux-2-klein-4b-fp8.safetensors',
            'minimax_h3_fl2va_pruned_w4a8_mixed.safetensors',
            'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-high-nvfp4.safetensors',
            'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors',
            'wan2.2_fun_camera_high_noise_14B_fp8_scaled.safetensors',
            'wan2.2_fun_camera_low_noise_14B_fp8_scaled.safetensors',
            MODELS.wan22_s2v.unet,
          ]]
        }
      }
    },
    LoraLoaderModelOnly: {
      input: {
        required: {
          lora_name: [[
            'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-high-nvfp4-r64-lora.safetensors',
            'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4-r64-lora.safetensors',
            'wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
            'wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors',
            MODELS.wan22_s2v.lora_fast,
          ]]
        }
      }
    },
    UnetLoaderGGUF: {
      input: {
        required: {
          unet_name: [[
            'wan2.2_i2v_high_noise_14B_Q5_K_M.gguf',
            'Wan2.2-Fun-A14B-Control_HighNoise-Q4_K_M.gguf',
            'Wan2.2-Fun-A14B-Control_LowNoise-Q4_K_M.gguf',
          ]]
        }
      }
    },
    Wan22FunControlStartImageToVideo: {}, Stage3DCameraEmbedding: {}, WanCameraImageToVideo: {},
    WanStageMemoryUnload: {}, WanCameraFirstLastToVideo: {}, WanSequentialCFGPatch: {},
    VHS_LoadVideo: {}, VHS_VideoInfoLoaded: {}, VHS_VideoCombine: {},
    LoadAudio: {}, AudioEncoderEncode: {}, WanSoundImageToVideo: {},
    AudioEncoderLoader: { input: { required: { audio_encoder_name: [[MODELS.wan22_s2v.audio_encoder]] } } },
    MMAudioFeatureUtilsLoader: {}, MMAudioSampler: {},
    MMAudioModelLoader: { input: { required: { mmaudio_model: [[
      'mmaudio_large_44k_v2_fp16.safetensors', 'mmaudio_vae_44k_fp16.safetensors',
      'mmaudio_synchformer_fp16.safetensors', 'apple_DFN5B-CLIP-ViT-H-14-384_fp16.safetensors'
    ]] } } },
    UpscaleModelLoader: {
      input: {
        required: {
          model_name: [[
            '2xNomosUni_esrgan_multijpg.safetensors'
          ]]
        }
      }
    },
    CLIPLoader: {
      input: {
        required: {
          clip_name: [[
            'qwen3vl_4b_fp8_scaled.safetensors',
            'qwen3vl_8b_w4a8.safetensors',
            'qwen3_4b_z_image_bf16.safetensors',
            'qwen_3_4b.safetensors',
            'qwen3vl_4b_int8_convrot.safetensors',
            'umt5_xxl_int8_convrot.safetensors',
          ]]
        }
      }
    },
    VAELoader: {
      input: {
        required: {
          vae_name: [[
            'qwen_image_vae.safetensors',
            'qwen_image_2.1_vae_bf16.safetensors',
            'ae.safetensors',
            'flux2-vae.safetensors',
            'minimax_h3_video_vae_int8_convrot.safetensors',
            'wan_2.1_vae.safetensors',
          ]]
        }
      }
    },
    SeedVR2LoadDiTModel: { input: { required: { model: [null, { options: ['seedvr2_ema_3b-Q4_K_M.gguf'] }] } } },
    SeedVR2LoadVAEModel: { input: { required: { model: [null, { options: ['ema_vae_fp16.safetensors'] }] } } },
    ClipProjApply: { input: { required: { projection: [['mmh3-4b-ClipProj-v3-mlp.safetensors']] } } },
    VOSR2ModelLoader: { input: { required: {} } }
  };

  const { routes, catalog } = evaluateModelReadiness(mockInfo, { ttsReady: true, ffmpegReady: true });
  assert.equal(catalog.length, MODEL_CATALOG.length);
  for (const item of catalog) {
    assert.equal(item.available, true, `Expected ${item.model_id} to be available, missing: ${item.missing_weights.join(', ')}`);
  }
  assert.equal(routes.krea2_image.available, true);
  assert.equal(routes.vosr2_image.available, true);
  assert.equal(routes.upscale_video.available, true);
  assert.equal(routes.generate_video.enabled, true);
  assert.equal(routes.generate_video.available, true);
  assert.deepEqual(catalog.filter(model => model.mode === 'video' && !model.hidden).map(model => model.model_id).sort(),
    ['wan22_cinema_i2v', 'wan22_fun_camera', 'wan22_fun_control', 'wan22_s2v']);
  assert.equal(routes.wan22_cinema.available, true);
  assert.equal(routes.wan22_fun_control.available, true);
  assert.equal(routes.wan22_fun_camera.available, true);
  assert.equal(catalog.find(model => model.model_id === 'wan22_fun_camera').capabilities.end_frame, true);
  const funControl = catalog.find(model => model.model_id === 'wan22_fun_control').capabilities;
  assert.deepEqual([funControl.end_frame, funControl.reference_image, funControl.max_reference_images], [true, true, 3]);
  assert.equal(evaluateModelReadiness({ ...mockInfo, WanStageMemoryUnload: undefined }).routes.wan22_s2v.available, false);
  assert.equal(evaluateModelReadiness({ ...mockInfo, WanCameraFirstLastToVideo: undefined }).routes.wan22_fun_camera.available, false);
  assert.equal(routes.add_video_audio.available, true);
  assert.equal(routes.generate_speech.available, true);
  assert.equal(routes.wan22_s2v.available, true);
  assert.equal(routes.mux_video_audio.available, true);
  for (const name of ['Wan22FunControlStartImageToVideo', 'VHS_LoadVideo']) {
    const withoutNode = { ...mockInfo, [name]: undefined };
    const missing = evaluateModelReadiness(withoutNode);
    assert.equal(missing.routes.wan22_fun_control.available, false);
    assert.ok(missing.catalog.find(model => model.model_id === 'wan22_fun_control').missing_weights.includes('node:' + name));
    assert.equal(missing.routes.wan22_cinema.available, true);
  }
  assert.equal(routes.upscale_video_fast.available, true);
  assert.equal(resolveModelForTool('generate_video', {}).model_id, 'wan22_cinema_i2v');
  const withoutCinema = structuredClone(mockInfo);
  withoutCinema.UnetLoaderGGUF.input.required.unet_name[0] = mockInfo.UnetLoaderGGUF.input.required.unet_name[0]
    .filter(name => !name.startsWith('wan2.2_i2v_high_noise'));
  assert.equal(evaluateModelReadiness(withoutCinema).routes.generate_video.available, false);
  assert.equal(resolveModelForTool('generate_image', {})?.model_id, 'qwen21_stock_t2i');
  assert.equal(resolveModelForTool('edit_image', {})?.model_id, 'qwen21_stock_edit');
  assert.equal(resolveModelForTool('generate_image', { model_id: 'unknown_bad_model' }), null);
  assert.ok(fs.existsSync(PROJECT_ROOT));
});

test('POST /api/jobs/:id/regenerate supports generate_video with a fresh seed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-regen-video-'));
  const gw = createGateway({
    port: 0,
    dbFile: path.join(dir, 'assets.sqlite'),
    runDir: path.join(dir, 'runs'),
    stage2Options: { canvasStore: new CanvasStore(path.join(dir, 'canvases')) },
    gpuLease: new GpuLeaseManager({ enabled: false }),
    live: true,
    qwenMode: 'offline',
  });
  // Prevent background scheduler from trying to hit ComfyUI during unit test.
  gw.aigcSvc.triggerQueueScheduler = async () => {};
  try {
    await gw.listen();
    const base = `http://127.0.0.1:${gw.server.address().port}`;
    const ws = (await (await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Video Regen', scope: 'work' })
    })).json()).workspace;

    const first = await gw.aigcSvc.video({
      prompt: 'waves on shore',
      width: 608,
      height: 352,
      frames: 124,
      fps: 24,
      steps: 9,
      seed: 111,
      model_id: 'minimax_h3_standard',
      aspect_ratio: '16:9',
      resolution: '360p'
    }, { workspace_id: ws.workspace_id, source_scope: 'work' });
    assert.equal(first.ok, true);

    const regenRes = await fetch(`${base}/api/jobs/${first.job_id}/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace_id: ws.workspace_id })
    });
    assert.equal(regenRes.status, 202);
    const regen = await regenRes.json();
    assert.equal(regen.ok, true);
    assert.equal(regen.tool, 'generate_video');
    assert.notEqual(regen.job_id, first.job_id);
  } finally {
    await gw.shutdown();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
