import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROJECT_ROOT, FFMPEG_BIN, CONFIG_DIR, COMFYUI_ROOT, readLocalJsonConfig } from '../runtime.mjs';
import { KREA_MODEL_REGISTRY, isKreaModel, kreaModelById, modelSupportsLora } from '../krea-registry.mjs';

/**
 * Single Source of Truth for all local AIGC model weights, routing, sampling,
 * capabilities, and ComfyUI readiness checks.
 *
 * UI clients only send `model_id` + high-level intent; the Gateway resolves
 * exact ComfyUI checkpoints, encoders, VAEs, and sampling parameters here.
 */
/**
 * Shared weight name mappings. Users on 8 GB cards can override any of these
 * names (GGUF / FP8 / INT8 / W4A8 quantized files) through
 * `config/models.local.json` or the STAGEDESK_MODEL_CONFIG env var without
 * editing source code.
 */
const BASE_MODELS = {
  krea2_turbo: {
    unet: 'krea2_turbo_fp8_scaled.safetensors',
    clip: 'qwen3vl_4b_fp8_scaled.safetensors',
    vae: 'qwen_image_vae.safetensors'
  },
  qwen21_image: {
    unet: 'qwen_image_2.1_int8_convrot.safetensors',
    clip_stock: 'qwen3vl_8b_w4a8.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors'
  },
  generate_image: {
    unet: 'z_image_turbo_nvfp4.safetensors',
    clip: 'qwen3_4b_z_image_bf16.safetensors',
    vae: 'ae.safetensors'
  },
  edit_image: {
    unet: 'flux-2-klein-4b-fp8.safetensors',
    clip_stock: 'qwen_3_4b.safetensors',
    vae: 'flux2-vae.safetensors'
  },
  upscale_image: {
    dit: 'seedvr2_ema_3b-Q4_K_M.gguf',
    vae: 'ema_vae_fp16.safetensors'
  },
  upscale_video: {
    dit: 'seedvr2_ema_3b-Q4_K_M.gguf',
    vae: 'ema_vae_fp16.safetensors'
  },
  upscale_video_fast: {
    model: '2xNomosUni_esrgan_multijpg.safetensors'
  },
  vosr2_image: {
    bundle: 'VOSR2'
  },
  generate_video: {
    unet: 'minimax_h3_fl2va_pruned_w4a8_mixed.safetensors',
    clip_stock: 'qwen3vl_4b_int8_convrot.safetensors',
    vae: 'minimax_h3_video_vae_int8_convrot.safetensors',
    projection: 'mmh3-4b-ClipProj-v3-mlp.safetensors'
  },
  wan22_fun_control: {
    unet_high: 'Wan2.2-Fun-A14B-Control_HighNoise-Q4_K_M.gguf',
    unet_low: 'Wan2.2-Fun-A14B-Control_LowNoise-Q4_K_M.gguf',
    lora_high: 'wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
    lora_low: 'wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors',
    clip: 'umt5_xxl_int8_convrot.safetensors',
    vae: 'wan_2.1_vae.safetensors'
  },
  wan22_fun_camera: {
    unet_high: 'wan2.2_fun_camera_high_noise_14B_fp8_scaled.safetensors',
    unet_low: 'wan2.2_fun_camera_low_noise_14B_fp8_scaled.safetensors',
    lora_high: 'wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
    lora_low: 'wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors',
    clip: 'umt5_xxl_int8_convrot.safetensors',
    vae: 'wan_2.1_vae.safetensors'
  },
  video_audio: {
    model: 'mmaudio_large_44k_v2_fp16.safetensors',
    vae: 'mmaudio_vae_44k_fp16.safetensors',
    synchformer: 'mmaudio_synchformer_fp16.safetensors',
    clip: 'apple_DFN5B-CLIP-ViT-H-14-384_fp16.safetensors'
  },
  wan22_s2v: {
    unet: 'wan2.2_s2v_14B_fp8_scaled.safetensors',
    lora_fast: 'wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors',
    audio_encoder: 'wav2vec2_large_english_fp16.safetensors',
    clip: 'umt5_xxl_int8_convrot.safetensors',
    vae: 'wan_2.1_vae.safetensors'
  },
  qwen3_tts: {
    voice_design_dir: 'Qwen3-TTS-12Hz-1.7B-VoiceDesign',
    voice_clone_dir: 'Qwen3-TTS-12Hz-1.7B-Base',
    models_subdir: 'qwen_tts'
  },
  wan22_cinema: {
    unet_high: 'wan2.2_i2v_high_noise_14B_Q5_K_M.gguf',
    unet_low: 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors',
    lora_high: 'wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
    lora_low: 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4-r64-lora.safetensors',
    clip: 'umt5_xxl_int8_convrot.safetensors',
    vae: 'wan_2.1_vae.safetensors'
  },
  wan22_video: {
    unet_high: 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-high-nvfp4.safetensors',
    unet_low: 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors',
    lora_high: 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-high-nvfp4-r64-lora.safetensors',
    lora_low: 'Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4-r64-lora.safetensors',
    clip: 'umt5_xxl_int8_convrot.safetensors',
    vae: 'wan_2.1_vae.safetensors'
  }
};

