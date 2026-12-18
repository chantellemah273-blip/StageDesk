/**
 * MobileApp Phase A domain contract.
 *
 * Everything the UI knows is expressed through these transport-friendly models.
 * Media is always referenced by `asset_id`; no absolute filesystem path is
 * allowed to leak into a UI model.
 */

export type AssetKind = 'image' | 'video' | 'audio';

export interface Asset {
  asset_id: string;
  kind: AssetKind;
  title: string;
  /** Resolvable display URL (mock data URI or same-origin mock file). */
  url: string;
  proxy_url?: string;
  /** Optional smaller preview. Falls back to `url` when absent. */
  thumb_url?: string;
  /** Cached first-frame JPEG for video assets. */
  poster_url?: string;
  width?: number;
  height?: number;
  duration_sec?: number;
  has_audio?: boolean;
  favorite?: boolean;
  created_at: string;
  source: 'mock' | 'upload' | 'gateway';
  origin_type?: 'canvas' | 'conversation' | 'upload';
  origin_id?: string | null;
  origin_title?: string | null;
  /** The file was deleted. The generation record can still name this id. */
  missing?: boolean;
}

export type Quality = 'fast' | 'standard' | 'hd';
export type VideoCinemaQuality = Exclude<Quality, 'fast'>;
export type AspectRatio = '1:1' | '3:4' | '9:16' | '16:9';

export type JobType = 'generate_image' | 'edit_image' | 'generate_video' | 'add_video_audio' | 'generate_speech' | 'mux_video_audio' | 'upscale';
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

/** Mask stroke point, in source-image pixel coordinates. */
export interface MaskPoint {
  x: number;
  y: number;
}

export interface MaskStroke {
  id: string;
  brush_size: number;
  points: MaskPoint[];
}

/**
 * Independent mask document. It does NOT reference any ComfyUI node or
 * workflow parameter. A future AgentGatewayAdapter can translate this into
 * whatever the backend preset layer expects.
 */
export interface MaskDocument {
  version: 1;
  source_asset_id: string | null;
  /** Source image size in pixels; strokes are relative to this space. */
  width: number;
  height: number;
  brush_size: number;
  strokes: MaskStroke[];
  updated_at: string;
}

export interface ProjectOrigin { source_surface?: 'canvas'; canvas_id?: string; canvas_title?: string }

export interface GenerateImageInput extends ProjectOrigin {
  conversation_id?: string | null;
  prompt: string;
  quality: Quality;
  aspect_ratio: AspectRatio;
  count: 1 | 4 | 8;
  /** Optional creation model id (UI-level selection, mock ignores it). */
  model_id?: string;
  /** Optional reference assets added through the Composer "+" button. */
  reference_asset_ids?: string[];
  /** Visible text before the mounted style is applied. */
  user_prompt?: string;
  style_snapshot?: PresetSnapshot | null;
  /** Optional single Krea 2 LoRA; omitted or empty means disabled. */
  loras?: KreaLoraSelection[];
}

export interface KreaLoraSelection {
  id: string;
  strength: number;
}

/** Public product metadata returned by AgentGateway's single Krea LoRA registry. */
export interface KreaLoraRegistryEntry {
  id: string;
  display_name: string;
  category: string;
  filename: string;
  base_model: string;
  compatible_models: string[];
  compatibility_status: Record<string, 'PASS' | 'LOAD PASS / EFFECT NOT VERIFIED' | 'FAIL' | 'NOT TESTED'>;
  creator: string;
  source: string;
  download_source: string;
  source_type: string;
  version: string;
  version_id: number;
  released_at: string;
  bytes: number;
  sha256: string;
  license: {
    name: string;
    allow_no_credit: boolean;
    allow_commercial_use: string[];
    allow_derivatives: boolean;
    allow_different_license: boolean;
  };
  default_strength: number;
  min_strength: number;
  max_strength: number;
  strength_step: number;
  strength_source: string;
  available: boolean;
}

export interface RequestLoraSnapshot extends KreaLoraSelection {
  display_name: string;
  filename: string;
  sha256: string;
  version: string;
  version_id: number;
}

