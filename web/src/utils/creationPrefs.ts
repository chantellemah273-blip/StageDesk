import { migrateQwenLora, REMOVED_QWEN_LORA_ID } from './qwenLora';
import type { AspectRatio, EditMode, Quality, VideoCinemaQuality, VideoResolution } from '../types/domain';
import {
  composerVideoModelId,
  defaultModelForMode,
  getModelCapabilities,
  getModelDefaults,
  modelById,
  normalizeVideoMotionAmplitude,
  type CreationMode,
  type ModelCapabilities,
  type ModelDefaults,
} from '../config/creationModels';

/**
 * Structured state for LoRA preferences to prevent illegal combinations
 * like enabled=true with missing id.
 */
export interface LoraPreference {
  enabled: boolean;
  id?: string;
  strength?: number;
}

export interface PresetPreference {
  enabled: boolean;
  id?: string;
}

/**
 * Parameter state remembered for a specific model.
 *
 * Deliberately NOT stored: prompt, reference images, edit source image, masks,
 * seed, or transient status — those belong to one attempt, not sticky settings.
 */
export interface ModelPreferences {
  aspectRatio: AspectRatio;
  quality?: Quality;
  count?: 1 | 4 | 8;
  editMode?: EditMode;
  lora?: LoraPreference | null;
  stylePack?: PresetPreference | null;
  preset?: PresetPreference | null;
  videoFast?: boolean;
  videoMotionAmplitude?: number;
  videoCinemaQuality?: VideoCinemaQuality;
  videoResolution?: VideoResolution;
  videoDuration?: 5 | 7 | number;
}

/**
 * Each mode remembers which model was used last, and every model remembers
 * its own complete parameter state.
 */
export interface ModePreferences {
  lastModelId: string;
  models: Record<string, ModelPreferences>;
  // Backward compatibility fields for legacy v1-v3 consumers
  modelId?: string;
  aspectRatio?: AspectRatio;
  quality?: Quality;
  count?: 1 | 4 | 8;
  videoFast?: boolean;
  videoMotionAmplitude?: number;
  videoCinemaQuality?: VideoCinemaQuality;
  videoResolution?: VideoResolution;
  videoDuration?: 5 | 7 | number;
  editMode?: EditMode;
  lora?: LoraPreference | null;
  stylePack?: PresetPreference | null;
  preset?: PresetPreference | null;
  version?: number;
}

export interface LastUsedImageConfig {
  modelId: string;
  editModelId?: string;
  aspectRatio: AspectRatio;
  quality: Quality;
  count: number;
  loraEnabled: boolean;
  loraId: string | null;
  loraStrength: number;
  directiveId: string | null;
  prompt: string;
}

export interface LastUsedVideoConfig {
  modelId: string;
  aspectRatio: AspectRatio;
  resolution: VideoResolution;
  duration: number;
  fast: boolean;
  videoMotionAmplitude?: number;
  videoCinemaQuality?: VideoCinemaQuality;
  count: number;
  directiveId: string | null;
  prompt: string;
}