export const MODEL_CONFIG_FILE = path.join(CONFIG_DIR, 'models.local.json');

/** Deep-freeze plain objects/arrays so the merged table stays immutable. */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Load partial weight overrides from `models.local.json` (or
 * STAGEDESK_MODEL_CONFIG). Shape: `{ "<MODELS group>": { "<field>": "file name" } }`.
 */
export function loadModelOverrides() {
  const { file, exists, data } = readLocalJsonConfig('STAGEDESK_MODEL_CONFIG', MODEL_CONFIG_FILE);
  if (!exists) return { file, overrides: {} };
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`INVALID_MODEL_CONFIG: ${file} root must be a JSON object`);
  }
  const overrides = {};
  for (const [group, fields] of Object.entries(data)) {
    if (group.startsWith('_')) continue;
    if (!Object.hasOwn(BASE_MODELS, group)) {
      throw new Error(`INVALID_MODEL_CONFIG: unknown model group "${group}" in ${file}`);
    }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      throw new Error(`INVALID_MODEL_CONFIG: "${group}" must be an object in ${file}`);
    }
    for (const [field, value] of Object.entries(fields)) {
      if (field.startsWith('_')) continue;
      if (!Object.hasOwn(BASE_MODELS[group], field)) {
        throw new Error(`INVALID_MODEL_CONFIG: unknown field "${group}.${field}" in ${file}`);
      }
      if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`INVALID_MODEL_CONFIG: "${group}.${field}" must be a non-empty string in ${file}`);
      }
      overrides[group] ??= {};
      overrides[group][field] = value.trim();
    }
  }
  return { file, overrides };
}

function mergedModels() {
  const { overrides } = loadModelOverrides();
  const merged = {};
  for (const [group, fields] of Object.entries(BASE_MODELS)) {
    merged[group] = { ...fields, ...(overrides[group] || {}) };
  }
  return deepFreeze(merged);
}

export const MODELS = mergedModels();