export type PresetSnapshot = Pick<PromptPreset, 'id' | 'name' | 'prompt' | 'scope' | 'apply_mode'>;

/** Versioned, historical inputs returned by the gateway; null means legacy/unavailable. */
export interface RequestSnapshot extends ProjectOrigin {
  version: 1 | 2;
  mode: 'image' | 'edit' | 'video' | 'audio' | 'upscale';
  prompt: string;
  user_prompt: string;
  model_id: string | null;
  aspect_ratio: AspectRatio | null;
  quality: Quality | null;
  count: number;
  seed: number;
  source_asset_id: string | null;
  reference_asset_ids: string[];
  style_snapshot: PresetSnapshot | null;
  preset_snapshot: PresetSnapshot | null;
  edit_mode?: EditMode;
  mask?: MaskDocument | null;
  width?: number | null;
  height?: number | null;
  steps?: number | null;
  high_steps?: number;
  motion_amplitude?: number;
  loras?: RequestLoraSnapshot[];
  frames?: number | null;
  fps?: number | null;
  resolution?: string | null;
  duration_sec?: number | null;
  fast?: boolean;
  operation?: string | null;
  text?: string;
  voice_instruct?: string;
  speaker_name?: string;
  language?: string;
  ref_audio_asset_id?: string;
  ref_text?: string;
  video_asset_id?: string;
  audio_asset_id?: string;
  ambience_video_asset_id?: string;
  ambience_volume_db?: number;
  negative_prompt?: string;
  camera_spec?: Record<string, unknown>;
  camera_preset?: string;
  camera_speed?: number;
  control_video_asset_id?: string;
  end_frame_asset_id?: string;
  ref_image_asset_id?: string;
  lock_start_frame?: boolean;
  scale?: number | null;
  target_resolution?: number | null;
  engine?: string | null;
}

export type VideoResolution = '360p' | '480p' | '720p';

export interface GenerateVideoInput extends ProjectOrigin {
  user_prompt?: string;
  style_snapshot?: PresetSnapshot | null;
  conversation_id?: string | null;
  prompt: string;
  quality: Quality;
  motion_amplitude?: number;
  aspect_ratio: AspectRatio;
  source_asset_id: string;
  audio_asset_id?: string;
  model_id?: string;
  resolution?: VideoResolution;
  duration_sec?: number;
  frames?: number;
  control_video_asset_id?: string;
  camera_spec?: Record<string, unknown>;
  camera_preset?: string;
  camera_speed?: number;
  end_frame_asset_id?: string;
  ref_image_asset_id?: string;
  lock_start_frame?: boolean;
  fast?: boolean;
}

export type EditMode = 'full' | 'local';

export interface EditImageInput extends ProjectOrigin {
  user_prompt?: string;
  style_snapshot?: PresetSnapshot | null;
  loras?: KreaLoraSelection[];
  conversation_id?: string | null;
  prompt: string;
  quality: Quality;
  source_asset_id: string;
  mask: MaskDocument;
  edit_mode: EditMode;
  model_id?: string;
  aspect_ratio?: AspectRatio;
  preset_snapshot?: PresetSnapshot | null;
}

export interface UpscaleInput extends ProjectOrigin {
  conversation_id?: string | null;
  source_asset_id: string;
  scale: 2 | 4;
  kind?: 'image' | 'video';
}

export interface AddVideoAudioInput {
  source_asset_id: string;
  prompt: string;
  negative_prompt?: string;
  duration_sec?: number;
  model_id?: string;
  source_surface?: string;
  canvas_id?: string;
  canvas_title?: string;
  conversation_id?: string;
}

export interface GenerateSpeechInput extends ProjectOrigin {
  conversation_id?: string | null;
  model_id?: string;
  text: string;
  voice_instruct?: string;
  speaker_name?: string;
  language?: string;
  ref_audio_asset_id?: string;
  ref_text?: string;
}