export interface LastUsedCreationConfig {
  updatedAt: number;
  mode: 'video' | 'image';
  image: LastUsedImageConfig;
  video: LastUsedVideoConfig;
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

export interface CreationPrefsV4 {
  updatedAt?: number;
  lastUsed?: LastUsedCreationConfig;
  version: 4;
  lastMode?: CreationMode;
  image?: ModePreferences;
  edit?: ModePreferences;
  video?: ModePreferences;
}

/**
 * Legacy interface for backward compatibility with existing callers.
 */
export interface CreationPrefs {
  version?: 3 | 4;
  modelId: string;
  aspectRatio: AspectRatio;
  quality: Quality;
  count: 1 | 4 | 8;
  videoFast?: boolean;
  videoMotionAmplitude?: number;
  videoCinemaQuality?: VideoCinemaQuality;
  videoResolution?: VideoResolution;
  videoDuration?: 5 | 7 | number;
  editMode?: EditMode;
  lora?: LoraPreference | null;
  stylePack?: PresetPreference | null;
  preset?: PresetPreference | null;
}

export type PrefsByMode = Partial<Record<CreationMode, CreationPrefs>>;

const STORAGE_PREFIX = 'stagedesk.creation-prefs';
const LAST_BUCKET_KEY = `${STORAGE_PREFIX}.last`;

export function creationPrefsKey(workspaceId: string | null | undefined): string {
  return `${STORAGE_PREFIX}.${workspaceId && workspaceId.trim() ? workspaceId : 'anon'}`;
}

const VALID_ASPECT_RATIOS: AspectRatio[] = ['1:1', '3:4', '9:16', '16:9'];
const VALID_QUALITIES: Quality[] = ['standard', 'fast', 'hd'];

function isCount(value: unknown): value is 1 | 4 | 8 {
  return value === 1 || value === 4 || value === 8;
}

/**
 * Validates and normalizes parameters against model capabilities and defaults.
 * Unsupported or illegal fields automatically fall back without breaking.
 */
export function validateModelPreferences(
  modelId: string,
  raw: Partial<ModelPreferences> = {},
): ModelPreferences {
  const cap: ModelCapabilities = getModelCapabilities(modelId);
  const def: ModelDefaults = getModelDefaults(modelId);

  // 1. Aspect Ratio
  let aspectRatio: AspectRatio = def.aspectRatio;
  if (typeof raw.aspectRatio === 'string' && VALID_ASPECT_RATIOS.includes(raw.aspectRatio as AspectRatio)) {
    const candidate = raw.aspectRatio as AspectRatio;
    if (!cap.supportedAspectRatios || cap.supportedAspectRatios.includes(candidate)) {
      aspectRatio = candidate;
    }
  }

  // 2. Quality
  let quality: Quality | undefined = undefined;
  if (typeof raw.quality === 'string' && VALID_QUALITIES.includes(raw.quality as Quality)) {
    quality = raw.quality as Quality;
  } else if (cap.quality !== false) {
    quality = def.quality ?? 'hd';
  }

  // 3. Count
  let count: 1 | 4 | 8 = 1;
  if (isCount(raw.count)) {
    count = raw.count;
  } else {
    count = def.count ?? 1;
  }

  // 4. LoRA (only if model supports it)
  let lora: LoraPreference | null | undefined = cap.lora && raw.lora === undefined ? undefined : null;
  if (cap.lora) {
    if (raw.lora && typeof raw.lora === 'object') {
      const enabled = Boolean(raw.lora.enabled);
      const id = typeof raw.lora.id === 'string' ? raw.lora.id.trim() : undefined;
      const strength = typeof raw.lora.strength === 'number' && !isNaN(raw.lora.strength)
        ? Math.max(0, Math.min(2, Number(raw.lora.strength.toFixed(2))))
        : 0.7;
      if (enabled && id) {
        const selection = migrateQwenLora(modelId, { id, strength });
        lora = selection ? { enabled: true, ...selection } : null;
      } else if (!enabled) {
        lora = id === REMOVED_QWEN_LORA_ID ? null : { enabled: false, id, strength };
      }
    }
  }

  // 5. Style Pack
  let stylePack: PresetPreference | null = null;
  if (cap.stylePack !== false && raw.stylePack && typeof raw.stylePack === 'object') {
    const enabled = Boolean(raw.stylePack.enabled);
    const id = typeof raw.stylePack.id === 'string' ? raw.stylePack.id.trim() : undefined;
    stylePack = { enabled, id };
  }

  // 6. Edit Preset
  let preset: PresetPreference | null = null;
  if (cap.preset !== false && raw.preset && typeof raw.preset === 'object') {
    const enabled = Boolean(raw.preset.enabled);
    const id = typeof raw.preset.id === 'string' ? raw.preset.id.trim() : undefined;
    preset = { enabled, id };
  }

  // 7. Edit Mode
  let editMode: EditMode | undefined = undefined;
  if (cap.editMode) {
    editMode = raw.editMode === 'local' ? 'local' : 'full';
  }

  // 8. Video Resolution
  let videoResolution: VideoResolution | undefined = undefined;
  if (cap.videoResolution) {
    const supported = cap.supportedResolutions ?? ['360p', '480p'];
    if (raw.videoResolution && supported.includes(raw.videoResolution)) {
      videoResolution = raw.videoResolution;
    } else if (raw.videoResolution === '720p' && supported.includes('480p')) {
      videoResolution = '480p';
    } else {
      videoResolution = raw.videoResolution === '480p' ? '480p' : '360p';
    }
  }

  // 9. Video Duration
  let videoDuration: 5 | 7 | number | undefined = undefined;
  if (cap.videoDuration) {
    videoDuration = raw.videoDuration === 7 ? 7 : (raw.videoDuration && raw.videoDuration > 0 ? raw.videoDuration : 5);
  }

  return {
    aspectRatio,
    quality,
    count,
    editMode,
    lora,
    stylePack,
    preset,
    videoFast: cap.videoDuration ? (typeof raw.videoFast === 'boolean' ? raw.videoFast : !cap.videoCinemaQuality) : undefined,
    videoMotionAmplitude: cap.videoMotionAmplitude ? normalizeVideoMotionAmplitude(raw.videoMotionAmplitude ?? def.videoMotionAmplitude) : undefined,
    videoCinemaQuality: cap.videoCinemaQuality ? (raw.videoCinemaQuality === 'hd' ? 'hd' : 'standard') : undefined,
    videoResolution,
    videoDuration,
  };
}

function parseRawJson(raw: string | null): Record<string, any> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Migrates any raw bucket (v1, v2, v3 or unversioned) into CreationPrefsV4 structure.
 */
export function migrateBucketToV4(raw: Record<string, any>): CreationPrefsV4 {
  const modes: CreationMode[] = ['image', 'edit', 'video'];
  const result: CreationPrefsV4 = { version: 4, lastMode: ['image', 'edit', 'video'].includes(raw.lastMode) ? raw.lastMode : undefined };
  if (Number.isFinite(raw.updatedAt)) result.updatedAt = raw.updatedAt;
  if (raw.lastUsed && typeof raw.lastUsed === 'object') result.lastUsed = normalizeLastUsed(raw.lastUsed);

  for (const mode of modes) {
    const entry = raw[mode];
    const defaultModel = defaultModelForMode(mode);
    if (!entry || typeof entry !== 'object') {
      result[mode] = {
        lastModelId: defaultModel.model_id,
        models: {
          [defaultModel.model_id]: validateModelPreferences(defaultModel.model_id, {}),
        },
      };
      continue;
    }

    const version = typeof entry.version === 'number' ? entry.version : (typeof raw.version === 'number' ? raw.version : 1);
    let modelId = typeof entry.modelId === 'string' && entry.modelId ? entry.modelId : (entry.lastModelId || defaultModel.model_id);
    let aspectRatio = entry.aspectRatio as AspectRatio;

    // v1 migrations
    if (version < 2) {
      if (mode === 'image' && modelById(modelId).model_id !== modelId) modelId = defaultModel.model_id;
      if (mode === 'edit' && modelId === 'flux_klein_4b') modelId = defaultModel.model_id;
      if (aspectRatio === '16:9' && mode !== 'video') aspectRatio = '3:4';
    }
    // v2 migrations
    if (version < 3) {
      if (mode === 'image' && ['krea2_turbo', 'qwen21_stock_t2i'].includes(modelId)) modelId = defaultModel.model_id;
      if (mode === 'edit' && modelId === 'qwen21_stock_edit') modelId = defaultModel.model_id;
    }

    const existingModels: Record<string, ModelPreferences> = {};
    const legacyVideoPrefs = mode === 'video' ? entry.models?.[entry.lastModelId || modelId] : undefined;
    if (entry.models && typeof entry.models === 'object') {
      for (const [mId, mPrefs] of Object.entries(entry.models)) {
        if (mPrefs && typeof mPrefs === 'object' && (mode !== 'video' || composerVideoModelId(mId) === mId)) {
          existingModels[mId] = validateModelPreferences(mId, mPrefs as Partial<ModelPreferences>);
        }
      }
    }
    if (mode === 'video') {
      modelId = composerVideoModelId(modelId);
      existingModels[modelId] ??= validateModelPreferences(modelId, legacyVideoPrefs ?? entry);
    }

    // If lastModelId does not have its own bucket, populate it from entry properties
    if (!existingModels[modelId]) {
      existingModels[modelId] = validateModelPreferences(modelId, {
        ...entry,
        aspectRatio: typeof aspectRatio === 'string' ? aspectRatio : (typeof entry.aspectRatio === 'string' ? entry.aspectRatio as AspectRatio : undefined),
        quality: typeof entry.quality === 'string' ? entry.quality as Quality : undefined,
        count: isCount(entry.count) ? entry.count : undefined,
        editMode: entry.editMode,
        lora: entry.lora,
        stylePack: entry.stylePack,
        preset: entry.preset,
        videoResolution: entry.videoResolution,
        videoDuration: entry.videoDuration,
      });
    }

    const lastPrefs = existingModels[modelId] || validateModelPreferences(modelId, {});

    result[mode] = {
      ...entry,
      lastModelId: modelId,
      models: existingModels,
      // Backward compatibility top-level fields
      modelId,
      aspectRatio: lastPrefs.aspectRatio,
      quality: lastPrefs.quality,
      count: lastPrefs.count,
      videoFast: lastPrefs.videoFast,
      videoMotionAmplitude: lastPrefs.videoMotionAmplitude,
      videoCinemaQuality: lastPrefs.videoCinemaQuality,
      videoResolution: lastPrefs.videoResolution,
      videoDuration: lastPrefs.videoDuration,
      editMode: lastPrefs.editMode,
      lora: lastPrefs.lora,
      stylePack: lastPrefs.stylePack,
      preset: lastPrefs.preset,
      version: 4,
    };
  }

  return result;
}

function readRawBucket(workspaceId?: string | null): Record<string, any> {
  try {
    const own = parseRawJson(localStorage.getItem(creationPrefsKey(workspaceId)));
    if (workspaceId?.trim()) return own;
    const last = parseRawJson(localStorage.getItem(LAST_BUCKET_KEY));
    const stamp = (raw: Record<string, any>) => raw.updatedAt ?? raw.lastUsed?.updatedAt ?? 0;
    return !Object.keys(own).length || stamp(last) > stamp(own) ? last : own;
  } catch {
    return {};
  }
}

function readStorageBucket(workspaceId?: string | null): CreationPrefsV4 {
  return migrateBucketToV4(readRawBucket(workspaceId));
}

const qwenImageFamilies = ['stock'];
export function pairedImageModel(modelId: string, mode: 'image' | 'edit'): string | undefined {
  const family = qwenImageFamilies.find(id => modelId === 'qwen21_' + id + '_t2i' || modelId === 'qwen21_' + id + '_edit');
  return family && 'qwen21_' + family + (mode === 'image' ? '_t2i' : '_edit');
}

// A surface with fewer choices should not schedule more work than the stored count.
export const workbenchCount = (count: number): 1 | 4 | 8 => count === 8 ? 8 : count >= 4 ? 4 : 1;

function normalizeLastUsed(raw: DeepPartial<LastUsedCreationConfig>): LastUsedCreationConfig {
  const image = raw.image ?? {};
  const video = raw.video ?? {};
  const videoModelId = composerVideoModelId(video.modelId);
  const validRatio = (value?: AspectRatio): AspectRatio => value && VALID_ASPECT_RATIOS.includes(value) ? value : '3:4';
  const validCount = (value?: number) => value && [1, 2, 3, 4, 8].includes(value) ? value : 1;
  const imageModel = image.modelId && modelById(image.modelId).model_id === image.modelId && modelById(image.modelId).mode === 'image'
    ? image.modelId : defaultModelForMode('image').model_id;
  const editModel = image.editModelId && modelById(image.editModelId).model_id === image.editModelId && modelById(image.editModelId).mode === 'edit'
    ? image.editModelId : pairedImageModel(imageModel, 'edit') ?? defaultModelForMode('edit').model_id;
  return {
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt! : 0,
    mode: raw.mode === 'image' ? 'image' : 'video',
    image: {
      modelId: imageModel,
      editModelId: editModel,
      aspectRatio: validRatio(image.aspectRatio),
      quality: image.quality && VALID_QUALITIES.includes(image.quality) ? image.quality : 'hd',
      count: validCount(image.count),
      loraEnabled: typeof image.loraEnabled === 'boolean' ? image.loraEnabled : Boolean(typeof image.loraId === 'string' && image.loraId && image.loraId !== REMOVED_QWEN_LORA_ID),
      loraId: image.loraId === null ? null : typeof image.loraId === 'string' && image.loraId !== REMOVED_QWEN_LORA_ID ? image.loraId : null,
      loraStrength: Number.isFinite(image.loraStrength) ? Math.max(0, Math.min(2, image.loraStrength!)) : 0.8,
      directiveId: typeof image.directiveId === 'string' ? image.directiveId : null,
      prompt: typeof image.prompt === 'string' ? image.prompt : '',
    },
    video: {
      modelId: videoModelId,
      aspectRatio: validRatio(video.aspectRatio),
      resolution: video.resolution === '480p' || video.resolution === '720p' ? video.resolution : '360p',
      duration: video.duration && [3.5, 5, 7, 15, 20, 30].includes(video.duration) ? video.duration : 5,
      fast: typeof video.fast === 'boolean' ? video.fast : !getModelCapabilities(videoModelId).videoCinemaQuality,
      videoMotionAmplitude: normalizeVideoMotionAmplitude(video.videoMotionAmplitude),
      videoCinemaQuality: video.videoCinemaQuality === 'hd' ? 'hd' : 'standard',
      count: validCount(video.count),
      directiveId: typeof video.directiveId === 'string' ? video.directiveId : null,
      prompt: typeof video.prompt === 'string' ? video.prompt : '',
    },
  };
}

const bucketTimestamp = (bucket: CreationPrefsV4) => bucket.updatedAt ?? bucket.lastUsed?.updatedAt ?? 0;

function lastUsedFromBucket(bucket: CreationPrefsV4): LastUsedCreationConfig {
  if (bucket.lastUsed) return bucket.lastUsed;
  const image = bucket.image;
  const edit = bucket.edit;
  const activeImage = bucket.lastMode === 'edit' ? edit : image;
  const otherImage = activeImage === image ? edit : image;
  const legacyLora = [activeImage, otherImage].find(entry => entry && getModelCapabilities(entry.lastModelId).lora && entry.lora !== undefined)?.lora;
  const style = activeImage?.stylePack ?? activeImage?.preset;
  const video = bucket.video;
  return normalizeLastUsed({
    updatedAt: bucketTimestamp(bucket),
    mode: bucket.lastMode === 'image' || bucket.lastMode === 'edit' ? 'image' : 'video',
    image: {
      modelId: image?.lastModelId,
      editModelId: edit?.lastModelId === defaultModelForMode('edit').model_id && image
        ? pairedImageModel(image.lastModelId, 'edit') ?? edit.lastModelId : edit?.lastModelId,
      aspectRatio: activeImage?.aspectRatio,
      quality: activeImage?.quality,
      count: activeImage?.count,
      loraEnabled: legacyLora === undefined ? undefined : Boolean(legacyLora?.enabled),
      loraId: legacyLora?.id,
      loraStrength: legacyLora?.strength,
      directiveId: style?.enabled ? style.id : null,
    },
    video: {
      modelId: video?.lastModelId,
      aspectRatio: video?.aspectRatio,
      count: video?.count,
      fast: video?.videoFast,
      videoMotionAmplitude: video?.videoMotionAmplitude,
      videoCinemaQuality: video?.videoCinemaQuality,
      resolution: video?.videoResolution,
      duration: video?.videoDuration,
      directiveId: video?.stylePack?.enabled ? video.stylePack.id : null,
    },
  });
}

export function loadLastUsedConfig(workspaceId?: string | null): LastUsedCreationConfig {
  return lastUsedFromBucket(readStorageBucket(workspaceId));
}

function hasPreferences(raw: Record<string, unknown>): boolean {
  return Boolean(raw.lastUsed || raw.lastMode || raw.image || raw.edit || raw.video);
}

export function hasSavedLastUsedConfig(workspaceId?: string | null): boolean {
  return hasPreferences(readRawBucket(workspaceId));
}

export function loadCreationMode(workspaceId: string | null | undefined): CreationMode {
  const bucket = readStorageBucket(workspaceId);
  return bucket.lastMode === 'edit' ? 'edit' : bucket.lastUsed?.mode ?? bucket.lastMode ?? 'video';
}

export function saveCreationMode(workspaceId: string | null | undefined, mode: CreationMode): void {
  writeLastUsed(workspaceId, { mode: mode === 'video' ? 'video' : 'image' }, undefined, false, mode);
}

/**
 * Loads the preferences for a specific model (or the last-used model of the mode).
 */
export function loadModelPreferences(
  workspaceId: string | null | undefined,
  mode: CreationMode,
  requestedModelId?: string,
): { modelId: string; prefs: ModelPreferences } {
  const bucket = readStorageBucket(workspaceId);
  const modeBucket = bucket[mode] ?? migrateBucketToV4({})[mode]!;

  const targetModelId = mode === 'video' ? composerVideoModelId(requestedModelId ?? modeBucket.lastModelId) : requestedModelId && modelById(requestedModelId).mode === mode
    ? requestedModelId
    : (modeBucket.lastModelId && modelById(modeBucket.lastModelId).mode === mode
      ? modeBucket.lastModelId
      : defaultModelForMode(mode).model_id);

  const existingPrefs = modeBucket.models?.[targetModelId];
  const prefs = existingPrefs
    ? validateModelPreferences(targetModelId, existingPrefs)
    : validateModelPreferences(targetModelId, getModelDefaults(targetModelId));

  return { modelId: targetModelId, prefs };
}

export interface PreferencesSyncAdapter {
  getCreationPreferences?(workspaceId?: string): Promise<Record<string, unknown> | null>;
  saveCreationPreferences?(preferences: Record<string, unknown>, workspaceId?: string): Promise<Record<string, unknown> | null>;
}

// Preserve request order when fast model/parameter changes write whole snapshots.
const preferenceWrites = new WeakMap<PreferencesSyncAdapter, Map<string, Promise<unknown>>>();
function persistPreferences(adapter: PreferencesSyncAdapter, workspaceId: string, bucket: CreationPrefsV4): Promise<unknown> | undefined {
  if (!adapter.saveCreationPreferences) return;
  let pending = preferenceWrites.get(adapter);
  if (!pending) { pending = new Map(); preferenceWrites.set(adapter, pending); }
  const previous = pending.get(workspaceId);
  const write = () => adapter.saveCreationPreferences!(bucket as unknown as Record<string, unknown>, workspaceId);
  let next: Promise<unknown>;
  if (previous) {
    next = previous.then(write).catch(() => {});
  } else {
    try { next = Promise.resolve(write()).catch(() => {}); }
    catch { next = Promise.resolve(); }
  }
  pending.set(workspaceId, next);
  void next.finally(() => { if (pending.get(workspaceId) === next) pending.delete(workspaceId); });
  return next;
}

const scheduledWrites = new Map<string, ReturnType<typeof setTimeout>>();

function cancelScheduledWrite(workspaceId: string) {
  clearTimeout(scheduledWrites.get(workspaceId));
  scheduledWrites.delete(workspaceId);
}

function storeBucket(workspaceId: string | null | undefined, bucket: CreationPrefsV4) {
  try {
    const serialized = JSON.stringify(bucket);
    localStorage.setItem(creationPrefsKey(workspaceId), serialized);
    localStorage.setItem(LAST_BUCKET_KEY, serialized);
  } catch { /* storage unavailable */ }
}

function mirrorMode(bucket: CreationPrefsV4, mode: CreationMode, modelId: string, fields: Partial<ModelPreferences>) {
  const previous = bucket[mode];
  const prefs = { ...previous?.models[modelId], ...fields } as ModelPreferences;
  bucket[mode] = {
    ...previous, ...prefs, modelId, lastModelId: modelId, version: 4,
    models: { ...previous?.models, [modelId]: prefs },
  };
}

function writeLastUsed(
  workspaceId: string | null | undefined,
  patch: DeepPartial<LastUsedCreationConfig>,
  adapter?: PreferencesSyncAdapter | null,
  immediateSync = false,
  navigationMode?: CreationMode,
  bucket = readStorageBucket(workspaceId),
  mirror = true,
): LastUsedCreationConfig {
  const previous = lastUsedFromBucket(bucket);
  const imagePatch = { ...patch.image };
  if (imagePatch.modelId && imagePatch.editModelId === undefined) {
    imagePatch.editModelId = pairedImageModel(imagePatch.modelId, 'edit');
  }
  if (imagePatch.editModelId && imagePatch.modelId === undefined) {
    imagePatch.modelId = pairedImageModel(imagePatch.editModelId, 'image');
  }
  const lastUsed = normalizeLastUsed({
    ...previous, ...patch,
    updatedAt: Math.max(Date.now(), bucketTimestamp(bucket) + 1, previous.updatedAt + 1),
    image: { ...previous.image, ...Object.fromEntries(Object.entries(imagePatch).filter(([, value]) => value !== undefined)) },
    video: { ...previous.video, ...patch.video },
  });
  const { image, video } = lastUsed;
  const directive = (id: string | null) => id ? { enabled: true, id } : null;
  const imageFields = {
    aspectRatio: image.aspectRatio, quality: image.quality, count: workbenchCount(image.count),
    lora: { enabled: image.loraEnabled, id: image.loraId ?? undefined, strength: image.loraStrength },
    stylePack: directive(image.directiveId),
  };
  if (mirror) {
    mirrorMode(bucket, 'image', image.modelId, imageFields);
    mirrorMode(bucket, 'edit', image.editModelId ?? defaultModelForMode('edit').model_id, imageFields);
    mirrorMode(bucket, 'video', video.modelId, {
      aspectRatio: video.aspectRatio, count: workbenchCount(video.count), videoFast: video.fast,
      videoMotionAmplitude: video.videoMotionAmplitude, videoCinemaQuality: video.videoCinemaQuality,
      videoResolution: video.resolution, videoDuration: video.duration, stylePack: directive(video.directiveId),
    });
  }
  Object.assign(bucket, { lastUsed, updatedAt: lastUsed.updatedAt, lastMode: navigationMode ?? lastUsed.mode });
  storeBucket(workspaceId, bucket);
  if (workspaceId?.trim() && adapter?.saveCreationPreferences) {
    cancelScheduledWrite(workspaceId);
    if (immediateSync) persistPreferences(adapter, workspaceId, bucket);
    else scheduledWrites.set(workspaceId, setTimeout(() => {
      scheduledWrites.delete(workspaceId);
      persistPreferences(adapter, workspaceId, bucket);
    }, 300));
  }
  return lastUsed;
}

export function updateLastUsedConfig(
  workspaceId: string | null | undefined,
  patch: DeepPartial<LastUsedCreationConfig>,
  adapter?: PreferencesSyncAdapter | null,
  options?: { immediateSync?: boolean },
): LastUsedCreationConfig {
  return writeLastUsed(workspaceId, patch, adapter, options?.immediateSync);
}

/**
 * Saves preferences for a specific model under its mode.
 */
export function saveModelPreferences(
  workspaceId: string | null | undefined,
  mode: CreationMode,
  modelId: string,
  newPrefs: Partial<ModelPreferences>,
  adapter?: PreferencesSyncAdapter | null,
  navigationMode: CreationMode = mode,
): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (mode === 'video') modelId = composerVideoModelId(modelId);
    const bucket = readStorageBucket(workspaceId);
    let modeBucket = bucket[mode];
    if (!modeBucket) {
      modeBucket = {
        lastModelId: modelId,
        models: {},
      };
      bucket[mode] = modeBucket;
    }