export const MODEL_CATALOG = Object.freeze([
  Object.freeze({
    model_id: 'krea2_turbo',
    display_name: KREA_MODEL_REGISTRY.krea2_turbo.display_name,
    short_label: 'Krea 2 Turbo',
    group: '图片',
    mode: 'image',
    tool: 'generate_image',
    pipeline_id: 'krea',
    hidden: true,
    experimental: false,
    description: 'Krea 2 Turbo 本地文生图',
    use_qwen21: false,
    weights: Object.freeze({
      unet: KREA_MODEL_REGISTRY.krea2_turbo.unet,
      clip: KREA_MODEL_REGISTRY.krea2_turbo.encoder,
      vae: KREA_MODEL_REGISTRY.krea2_turbo.vae
    }),
    sampling: Object.freeze({
      steps: KREA_MODEL_REGISTRY.krea2_turbo.steps,
      cfg: KREA_MODEL_REGISTRY.krea2_turbo.cfg,
      sampler: KREA_MODEL_REGISTRY.krea2_turbo.sampler,
      scheduler: KREA_MODEL_REGISTRY.krea2_turbo.scheduler
    }),
    capabilities: Object.freeze({
      reference_images: false,
      lora: true,
      quality: false,
      count: true,
      style_pack: true
    })
  }),
  Object.freeze({
    model_id: 'qwen21_stock_t2i',
    display_name: 'Qwen Image 2.1 · 原版',
    short_label: 'Qwen · 标准',
    group: '图片',
    mode: 'image',
    tool: 'generate_image',
    pipeline_id: 'qwen21_t2i',
    experimental: false,
    description: '本地 Qwen Image 2.1 标准文生图',
    use_qwen21: true,
    weights: Object.freeze({
      unet: MODELS.qwen21_image.unet,
      clip: MODELS.qwen21_image.clip_stock,
      vae: MODELS.qwen21_image.vae
    }),
    sampling: Object.freeze({
      quality_steps: Object.freeze({ fast: 12, standard: 16, hd: 20 }),
      cfg: 1,
      sampler: 'euler',
      scheduler: 'simple'
    }),
    capabilities: Object.freeze({
      reference_images: true,
      lora: true,
      quality: true,
      count: true,
      style_pack: true
    })
  }),
  Object.freeze({
    model_id: 'z_image_turbo',
    display_name: 'Z-Image Turbo',
    short_label: 'Z-Image · Beta',
    group: '图片',
    mode: 'image',
    tool: 'generate_image',
    pipeline_id: 'z_image',
    hidden: false,
    experimental: true,
    description: '本地 Z-Image Turbo 快速文生图',
    use_qwen21: false,
    weights: Object.freeze({
      unet: MODELS.generate_image.unet,
      clip: MODELS.generate_image.clip,
      vae: MODELS.generate_image.vae
    }),
    sampling: Object.freeze({
      steps: 8,
      cfg: 1,
      sampler: 'res_multistep',
      scheduler: 'simple'
    }),
    capabilities: Object.freeze({
      reference_images: false,
      lora: false,
      quality: true,
      count: true,
      style_pack: true
    })
  }),
  Object.freeze({
    model_id: 'qwen21_stock_edit',
    display_name: 'Qwen Image 2.1 · 原版改图',
    short_label: 'Qwen · 标准',
    group: '改图',
    mode: 'edit',
    tool: 'edit_image',
    pipeline_id: 'qwen21_edit',
    experimental: false,
    description: '本地 Qwen Image 2.1 标准改图',
    use_qwen21: true,
    weights: Object.freeze({
      unet: MODELS.qwen21_image.unet,
      clip: MODELS.qwen21_image.clip_stock,
      vae: MODELS.qwen21_image.vae
    }),
    sampling: Object.freeze({
      quality_steps: Object.freeze({ fast: 12, standard: 16, hd: 20 }),
      cfg: 1,
      sampler: 'euler',
      scheduler: 'simple'
    }),
    capabilities: Object.freeze({
      reference_images: false,
      lora: true,
      quality: true,
      count: false,
      edit_mode: true,
      preset: true
    })
  }),
  Object.freeze({
    model_id: 'flux_klein_4b',
    display_name: 'FLUX Klein 4B',
    short_label: 'FLUX Klein · Beta',
    group: '改图',
    mode: 'edit',
    tool: 'edit_image',
    pipeline_id: 'klein_edit',
    hidden: false,
    experimental: true,
    description: '本地 FLUX.2 Klein 4B 通用改图，支持局部重绘',
    use_qwen21: false,
    weights: Object.freeze({
      unet: MODELS.edit_image.unet,
      clip: MODELS.edit_image.clip_stock,
      vae: MODELS.edit_image.vae
    }),
    sampling: Object.freeze({
      steps: 4,
      cfg: 1,
      sampler: 'euler',
      scheduler: 'Flux2Scheduler'
    }),
    capabilities: Object.freeze({
      reference_images: false,
      lora: false,
      quality: true,
      count: false,
      edit_mode: true,
      mask: true,
      preset: true
    })
  }),
  Object.freeze({
    model_id: 'wan22_cinema_i2v',
    display_name: 'Wan 2.2 电影精修 · 14B 混合流',
    short_label: 'Wan 2.2 · 电影精修',
    group: '视频',
    mode: 'video',
    tool: 'generate_video',
    pipeline_id: 'wan22_cinema',
    hidden: false,
    experimental: false,
    description: '本地 Wan 2.2 官方原生 14B 混血两段流：高噪 4 步原生 Q5_K_M CFG 3.5 锁动态光影 + 低噪 8 步 Blackwell 原生 NVFP4 动态显存收锐纹理',
    use_qwen21: false,
    weights: Object.freeze({
      gguf_unets: Object.freeze([MODELS.wan22_cinema.unet_high]),
      unets: Object.freeze([MODELS.wan22_cinema.unet_low]),
      loras: Object.freeze([MODELS.wan22_cinema.lora_high, MODELS.wan22_cinema.lora_low]),
      clip: MODELS.wan22_cinema.clip,
      vae: MODELS.wan22_cinema.vae,
      nodes: Object.freeze(['WanStageMemoryUnload', 'WanSequentialCFGPatch'])
    }),
    sampling: Object.freeze({
      steps: 12,
      high_steps: 4,
      high_cfg: 3.5,
      low_cfg: 1,
      cfg: 3.5,
      sampler: 'euler',
      scheduler: 'simple',
      shift: 5.0,
      fps: 16
    }),
    capabilities: Object.freeze({
      aspect_ratio: true,
      video_resolution: true,
      video_duration: true,
      video_motion_amplitude: true,
      video_cinema_quality: true,
      count: false
    })
  }),
  Object.freeze({
    model_id: 'wan22_fun_control',
    display_name: 'Wan 2.2 运镜锁定 · 14B Fun Control',
    short_label: 'Wan 2.2 · 运镜控制',
    group: '视频',
    mode: 'video',
    tool: 'generate_video',
    pipeline_id: 'wan22_fun_control',
    hidden: false,
    experimental: false,
    description: '本地 Wan 2.2 Fun Control 14B GGUF 混合两段流：用 OpenPose 骨骼或参考视频控制动作，可同时锁定精绘首尾帧并提供单角色外观参考',
    use_qwen21: false,
    weights: Object.freeze({
      gguf_unets: Object.freeze([MODELS.wan22_fun_control.unet_high, MODELS.wan22_fun_control.unet_low]),
      loras: Object.freeze([MODELS.wan22_fun_control.lora_high, MODELS.wan22_fun_control.lora_low]),
      clip: MODELS.wan22_fun_control.clip,
      vae: MODELS.wan22_fun_control.vae,
      nodes: Object.freeze(['Wan22FunControlStartImageToVideo', 'WanStageMemoryUnload', 'WanSequentialCFGPatch'])
    }),
    sampling: Object.freeze({
      steps: 12,
      high_steps: 4,
      high_cfg: 3.5,
      low_cfg: 1,
      cfg: 3.5,
      sampler: 'euler',
      scheduler: 'simple',
      shift: 5.0,
      fps: 16
    }),
    capabilities: Object.freeze({
      aspect_ratio: true,
      video_resolution: true,
      video_duration: true,
      control_video: true,
      end_frame: true,
      reference_image: true,
      max_reference_images: 3,
      count: false
    })
  }),
  Object.freeze({
    model_id: 'wan22_fun_camera',
    display_name: 'Wan 2.2 3D 运镜 · 14B Control-Camera',
    short_label: 'Wan 2.2 · 3D 运镜',
    group: '视频',
    mode: 'video',
    tool: 'generate_video',
    pipeline_id: 'wan22_fun_camera',
    hidden: false,
    experimental: false,
    description: '本地 Wan 2.2 Control-Camera 14B FP8 混合两段流：锁定精绘首帧，注入 3D 舞台的推拉、环绕、升降或过肩轨迹，支持 FP8 动态显存',
    weights: Object.freeze({
      unets: Object.freeze([MODELS.wan22_fun_camera.unet_high, MODELS.wan22_fun_camera.unet_low]),
      loras: Object.freeze([MODELS.wan22_fun_camera.lora_high, MODELS.wan22_fun_camera.lora_low]),
      clip: MODELS.wan22_fun_camera.clip,
      vae: MODELS.wan22_fun_camera.vae,
      nodes: Object.freeze(['Stage3DCameraEmbedding', 'WanCameraImageToVideo', 'WanCameraFirstLastToVideo',
        'WanStageMemoryUnload', 'WanSequentialCFGPatch'])
    }),
    sampling: Object.freeze({ steps: 8, high_steps: 3, high_cfg: 3.5, low_cfg: 1, cfg: 3.5, sampler: 'euler', scheduler: 'simple', shift: 5.0, fps: 16 }),
    capabilities: Object.freeze({ aspect_ratio: true, video_resolution: true, video_duration: true, camera_control: true,
      end_frame: true, max_reference_images: 2, count: false })
  }),
  Object.freeze({
    model_id: 'qwen3_tts',
    display_name: 'Qwen3-TTS 1.7B · 台词与音色克隆',
    short_label: 'Qwen3-TTS · 台词',
    group: '音效', mode: 'audio', tool: 'generate_speech', pipeline_id: 'qwen3_tts', hidden: false,
    capabilities: Object.freeze({ speech_tts: true, voice_design: true, voice_clone: true })
  }),
  Object.freeze({
    model_id: 'wan22_s2v',
    display_name: 'Wan 2.2 对口型 · 14B S2V 音画同步',
    short_label: 'Wan 2.2 · 对口型',
    group: '视频', mode: 'video', tool: 'generate_video', pipeline_id: 'wan22_s2v', hidden: false,
    weights: Object.freeze({
      unet: MODELS.wan22_s2v.unet, lora: MODELS.wan22_s2v.lora_fast, audio_encoder: MODELS.wan22_s2v.audio_encoder,
      clip: MODELS.wan22_s2v.clip, vae: MODELS.wan22_s2v.vae,
      nodes: Object.freeze(['AudioEncoderLoader', 'AudioEncoderEncode', 'WanSoundImageToVideo', 'LoadAudio', 'VHS_VideoCombine',
        'WanStageMemoryUnload', 'WanSequentialCFGPatch'])
    }),
    sampling: Object.freeze({ steps: 6, fast_steps: 4, cfg: 1, sampler: 'euler', scheduler: 'simple', shift: 5, fps: 16 }),
    capabilities: Object.freeze({ aspect_ratio: true, video_resolution: true, video_duration: true, speech_driven: true, count: false })
  }),
  Object.freeze({
    model_id: 'video_audio_mux',
    display_name: 'FFmpeg 台词音画合流',
    short_label: '音画合流',
    group: '音效', mode: 'audio', tool: 'mux_video_audio', pipeline_id: 'video_audio_mux', hidden: true,
    capabilities: Object.freeze({ video_mux: true })
  }),
  Object.freeze({
    model_id: 'mmaudio_v2a',
    display_name: 'MMAudio 44kHz · 视频配音音效',
    short_label: 'MMAudio · 配音',
    group: '音效',
    mode: 'audio',
    tool: 'add_video_audio',
    pipeline_id: 'mmaudio_v2a',
    hidden: false,
    experimental: false,
    description: '本地 MMAudio Large 44kHz V2 视频拟音与氛围声合成：按视频帧同步合成脚步、衣料、风雨与环境声，使用英文音效提示词并直出有声 MP4',
    weights: Object.freeze({
      mmaudio_models: Object.freeze(Object.values(MODELS.video_audio)),
      nodes: Object.freeze(['MMAudioModelLoader', 'MMAudioFeatureUtilsLoader', 'MMAudioSampler', 'VHS_LoadVideo', 'VHS_VideoCombine'])
    }),
    sampling: Object.freeze({ steps: 25, cfg: 4.5, sample_rate: 44100 }),
    capabilities: Object.freeze({ video_audio: true })
  }),
  Object.freeze({
    model_id: 'wan22_i2v_lightning',
    display_name: 'Wan 2.2 14B · 极速高清',
    short_label: 'Wan 2.2 · 极速',
    group: '视频',
    mode: 'video',
    tool: 'generate_video',
    pipeline_id: 'wan22_i2v',
    hidden: true,
    experimental: false,
    description: '本地 Wan 2.2 14B 高清图生视频，4 步极速蒸馏（静音纯画面）',
    use_qwen21: false,
    weights: Object.freeze({
      unets: Object.freeze([MODELS.wan22_video.unet_high, MODELS.wan22_video.unet_low]),
      loras: Object.freeze([MODELS.wan22_video.lora_high, MODELS.wan22_video.lora_low]),
      clip: MODELS.wan22_video.clip,
      vae: MODELS.wan22_video.vae
    }),
    sampling: Object.freeze({
      steps: 4,
      cfg: 1,
      sampler: 'euler',
      scheduler: 'simple',
      shift: 5.0,
      fps: 16
    }),
    capabilities: Object.freeze({
      aspect_ratio: true,
      video_resolution: true,
      video_duration: true,
      video_motion_amplitude: true,
      count: false
    })
  }),
  Object.freeze({
    model_id: 'minimax_h3_standard',
    display_name: 'MiniMax H3 8GB',
    short_label: 'H3 Standard · Beta',
    group: '视频',
    mode: 'video',
    tool: 'generate_video',
    pipeline_id: 'minimax_h3_video',
    hidden: true,
    experimental: true,
    description: '本地 MiniMax H3 标准图生视频',
    use_qwen21: false,
    weights: Object.freeze({
      unet: MODELS.generate_video.unet,
      clip: MODELS.generate_video.clip_stock,
      vae: MODELS.generate_video.vae,
      projection: MODELS.generate_video.projection
    }),
    sampling: Object.freeze({
      steps: 9,
      cfg: 1,
      sampler: 'euler',
      scheduler: 'simple'
    }),
    capabilities: Object.freeze({
      video_resolution: true,
      video_duration: true,
      count: false
    })
  }),
  Object.freeze({
    model_id: 'vosr2_image',
    display_name: 'VOSR 2.0',
    short_label: 'VOSR 2.0',
    group: '超分',
    mode: 'upscale',
    tool: 'upscale_image',
    pipeline_id: 'vosr2_image',
    hidden: false,
    experimental: false,
    description: '本地 VOSR 2.0 图片高清增强（2× / 4×）',
    use_qwen21: false,
    weights: Object.freeze({
      node: 'VOSR2ModelLoader',
      bundle: MODELS.vosr2_image.bundle
    }),
    sampling: Object.freeze({}),
    capabilities: Object.freeze({ scales: Object.freeze([2, 4]) })
  }),
  Object.freeze({
    model_id: 'nomos2x_video',
    display_name: 'Nomos 2× 极速视频超分',
    short_label: 'Nomos 2× 极速',
    group: '超分',
    mode: 'upscale',
    tool: 'upscale_video',
    pipeline_id: 'nomos2x_video',
    hidden: false,
    experimental: false,
    description: '本地 2xNomosUni 极速 GPU 逐帧视频超分 + RIFE v4.26 2× AI 补帧（16→32fps，2D 国漫与写实通用零闪烁）',
    use_qwen21: false,
    weights: Object.freeze({
      upscale_model: MODELS.upscale_video_fast.model
    }),
    sampling: Object.freeze({}),
    capabilities: Object.freeze({ scales: Object.freeze([2, 4]) })
  }),
  Object.freeze({
    model_id: 'seedvr2_upscale',
    display_name: 'SeedVR2 8GB',
    short_label: 'SeedVR2 8GB',
    group: '超分',
    mode: 'upscale',
    tool: 'upscale_video',
    pipeline_id: 'seedvr2_video',
    hidden: false,
    experimental: false,
    description: '本地 SeedVR2 8GB 视频 / 图片高清增强',
    use_qwen21: false,
    weights: Object.freeze({
      dit: MODELS.upscale_video.dit,
      vae: MODELS.upscale_video.vae
    }),
    sampling: Object.freeze({}),
    capabilities: Object.freeze({ scales: Object.freeze([2, 4]) })
  })
]);

