import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { INPUTS_DIR, defaultComfyRoot, FFMPEG_BIN } from '../runtime.mjs';
import { kreaModelById, isKreaModel, resolveKreaLoraSelections } from '../krea-registry.mjs';
import { MODELS } from '../models/registry.mjs';
import { normalizeStage3DSpec, STAGE3D_CAMERA_PRESETS } from '../stage3d-spec.mjs';
import { probeVideo } from '../video-chain.mjs';

export function buildZImageGraph({ prompt, width = 1024, height = 1024, seed = 42 }, id) {
  return {
    unet: { class_type: 'UNETLoader', inputs: { unet_name: MODELS.generate_image.unet, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: MODELS.generate_image.clip, type: 'lumina2', device: 'cpu' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: MODELS.generate_image.vae } },
    pos: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: prompt } },
    neg: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['pos', 0] } },
    latent: { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } },
    sampling: { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['unet', 0], shift: 3 } },
    sample: { class_type: 'KSampler', inputs: { model: ['sampling', 0], positive: ['pos', 0], negative: ['neg', 0], latent_image: ['latent', 0], seed, steps: 8, cfg: 1, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1 } },
    decode: { class_type: 'VAEDecode', inputs: { samples: ['sample', 0], vae: ['vae', 0] } },
    save: { class_type: 'SaveImage', inputs: { images: ['decode', 0], filename_prefix: `AgentGateway/${id}` } }
  };
}

/** Build the existing Krea 2 topology, with native model-only LoRA loading. */
export function buildKrea2T2IGraph({ model_id = 'krea2_turbo', prompt, width = 1024, height = 1024, seed = 42, loras = [] }, id) {
  const krea = kreaModelById(model_id);
  if (!krea) throw new Error('KREA_MODEL_UNSUPPORTED');
  const graph = {
    unet: { class_type: 'UNETLoader', inputs: { unet_name: krea.unet, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: krea.encoder, type: krea.clip_type, device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: krea.vae } },
    pos: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: prompt } },
    neg: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['pos', 0] } },
    latent: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    sample: {
      class_type: 'KSampler',
      inputs: {
        model: ['unet', 0], positive: ['pos', 0], negative: ['neg', 0], latent_image: ['latent', 0],
        seed, steps: krea.steps, cfg: krea.cfg, sampler_name: krea.sampler, scheduler: krea.scheduler, denoise: 1
      }
    },
    decode: { class_type: 'VAEDecode', inputs: { samples: ['sample', 0], vae: ['vae', 0] } },
    save: { class_type: 'SaveImage', inputs: { images: ['decode', 0], filename_prefix: `AgentGateway/${id}` } }
  };
  graph.sample.inputs.model = appendLoraChain(graph, ['unet', 0], loras, 'krea_lora');
  return graph;
}

export function appendLoraChain(graph, baseModelOutput, loras = [], prefix = 'lora') {
  let modelOutput = baseModelOutput;
  for (const [index, lora] of loras.entries()) {
    const nodeId = `${prefix}_${index + 1}`;
    graph[nodeId] = {
      class_type: 'LoraLoaderModelOnly',
      inputs: { model: modelOutput, lora_name: lora.comfy_name, strength_model: lora.strength }
    };
    modelOutput = [nodeId, 0];
  }
  return modelOutput;
}

export function buildQwen21T2IGraph({ prompt, width = 1024, height = 1024, seed = 42, steps = 20, referenceImagePaths = [], loras = [] }, id) {
  const graph = {
    unet: { class_type: 'UNETLoader', inputs: { unet_name: MODELS.qwen21_image.unet, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: MODELS.qwen21_image.clip_stock, type: 'qwen_image', device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: MODELS.qwen21_image.vae } },
    text: { class_type: 'TextEncodeQwenImage21', inputs: { clip: ['clip', 0], prompt, negative_prompt: '', resolution: 1024 } },
    latent: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } }
  };
  const modelOut = appendLoraChain(graph, ['unet', 0], loras, 'qwen_lora');
  let sampleModel = modelOut;
  if (referenceImagePaths.length) {
    graph.cache = { class_type: 'QwenImage21Cache', inputs: { model: modelOut, device: 'auto', dtype: 'default' } };
    sampleModel = ['cache', 0];
  }
  graph.sample = { class_type: 'KSampler', inputs: { model: sampleModel, positive: ['text', 0], negative: ['text', 1], latent_image: ['latent', 0], seed, steps, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } };
  graph.decode = { class_type: 'VAEDecode', inputs: { samples: ['sample', 0], vae: ['vae', 0] } };
  graph.save = { class_type: 'SaveImage', inputs: { images: ['decode', 0], filename_prefix: `AgentGateway/${id}` } };
  if (referenceImagePaths.length) {
    graph.text.inputs.vae = ['vae', 0];
    referenceImagePaths.forEach((imagePath, index) => {
      const nodeId = `reference_${index + 1}`;
      graph[nodeId] = { class_type: 'LoadImage', inputs: { image: imagePath } };
      graph.text.inputs[`images.image_${index + 1}`] = [nodeId, 0];
    });
  }
  return graph;
}

export async function validateImageReferences(refs, useQwen21, getAsset) {
  if (!Array.isArray(refs) || refs.length > 6 || refs.some(id => typeof id !== 'string' || !id)) throw new Error('INVALID_REFERENCE_ASSETS');
  if (refs.length && !useQwen21) throw new Error('REFERENCE_MODEL_UNSUPPORTED');
  for (const id of refs) {
    const asset = await getAsset(id);
    if (!asset) throw new Error('ASSET_NOT_FOUND: ' + id);
    if (asset.type !== 'image') throw new Error('REFERENCE_ASSET_NOT_IMAGE: ' + id);
  }
}

export function buildQwen21EditGraph({ imageRelativePath, prompt, width = 1024, height = 1024, seed = 42, steps = 20, loras = [] }, id) {
  const graph = {
    image: { class_type: 'LoadImage', inputs: { image: imageRelativePath } },
    image_ratio: { class_type: 'ImageScale', inputs: { image: ['image', 0], upscale_method: 'lanczos', width, height, crop: 'center' } },
    unet: { class_type: 'UNETLoader', inputs: { unet_name: MODELS.qwen21_image.unet, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: MODELS.qwen21_image.clip_stock, type: 'qwen_image', device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: MODELS.qwen21_image.vae } },
    text: { class_type: 'TextEncodeQwenImage21', inputs: { clip: ['clip', 0], 'images.image_1': ['image_ratio', 0], vae: ['vae', 0], prompt, negative_prompt: '', resolution: 0 } }
  };
  const cacheInput = appendLoraChain(graph, ['unet', 0], loras, 'qwen_lora');
  graph.cache = { class_type: 'QwenImage21Cache', inputs: { model: cacheInput, device: 'auto', dtype: 'default' } };
  graph.sample = { class_type: 'KSampler', inputs: { model: ['cache', 0], positive: ['text', 0], negative: ['text', 1], latent_image: ['text', 2], seed, steps, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } };
  graph.decode = { class_type: 'VAEDecode', inputs: { samples: ['sample', 0], vae: ['vae', 0] } };
  graph.save = { class_type: 'SaveImage', inputs: { images: ['decode', 0], filename_prefix: `AgentGateway/${id}` } };
  return graph;
}

