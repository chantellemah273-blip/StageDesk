import type { AspectRatio, Quality } from '../types/domain';

export interface PresetOption<T extends string | number> {
  value: T;
  label: string;
  hint?: string;
}

export const QUALITY_PRESETS: PresetOption<Quality>[] = [
  { value: 'fast', label: '快速', hint: '速度优先' },
  { value: 'standard', label: '标准', hint: '平衡' },
  { value: 'hd', label: '高画质', hint: '质量优先' },
];

export const ASPECT_RATIOS: PresetOption<AspectRatio>[] = [
  { value: '1:1', label: '1:1', hint: '方形' },
  { value: '3:4', label: '3:4', hint: '人像' },
  { value: '9:16', label: '9:16', hint: '竖屏' },
  { value: '16:9', label: '16:9', hint: '横屏' },
];

export const IMAGE_COUNTS: PresetOption<1 | 4 | 8>[] = [
  { value: 1, label: '1' },
  { value: 4, label: '4' },
  { value: 8, label: '8' },
];

export const UPSCALE_FACTORS: PresetOption<2 | 4>[] = [
  { value: 2, label: '2×' },
  { value: 4, label: '4×' },
];

export const JOB_TYPE_LABELS: Record<string, string> = {
  generate_image: '生图',
  edit_image: '改图',
  generate_video: '视频',
  generate_speech: '台词',
  mux_video_audio: '音画合流',
  add_video_audio: '视频配音',
  upscale: '超分',
};

export const JOB_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};