    modeBucket.lastModelId = modelId;
    const existing = modeBucket.models[modelId] || {};
    const merged = { ...existing, ...newPrefs };
    const validated = validateModelPreferences(modelId, merged);
    modeBucket.models[modelId] = { ...existing, ...newPrefs, ...validated };

    // Keep backward compatible mode-level properties
    Object.assign(modeBucket, {
      ...newPrefs,
      modelId,
      aspectRatio: validated.aspectRatio,
      ...(validated.quality ? { quality: validated.quality } : {}),
      ...(validated.count ? { count: validated.count } : {}),
      ...(validated.videoResolution ? { videoResolution: validated.videoResolution } : {}),
      ...(validated.videoDuration ? { videoDuration: validated.videoDuration } : {}),
      ...(validated.editMode ? { editMode: validated.editMode } : {}),
      ...(validated.lora !== undefined ? { lora: validated.lora } : {}),
      ...(validated.stylePack !== undefined ? { stylePack: validated.stylePack } : {}),
      ...(validated.preset !== undefined ? { preset: validated.preset } : {}),
      version: 4,
    });
    bucket.version = 4;
    // A single reference may temporarily route the image tab through the edit preferences.
    bucket.lastMode = navigationMode;

    const patch: DeepPartial<LastUsedCreationConfig> = { mode: navigationMode === 'video' ? 'video' : 'image' };
    const directiveId = newPrefs.stylePack === undefined ? undefined : newPrefs.stylePack?.enabled ? newPrefs.stylePack.id ?? null : null;
    const shared = {
      ...(newPrefs.aspectRatio !== undefined && { aspectRatio: validated.aspectRatio }),
      ...(newPrefs.count !== undefined && { count: validated.count }),
      ...(directiveId !== undefined && { directiveId }),
    };
    if (mode === 'video') {
      patch.video = {
        ...shared,
        modelId,
        ...(newPrefs.videoFast !== undefined && { fast: validated.videoFast }),
        ...(newPrefs.videoMotionAmplitude !== undefined && { videoMotionAmplitude: validated.videoMotionAmplitude }),
        ...(newPrefs.videoCinemaQuality !== undefined && { videoCinemaQuality: validated.videoCinemaQuality }),
        ...(newPrefs.videoResolution !== undefined && { resolution: validated.videoResolution }),
        ...(newPrefs.videoDuration !== undefined && { duration: validated.videoDuration }),
      };
    } else {
      patch.image = {
        ...shared,
        ...(mode === 'edit' ? { editModelId: modelId } : { modelId }),
        ...(newPrefs.quality !== undefined && { quality: validated.quality }),
        ...(newPrefs.lora !== undefined && getModelCapabilities(modelId).lora && {
          loraEnabled: Boolean(validated.lora?.enabled),
          ...(validated.lora?.id && { loraId: validated.lora.id, loraStrength: validated.lora.strength }),
        }),
      };
    }
    writeLastUsed(workspaceId, patch, adapter, true, navigationMode, bucket, false);
  } catch {
    // Private mode / quota best effort
  }
}