export function buildKleinEditGraph({ imageRelativePath, prompt, steps = 4, seed = 42 }, id) {
  const clipName = MODELS.edit_image.clip_stock;
  return {
    img: { class_type: 'LoadImage', inputs: { image: imageRelativePath } },
    scale: { class_type: 'ImageScaleToTotalPixels', inputs: { image: ['img', 0], upscale_method: 'nearest-exact', megapixels: 1, resolution_steps: 1 } },
    size: { class_type: 'GetImageSize', inputs: { image: ['scale', 0] } },
    unet: { class_type: 'UNETLoader', inputs: { unet_name: MODELS.edit_image.unet, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: clipName, type: 'flux2', device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: MODELS.edit_image.vae } },
    enc: { class_type: 'VAEEncode', inputs: { pixels: ['scale', 0], vae: ['vae', 0] } },
    pos_text: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: prompt } },
    neg0: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['pos_text', 0] } },
    refp: { class_type: 'ReferenceLatent', inputs: { conditioning: ['pos_text', 0], latent: ['enc', 0] } },
    refn: { class_type: 'ReferenceLatent', inputs: { conditioning: ['neg0', 0], latent: ['enc', 0] } },
    latent: { class_type: 'EmptyFlux2LatentImage', inputs: { width: ['size', 0], height: ['size', 1], batch_size: 1 } },
    sched: { class_type: 'Flux2Scheduler', inputs: { steps: steps || 4, width: ['size', 0], height: ['size', 1] } },
    guider: { class_type: 'CFGGuider', inputs: { model: ['unet', 0], positive: ['refp', 0], negative: ['refn', 0], cfg: 1 } },
    noise: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    sampler_sel: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    samp: {
      class_type: 'SamplerCustomAdvanced',
      inputs: {
        noise: ['noise', 0],
        guider: ['guider', 0],
        sampler: ['sampler_sel', 0],
        sigmas: ['sched', 0],
        latent_image: ['latent', 0]
      }
    },
    decode: { class_type: 'VAEDecode', inputs: { samples: ['samp', 0], vae: ['vae', 0] } },
    save: { class_type: 'SaveImage', inputs: { images: ['decode', 0], filename_prefix: `AgentGateway/${id}` } }
  };
}

export function buildKleinMaskEditGraph({ imageRelativePath, maskRelativePath, prompt, steps = 4, seed = 42 }, id) {
  const clipName = MODELS.edit_image.clip_stock;
  return {
    img: { class_type: 'LoadImage', inputs: { image: imageRelativePath } },
    mask: { class_type: 'LoadImageMask', inputs: { image: maskRelativePath, channel: 'alpha' } },
    scale: { class_type: 'ImageScaleToTotalPixels', inputs: { image: ['img', 0], upscale_method: 'nearest-exact', megapixels: 1, resolution_steps: 1 } },
    size: { class_type: 'GetImageSize', inputs: { image: ['scale', 0] } },
    mask_img: { class_type: 'MaskToImage', inputs: { mask: ['mask', 0] } },
    mask_scaled: { class_type: 'ImageScale', inputs: { image: ['mask_img', 0], upscale_method: 'nearest-exact', width: ['size', 0], height: ['size', 1], crop: 'disabled' } },
    mask_out: { class_type: 'ImageToMask', inputs: { image: ['mask_scaled', 0], channel: 'red' } },
    unet: { class_type: 'UNETLoader', inputs: { unet_name: MODELS.edit_image.unet, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: clipName, type: 'flux2', device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: MODELS.edit_image.vae } },
    enc: { class_type: 'VAEEncodeForInpaint', inputs: { pixels: ['scale', 0], vae: ['vae', 0], mask: ['mask_out', 0], grow_mask_by: 6 } },
    pos_text: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: prompt } },
    neg0: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['pos_text', 0] } },
    refp: { class_type: 'ReferenceLatent', inputs: { conditioning: ['pos_text', 0], latent: ['enc', 0] } },
    refn: { class_type: 'ReferenceLatent', inputs: { conditioning: ['neg0', 0], latent: ['enc', 0] } },
    latent: { class_type: 'EmptyFlux2LatentImage', inputs: { width: ['size', 0], height: ['size', 1], batch_size: 1 } },
    sched: { class_type: 'Flux2Scheduler', inputs: { steps: steps || 4, width: ['size', 0], height: ['size', 1] } },
    guider: { class_type: 'CFGGuider', inputs: { model: ['unet', 0], positive: ['refp', 0], negative: ['refn', 0], cfg: 1 } },
    noise: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    sampler_sel: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    samp: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['noise', 0], guider: ['guider', 0], sampler: ['sampler_sel', 0], sigmas: ['sched', 0], latent_image: ['latent', 0] } },
    decode: { class_type: 'VAEDecode', inputs: { samples: ['samp', 0], vae: ['vae', 0] } },
    composite: { class_type: 'ImageCompositeMasked', inputs: { destination: ['scale', 0], source: ['decode', 0], x: 0, y: 0, resize_source: false, mask: ['mask_out', 0] } },
    save: { class_type: 'SaveImage', inputs: { images: ['composite', 0], filename_prefix: `AgentGateway/${id}` } }
  };
}

export function buildVOSR2UpscaleGraph({ imageRelativePath, scale = 2, seed = 42 }, id) {
  const upscaleFactor = Number(scale) === 4 ? 4 : 2;
  return {
    img: { class_type: 'LoadImage', inputs: { image: imageRelativePath } },
    loader: { class_type: 'VOSR2ModelLoader', inputs: { model: 'VOSR2', dtype: 'default' } },
    upscale: {
      class_type: 'VOSR2Upscale',
      inputs: {
        model: ['loader', 0],
        image: ['img', 0],
        upscale: upscaleFactor,
        seed,
        color_alignment: 'wavelet',
        tile_size: 0,
        tile_overlap: 32,
        vae_tile_size: 1024,
        vae_tile_overlap: 32
      }
    },
    save: { class_type: 'SaveImage', inputs: { images: ['upscale', 0], filename_prefix: `AgentGateway/${id}` } }
  };
}

export function buildSeedVR2UpscaleGraph({ imageRelativePath, target_resolution = 1024, seed = 42 }, id) {
  return {
    img: { class_type: 'LoadImage', inputs: { image: imageRelativePath } },
    dit: {
      class_type: 'SeedVR2LoadDiTModel',
      inputs: {
        model: MODELS.upscale_image.dit,
        device: 'cuda:0',
        blocks_to_swap: 32,
        swap_io_components: true,
        offload_device: 'cpu',
        attention_mode: 'sdpa'
      }
    },
    vae: {
      class_type: 'SeedVR2LoadVAEModel',
      inputs: {
        model: MODELS.upscale_image.vae,
        device: 'cuda:0',
        encode_tiled: true,
        encode_tile_size: 1024,
        decode_tiled: true,
        decode_tile_size: 1024,
        offload_device: 'cpu'
      }
    },
    upscale: {
      class_type: 'SeedVR2VideoUpscaler',
      inputs: {
        image: ['img', 0],
        dit: ['dit', 0],
        vae: ['vae', 0],
        seed,
        resolution: target_resolution,
        max_resolution: 0,
        batch_size: 1,
        uniform_batch_size: false,
        color_correction: 'lab',
        offload_device: 'cpu'
      }
    },
    save: { class_type: 'SaveImage', inputs: { images: ['upscale', 0], filename_prefix: `AgentGateway/${id}` } }
  };
}

export function videoHasAudio(filePath) {
  try {
    const res = spawnSync(FFMPEG_BIN, ['-i', filePath], { encoding: 'utf8' });
    const combined = (res.stdout || '') + (res.stderr || '');
    return combined.includes('Audio:');
  } catch {
    return false;
  }
}

