import type { AspectRatio, EditMode, Quality, VideoCinemaQuality, VideoResolution } from '../types/domain';

export type CreationMode = 'image' | 'edit' | 'video';

export const VIDEO_MOTION_AMPLITUDES = [
  { value: 1.0, label: '原版', multiplier: '1.0×', title: '1.0× 原生潜空间（极轻动作/防变形）' },
  { value: 1.15, label: '自然', multiplier: '1.15×', title: '1.15× 推荐：日常文戏与自然表演，消除慢动作' },
  { value: 1.3, label: '动感', multiplier: '1.3×', title: '1.30× 高燃打戏、挥刀、奔跑与大运镜' },
  { value: 1.4, label: '爆发', multiplier: '1.4×', title: '1.40× 极限冲击与强爆发动作' },
] as const;
export const DEFAULT_VIDEO_MOTION_AMPLITUDE = 1.15;
export const VIDEO_CINEMA_QUALITIES = [
  { value: 'standard', label: '标准 12步', title: '4 高噪 + 8 低噪（约 7~8 分钟）' },
  { value: 'hd', label: '高精 16步', title: '6 高噪 + 10 低噪，打戏动作更扎实（约 10~12 分钟）' },
] as const satisfies ReadonlyArray<{ value: VideoCinemaQuality; label: string; title: string }>;

export function normalizeVideoMotionAmplitude(value?: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 && value <= 1.5
    ? Math.round(value * 100) / 100 : DEFAULT_VIDEO_MOTION_AMPLITUDE;
}

export interface ModelCapabilities {
  aspectRatio?: boolean;
  supportedAspectRatios?: AspectRatio[];
  quality?: boolean;
  supportedQualities?: Quality[];
  count?: boolean;
  supportedCounts?: (1 | 4 | 8)[];
  lora?: boolean;
  stylePack?: boolean;
  preset?: boolean;
  editMode?: boolean;
  videoResolution?: boolean;
  supportedResolutions?: VideoResolution[];
  videoDuration?: boolean;
  videoMotionAmplitude?: boolean;
  videoCinemaQuality?: boolean;
  controlVideo?: boolean;
  cameraControl?: boolean;
  endFrame?: boolean;
  referenceImage?: boolean;
  maxReferenceImages?: number;
  videoAudio?: boolean;
  speechAudio?: boolean;
  voiceDesign?: boolean;
  supportedDurations?: (5 | 7 | number)[];
}

export interface ModelDefaults {
  aspectRatio: AspectRatio;
  quality?: Quality;
  count: 1 | 4 | 8;
  editMode?: EditMode;
  videoResolution?: VideoResolution;
  videoDuration?: 5 | 7 | number;
  videoMotionAmplitude?: number;
  lora?: { enabled: boolean; id?: string; strength?: number } | null;
  stylePack?: { enabled: boolean; id?: string } | null;
  preset?: { enabled: boolean; id?: string } | null;
}

export interface CreationModel {
  model_id: string;
  label: string;
  /** Compact chip label. */
  shortLabel: string;
  group: '图片' | '改图' | '视频' | '音频';
  mode: CreationMode | 'audio';
  description: string;
  /** Kept for historical jobs and backend compatibility, but not offered for new selection. */
  hidden?: boolean;
  capabilities?: ModelCapabilities;
  defaults?: ModelDefaults;
}

export function creationModelDescription(model: CreationModel, realJobs = false) {
  return realJobs ? model.description.replace('（Mock）', '（本地服务执行）') : model.description;
}

/**
 * Shared creation-model catalog. Experimental entries are clearly marked Beta.
 * Selecting a model decides the creation mode; the Composer renders its
 * parameter chips dynamically from `mode`.
 */
export const CAMERA_VIDEO_MODEL_ID = 'wan22_fun_camera';
export const CONTROL_VIDEO_MODEL_ID = 'wan22_fun_control';
export const AUDIO_VIDEO_MODEL_ID = 'mmaudio_v2a';
export const SPEECH_MODEL_ID = 'qwen3_tts';
export const S2V_VIDEO_MODEL_ID = 'wan22_s2v';
export const MUX_VIDEO_MODEL_ID = 'video_audio_mux';
export const VIDEO_UPSCALE_MODEL_ID = 'nomos2x_video';