export interface MuxVideoAudioInput extends ProjectOrigin {
  conversation_id?: string | null;
  model_id?: string;
  video_asset_id: string;
  audio_asset_id: string;
  ambience_video_asset_id?: string;
  ambience_volume_db?: number;
}

export type JobInput =
  | AddVideoAudioInput
  | GenerateSpeechInput
  | MuxVideoAudioInput
  | GenerateImageInput
  | GenerateVideoInput
  | EditImageInput
  | UpscaleInput;

export function jobOutputKind(job: Pick<Job, 'type' | 'input'>): AssetKind {
  const { type, input } = job;
  if (type === 'generate_speech') return 'audio';
  if (type === 'generate_video' || type === 'add_video_audio' || type === 'mux_video_audio') return 'video';
  return type === 'upscale' && input && 'kind' in input && input.kind === 'video' ? 'video' : 'image';
}

export interface Job {
  started_at?: string;
  finished_at?: string;
  conversation_id?: string | null;
  job_id: string;
  type: JobType;
  status: JobStatus;
  priority?: number;
  progress: number; // 0..100
  input: JobInput;
  request_snapshot?: RequestSnapshot | null;
  output_asset_ids: string[];
  retired_output_asset_ids?: string[];
  error?: string;
  created_at: string;
  updated_at: string;
}

export type PromptPresetScope = 'all' | 'image' | 'edit' | 'video';
export type PromptPresetApplyMode = 'append' | 'replace';

export interface PromptPreset {
  id: string;
  name: string;
  prompt: string;
  scope: PromptPresetScope;
  apply_mode: PromptPresetApplyMode;
  /**
   * One active directive per group: image/all/edit share a group; video is independent.
   */
  active: boolean;
  created_at: string;
  updated_at: string;
}

export type PromptPresetInput = Pick<PromptPreset, 'name' | 'prompt' | 'scope' | 'apply_mode' | 'active'>;

export type JobEventType =
  | 'job.queued'
  | 'job.running'
  | 'job.progress'
  | 'job.completed'
  | 'job.failed'
  | 'job.cancelled';

export interface JobEventPayload {
  type: JobEventType;
  job: Job;
  progress?: number;
  /** Provenance bucket of the underlying gateway event, when it carries one. */
  source_scope?: string;
}

export interface AssetEventPayload {
  type: 'asset.created';
  asset: Asset;
  /** Provenance bucket of the created asset, when the gateway event carries one. */
  source_scope?: string;
}

export type BackendEventPayload = JobEventPayload | AssetEventPayload;
export type BackendEventType = BackendEventPayload['type'] | '*';

export interface AssetFilter {
  origin_type?: 'canvas' | 'conversation' | 'upload';
  removed?: boolean;
  kind?: AssetKind | 'all';
  recent?: boolean;
  favorite?: boolean;
  /**
   * Read surface for the asset library. Omitting it lets the gateway apply its
   * own safe default (the user's own library); `archive` deliberately reaches
   * every asset, including acceptance fixtures.
   */
  scope?: 'work' | 'system_test' | 'system' | 'unscoped' | 'archive';
}

export interface Workspace {
  workspace_id: string;
  name: string;
  phase: string;
  adapter: 'mock' | 'agent_gateway';
}

/**
 * The single contract pages are allowed to depend on.
 * Phase A: MockBackendAdapter implements it.
 * Phase B: AgentGatewayAdapter will implement the same interface.
 */
export interface CreationConversation {
  conversation_id: string;
  title: string;
  is_default: number;
  created_at: string;
  updated_at: string;
  job_ids: string[];
}

export interface VideoChainPlanInput { prompt: string; segments: number; segment_duration_sec?: number }
export interface VideoChainPlan { ok: true; mode: 'llm' | 'fallback'; prompts: string[] }
export interface ExportTimelineClipInput {
  asset_id: string;
  trim_start: number;
  trim_end: number;
}
export interface ExportTimelineInput {
  clips: ExportTimelineClipInput[];
  canvas_id?: string;
  canvas_title?: string;
}