/**
 * Last parameters for this workspace + mode, or null when nothing was saved.
 * Fully backward-compatible wrapper for loadModelPreferences.
 */
export function loadCreationPrefs(
  workspaceId: string | null | undefined,
  mode: CreationMode,
): CreationPrefs | null {
  if (typeof localStorage === 'undefined') return null;
  const key = creationPrefsKey(workspaceId);
  const rawOwn = localStorage.getItem(key);
  const hasOwn = Boolean(rawOwn && Object.keys(parseRawJson(rawOwn)).length > 0);
  if (!hasOwn && !workspaceId) {
    const rawLast = localStorage.getItem(LAST_BUCKET_KEY);
    if (!rawLast) return null;
  } else if (!hasOwn) {
    return null;
  }

  const { modelId, prefs } = loadModelPreferences(workspaceId, mode);
  return {
    version: 3,
    modelId,
    aspectRatio: prefs.aspectRatio,
    quality: prefs.quality ?? 'hd',
    count: prefs.count ?? 1,
    videoFast: prefs.videoFast,
    videoMotionAmplitude: prefs.videoMotionAmplitude,
    videoCinemaQuality: prefs.videoCinemaQuality,
    videoResolution: prefs.videoResolution,
    videoDuration: prefs.videoDuration,
    editMode: prefs.editMode,
    lora: prefs.lora,
    stylePack: prefs.stylePack,
    preset: prefs.preset,
  };
}