export const CREATION_MODELS: CreationModel[] = [
  {
    model_id: 'krea2_turbo',
    label: 'Krea 2 Turbo',
    shortLabel: 'Krea 2 Turbo',
    group: '图片',
    mode: 'image',
    description: 'Krea 2 Turbo 文生图',
    hidden: true,
    capabilities: {
      aspectRatio: true,
      supportedAspectRatios: ['1:1', '3:4', '9:16', '16:9'],
      quality: false,
      count: true,
      supportedCounts: [1, 4, 8],
      lora: true,
      stylePack: true,
    },
    defaults: {
      aspectRatio: '3:4',
      count: 1,
      lora: null,
      stylePack: { enabled: false },
    },
  },
  {
    model_id: 'qwen21_stock_t2i',
    label: 'Qwen Image 2.1 · 原版',
    shortLabel: 'Qwen · 标准',
    group: '图片',
    mode: 'image',
    description: '本地 Qwen Image 2.1 标准文生图',
    capabilities: {
      aspectRatio: true,
      supportedAspectRatios: ['1:1', '3:4', '9:16', '16:9'],
      quality: true,
      supportedQualities: ['standard', 'fast', 'hd'],
      count: true,
      supportedCounts: [1, 4, 8],
      lora: true,
      stylePack: true,
    },
    defaults: {
      aspectRatio: '3:4',
      quality: 'hd',
      count: 1,
      stylePack: { enabled: false },
    },
  },
  {
    model_id: 'qwen21_stock_edit',
    label: 'Qwen Image 2.1 改图 · 原版',
    shortLabel: 'Qwen · 标准',
    group: '改图',
    mode: 'edit',
    description: '本地 Qwen Image 2.1 标准改图',
    capabilities: {
      aspectRatio: true,
      supportedAspectRatios: ['1:1', '3:4', '9:16', '16:9'],
      quality: true,
      supportedQualities: ['standard', 'fast', 'hd'],
      count: false,
      supportedCounts: [1],
      editMode: true,
      preset: true,
      lora: true,
    },
    defaults: {
      aspectRatio: '3:4',
      quality: 'hd',
      count: 1,
      editMode: 'full',
      preset: { enabled: false },
    },
  },
  {
    model_id: 'z_image_turbo',
    label: 'Z-Image Turbo · 实验 / Beta',
    shortLabel: 'Z-Image · Beta',
    group: '图片',
    mode: 'image',
    description: '本地 Z-Image Turbo 快速文生图（实验 / Beta）',
    capabilities: {
      aspectRatio: true,
      supportedAspectRatios: ['1:1', '3:4', '9:16', '16:9'],
      quality: true,
      supportedQualities: ['standard', 'fast', 'hd'],
      count: true,
      supportedCounts: [1, 4, 8],
      lora: false,
      stylePack: true,
    },
    defaults: {
      aspectRatio: '3:4',
      quality: 'hd',
      count: 1,
      stylePack: { enabled: false },
    },
  },
  {
    model_id: 'flux_klein_4b',
    label: 'FLUX.2 Klein 4B · 实验 / Beta',
    shortLabel: 'FLUX Klein · Beta',
    group: '改图',
    mode: 'edit',
    description: '本地 FLUX.2 Klein 4B 通用改图，支持整图 / 局部（实验 / Beta）',
    capabilities: {
      aspectRatio: true,
      supportedAspectRatios: ['1:1', '3:4', '9:16', '16:9'],
      quality: true,
      supportedQualities: ['standard', 'fast', 'hd'],
      count: false,
      supportedCounts: [1],
      editMode: true,
      preset: true,
    },
    defaults: {
      aspectRatio: '3:4',
      quality: 'standard',
      count: 1,
      editMode: 'full',
      preset: { enabled: false },
    },
  },
  {
    model_id: 'wan22_cinema_i2v',
    hidden: false,
    label: 'Wan 2.2 电影精修 · 14B 混合流',
    shortLabel: 'Wan 2.2 · 电影精修',
    group: '视频',
    mode: 'video',
    description: '本地 Wan 2.2 官方原生 14B GGUF Q5_K_M 混合两段流：高噪原生 CFG 3.5 锁动态光影 + 低噪 LightX2V 收锐细节',
    capabilities: {
      aspectRatio: true,
      supportedAspectRatios: ['16:9', '9:16', '1:1', '3:4'],
      videoResolution: true,
      supportedResolutions: ['360p', '480p', '720p'],
      videoDuration: true,
      videoMotionAmplitude: true,
      videoCinemaQuality: true,
      supportedDurations: [3.5, 5, 7],
      count: false,
      supportedCounts: [1],
    },
    defaults: {
      aspectRatio: '3:4',
      quality: 'standard',
      videoMotionAmplitude: DEFAULT_VIDEO_MOTION_AMPLITUDE,
      videoResolution: '480p',
      videoDuration: 5,
      count: 1,
    },
  },
  {
    model_id: CONTROL_VIDEO_MODEL_ID,
    label: 'Wan 2.2 骨骼控制 · 14B Fun Control',
    shortLabel: 'Wan 2.2 · 骨骼控制',
    group: '视频',
    mode: 'video',
    description: '使用 OpenPose 骨骼或参考视频控制走位，可同时锁定首尾帧并添加单角色参考。',
    capabilities: {
      controlVideo: true,
      endFrame: true,
      referenceImage: true,
      maxReferenceImages: 3,
      aspectRatio: true,
      supportedAspectRatios: ['16:9', '9:16', '1:1', '3:4'],
      videoResolution: true,
      supportedResolutions: ['360p', '480p', '720p'],
      videoDuration: true,
      supportedDurations: [3.5, 5, 7],
      count: false,
      supportedCounts: [1],
    },
    defaults: { aspectRatio: '16:9', videoResolution: '480p', videoDuration: 5, count: 1 },
  },
  {
    model_id: CAMERA_VIDEO_MODEL_ID,
    label: 'Wan 2.2 3D 运镜 · 14B Control-Camera',
    shortLabel: 'Wan 2.2 · 3D 运镜',
    group: '视频',
    mode: 'video',
    hidden: false,
    description: '硬锁精绘首帧并注入 3D 舞台精确相机轨迹（推拉/环绕/升降/过肩），零方块人、FP8 提速',
    capabilities: {
      controlVideo: true,
      cameraControl: true,
      endFrame: true,
      maxReferenceImages: 2,
      aspectRatio: true,
      supportedAspectRatios: ['16:9', '9:16', '1:1', '3:4'],
      videoResolution: true,
      supportedResolutions: ['360p', '480p', '720p'],
      videoDuration: true,
      supportedDurations: [3.5, 5, 7],
      count: false,
      supportedCounts: [1],
    },
    defaults: { aspectRatio: '16:9', videoResolution: '480p', videoDuration: 5, count: 1 },
  },
  {
    model_id: AUDIO_VIDEO_MODEL_ID,
    label: 'MMAudio 44kHz · 视频配音音效',
    shortLabel: 'MMAudio · 配音',
    group: '视频',
    mode: 'audio',
    hidden: true,
    description: '根据视频画面与提示词合成同步音效。',
    capabilities: { videoAudio: true },
  },
  {
    model_id: 'wan22_i2v_lightning',
    hidden: true,
    label: 'Wan 2.2 14B · 极速高清',
    shortLabel: 'Wan 2.2 · 极速',
    group: '视频',
    mode: 'video',
    description: '本地 Wan 2.2 14B 高清图生视频，4 步极速蒸馏（静音纯画面）',
    capabilities: {
      aspectRatio: true,
      supportedAspectRatios: ['16:9', '9:16', '1:1', '3:4'],
      videoResolution: true,
      supportedResolutions: ['360p', '480p', '720p'],
      videoDuration: true,
      videoMotionAmplitude: true,
      supportedDurations: [3.5, 5, 7],
      count: false,
      supportedCounts: [1],
    },
    defaults: {
      aspectRatio: '3:4',
      videoResolution: '480p',
      videoDuration: 5,
      count: 1,
    },
  },
  {
    model_id: 'minimax_h3_standard',
    hidden: true,
    label: 'H3 Standard · 实验 / Beta',
    shortLabel: 'H3 Standard · Beta',
    group: '视频',
    mode: 'video',
    description: '本地 H3 标准图生视频（实验 / Beta）',
    capabilities: {
      aspectRatio: true,
      supportedAspectRatios: ['16:9', '9:16', '1:1', '3:4'],
      videoResolution: true,
      supportedResolutions: ['360p', '480p'],
      videoDuration: true,
      supportedDurations: [5, 7],
      count: false,
      supportedCounts: [1],
    },
    defaults: {
      aspectRatio: '3:4',
      videoResolution: '360p',
      videoDuration: 5,
      count: 1,
    },
  },
  {
    model_id: SPEECH_MODEL_ID,
    label: 'Qwen3-TTS · 台词与音色克隆',
    shortLabel: 'Qwen3 · 台词',
    group: '音频',
    mode: 'audio',
    description: '从台词生成语音，可连接台词节点克隆音色。',
    hidden: true,
    capabilities: { voiceDesign: true, count: false },
  },
  {
    model_id: S2V_VIDEO_MODEL_ID,
    label: 'Wan 2.2 对口型 · 14B S2V',
    shortLabel: 'Wan 2.2 · 对口型',
    group: '视频',
    mode: 'video',
    description: '根据首帧图片和台词生成有声对口型视频，时长由音频决定。',
    capabilities: {
      speechAudio: true, aspectRatio: true, supportedAspectRatios: ['16:9', '9:16', '1:1', '3:4'],
      videoResolution: true, supportedResolutions: ['480p', '360p'], count: false,
    },
  },
  {
    model_id: MUX_VIDEO_MODEL_ID,
    label: 'FFmpeg 台词音画合流',
    shortLabel: '音画合流',
    group: '视频',
    mode: 'video',
    description: '将台词音轨合入已生成的视频。',
    hidden: true,
    capabilities: { videoAudio: true, count: false },
  },
];