const CATALOG_BY_ID = new Map(MODEL_CATALOG.map(entry => [entry.model_id, entry]));

export function getModelSpec(modelId) {
  return CATALOG_BY_ID.get(modelId) || null;
}

export function getModelsForTool(tool) {
  return MODEL_CATALOG.filter(entry => entry.tool === tool);
}

export const DEFAULT_VIDEO_MODEL_ID = 'wan22_cinema_i2v';

export function resolveModelForTool(tool, input = {}) {
  if (tool === 'generate_image') {
    const modelId = input.model_id || (input.use_qwen21 === false ? 'krea2_turbo' : 'qwen21_stock_t2i');
    const spec = getModelSpec(modelId);
    return spec && spec.tool === 'generate_image' ? spec : null;
  }
  if (tool === 'edit_image') {
    const modelId = input.model_id || 'qwen21_stock_edit';
    const spec = getModelSpec(modelId);
    return spec && spec.tool === 'edit_image' ? spec : null;
  }
  if (tool === 'generate_video') {
    const modelId = input.model_id || DEFAULT_VIDEO_MODEL_ID;
    const spec = getModelSpec(modelId);
    return spec && spec.tool === 'generate_video' ? spec : null;
  }
  if (tool === 'add_video_audio') return getModelSpec('mmaudio_v2a');
  if (tool === 'generate_speech') return getModelSpec('qwen3_tts');
  if (tool === 'mux_video_audio') return getModelSpec('video_audio_mux');
  return null;
}