/**
 * Store the parameters just chosen. Called on every change.
 * Fully backward-compatible wrapper for saveModelPreferences.
 */
export function saveCreationPrefs(
  workspaceId: string | null | undefined,
  mode: CreationMode,
  prefs: CreationPrefs | ModelPreferences & { modelId: string },
  adapter?: PreferencesSyncAdapter | null,
): void {
  saveModelPreferences(workspaceId, mode, prefs.modelId, prefs, adapter);
}

/**
 * Syncs creation preferences between local storage and Gateway.
 * If Gateway has preferences, merges them into local storage.
 * If local storage has preferences but Gateway does not, pushes them to Gateway.
 */
export async function syncGatewayPreferences(
  workspaceId: string,
  adapter?: PreferencesSyncAdapter | null,
): Promise<CreationPrefsV4 | null> {
  if (!workspaceId || !adapter?.getCreationPreferences) return null;
  try {
    const remoteRaw = await adapter.getCreationPreferences(workspaceId);
    const localRaw = readRawBucket(workspaceId);
    const local = migrateBucketToV4(localRaw);
    const remote = migrateBucketToV4(remoteRaw ?? {});
    const localTs = bucketTimestamp(local);
    const remoteTs = bucketTimestamp(remote);
    if (remoteTs > localTs) {
      cancelScheduledWrite(workspaceId);
      storeBucket(workspaceId, remote);
      if (preferenceWrites.get(adapter)?.has(workspaceId)) persistPreferences(adapter, workspaceId, remote);
      return remote;
    }
    if (localTs > remoteTs || (!hasPreferences(remoteRaw ?? {}) && hasPreferences(localRaw))) {
      cancelScheduledWrite(workspaceId);
      await persistPreferences(adapter, workspaceId, local);
      return local;
    }
    if (remoteTs === 0 && remoteRaw && hasPreferences(remoteRaw)) {
      const merged = migrateBucketToV4({ ...localRaw, ...remoteRaw, lastMode: local.lastMode ?? remote.lastMode });
      storeBucket(workspaceId, merged);
      return merged;
    }
    return local;
  } catch {
    return null;
  }
}