export function buildSeedVR2VideoUpscaleGraph({ videoRelativePath, target_resolution = 720, seed = 42, has_audio = false }, id) {
  const saveInputs = {
    images: ['upscale', 0],
    frame_rate: ['info', 0],
    loop_count: 0,
    filename_prefix: `AgentGateway/${id}`,
    format: 'video/h264-mp4',
    pingpong: false,
    save_output: true,
    pix_fmt: 'yuv420p',
    crf: 19,
    save_metadata: true,
    trim_to_audio: false
  };
  if (has_audio) {
    saveInputs.audio = ['load', 2];
  }
  return {
    load: {
      class_type: 'VHS_LoadVideo',
      inputs: {
        video: videoRelativePath,
        force_rate: 0,
        custom_width: 0,
        custom_height: 0,
        frame_load_cap: 0,
        skip_first_frames: 0,
        select_every_nth: 1,
        format: 'None'
      }
    },
    info: {
      class_type: 'VHS_VideoInfoLoaded',
      inputs: {
        video_info: ['load', 3]
      }
    },
    dit: {
      class_type: 'SeedVR2LoadDiTModel',
      inputs: {
        model: MODELS.upscale_video?.dit || MODELS.upscale_image.dit,
        device: 'cuda:0',
        blocks_to_swap: 32,
        swap_io_components: true,
        offload_device: 'cpu',
        cache_model: true,
        attention_mode: 'sageattn'
      }
    },
    vae: {
      class_type: 'SeedVR2LoadVAEModel',
      inputs: {
        model: MODELS.upscale_video?.vae || MODELS.upscale_image.vae,
        device: 'cuda:0',
        encode_tiled: true,
        encode_tile_size: 1024,
        encode_tile_overlap: 128,
        decode_tiled: true,
        decode_tile_size: 768,
        decode_tile_overlap: 128,
        tile_debug: 'false',
        offload_device: 'cpu',
        cache_model: false
      }
    },
    upscale: {
      class_type: 'SeedVR2VideoUpscaler',
      inputs: {
        image: ['load', 0],
        dit: ['dit', 0],
        vae: ['vae', 0],
        seed,
        resolution: target_resolution,
        max_resolution: 0,
        batch_size: 5,
        uniform_batch_size: true,
        color_correction: 'lab',
        temporal_overlap: 0,
        prepend_frames: 0,
        input_noise_scale: 0.0,
        latent_noise_scale: 0.0,
        offload_device: 'cpu',
        enable_debug: false
      }
    },
    save: {
      class_type: 'VHS_VideoCombine',
      inputs: saveInputs
    }
  };
}

const RIFE_MODEL_NAME = 'rife_v4.26.safetensors';

export function buildFastVideoUpscaleGraph({
  videoRelativePath,
  scale = 2,
  has_audio = false,
  interpolate = false,
  source_fps = 16,
  interp_model = RIFE_MODEL_NAME
}, id) {
  const upscaleFactor = Number(scale) === 4 ? 4 : 2;
  const upscaledRef = upscaleFactor === 4 ? ['upscale_2', 0] : ['upscale_1', 0];
  const doInterpolate = Boolean(interpolate);
  const finalImagesRef = doInterpolate ? ['interpolate', 0] : upscaledRef;
  const safeSourceFps = Number.isFinite(Number(source_fps)) && Number(source_fps) > 0 ? Number(source_fps) : 16;
  const saveInputs = {
    images: finalImagesRef,
    frame_rate: doInterpolate ? Number((safeSourceFps * 2).toFixed(3)) : ['info', 0],
    loop_count: 0,
    filename_prefix: `AgentGateway/${id}`,
    format: 'video/h264-mp4',
    pingpong: false,
    save_output: true,
    pix_fmt: 'yuv420p',
    crf: 18,
    save_metadata: true,
    trim_to_audio: false
  };
  if (has_audio) {
    saveInputs.audio = ['load', 2];
  }
  const graph = {
    load: {
      class_type: 'VHS_LoadVideo',
      inputs: {
        video: videoRelativePath,
        force_rate: 0,
        custom_width: 0,
        custom_height: 0,
        frame_load_cap: 0,
        skip_first_frames: 0,
        select_every_nth: 1,
        format: 'None'
      }
    },
    info: {
      class_type: 'VHS_VideoInfoLoaded',
      inputs: {
        video_info: ['load', 3]
      }
    },
    upscale_model: {
      class_type: 'UpscaleModelLoader',
      inputs: {
        model_name: MODELS.upscale_video_fast.model
      }
    },
    upscale_1: {
      class_type: 'ImageUpscaleWithModel',
      inputs: {
        upscale_model: ['upscale_model', 0],
        image: ['load', 0]
      }
    }
  };
  if (upscaleFactor === 4) {
    graph.upscale_2 = {
      class_type: 'ImageUpscaleWithModel',
      inputs: {
        upscale_model: ['upscale_model', 0],
        image: ['upscale_1', 0]
      }
    };
  }
  if (doInterpolate) {
    graph.interp_model = {
      class_type: 'FrameInterpolationModelLoader',
      inputs: {
        model_name: interp_model
      }
    };
    graph.interpolate = {
      class_type: 'FrameInterpolate',
      inputs: {
        interp_model: ['interp_model', 0],
        images: upscaledRef,
        multiplier: 2
      }
    };
  }
  graph.save = {
    class_type: 'VHS_VideoCombine',
    inputs: saveInputs
  };
  return graph;
}

export const DEFAULT_WAN22_NEGATIVE_PROMPT = '色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走，画面闪烁，油腻塑料感，3D僵硬建模';
export const DEFAULT_WAN22_ANIME_NEGATIVE_PROMPT = '3D渲染，CGI，写实摄影，真人皮肤质感，油腻塑料感，Unreal Engine，Blender建模，方块低模，生硬棱角，过曝发灰，色调艳丽，细节模糊不清，字幕，水印，静止不动的画面，画面闪烁，肢体变形，畸形手部，多余手指，人物串脸，低质量，最差质量，JPEG压缩残留';
export const DEFAULT_MMAUDIO_NEGATIVE_PROMPT = 'music, bgm, background music, soundtrack, score, melody, musical instruments, orchestral, cello, violin, piano, synth, synthesizer, guitar, drums, singing, vocals, speech, human voice, talking, distorted audio, harsh static noise, clipping';
const MMAUDIO_MUSIC_NEGATIVE_PROMPT = 'music, bgm, background music, soundtrack, score, melody, musical instruments, orchestral, synth, singing';

export function buildMMAudioVideoGraph({ videoRelativePath, prompt = '', negativePrompt = '', duration = 5, steps = 25, cfg = 4.5, seed = 42 }, id) {
  if (!videoRelativePath) throw new Error('VIDEO_ASSET_REQUIRED');
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 5;
  const safeSteps = Number.isInteger(steps) && steps > 0 ? steps : 25;
  const safeCfg = Number.isFinite(cfg) && cfg >= 0 ? cfg : 4.5;
  const safeSeed = Number.isSafeInteger(seed) && seed >= 0 ? seed : 42;
  const customNegative = String(negativePrompt || '').trim();
  const negText = !customNegative ? DEFAULT_MMAUDIO_NEGATIVE_PROMPT
    : /\bbackground music\b/i.test(customNegative) && /\bbgm\b/i.test(customNegative) ? customNegative
      : `${customNegative}, ${MMAUDIO_MUSIC_NEGATIVE_PROMPT}`;
  const weights = MODELS.video_audio;
  const load = forceRate => ({ class_type: 'VHS_LoadVideo', inputs: {
    video: videoRelativePath, force_rate: forceRate, custom_width: 0, custom_height: 0,
    frame_load_cap: 0, skip_first_frames: 0, select_every_nth: 1, format: 'None'
  } });
  return {
    video_orig: load(0),
    info: { class_type: 'VHS_VideoInfoLoaded', inputs: { video_info: ['video_orig', 3] } },
    video_sync: load(25),
    mmaudio_model: { class_type: 'MMAudioModelLoader', inputs: { mmaudio_model: weights.model, base_precision: 'fp16' } },
    mmaudio_features: { class_type: 'MMAudioFeatureUtilsLoader', inputs: {
      vae_model: weights.vae, synchformer_model: weights.synchformer, clip_model: weights.clip, mode: '44k', precision: 'fp16'
    } },
    mmaudio_sample: { class_type: 'MMAudioSampler', inputs: {
      mmaudio_model: ['mmaudio_model', 0], feature_utils: ['mmaudio_features', 0], images: ['video_sync', 0],
      duration: safeDuration, steps: safeSteps, cfg: safeCfg, seed: safeSeed,
      prompt: String(prompt || ''), negative_prompt: negText, mask_away_clip: false, force_offload: true
    } },
    save: { class_type: 'VHS_VideoCombine', inputs: {
      images: ['video_orig', 0], audio: ['mmaudio_sample', 0], frame_rate: ['info', 0], loop_count: 0,
      filename_prefix: `AgentGateway/${id}`, format: 'video/h264-mp4', pix_fmt: 'yuv420p', crf: 18,
      save_metadata: true, trim_to_audio: false, pingpong: false, save_output: true
    } }
  };
}