export function imageModelName(modelId) {
  const krea = kreaModelById(modelId);
  if (krea) return krea.display_name;
  const spec = getModelSpec(modelId);
  return spec ? spec.display_name : undefined;
}

/** Product quality presets and the executed ComfyUI graph share one parameter mapping. */
export function imageSampling(modelId, quality = 'hd') {
  const krea = kreaModelById(modelId);
  if (krea) return { steps: krea.steps, cfg: krea.cfg, sampler: krea.sampler, scheduler: krea.scheduler };
  const spec = getModelSpec(modelId);
  if (spec?.sampling?.quality_steps) {
    const steps = spec.sampling.quality_steps[quality] ?? spec.sampling.quality_steps.hd ?? 20;
    return { steps, cfg: spec.sampling.cfg ?? 1, sampler: spec.sampling.sampler ?? 'euler', scheduler: spec.sampling.scheduler ?? 'simple' };
  }
  if (spec?.sampling?.steps) {
    return {
      steps: spec.sampling.steps,
      cfg: spec.sampling.cfg ?? 1,
      sampler: spec.sampling.sampler ?? 'euler',
      scheduler: spec.sampling.scheduler ?? 'simple'
    };
  }
  if (String(modelId).startsWith('qwen21_')) {
    return { steps: quality === 'fast' ? 12 : quality === 'standard' ? 16 : 20, cfg: 1, sampler: 'euler', scheduler: 'simple' };
  }
  if (String(modelId).startsWith('flux_klein')) return { steps: 4, cfg: 1, sampler: 'euler', scheduler: 'Flux2Scheduler' };
  return { steps: 8, cfg: 1, sampler: 'res_multistep', scheduler: 'simple' };
}