export const MODEL_GROUPS: { group: CreationModel['group']; label: string; mode: CreationMode }[] = [
  { group: '图片', label: '图片', mode: 'image' },
  { group: '改图', label: '改图', mode: 'edit' },
  { group: '视频', label: '视频', mode: 'video' },
];

export function modelById(modelId: string): CreationModel {
  return CREATION_MODELS.find((item) => item.model_id === modelId)
    ?? CREATION_MODELS.find((item) => item.model_id === 'qwen21_stock_t2i')
    ?? CREATION_MODELS[0];
}

export const VIDEO_MODEL_ID = 'wan22_cinema_i2v';

export function composerVideoModelId(modelId?: string | null, includeHidden = false): string {
  const model = modelId ? modelById(modelId) : undefined;
  return model?.capabilities?.videoMotionAmplitude && (includeHidden || !model.hidden) ? model.model_id : VIDEO_MODEL_ID;
}

export function maxVideoReferenceImages(modelId: string): number {
  return modelById(modelId).capabilities?.maxReferenceImages ?? 1;
}

export function defaultModelForMode(mode: CreationMode): CreationModel {
  if (mode === 'edit') return modelById('qwen21_stock_edit');
  if (mode === 'video') return modelById(VIDEO_MODEL_ID);
  return modelById('qwen21_stock_t2i');
}