export function resolveWan22NegativePrompt(prompt, negativePrompt, styleSnapshot) {
  if (typeof negativePrompt === 'string' && negativePrompt.trim()) return negativePrompt;
  const anime = /插画|国漫|奶油|厚涂|动漫|二次元|赛璐璐|水彩|手绘|2d|anime|illustration|cel[- ]?shaded/i;
  return [prompt, styleSnapshot?.name, styleSnapshot?.prompt].some(text => anime.test(text ?? ''))
    ? DEFAULT_WAN22_ANIME_NEGATIVE_PROMPT : DEFAULT_WAN22_NEGATIVE_PROMPT;
}

export function wan22SpeechFrames(audioDuration) {
  return Number.isFinite(audioDuration) && audioDuration > 0
    ? Math.max(33, Math.min(113, Math.round((audioDuration * 16 - 1) / 4) * 4 + 1))
    : 81;
}

export function buildWan22S2VGraph({
  prompt, negativePrompt, styleSnapshot, imageRelativePath, audioRelativePath, audioDuration,
  width = 864, height = 480, fast = false, seed = 42
}, id) {
  if (!imageRelativePath) throw new Error('FIRST_FRAME_REQUIRED');
  if (!audioRelativePath) throw new Error('SPEECH_AUDIO_REQUIRED');
  const weights = MODELS.wan22_s2v;
  return {
    unet: { class_type: 'UNETLoader', inputs: { unet_name: weights.unet, weight_dtype: 'default' } },
    lora: { class_type: 'LoraLoaderModelOnly', inputs: { model: ['unet', 0], lora_name: weights.lora_fast, strength_model: 1 } },
    shift: { class_type: 'ModelSamplingSD3', inputs: { model: ['lora', 0], shift: 5 } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: weights.clip, type: 'wan', device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: weights.vae } },
    pos: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: prompt } },
    neg: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: resolveWan22NegativePrompt(prompt, negativePrompt, styleSnapshot) } },
    first_frame: { class_type: 'LoadImage', inputs: { image: imageRelativePath } },
    audio_load: { class_type: 'LoadAudio', inputs: { audio: audioRelativePath } },
    audio_enc_loader: { class_type: 'AudioEncoderLoader', inputs: { audio_encoder_name: weights.audio_encoder } },
    audio_enc: { class_type: 'AudioEncoderEncode', inputs: { audio_encoder: ['audio_enc_loader', 0], audio: ['audio_load', 0] } },
    s2v: { class_type: 'WanSoundImageToVideo', inputs: {
      positive: ['pos', 0], negative: ['neg', 0], vae: ['vae', 0], width, height,
      length: wan22SpeechFrames(audioDuration), batch_size: 1, audio_encoder_output: ['audio_enc', 0], ref_image: ['first_frame', 0]
    } },
    unload_before_sample: { class_type: 'WanStageMemoryUnload', inputs: { latent: ['s2v', 2], enabled: true } },
    sample_model: { class_type: 'WanSequentialCFGPatch', inputs: {
      model: ['shift', 0], enabled: false, stage_ready: ['unload_before_sample', 0]
    } },
    sample: { class_type: 'KSampler', inputs: {
      model: ['sample_model', 0], positive: ['s2v', 0], negative: ['s2v', 1], latent_image: ['unload_before_sample', 0],
      seed, steps: fast ? 4 : 6, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1
    } },
    unload_before_decode: { class_type: 'WanStageMemoryUnload', inputs: { latent: ['sample', 0], enabled: true } },
    decode: { class_type: 'VAEDecodeTiled', inputs: {
      samples: ['unload_before_decode', 0], vae: ['vae', 0], tile_size: 1024, overlap: 64, temporal_size: 256, temporal_overlap: 8
    } },
    save: { class_type: 'VHS_VideoCombine', inputs: {
      images: ['decode', 0], audio: ['audio_load', 0], frame_rate: 16, loop_count: 0,
      filename_prefix: `AgentGateway/${id}`, format: 'video/h264-mp4', pix_fmt: 'yuv420p', crf: 18,
      save_metadata: true, trim_to_audio: false, pingpong: false, save_output: true
    } }
  };
}

const comfyCameraPresets = ['Static', 'Pan Up', 'Pan Down', 'Pan Left', 'Pan Right', 'Zoom In', 'Zoom Out', 'Anti Clockwise (ACW)', 'ClockWise (CW)'];

export function resolveWanCameraCondition(cameraSpec, cameraPreset) {
  if (cameraSpec !== undefined && cameraSpec !== null) {
    const { camera } = normalizeStage3DSpec({ camera: cameraSpec });
    if (cameraSpec.preset && cameraSpec.to === undefined) return { cameraSpec: camera };
    if (cameraSpec.fov === undefined && cameraSpec.focalLength !== undefined) return { cameraSpec: { ...cameraSpec, fov: camera.fov } };
    return { cameraSpec };
  }
  const preset = String(cameraPreset ?? '').trim();
  const builtIn = comfyCameraPresets.find(name => name.toLowerCase() === preset.toLowerCase());
  if (builtIn) return { cameraPreset: builtIn };
  const snakePreset = preset.toLowerCase().replace(/[\s-]+/g, '_');
  if (STAGE3D_CAMERA_PRESETS.includes(snakePreset)) return { cameraSpec: normalizeStage3DSpec({ camera: { preset: snakePreset } }).camera };
  throw Object.assign(new Error('Wan 2.2 3D 运镜需要有效的相机轨迹或运镜预设'), { status: 400, code: preset ? 'INVALID_CAMERA_PRESET' : 'CAMERA_SPEC_REQUIRED' });
}

export function buildWan22CinemaHybridGraph(options, id) {
  const steps = options.steps ?? 12;
  const highSteps = options.fast ? undefined : (options.highSteps ?? (steps >= 16 ? 6 : 4));
  return buildWan22HybridGraph({
    ...options, controlVideoRelativePath: undefined, steps, highSteps,
    handoffSigma: !options.fast && steps === 16 && highSteps === 6 ? 0.893 : undefined,
    weights: MODELS.wan22_cinema
  }, id);
}

function resolveMotionAmplitude(value) {
  return Number.isFinite(value) && value >= 1 && value <= 1.5 ? value : 1;
}

function wanImageConditioning(inputs, motionAmplitude) {
  const amp = resolveMotionAmplitude(motionAmplitude);
  if (inputs.start_image && amp > 1) {
    return { class_type: 'Wan22MotionImageToVideo', inputs: { ...inputs, motion_amplitude: amp } };
  }
  return { class_type: 'WanImageToVideo', inputs };
}

export function buildWan22FunControlGraph(options, id) {
  if (!options.controlVideoRelativePath) throw new Error('CONTROL_VIDEO_REQUIRED');
  return buildWan22HybridGraph({ ...options, steps: options.steps ?? 8, highSteps: options.fast ? undefined : 3, weights: MODELS.wan22_fun_control }, id);
}

export function buildWan22FunCameraGraph(options, id) {
  if (!options.imageRelativePath) throw new Error('FIRST_FRAME_REQUIRED');
  const camera = resolveWanCameraCondition(options.cameraSpec, options.cameraPreset);
  return buildWan22HybridGraph({ ...options, camera, controlVideoRelativePath: undefined,
    steps: options.fast ? 6 : 8, highSteps: 3, weights: MODELS.wan22_fun_camera }, id);
}