export interface BackendAdapter {
  getAssetDeletionInfo?(id: string): Promise<AssetDeletionInfo>;
  changeAssetLibrary?(id: string, action: 'remove' | 'restore' | 'permanent' | 'retire', context?: { canvasId?: string; nodeId?: string; jobId?: string }): Promise<void>;
  listAssetPage?(filter: AssetFilter, offset?: number): Promise<{ assets: Asset[]; next_offset: number | null }>;
  listCreationConversations?(): Promise<CreationConversation[]>;
  createCreationConversation?(title?: string): Promise<CreationConversation>;
  renameCreationConversation?(id: string, title: string): Promise<void>;
  deleteCreationConversation?(id: string): Promise<void>;
  /** Optional capability flags for real-backend UIs (e.g. hide unsupported retry). */
  capabilities?: {
    retry_job?: boolean;
    /** Hiding a creation record leaves it available in the task audit list. */
    hide_creation_record_only?: boolean;
    favorites?: boolean;
    real_jobs?: boolean;
    real_assets?: boolean;
  };
  listKreaLoras(): Promise<KreaLoraRegistryEntry[]>;
  getWorkspace(): Promise<Workspace>;
  getCreationPreferences?(workspaceId?: string): Promise<Record<string, unknown> | null>;
  saveCreationPreferences?(preferences: Record<string, unknown>, workspaceId?: string): Promise<Record<string, unknown> | null>;
  listAssets(filter?: AssetFilter): Promise<Asset[]>;
  getAsset(assetId: string): Promise<Asset | null>;
  uploadAsset(file: File, kind?: AssetKind): Promise<Asset>;
  extractVideoLastFrame(assetId: string): Promise<Asset>;
  planVideoChainPrompts(input: VideoChainPlanInput): Promise<VideoChainPlan>;
  concatVideos(input: { asset_ids: string[]; canvas_id?: string; canvas_title?: string; prompt?: string }): Promise<Asset>;
  exportTimeline(input: ExportTimelineInput): Promise<Asset>;
  cleanupTimelineProxies?(assetIds: string[]): Promise<void>;
  setAssetFavorite(assetId: string, favorite: boolean): Promise<Asset | null>;
  listJobs(): Promise<Job[]>;
  getJob(jobId: string): Promise<Job | null>;
  submitJob(type: 'generate_image', input: GenerateImageInput): Promise<Job>;
  submitJob(type: 'generate_video', input: GenerateVideoInput): Promise<Job>;
  submitJob(type: 'add_video_audio', input: AddVideoAudioInput): Promise<Job>;
  submitJob(type: 'generate_speech', input: GenerateSpeechInput): Promise<Job>;
  submitJob(type: 'mux_video_audio', input: MuxVideoAudioInput): Promise<Job>;
  submitJob(type: 'edit_image', input: EditImageInput): Promise<Job>;
  submitJob(type: 'upscale', input: UpscaleInput): Promise<Job>;
  cancelJob(jobId: string): Promise<Job | null>;
  retryJob(jobId: string): Promise<Job | null>;
  hideJobRecord(jobId: string): Promise<boolean>;
  /**
   * 重新生成: submit a brand new job that rebuilds this record's own request
   * (prompt / ratio / quality / model / source image, i.e. including the 画风包
   * as it was composed at the time) with a fresh sampler seed and a new seed
   * roll. Never returns the original job or asset.
   */
  regenerateJob(jobId: string, conversationId?: string): Promise<Job | null>;
  listPromptPresets(): Promise<PromptPreset[]>;
  createPromptPreset(input: PromptPresetInput): Promise<PromptPreset>;
  updatePromptPreset(id: string, input: PromptPresetInput): Promise<PromptPreset>;
  deletePromptPreset(id: string): Promise<boolean>;
  subscribe(
    event: BackendEventType,
    handler: (payload: BackendEventPayload) => void,
  ): () => void;
}

export interface AssetDeletionInfo {
  asset_id: string;
  removed: boolean;
  protected: boolean;
  references: { label: string; count: number }[];
  can_permanently_delete: boolean;
  reason: string | null;
}