/** Product models offered for new selection. Hidden entries still resolve for history. */
export function selectableModels(): CreationModel[] {
  return CREATION_MODELS.filter((model) => !model.hidden && !model.capabilities?.speechAudio);
}

export function getModelCapabilities(modelId: string): ModelCapabilities {
  const model = modelById(modelId);
  if (model.capabilities) return model.capabilities;
  if (model.mode === 'edit') {
    return {
      aspectRatio: true,
      supportedAspectRatios: ['1:1', '3:4', '9:16', '16:9'],
      quality: true,
      supportedQualities: ['standard', 'fast', 'hd'],
      count: false,
      supportedCounts: [1],
      editMode: true,
      preset: true,
    };
  }
  if (model.mode === 'video') {
    return {
      aspectRatio: true,
      supportedAspectRatios: ['16:9', '9:16', '1:1', '3:4'],
      videoResolution: true,
      supportedResolutions: ['360p', '480p'],
      videoDuration: true,
      supportedDurations: [5, 7],
      count: false,
      supportedCounts: [1],
    };
  }
  const isKrea = modelId.startsWith('krea');
  return {
    aspectRatio: true,
    supportedAspectRatios: ['1:1', '3:4', '9:16', '16:9'],
    quality: !isKrea,
    supportedQualities: isKrea ? [] : ['standard', 'fast', 'hd'],
    count: true,
    supportedCounts: [1, 4, 8],
    lora: isKrea || (modelId.startsWith('qwen21') && !modelId.includes('edit')),
    stylePack: true,
  };
}

export function getModelDefaults(modelId: string): ModelDefaults {
  const model = modelById(modelId);
  if (model.defaults) return model.defaults;
  if (model.mode === 'edit') {
    return {
      aspectRatio: '3:4',
      quality: 'hd',
      count: 1,
      editMode: 'full',
      preset: { enabled: false },
    };
  }
  if (model.mode === 'video') {
    return {
      aspectRatio: '3:4',
      videoResolution: '360p',
      videoDuration: 5,
      count: 1,
    };
  }
  return {
    aspectRatio: '3:4',
    quality: 'hd',
    count: 1,
    lora: null,
    stylePack: { enabled: false },
  };
}

export interface CreationDraft {
  modelId: string;
  mode: CreationMode;
  prompt: string;
  quality: Quality;
  aspectRatio: AspectRatio;
  count: 1 | 4 | 8;
  editMode: EditMode;
  sourceAssetId?: string;
  referenceAssetIds?: string[];
}