function buildWan22HybridGraph({
  prompt,
  negativePrompt = '',
  styleSnapshot,
  imageRelativePath = null,
  endImageRelativePath,
  refImageRelativePath,
  lockStartFrame = true,
  controlVideoRelativePath,
  camera,
  cameraSpeed = 1,
  weights,
  width = 864,
  height = 480,
  frames = 81,
  fps = 16,
  steps,
  highSteps,
  handoffSigma,
  motionAmplitude,
  fast = false,
  seed = 42
}, id) {
  const isFast = Boolean(fast);
  const safeSteps = isFast ? Math.max(4, Number(steps) || 6) : Math.max(6, Number(steps) || 12);
  const splitStep = (!isFast && Number.isInteger(highSteps) && highSteps > 0 && highSteps < safeSteps)
    ? highSteps : Math.floor(safeSteps / 2);
  const safeFrames = Math.max(5, Math.round(((Number(frames) || 81) - 1) / 4) * 4 + 1);
  const negText = resolveWan22NegativePrompt(prompt, negativePrompt, styleSnapshot);
  const unet = file => file.endsWith('.gguf')
    ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: file } }
    : { class_type: 'UNETLoader', inputs: { unet_name: file, weight_dtype: 'default' } };

  // Uses ComfyUI's global --use-sage-attention (Blackwell SageAttention 2.2) without forcing INT8 override.
  const graph = {
    unet_high: unet(weights.unet_high),
    unet_low: unet(weights.unet_low),
    lora_low: { class_type: 'LoraLoaderModelOnly', inputs: { model: ['unet_low', 0], lora_name: weights.lora_low, strength_model: 1.0 } },
    shift_low: { class_type: 'ModelSamplingSD3', inputs: { model: ['lora_low', 0], shift: 5.0 } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: weights.clip, type: 'wan', device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: weights.vae } },
    pos: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: String(prompt || '') } },
    neg: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: negText } }
  };

  if (isFast) {
    graph.lora_high = { class_type: 'LoraLoaderModelOnly', inputs: { model: ['unet_high', 0], lora_name: weights.lora_high, strength_model: 1.0 } };
    graph.shift_high = { class_type: 'ModelSamplingSD3', inputs: { model: ['lora_high', 0], shift: 5.0 } };
  } else {
    // Cinema Hybrid Split: keep high-noise pass UNDISTILLED (no LightX2V LoRA) with CFG 3.5 + negative prompt
    // to preserve natural motion dynamics, expression fidelity, and 2D/cinematic lighting structure.
    graph.shift_high = { class_type: 'ModelSamplingSD3', inputs: { model: ['unet_high', 0], shift: 5.0 } };
  }

  const i2vInputs = {
    positive: ['pos', 0],
    negative: ['neg', 0],
    vae: ['vae', 0],
    width,
    height,
    length: safeFrames,
    batch_size: 1
  };
  let conditioning = 'i2v';
  let conditioningClass = 'WanImageToVideo';
  if (imageRelativePath) {
    graph.first_frame = { class_type: 'LoadImage', inputs: { image: imageRelativePath } };
    if (!controlVideoRelativePath || lockStartFrame !== false) i2vInputs.start_image = ['first_frame', 0];
  }
  if (controlVideoRelativePath) {
    conditioning = 'fun_control';
    conditioningClass = lockStartFrame === false && !endImageRelativePath
      ? 'Wan22FunControlToVideo' : 'Wan22FunControlStartImageToVideo';
    if (endImageRelativePath) {
      graph.last_frame = { class_type: 'LoadImage', inputs: { image: endImageRelativePath } };
      i2vInputs.end_image = ['last_frame', 0];
    }
    graph.control_video_load = { class_type: 'VHS_LoadVideo', inputs: {
      video: controlVideoRelativePath, force_rate: Number(fps) || 16,
      custom_width: width, custom_height: height, frame_load_cap: safeFrames,
      skip_first_frames: 0, select_every_nth: 1, format: 'None'
    } };
    i2vInputs.control_video = ['control_video_load', 0];
    if (refImageRelativePath && refImageRelativePath !== imageRelativePath) {
      graph.ref_image = { class_type: 'LoadImage', inputs: { image: refImageRelativePath } };
      i2vInputs.ref_image = ['ref_image', 0];
    } else if (imageRelativePath) {
      i2vInputs.ref_image = ['first_frame', 0];
    }
  }
  if (camera) {
    conditioning = 'camera_i2v';
    conditioningClass = 'WanCameraImageToVideo';
    if (endImageRelativePath) {
      graph.last_frame = { class_type: 'LoadImage', inputs: { image: endImageRelativePath } };
      conditioningClass = 'WanCameraFirstLastToVideo';
      i2vInputs.end_image = ['last_frame', 0];
    }
    const speed = Number.isFinite(Number(cameraSpeed)) ? Math.max(0, Math.min(5, Number(cameraSpeed))) : 1;
    const inputs = { width, height, length: safeFrames, speed };
    graph.camera_embed = camera.cameraSpec
      ? { class_type: 'Stage3DCameraEmbedding', inputs: { ...inputs, camera_spec_json: JSON.stringify(camera.cameraSpec) } }
      : { class_type: 'WanCameraEmbedding', inputs: { ...inputs, camera_pose: camera.cameraPreset } };
    i2vInputs.camera_conditions = ['camera_embed', 0];
  }
  graph[conditioning] = conditioning === 'i2v'
    ? wanImageConditioning(i2vInputs, motionAmplitude)
    : { class_type: conditioningClass, inputs: i2vInputs };

  graph.unload_before_high = { class_type: 'WanStageMemoryUnload', inputs: { latent: [conditioning, 2], enabled: true } };
  graph.cfg_guard_high = { class_type: 'WanSequentialCFGPatch', inputs: {
    model: ['shift_high', 0], enabled: !isFast, stage_ready: ['unload_before_high', 0]
  } };
  graph.sample_high = {
    class_type: 'KSamplerAdvanced',
    inputs: {
      model: ['cfg_guard_high', 0],
      add_noise: 'enable',
      noise_seed: seed,
      steps: safeSteps,
      cfg: isFast ? 1 : 3.5,
      sampler_name: 'euler',
      scheduler: 'simple',
      positive: [conditioning, 0],
      negative: [conditioning, 1],
      latent_image: ['unload_before_high', 0],
      start_at_step: 0,
      end_at_step: splitStep,
      return_with_leftover_noise: 'enable'
    }
  };
  graph.unload_before_low = { class_type: 'WanStageMemoryUnload', inputs: { latent: ['sample_high', 0], enabled: true } };
  graph.sample_low_model = { class_type: 'WanSequentialCFGPatch', inputs: {
    model: ['shift_low', 0], enabled: false, stage_ready: ['unload_before_low', 0]
  } };
  graph.sample_low = {
    class_type: 'KSamplerAdvanced',
    inputs: {
      model: ['sample_low_model', 0],
      add_noise: 'disable',
      noise_seed: 0,
      steps: safeSteps,
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      positive: [conditioning, 0],
      negative: [conditioning, 1],
      latent_image: ['unload_before_low', 0],
      start_at_step: splitStep,
      end_at_step: safeSteps,
      return_with_leftover_noise: 'disable'
    }
  };
  if (handoffSigma !== undefined) {
    // Match ComfyUI's 1,000-point simple schedule at shift 5, pinning only the handoff.
    const sigmas = Array.from({ length: safeSteps }, (_, index) => {
      const t = (1000 - Math.floor(index * (1000 / safeSteps))) / 1000;
      return index === splitStep ? handoffSigma : Number((5 * t / (1 + 4 * t)).toFixed(8));
    });
    graph.cinema_sigmas = { class_type: 'ManualSigmas', inputs: { sigmas: [...sigmas, 0].join(', ') } };
    for (const sampler of [graph.sample_high, graph.sample_low]) {
      sampler.class_type = 'Wan22CinemaSamplerAdvanced';
      sampler.inputs.sigmas = ['cinema_sigmas', 0];
    }
  }
  graph.unload_before_decode = { class_type: 'WanStageMemoryUnload', inputs: { latent: ['sample_low', 0], enabled: true } };
  graph.decode = {
    class_type: 'VAEDecodeTiled',
    inputs: {
      samples: ['unload_before_decode', 0],
      vae: ['vae', 0],
      tile_size: 1024,
      overlap: 64,
      temporal_size: 256,
      temporal_overlap: 8
    }
  };
  if (camera) {
    graph.save = { class_type: 'VHS_VideoCombine', inputs: { images: ['decode', 0], frame_rate: Number(fps) || 16,
      loop_count: 0, filename_prefix: `AgentGateway/${id}`, format: 'video/h264-mp4', pix_fmt: 'yuv420p',
      crf: 18, save_metadata: true, pingpong: false, save_output: true } };
    return graph;
  }
  graph.create_video = { class_type: 'CreateVideo', inputs: { images: ['decode', 0], fps: Number(fps) || 16 } };
  graph.save = {
    class_type: 'SaveVideo',
    inputs: {
      video: ['create_video', 0],
      filename_prefix: `AgentGateway/${id}`,
      format: 'auto',
      codec: 'auto'
    }
  };
  return graph;
}