/**
 * Evaluate live ComfyUI `/object_info` against the unified model catalog.
 * Returns both backward-compatible `routes` and full per-model `catalog` readiness.
 */
const COMFY_BASE = COMFYUI_ROOT || path.join(PROJECT_ROOT, 'ComfyUI');
export const QWEN_TTS_PYTHON = process.env.QWEN_TTS_PYTHON ||
  path.join(COMFYUI_ROOT || PROJECT_ROOT, 'QwenTTS.venv', 'Scripts', 'python.exe');
export const qwenTtsModelDir = mode => path.join(COMFY_BASE, 'models', MODELS.qwen3_tts.models_subdir,
  mode === 'voice_clone' ? MODELS.qwen3_tts.voice_clone_dir : MODELS.qwen3_tts.voice_design_dir);

let ffmpegAvailable;
export function evaluateModelReadiness(info = {}, options = {}) {
  const unets = new Set(info.UNETLoader?.input?.required?.unet_name?.[0] || []);
  const ggufUnets = new Set(info.UnetLoaderGGUF?.input?.required?.unet_name?.[0] || []);
  const upscaleRaw = info.UpscaleModelLoader?.input?.required?.model_name;
  const upscaleModels = new Set(Array.isArray(upscaleRaw?.[0]) ? upscaleRaw[0] : (upscaleRaw?.[1]?.options || []));
  const loras = new Set(info.LoraLoaderModelOnly?.input?.required?.lora_name?.[0] || []);
  const clips = new Set(info.CLIPLoader?.input?.required?.clip_name?.[0] || []);
  const vaes = new Set(info.VAELoader?.input?.required?.vae_name?.[0] || []);
  const ditModels = new Set(info.SeedVR2LoadDiTModel?.input?.required?.model?.[1]?.options || []);
  const seedVaes = new Set(info.SeedVR2LoadVAEModel?.input?.required?.model?.[1]?.options || []);
  const clipProjs = new Set(info.ClipProjApply?.input?.required?.projection?.[0] || []);
  const audioOptions = info.MMAudioModelLoader?.input?.required?.mmaudio_model;
  const audioModels = new Set(Array.isArray(audioOptions?.[0]) ? audioOptions[0] : (audioOptions?.[1]?.options || []));
  const encoderOptions = info.AudioEncoderLoader?.input?.required?.audio_encoder_name;
  const audioEncoders = new Set(Array.isArray(encoderOptions?.[0]) ? encoderOptions[0] : (encoderOptions?.[1]?.options || []));
  const fileExists = options.existsSync ?? existsSync;
  const ttsMissing = options.ttsReady === undefined ? [
    ...(!fileExists(QWEN_TTS_PYTHON) ? ['runtime:QwenTTS.venv/Scripts/python.exe'] : []),
    ...['voice_design', 'voice_clone'].filter(mode => !fileExists(path.join(qwenTtsModelDir(mode), 'model.safetensors')))
      .map(mode => `model:${path.basename(qwenTtsModelDir(mode))}/model.safetensors`)
  ] : options.ttsReady ? [] : ['runtime:qwen3_tts'];
  const muxReady = options.ffmpegReady ?? (ffmpegAvailable ??= spawnSync(FFMPEG_BIN, ['-version'], { windowsHide: true, timeout: 3000 }).status === 0);

  const catalog = MODEL_CATALOG.map(spec => {
    const missing = [];
    const w = spec.weights || {};
    if (w.unet && !unets.has(w.unet)) missing.push(`unet:${w.unet}`);
    if (Array.isArray(w.unets)) {
      for (const u of w.unets) if (!unets.has(u)) missing.push(`unet:${u}`);
    }
    if (Array.isArray(w.gguf_unets)) {
      if (!info.UnetLoaderGGUF) missing.push('node:UnetLoaderGGUF');
      for (const u of w.gguf_unets) if (!ggufUnets.has(u)) missing.push(`gguf_unet:${u}`);
    }
    if (w.upscale_model && !upscaleModels.has(w.upscale_model)) missing.push(`upscale_model:${w.upscale_model}`);
    if (w.lora && !loras.has(w.lora)) missing.push(`lora:${w.lora}`);
    if (Array.isArray(w.loras)) {
      for (const l of w.loras) if (!loras.has(l)) missing.push(`lora:${l}`);
    }
    if (w.clip && !clips.has(w.clip)) missing.push(`clip:${w.clip}`);
    if (w.audio_encoder && !audioEncoders.has(w.audio_encoder)) missing.push(`audio_encoder:${w.audio_encoder}`);
    if (spec.model_id === 'qwen3_tts') missing.push(...ttsMissing);
    if (spec.model_id === 'video_audio_mux' && !muxReady) missing.push('runtime:ffmpeg');
    if (w.vae && !w.dit && !vaes.has(w.vae)) missing.push(`vae:${w.vae}`);
    if (w.dit && !ditModels.has(w.dit)) missing.push(`dit:${w.dit}`);
    if (w.dit && w.vae && !seedVaes.has(w.vae)) missing.push(`seedvr2_vae:${w.vae}`);
    if (w.projection && !clipProjs.has(w.projection)) missing.push(`projection:${w.projection}`);
    if (w.node && !info[w.node]) missing.push(`node:${w.node}`);
    for (const node of w.nodes ?? []) if (!info[node]) missing.push(`node:${node}`);
    for (const model of w.mmaudio_models ?? []) if (!audioModels.has(model)) missing.push(`mmaudio_model:${model}`);
    if (spec.capabilities.control_video && !info.VHS_LoadVideo) missing.push('node:VHS_LoadVideo');
    return {
      model_id: spec.model_id,
      display_name: spec.display_name,
      short_label: spec.short_label,
      group: spec.group,
      mode: spec.mode,
      tool: spec.tool,
      pipeline_id: spec.pipeline_id,
      hidden: spec.hidden,
      experimental: spec.experimental,
      description: spec.description,
      available: missing.length === 0,
      missing_weights: missing,
      supports_lora: modelSupportsLora(spec.model_id),
      capabilities: spec.capabilities,
      weights: spec.weights
    };
  });

  const avail = id => Boolean(catalog.find(m => m.model_id === id)?.available);
  const routes = {
    generate_image: { enabled: true, available: avail('z_image_turbo'), models: MODELS.generate_image },
    krea2_image: { enabled: true, available: avail('krea2_turbo'), models: { krea2_turbo: KREA_MODEL_REGISTRY.krea2_turbo } },
    edit_image: { enabled: true, available: avail('flux_klein_4b'), models: MODELS.edit_image },
    qwen21_image: { enabled: true, available: avail('qwen21_stock_t2i'), models: MODELS.qwen21_image },
    upscale_image: { enabled: true, available: avail('seedvr2_upscale'), models: MODELS.upscale_image },
    vosr2_image: { enabled: true, available: avail('vosr2_image'), models: MODELS.vosr2_image },
    upscale_video: { enabled: true, available: avail('seedvr2_upscale') || avail('nomos2x_video'), models: MODELS.upscale_video },
    upscale_video_fast: { enabled: true, available: avail('nomos2x_video'), models: MODELS.upscale_video_fast },
    wan22_fun_control: { enabled: true, available: avail('wan22_fun_control'), models: MODELS.wan22_fun_control },
    wan22_fun_camera: { enabled: true, available: avail('wan22_fun_camera'), models: MODELS.wan22_fun_camera },
    add_video_audio: { enabled: true, available: avail('mmaudio_v2a'), models: MODELS.video_audio },
    generate_speech: { enabled: true, available: avail('qwen3_tts'), models: MODELS.qwen3_tts },
    wan22_s2v: { enabled: true, available: avail('wan22_s2v'), models: MODELS.wan22_s2v },
    mux_video_audio: { enabled: true, available: avail('video_audio_mux') },
    wan22_cinema: { enabled: true, available: avail('wan22_cinema_i2v'), models: MODELS.wan22_cinema },
    generate_video: { enabled: true, available: avail(DEFAULT_VIDEO_MODEL_ID), models: MODELS.wan22_cinema }
  };

  return { routes, catalog };
}

export { isKreaModel, kreaModelById, modelSupportsLora };