export function buildWan22I2VGraph({ prompt, negativePrompt, styleSnapshot, imageRelativePath = null, motionAmplitude, width = 864, height = 480, frames = 81, fps = 16, steps = 4, seed = 42 }, id) {
  const safeSteps = Math.max(2, Number(steps) || 4);
  const splitStep = Math.floor(safeSteps / 2);
  const safeFrames = Math.max(5, Math.round((Number(frames) - 1) / 4) * 4 + 1);
  const graph = {
    unet_high: { class_type: 'UNETLoader', inputs: { unet_name: MODELS.wan22_video.unet_high, weight_dtype: 'default' } },
    lora_high: { class_type: 'LoraLoaderModelOnly', inputs: { model: ['unet_high', 0], lora_name: MODELS.wan22_video.lora_high, strength_model: 1.0 } },
    attn_high: { class_type: 'ModelAttentionBackend', inputs: { model: ['lora_high', 0], attention: 'comfy kitchen attention' } },
    shift_high: { class_type: 'ModelSamplingSD3', inputs: { model: ['attn_high', 0], shift: 5.0 } },
    unet_low: { class_type: 'UNETLoader', inputs: { unet_name: MODELS.wan22_video.unet_low, weight_dtype: 'default' } },
    lora_low: { class_type: 'LoraLoaderModelOnly', inputs: { model: ['unet_low', 0], lora_name: MODELS.wan22_video.lora_low, strength_model: 1.0 } },
    attn_low: { class_type: 'ModelAttentionBackend', inputs: { model: ['lora_low', 0], attention: 'comfy kitchen attention' } },
    shift_low: { class_type: 'ModelSamplingSD3', inputs: { model: ['attn_low', 0], shift: 5.0 } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: MODELS.wan22_video.clip, type: 'wan', device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: MODELS.wan22_video.vae } },
    pos: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: String(prompt || '') } },
    neg: { class_type: 'CLIPTextEncode', inputs: { clip: ['clip', 0], text: resolveWan22NegativePrompt(prompt, negativePrompt, styleSnapshot) } }
  };

  const i2vInputs = {
    positive: ['pos', 0],
    negative: ['neg', 0],
    vae: ['vae', 0],
    width,
    height,
    length: safeFrames,
    batch_size: 1
  };
  if (imageRelativePath) {
    graph.first_frame = { class_type: 'LoadImage', inputs: { image: imageRelativePath } };
    i2vInputs.start_image = ['first_frame', 0];
  }
  graph.i2v = wanImageConditioning(i2vInputs, motionAmplitude);

  graph.sample_high = {
    class_type: 'KSamplerAdvanced',
    inputs: {
      model: ['shift_high', 0],
      add_noise: 'enable',
      noise_seed: seed,
      steps: safeSteps,
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      positive: ['i2v', 0],
      negative: ['i2v', 1],
      latent_image: ['i2v', 2],
      start_at_step: 0,
      end_at_step: splitStep,
      return_with_leftover_noise: 'enable'
    }
  };
  graph.sample_low = {
    class_type: 'KSamplerAdvanced',
    inputs: {
      model: ['shift_low', 0],
      add_noise: 'disable',
      noise_seed: 0,
      steps: safeSteps,
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      positive: ['i2v', 0],
      negative: ['i2v', 1],
      latent_image: ['sample_high', 0],
      start_at_step: splitStep,
      end_at_step: safeSteps,
      return_with_leftover_noise: 'disable'
    }
  };
  graph.decode = {
    class_type: 'VAEDecodeTiled',
    inputs: {
      samples: ['sample_low', 0],
      vae: ['vae', 0],
      tile_size: 1024,
      overlap: 64,
      temporal_size: 256,
      temporal_overlap: 8
    }
  };
  graph.create_video = { class_type: 'CreateVideo', inputs: { images: ['decode', 0], fps: Number(fps) || 16 } };
  graph.save = {
    class_type: 'SaveVideo',
    inputs: {
      video: ['create_video', 0],
      filename_prefix: `AgentGateway/${id}`,
      format: 'auto',
      codec: 'auto'
    }
  };
  return graph;
}

export function buildMiniMaxH3VideoGraph({ prompt, imageRelativePath = null, width = 608, height = 352, frames = 124, fps = 24, steps = 9, seed = 42 }, id) {
  const clipName = MODELS.generate_video.clip_stock;
  const graph = {
    unet: { class_type: 'UNETLoader', inputs: { unet_name: MODELS.generate_video.unet, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: clipName, type: 'krea2', device: 'default' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: MODELS.generate_video.vae } },
    attention: { class_type: 'ModelAttentionBackend', inputs: { model: ['unet', 0], attention: 'comfy kitchen attention' } },
    shift: { class_type: 'MiniMaxH3SigmaShift', inputs: { model: ['attention', 0], shift_video: 12, shift_audio: 3 } },
    projection: { class_type: 'ClipProjApply', inputs: { clip: ['clip', 0], projection: MODELS.generate_video.projection } },
    spectrum: {
      class_type: 'SpectrumApplyMiniMaxH3',
      inputs: {
        model: ['shift', 0],
        enabled: true,
        blend_weight: 0.5,
        degree: 1,
        ridge_lambda: 0.1,
        window_size: 2.0,
        flex_window: 0.75,
        warmup_steps: 1,
        tail_actual_steps: 1,
        max_history: 8,
        debug: false,
        history_storage: 'system_ram',
        bootstrap_first_forecast: true,
        anchor_residual_feedback: false,
        selective_rollback_correction: false,
        offline_smoothing_replay: true,
        audio_blend_weight: 0.0,
        offline_archive_storage: 'system_ram',
        model_aware_mode: 'off',
        model_aware_risk_threshold: 0.65,
        model_aware_trust_shrinkage: false,
        model_aware_replay_generic_correction: false,
        generic_correction_mode: 'coordinate_rls',
        generic_correction_limiter: 'hard_clip',
        generic_correction_limit: 0.4,
        generic_correction_attenuation: 'no_attenuation',
        sa_pece_forecast_policy: 'balanced'
      }
    }
  };

  const conditionInputs = {
    clip: ['projection', 0],
    vae: ['vae', 0],
    prompt: String(prompt || ''),
    width,
    height,
    length: frames
  };

  if (imageRelativePath) {
    graph.first_frame = { class_type: 'LoadImage', inputs: { image: imageRelativePath } };
    conditionInputs.first_frame = ['first_frame', 0];
  }

  graph.condition = { class_type: 'MiniMaxH3ImageToVideo', inputs: conditionInputs };
  graph.guider = { class_type: 'BasicGuider', inputs: { model: ['spectrum', 0], conditioning: ['condition', 0] } };
  graph.sampler_select = { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } };
  graph.scheduler = { class_type: 'BasicScheduler', inputs: { model: ['spectrum', 0], scheduler: 'simple', steps, denoise: 1 } };
  graph.noise = { class_type: 'RandomNoise', inputs: { noise_seed: seed } };
  graph.sample = {
    class_type: 'SamplerCustomAdvanced',
    inputs: {
      noise: ['noise', 0],
      guider: ['guider', 0],
      sampler: ['sampler_select', 0],
      sigmas: ['scheduler', 0],
      latent_image: ['condition', 1]
    }
  };
  graph.decode = { class_type: 'VAEDecode', inputs: { samples: ['sample', 0], vae: ['vae', 0] } };
  graph.create_video = { class_type: 'CreateVideo', inputs: { images: ['decode', 0], fps } };
  graph.save = {
    class_type: 'SaveVideo',
    inputs: {
      video: ['create_video', 0],
      filename_prefix: `AgentGateway/${id}`,
      format: 'auto',
      codec: 'auto'
    }
  };
  return graph;
}

export const GPU_JOB_TYPES = Object.freeze([
  'generate_image',
  'edit_image',
  'edit_image_mask',
  'upscale_image',
  'upscale_video',
  'generate_video',
  'add_video_audio',
  'generate_speech',
  'mux_video_audio'
]);

export function isGpuJobType(type) {
  return GPU_JOB_TYPES.includes(type);
}

export function gpuJobTypesSqlList() {
  return GPU_JOB_TYPES.map(t => `'${t}'`).join(',');
}

export const MODEL_PIPELINES = {
  generate_image: [
    {
      id: 'krea',
      matches: (job) => isKreaModel(job.request?.model_id || job.request?.request_snapshot?.model_id),
      buildGraph: async (job) => {
        const modelId = job.request.model_id || job.request.request_snapshot?.model_id;
        if ((job.request.reference_asset_ids || []).length) throw new Error('REFERENCE_MODEL_UNSUPPORTED');
        const loras = await resolveKreaLoraSelections(job.request.request_snapshot?.loras ?? job.request.loras ?? [], modelId);
        return buildKrea2T2IGraph({ ...job.request, model_id: modelId, loras }, job.job_id);
      }
    },
    {
      id: 'qwen21_t2i',
      matches: (job) => Boolean(job.request?.use_qwen21 || (job.request?.model_id && String(job.request.model_id).startsWith('qwen21') && !String(job.request.model_id).includes('edit'))),
      buildGraph: async (job, service) => {
        const referenceImagePaths = [];
        for (const assetId of job.request.reference_asset_ids || []) {
          const staged = await service.stageAsset(assetId);
          if (staged.asset.type !== 'image') throw new Error('REFERENCE_ASSET_NOT_IMAGE: ' + assetId);
          referenceImagePaths.push(staged.relativePath);
        }
        const modelId = job.request.model_id || job.request.request_snapshot?.model_id;
        const loras = await resolveKreaLoraSelections(job.request.request_snapshot?.loras ?? job.request.loras ?? [], modelId);
        return buildQwen21T2IGraph({ ...job.request, referenceImagePaths, loras }, job.job_id);
      }
    },
    {
      id: 'z_image',
      matches: () => true,
      buildGraph: async (job) => buildZImageGraph(job.request, job.job_id)
    }
  ],
  edit_image: [
    {
      id: 'qwen21_edit',
      matches: (job) => Boolean(job.request?.use_qwen21 || (job.request?.model_id && String(job.request.model_id).includes('qwen21') && String(job.request.model_id).includes('edit'))),
      buildGraph: async (job, service) => {
        const { relativePath } = await service.stageAsset(job.request.asset_id);
        const modelId = job.request.model_id || job.request.request_snapshot?.model_id || 'qwen21_stock_edit';
        const loras = await resolveKreaLoraSelections(job.request.request_snapshot?.loras ?? job.request.loras ?? [], modelId);
        return buildQwen21EditGraph({
          loras,
          imageRelativePath: relativePath,
          prompt: job.request.prompt,
          width: job.request.width || 1024,
          height: job.request.height || 1024,
          seed: job.request.seed ?? 42,
          steps: job.request.steps ?? 20
        }, job.job_id);
      }
    },
    {
      id: 'klein_mask_edit',
      matches: (job) => Boolean(job.request?.mask),
      buildGraph: async (job, service) => {
        const { relativePath } = await service.stageAsset(job.request.asset_id);
        const maskRelativePath = (await service.stageMaskDocument(job.request.mask)).relativePath;
        return buildKleinMaskEditGraph({
          imageRelativePath: relativePath,
          maskRelativePath,
          prompt: job.request.prompt,
          steps: job.request.steps || 4,
          seed: job.request.seed ?? 42
        }, job.job_id);
      }
    },
    {
      id: 'klein_edit',
      matches: () => true,
      buildGraph: async (job, service) => {
        const { relativePath } = await service.stageAsset(job.request.asset_id);
        return buildKleinEditGraph({
          imageRelativePath: relativePath,
          prompt: job.request.prompt,
          steps: job.request.steps || 4,
          seed: job.request.seed ?? 42
        }, job.job_id);
      }
    }
  ],
  generate_video: [
    {
      id: 'wan22_s2v',
      matches: job => job.request?.model_id === 'wan22_s2v',
      buildGraph: async (job, service) => {
        const request = job.request;
        const firstFrame = request.asset_id || request.first_frame_asset_id;
        if (!firstFrame) throw new Error('FIRST_FRAME_REQUIRED');
        if (!request.audio_asset_id) throw new Error('SPEECH_AUDIO_REQUIRED');
        const [image, audio] = await Promise.all([service.stageAsset(firstFrame), service.stageAsset(request.audio_asset_id)]);
        if (image.asset?.type !== 'image') throw new Error('INVALID_FIRST_FRAME');
        if (audio.asset?.type !== 'audio') throw new Error('INVALID_SPEECH_AUDIO');
        return buildWan22S2VGraph({
          prompt: request.prompt, negativePrompt: request.negative_prompt, styleSnapshot: request.style_snapshot,
          imageRelativePath: image.relativePath, audioRelativePath: audio.relativePath, audioDuration: audio.asset.duration,
          width: request.width, height: request.height, fast: request.fast, seed: request.seed
        }, job.job_id);
      }
    },
    {
      id: 'wan22_fun_camera',
      matches: (job) => job.request?.model_id === 'wan22_fun_camera',
      buildGraph: async (job, service) => {
        const request = job.request;
        const firstFrame = request.asset_id || request.first_frame_asset_id;
        if (!firstFrame) throw new Error('FIRST_FRAME_REQUIRED');
        const image = await service.stageAsset(firstFrame);
        if (image.asset && image.asset.type !== 'image') throw new Error('INVALID_FIRST_FRAME');
        let endImageRelativePath;
        if (request.end_frame_asset_id) {
          const end = await Promise.resolve().then(() => service.stageAsset(request.end_frame_asset_id)).catch(() => null);
          if (end?.asset?.type !== 'image') throw new Error('INVALID_END_FRAME');
          endImageRelativePath = end.relativePath;
        }
        return buildWan22FunCameraGraph({
          prompt: request.prompt, negativePrompt: request.negative_prompt, styleSnapshot: request.style_snapshot,
          imageRelativePath: image.relativePath,
          endImageRelativePath,
          cameraSpec: request.camera_spec, cameraPreset: request.camera_preset, cameraSpeed: request.camera_speed,
          width: request.width, height: request.height, frames: request.frames, fps: request.fps,
          fast: request.fast, seed: request.seed
        }, job.job_id);
      }
    },
    {
      id: 'wan22_fun_control',
      matches: (job) => job.request?.model_id === 'wan22_fun_control',
      buildGraph: async (job, service) => {
        const request = job.request;
        if (!request.control_video_asset_id) throw new Error('CONTROL_VIDEO_REQUIRED');
        const control = await service.stageAsset(request.control_video_asset_id);
        if (control.asset && control.asset.type !== 'video') throw new Error('INVALID_CONTROL_VIDEO');
        const firstFrame = request.asset_id || request.first_frame_asset_id;
        const image = firstFrame ? await service.stageAsset(firstFrame) : null;
        const refId = request.ref_image_asset_id;
        const ref = refId && refId !== firstFrame ? await service.stageAsset(refId) : image;
        if (image?.asset && image.asset.type !== 'image') throw new Error('INVALID_FIRST_FRAME');
        if (ref?.asset && ref.asset.type !== 'image') throw new Error('INVALID_REFERENCE_IMAGE');
        let endImageRelativePath;
        if (request.end_frame_asset_id) {
          const end = await Promise.resolve().then(() => service.stageAsset(request.end_frame_asset_id)).catch(() => null);
          if (end?.asset?.type !== 'image') throw new Error('INVALID_END_FRAME');
          endImageRelativePath = end.relativePath;
        }
        return buildWan22FunControlGraph({
          prompt: request.prompt,
          negativePrompt: request.negative_prompt,
          styleSnapshot: request.style_snapshot,
          imageRelativePath: image?.relativePath,
          endImageRelativePath,
          refImageRelativePath: ref?.relativePath,
          lockStartFrame: request.lock_start_frame,
          controlVideoRelativePath: control.relativePath,
          width: request.width, height: request.height, frames: request.frames, fps: request.fps,
          steps: request.steps, fast: request.fast, seed: request.seed
        }, job.job_id);
      }
    },
    {
      id: 'wan22_cinema',
      matches: (job) => job.request?.model_id === 'wan22_cinema_i2v',
      buildGraph: async (job, service) => {
        let imageRelativePath = null;
        const targetAssetId = job.request.asset_id || job.request.first_frame_asset_id;
        if (targetAssetId) {
          const staged = await service.stageAsset(targetAssetId);
          imageRelativePath = staged.relativePath;
        }
        return buildWan22CinemaHybridGraph({
          prompt: job.request.prompt,
          negativePrompt: job.request.negative_prompt || '',
          styleSnapshot: job.request.style_snapshot,
          imageRelativePath,
          motionAmplitude: job.request.motion_amplitude,
          width: job.request.width || 864,
          height: job.request.height || 480,
          frames: job.request.frames || 81,
          fps: job.request.fps || 16,
          steps: job.request.steps || (job.request.fast ? 6 : 12),
          highSteps: job.request.high_steps,
          fast: Boolean(job.request.fast),
          seed: job.request.seed ?? 42
        }, job.job_id);
      }
    },
    {
      id: 'wan22_i2v',
      matches: (job) => job.request?.model_id === 'wan22_i2v_lightning',
      buildGraph: async (job, service) => {
        let imageRelativePath = null;
        const targetAssetId = job.request.asset_id || job.request.first_frame_asset_id;
        if (targetAssetId) {
          const staged = await service.stageAsset(targetAssetId);
          imageRelativePath = staged.relativePath;
        }
        return buildWan22I2VGraph({
          prompt: job.request.prompt,
          negativePrompt: job.request.negative_prompt,
          styleSnapshot: job.request.style_snapshot,
          imageRelativePath,
          motionAmplitude: job.request.motion_amplitude,
          width: job.request.width || 864,
          height: job.request.height || 480,
          frames: job.request.frames || 81,
          fps: job.request.fps || 16,
          steps: job.request.steps || 4,
          seed: job.request.seed ?? 42
        }, job.job_id);
      }
    },
    {
      id: 'minimax_h3_video',
      matches: () => true,
      buildGraph: async (job, service) => {
        let imageRelativePath = null;
        const targetAssetId = job.request.asset_id || job.request.first_frame_asset_id;
        if (targetAssetId) {
          const staged = await service.stageAsset(targetAssetId);
          imageRelativePath = staged.relativePath;
        }
        return buildMiniMaxH3VideoGraph({
          prompt: job.request.prompt,
          imageRelativePath,
          width: job.request.width || 608,
          height: job.request.height || 352,
          frames: job.request.frames || 124,
          fps: job.request.fps || 24,
          steps: job.request.steps || 9,
          seed: job.request.seed ?? 42
        }, job.job_id);
      }
    }
  ],
  add_video_audio: [
    {
      id: 'mmaudio_v2a',
      matches: () => true,
      buildGraph: async (job, service) => {
        const request = job.request;
        const { asset, relativePath, targetFile } = await service.stageAsset(request.asset_id);
        if (asset && asset.type !== 'video') throw new Error('VIDEO_ASSET_REQUIRED');
        const duration = request.duration_sec ?? (asset?.duration > 0 ? asset.duration : undefined)
          ?? (targetFile ? (await probeVideo(targetFile).catch(() => null))?.duration : undefined) ?? 5;
        return buildMMAudioVideoGraph({
          videoRelativePath: relativePath, prompt: request.prompt, negativePrompt: request.negative_prompt,
          duration, steps: request.steps, cfg: request.cfg, seed: request.seed
        }, job.job_id);
      }
    }
  ],
  upscale_image: [
    {
      id: 'vosr2_image',
      matches: (job) => !job.request?.upscaler || job.request.upscaler === 'vosr2',
      buildGraph: async (job, service) => {
        const { relativePath } = await service.stageAsset(job.request.asset_id);
        const scale = Number(job.request.scale || (job.request.target_resolution === 2048 ? 4 : 2)) === 4 ? 4 : 2;
        return buildVOSR2UpscaleGraph({
          imageRelativePath: relativePath,
          scale,
          seed: job.request.seed ?? 42
        }, job.job_id);
      }
    },
    {
      id: 'seedvr2_image',
      matches: (job) => job.request?.upscaler === 'seedvr2',
      buildGraph: async (job, service) => {
        const { relativePath } = await service.stageAsset(job.request.asset_id);
        return buildSeedVR2UpscaleGraph({
          imageRelativePath: relativePath,
          target_resolution: job.request.target_resolution || (Number(job.request.scale) === 4 ? 2048 : 1024),
          seed: job.request.seed ?? 42
        }, job.job_id);
      }
    }
  ],
  upscale_video: [
    {
      id: 'nomos2x_video',
      matches: (job) => job.request?.upscaler === 'nomos2x' || job.request?.upscaler === 'fast_2x',
      buildGraph: async (job, service) => {
        const { relativePath, targetFile } = await service.stageAsset(job.request.asset_id);
        const scale = Number(job.request.scale || 2) === 4 ? 4 : 2;
        const filePath = targetFile || path.join(INPUTS_DIR, relativePath);
        const meta = await probeVideo(filePath).catch(() => null);
        const has_audio = meta?.audio ?? videoHasAudio(filePath);
        const source_fps = meta?.fps > 0 ? meta.fps : 16;
        const hasRife = fs.existsSync(path.join(defaultComfyRoot(), 'models', 'frame_interpolation', RIFE_MODEL_NAME));
        const interpolate = hasRife && source_fps <= 24;
        return buildFastVideoUpscaleGraph({
          videoRelativePath: relativePath,
          scale,
          has_audio,
          interpolate,
          source_fps
        }, job.job_id);
      }
    },
    {
      id: 'seedvr2_video',
      matches: () => true,
      buildGraph: async (job, service) => {
        const { relativePath, targetFile, asset } = await service.stageAsset(job.request.asset_id);
        const scale = Number(job.request.scale || 2) === 4 ? 4 : 2;
        let target_resolution = job.request.target_resolution;
        if (!target_resolution) {
          if (asset?.width && asset?.height) {
            const shortest = Math.min(asset.width, asset.height);
            target_resolution = shortest * scale;
          } else {
            target_resolution = scale === 4 ? 1440 : 720;
          }
        }
        target_resolution = Math.round(target_resolution / 2) * 2;
        const filePath = targetFile || path.join(INPUTS_DIR, relativePath);
        const has_audio = videoHasAudio(filePath);
        return buildSeedVR2VideoUpscaleGraph({
          videoRelativePath: relativePath,
          target_resolution,
          seed: job.request.seed ?? 42,
          has_audio
        }, job.job_id);
      }
    }
  ]
};

MODEL_PIPELINES.edit_image_mask = MODEL_PIPELINES.edit_image;

export function getModelPipeline(job) {
  const pipelines = MODEL_PIPELINES[job.type] || [];
  for (const pipeline of pipelines) {
    if (pipeline.matches(job)) return pipeline;
  }
  return null;
}
