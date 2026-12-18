import { pairedImageModel, type LastUsedCreationConfig } from '../../utils/creationPrefs';
import { composeDirectivePrompt, isVideoDirective } from '../../utils/directives';
import { AUDIO_VIDEO_MODEL_ID, CAMERA_VIDEO_MODEL_ID, CONTROL_VIDEO_MODEL_ID, DEFAULT_VIDEO_MOTION_AMPLITUDE, getModelCapabilities, maxVideoReferenceImages, modelById, MUX_VIDEO_MODEL_ID, S2V_VIDEO_MODEL_ID, SPEECH_MODEL_ID, VIDEO_MODEL_ID } from '../../config/creationModels';
import { availableLora, defaultQwenLora, migrateQwenLora, REMOVED_QWEN_LORA_ID } from '../../utils/qwenLora';
import type { Asset, KreaLoraRegistryEntry, KreaLoraSelection, PresetSnapshot, AspectRatio, Quality, BackendAdapter, Job, JobStatus, VideoResolution } from '../../types/domain';
import { defaultStage3DSpec, type Stage3DSpec } from './stage3dSpec';
export { defaultStage3DSpec, type Stage3DSpec } from './stage3dSpec';

export interface Point { x: number; y: number }
export interface Viewport extends Point { zoom: number }
export type CanvasAgentRole = 'anchor' | 'scene' | 'storyboard' | 'final' | 'draft' | 'rejected' | 'upload';
export type CanvasRefPrefix = 'I' | 'V' | 'A' | 'B' | 'S';
export type CanvasRefCounters = Record<'I' | 'V' | 'B', number> & { A?: number; S?: number };
export interface CanvasNode extends Point {
  id: string;
  type: 'image' | 'video' | 'audio' | 'batch_hub' | 'stage3d';
  smart?: boolean;
  batchEnabled?: boolean;
  creationMode?: 'video' | 'image';
  promptPlanMode?: 'llm' | 'fallback';
  prompt: string;
  count?: number;
  loras?: KreaLoraSelection[];
  loraDisabled?: boolean;
  rememberedLora?: KreaLoraSelection | null;
  imageModelId?: string;
  editModelId?: string;
  quality?: Quality;
  motionAmplitude?: number;
  stylePack?: PresetSnapshot | null;
  directiveId?: string | null;
  modelId: string;
  aspectRatio: AspectRatio;
  resolution: VideoResolution;
  duration: number;
  fast: boolean;
  assetId?: string;
  audioAssetId?: string;
  speakerName?: string;
  voiceInstruct?: string;
  language?: string;
  stage3dSpec?: Stage3DSpec;
  controlVideoAssetId?: string;
  cameraSpec?: Record<string, unknown>;
  cameraPreset?: string;
  cameraSpeed?: number;
  stage3dBakeHash?: string;
  videoModelExplicit?: boolean;
  sourceAssetId?: string;
  jobId?: string;
  status?: JobStatus | 'submitting' | 'waiting_prev' | 'waiting_upstream';
  refCode?: string;
  agentNote?: string;
  agentRole?: CanvasAgentRole;
  noteSource?: 'agent' | 'user' | 'prompt' | 'vision';
  noteUpdatedAt?: string;
  pipelineId?: string;
  pipelineState?: 'waiting_upstream' | 'running' | 'qc_pending' | 'upscaling' | 'paused' | 'completed' | 'failed';
  pipelineKind?: 'batch_hub' | 'video_segment' | 'video_merge' | 'video_upscale' | 'video_audio' | 'speech_tts' | 'video_mux';
  pauseAfter?: boolean;
  autopilotUpscale?: boolean;
  upscaleState?: 'pending' | 'running' | 'completed' | 'skipped';
  rawVideoAssetId?: string;
  autopilotQc?: boolean;
  qcState?: 'checking' | 'retrying' | 'passed' | 'skipped' | 'failed_paused';
  qcRetries?: number;
  qcDirectorIntervened?: boolean;
  qcNote?: string;
  chainId?: string;
  chainRole?: 'segment' | 'merged';
  chainIndex?: number;
  chainTotal?: number;
  chainDuration?: number;
  chainState?: 'running' | 'paused' | 'cancelled' | 'completed';
  error?: string;
  batchAssetIds: string[];
  batchMode: 'video' | 'edit';
  batchId?: string;
  summaryOfBatchId?: string;
  batchSummarized?: boolean;
  delay?: number;
}
export interface CanvasEdge { id: string; sourceId: string; targetId: string; kind: 'reference' | 'batch_child' | 'derive'; role?: 'reference_image' | 'control_video' | 'audio_track'; referenceAssetId?: string | null; slotIndex?: number }
export interface CanvasTimelineClip {
  id: string;
  assetId: string;
  sourceNodeId?: string;
  refCode?: string;
  trimStart: number;
  trimEnd: number;
  sourceDuration: number;
}
export interface CanvasTimeline {
  clips: CanvasTimelineClip[];
  playhead?: number;
  zoom?: number;
  updatedAt?: string;
}
export interface CanvasDocument {
  id: string; title: string; updated_at: string; viewport: Viewport; nodes: CanvasNode[]; edges: CanvasEdge[];
  refCounters?: CanvasRefCounters;
  revision?: number;
  timeline?: CanvasTimeline;
}
export interface CanvasSummary { id: string; title: string; updated_at: string; node_count: number }
export const NODE_WIDTH = 340;
export const NODE_HEIGHT = 264;
export const FAN_OUT_ANCHOR = 104;
export const GRID_COLUMN_GAP = 28;
export const GRID_ROW_GAP = 24;
export const generationCount = (count?: number) => [1, 2, 3, 4].includes(count ?? 1) ? count ?? 1 : 1;
export const segmentCountForDuration = (sec: number) => sec <= 7 ? 1 : Math.ceil(sec / 5);
export const PORT_Y = 148;
export const CONTROL_INPUT_OFFSET = 23;
export const CONTROL_OUTPUT_OFFSET = 44;
export const uid = () => globalThis.crypto?.randomUUID?.() ?? `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
export const terminal = (status?: string) => ['completed', 'failed', 'cancelled'].includes(status ?? '');
export const active = (status?: string) => ['queued', 'running', 'submitting'].includes(status ?? '');
export const clampZoom = (zoom: number) => Math.max(.25, Math.min(2, zoom));
export function zoomAt(view: Viewport, at: Point, zoom: number): Viewport {
  const next = clampZoom(zoom);
  return { x: at.x - (at.x - view.x) * next / view.zoom, y: at.y - (at.y - view.y) * next / view.zoom, zoom: next };
}
export function pinchViewport(view: Viewport, before: Point[], after: Point[]): Viewport {
  const center = (p: Point[]) => ({ x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 });
  const a = center(before), b = center(after);
  const distance = (p: Point[]) => Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
  const next = zoomAt(view, a, view.zoom * distance(after) / Math.max(1, distance(before)));
  return { ...next, x: next.x + b.x - a.x, y: next.y + b.y - a.y };
}
export function newCanvas(id: string): CanvasDocument {
  return { id, title: '未命名画布', updated_at: new Date().toISOString(), viewport: { x: 80, y: 120, zoom: 1 }, nodes: [], edges: [] };
}
export function newNode(type: CanvasNode['type'], at: Point, sourceAssetId?: string): CanvasNode {
  if (type === 'stage3d') return { ...newNode('image', at), type, modelId: 'stage3d', loras: [],
    aspectRatio: '16:9', stage3dSpec: defaultStage3DSpec() };
  if (type === 'audio') return { ...newNode('video', at), type, modelId: SPEECH_MODEL_ID,
    pipelineKind: 'speech_tts', speakerName: '', voiceInstruct: '', language: 'Chinese', autopilotUpscale: false };
  const modelId = type === 'image' ? (sourceAssetId ? 'qwen21_stock_edit' : 'qwen21_stock_t2i') : VIDEO_MODEL_ID;
  const lora = defaultQwenLora(modelId);
  return { id: uid(), type, ...at, prompt: '', count: 1, modelId, ...(lora ? { loras: [lora] } : {}),
    ...(getModelCapabilities(modelId).videoMotionAmplitude && { motionAmplitude: DEFAULT_VIDEO_MOTION_AMPLITUDE }),
    aspectRatio: '3:4', resolution: '360p', duration: 5, fast: true, sourceAssetId, batchAssetIds: [], batchMode: 'video' };
}
export const isBatchNode = (node: CanvasNode) => node.batchEnabled ?? node.type === 'batch_hub';
export function pruneCancelledNodes(doc: CanvasDocument, targetIds: Iterable<string>): CanvasDocument {
  const targets = new Set(targetIds);
  const removable = new Set(doc.nodes.filter(node => targets.has(node.id) && !node.assetId
    && !isBatchNode(node) && !isCanvasVideoAudio(node) && node.type !== 'audio' && node.batchAssetIds.length === 0).map(node => node.id));
  if (!removable.size) return doc;

  const nodeIds = new Set(doc.nodes.map(node => node.id));
  // A surviving downstream node protects its upstream nodes transitively.
  let changed: boolean;
  do {
    changed = false;
    for (const { sourceId, targetId } of doc.edges) {
      if (nodeIds.has(targetId) && !removable.has(targetId) && removable.delete(sourceId)) changed = true;
    }
  } while (changed && removable.size);

  if (!removable.size) return doc;
  return { ...doc,
    nodes: doc.nodes.filter(node => !removable.has(node.id)),
    edges: doc.edges.filter(edge => !removable.has(edge.sourceId) && !removable.has(edge.targetId)),
  };
}
export const mediaMode = (node: CanvasNode): 'image' | 'video' | 'audio' => node.type === 'audio' ? 'audio' : node.creationMode
  ?? (node.type === 'video' || (node.type === 'batch_hub' && node.batchMode === 'video') ? 'video' : 'image');
export const refPrefixForNode = (node: CanvasNode): CanvasRefPrefix => node.type === 'stage3d' ? 'S' : node.type === 'audio' ? 'A' : isBatchNode(node) ? 'B' : mediaMode(node) === 'video' ? 'V' : 'I';
export const formatRefCode = (prefix: CanvasRefPrefix, num: number) => prefix + String(num).padStart(2, '0');
export function allocateRefCode(counters: CanvasRefCounters | undefined, prefix: CanvasRefPrefix) {
  const number = (counters?.[prefix] ?? 0) + 1;
  return { refCode: formatRefCode(prefix, number), counters: { I: 0, V: 0, B: 0, S: 0, ...counters, [prefix]: number } };
}
export function normalizeRefCode(raw: unknown): string | null {
  const match = /^@?([IVABS])(\d+)$/i.exec(String(raw ?? '').trim());
  const number = Number(match?.[2]);
  return match && Number.isSafeInteger(number) && number > 0 ? formatRefCode(match[1].toUpperCase() as CanvasRefPrefix, number) : null;
}
export function ensureCanvasRefCodes(doc: CanvasDocument, existing?: CanvasDocument): CanvasDocument {
  let counters: CanvasRefCounters = { I: 0, V: 0, B: 0, S: 0 };
  for (const prefix of ['I', 'V', 'A', 'B', 'S'] as const) counters[prefix] = Math.max(
    ...[doc.refCounters?.[prefix], existing?.refCounters?.[prefix]].map(n => n && Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER - 2000 ? n : 0),
  );
  const previous = new Map(existing?.nodes.map(node => [node.id, node.refCode]));
  const reserved = new Set(previous.values());
  const used = new Set<string>();
  const nodes = doc.nodes.map(node => {
    const code = normalizeRefCode(previous.get(node.id) ?? node.refCode);
    const number = Number(code?.slice(1));
    const prefix = code?.[0] as CanvasRefPrefix;
    if (!code || used.has(code) || (existing && !previous.has(node.id)
      && (reserved.has(code) || number <= (existing.refCounters?.[prefix] ?? 0)))) {
      return { ...node, refCode: undefined };
    }
    used.add(code);
    counters[prefix] = Math.max(counters[prefix] ?? 0, number);
    return node.refCode === code ? node : { ...node, refCode: code };
  });
  for (const node of nodes.filter(n => !n.refCode).sort((a, b) => Math.round(a.y / 80) - Math.round(b.y / 80) || a.x - b.x)) {
    const next = allocateRefCode(counters, refPrefixForNode(node));
    node.refCode = next.refCode;
    counters = next.counters;
  }
  return doc.refCounters && Object.entries(counters).every(([prefix, number]) => doc.refCounters?.[prefix as CanvasRefPrefix] === number)
    && nodes.every((node, index) => node === doc.nodes[index]) ? doc : { ...doc, nodes, refCounters: counters };
}
export function distillPromptNote(prompt: string, fallbackLabel = ''): string {
  return Array.from(prompt.replace(/(?:大师杰作|最高画质|超高画质|高画质|masterpiece|best quality|high quality|\b[48]k\b)/gi, '')
    .replace(/\s+/g, ' ').replace(/^[\s，,、。]+|[\s，,、。]+$/g, '') || fallbackLabel).slice(0, 36).join('');
}
export const pipelineWaiting = (node: CanvasNode) => node.status === 'waiting_upstream' || node.pipelineState === 'waiting_upstream';
export function referenceIds(node: CanvasNode): string[] {
  return node.batchAssetIds.length ? node.batchAssetIds : node.sourceAssetId ? [node.sourceAssetId] : [];
}
export const isCanvasVideoMux = (node: CanvasNode) => node.pipelineKind === 'video_mux' || node.modelId === MUX_VIDEO_MODEL_ID;
export const isCanvasVideoAudio = (node: CanvasNode) => node.pipelineKind === 'video_audio' || node.modelId === AUDIO_VIDEO_MODEL_ID || isCanvasVideoMux(node);
export const outputAssetId = (node?: CanvasNode) => node?.assetId ?? (node && node.type !== 'stage3d' && node.type !== 'audio' && node.modelId !== S2V_VIDEO_MODEL_ID && node.pipelineKind !== 'video_upscale' && !isCanvasVideoAudio(node) && !node.jobId && !node.chainId ? referenceIds(node)[0] : undefined);
export function creationRoute(node: CanvasNode): 'video' | 'edit' | 'image' | 'audio' {
  if (node.type === 'audio') return 'audio';
  return mediaMode(node) === 'video' ? 'video' : isBatchNode(node) || referenceIds(node).length === 1 ? 'edit' : 'image';
}
export interface RoutingModel { model_id: string; mode: string; available: boolean; hidden?: boolean; capabilities?: { reference_images?: boolean } }
const multiReferenceModels = ['qwen21_stock_t2i'];
export function routeModels<T extends RoutingModel>(node: CanvasNode, models: T[]): T[] {
  const mode = creationRoute(node), refs = referenceIds(node);
  const primary = mode === 'edit' ? 'qwen21_stock_edit' : 'qwen21_stock_t2i';
  return models.filter(m => m.mode === mode && !m.hidden && (!isBatchNode(node) || m.model_id !== S2V_VIDEO_MODEL_ID)
    && (mode !== 'image' || refs.length < 2 || (m.capabilities?.reference_images ?? multiReferenceModels.includes(m.model_id))))
    .sort((a, b) => Number(b.model_id === primary) - Number(a.model_id === primary));
}
export const CONTROL_VIDEO_REQUIRED = '需连接 3D 舞台或上传控制视频';
const stageCameraSpec = (source?: CanvasNode) => source?.type === 'stage3d' ? source.stage3dSpec?.camera : undefined;
export function videoModelInputError(node: CanvasNode, controlId?: string, controlSource?: CanvasNode, audioId?: string) {
  const maxRefs = maxVideoReferenceImages(node.modelId);
  if (maxRefs > 1 && !isBatchNode(node) && referenceIds(node).length > maxRefs) return videoReferenceLimit(maxRefs);
  if (node.modelId === S2V_VIDEO_MODEL_ID) {
    if (!audioId) return '需连接已就绪的台词节点';
    if (!referenceIds(node)[0]) return '对口型需要一张首帧图片';
  }
  if (node.modelId === CAMERA_VIDEO_MODEL_ID) {
    if (!referenceIds(node)[0]) return '3D 运镜需要一张首帧图片';
    if (!stageCameraSpec(controlSource) && !node.cameraSpec && !node.cameraPreset?.trim()) return '需连接 3D 舞台或指定运镜轨迹';
  }
  if (node.modelId === CONTROL_VIDEO_MODEL_ID && !controlId) return CONTROL_VIDEO_REQUIRED;
  return '';
}

export function normalizeCanvasVideoModel(node: CanvasNode, models: RoutingModel[] = [], controlSource?: CanvasNode): CanvasNode {
  if (mediaMode(node) !== 'video' || node.pipelineKind === 'video_upscale' || isCanvasVideoAudio(node)) return node;
  const options = routeModels(node, models);
  const known = modelById(node.modelId);
  const retired = node.modelId === 'wan22_ti2v_5b' || (known.model_id === node.modelId && (known.hidden || known.mode !== 'video'));
  let modelId = node.modelId;
  if (node.modelId !== S2V_VIDEO_MODEL_ID && !node.videoModelExplicit && (node.controlVideoAssetId || stageCameraSpec(controlSource) || node.cameraSpec || node.cameraPreset?.trim())) {
    const refs = referenceIds(node);
    if (refs[0] && refs.length <= maxVideoReferenceImages(CAMERA_VIDEO_MODEL_ID) && options.some(m => m.model_id === CAMERA_VIDEO_MODEL_ID && m.available)) {
      modelId = CAMERA_VIDEO_MODEL_ID;
    } else if (options.some(m => m.model_id === CONTROL_VIDEO_MODEL_ID && m.available)) {
      modelId = CONTROL_VIDEO_MODEL_ID;
    }
  }
  if (modelId === node.modelId && retired && !options.some(m => m.model_id === modelId)) {
    modelId = options.find(m => m.available && m.model_id === VIDEO_MODEL_ID)?.model_id
      ?? options.find(m => m.available && m.model_id !== S2V_VIDEO_MODEL_ID && !getModelCapabilities(m.model_id).controlVideo)?.model_id ?? VIDEO_MODEL_ID;
  }
  const invalidDuration = modelId === CAMERA_VIDEO_MODEL_ID
    ? !getModelCapabilities(modelId).supportedDurations?.includes(node.duration)
    : modelId === CONTROL_VIDEO_MODEL_ID && node.duration > 7;
  const duration = invalidDuration ? 5 : node.duration;
  return modelId === node.modelId && duration === node.duration ? node : { ...node, modelId, duration };
}

/** Image model overrides survive edits that leave the input route unchanged. */
export function routeNode(
  node: CanvasNode,
  patch: Partial<CanvasNode>,
  models: RoutingModel[],
  lastUsed?: LastUsedCreationConfig,
  stylePacks: PresetSnapshot[] = [],
  registry?: KreaLoraRegistryEntry[],
): CanvasNode {
  if (node.type === 'stage3d' || node.type === 'audio' || isCanvasVideoAudio(node)) return { ...node, ...patch };
  const modeChanged = patch.creationMode && patch.creationMode !== mediaMode(node);
  const inherited = lastUsed && modeChanged ? lastUsedNodeSettings(lastUsed, patch.creationMode!, stylePacks) : null;
  const next = { ...node, ...inherited, ...patch };
  if (inherited && patch.prompt === undefined) next.prompt = node.prompt || inherited.prompt;
  if (patch.stylePack !== undefined) next.directiveId = patch.stylePack?.id ?? null;
  if (modeChanged && !inherited && patch.stylePack === undefined) next.directiveId = null;
  if (patch.loras !== undefined) next.rememberedLora = patch.loras[0] ?? node.rememberedLora ?? node.loras?.[0] ?? null;
  if (patch.batchEnabled === true && patch.count === undefined) next.count = 1;
  if (patch.batchAssetIds) next.sourceAssetId = patch.batchAssetIds[0];
  if (patch.creationMode) {
    next.batchMode = patch.creationMode === 'video' ? 'video' : 'edit';
    next.type = patch.creationMode;
  }
  if (patch.batchEnabled === false && next.type === 'batch_hub') next.type = mediaMode(next) === 'video' ? 'video' : 'image';
  if (isBatchNode(next) && next.duration > 7) next.duration = 5;
  const key = (n: CanvasNode) => `${mediaMode(n)}:${isBatchNode(n)}:${referenceIds(n).join(',')}`;
  if (mediaMode(next) === 'image' && patch.modelId) {
    if (creationRoute(next) === 'edit') {
      next.editModelId = patch.modelId;
      next.imageModelId = pairedImageModel(patch.modelId, 'image') ?? next.imageModelId;
    } else {
      next.imageModelId = patch.modelId;
      next.editModelId = pairedImageModel(patch.modelId, 'edit') ?? next.editModelId;
    }
  }
  if (mediaMode(next) === 'image' && !patch.modelId && (inherited || key(node) !== key(next))) {
    const mode = creationRoute(next);
    const preferred = mode === 'edit' ? ['qwen21_stock_edit'] : multiReferenceModels;
    const options = routeModels(next, models);
    const remembered = mode === 'edit' ? next.editModelId : next.imageModelId;
    next.modelId = remembered && (mode === 'edit' || referenceIds(next).length < 2 || multiReferenceModels.includes(remembered))
      ? remembered
      : preferred.find(id => options.some(m => m.model_id === id && m.available)) ?? options.find(m => m.available)?.model_id ?? preferred[0];
  }
  if (next.stylePack && isVideoDirective(next.stylePack) !== (mediaMode(next) === 'video')) next.stylePack = null;
  const routed = normalizeCanvasVideoModel(next, models);
  if (mediaMode(routed) === 'video' && getModelCapabilities(routed.modelId).videoMotionAmplitude) {
    routed.motionAmplitude ??= DEFAULT_VIDEO_MOTION_AMPLITUDE;
  }
  if (mediaMode(routed) === 'video' || !getModelCapabilities(routed.modelId).lora || routed.loraDisabled) {
    routed.loras = [];
  } else if (routed.rememberedLora !== undefined) {
    const selection = rememberedCanvasLora(routed, registry);
    routed.loras = selection ? [selection] : [];
  } else if (!routed.loras?.length || (node.modelId !== routed.modelId && routed.loras[0].id === defaultQwenLora(node.modelId)?.id && !defaultQwenLora(routed.modelId))) {
    const lora = defaultQwenLora(routed.modelId);
    routed.loras = lora ? [lora] : [];
  }
  return migrateCanvasLora(routed);
}

export function migrateCanvasLora(node: CanvasNode): CanvasNode {
  if (!node.loras?.some(lora => lora.id === REMOVED_QWEN_LORA_ID)) return node;
  return { ...node, loras: node.loraDisabled || mediaMode(node) === 'video' ? [] : node.loras.flatMap(lora => migrateQwenLora(node.modelId, lora) ?? []) };
}

function rememberedCanvasLora(node: CanvasNode, registry?: KreaLoraRegistryEntry[]): KreaLoraSelection | null {
  const selection = node.rememberedLora;
  if (!selection || node.loraDisabled || !getModelCapabilities(node.modelId).lora) return null;
  if (registry) return availableLora(node.modelId, selection, registry);
  if (selection.id.startsWith('qwen21_') && !node.modelId.startsWith('qwen21_')) return null;
  if (selection.id.startsWith('krea') && !node.modelId.startsWith('krea')) return null;
  return migrateQwenLora(node.modelId, selection);
}

export function canvasLoraSelection(node: CanvasNode, registry: KreaLoraRegistryEntry[]): KreaLoraSelection | null {
  if (node.loraDisabled || mediaMode(node) === 'video') return null;
  if (node.rememberedLora !== undefined) return rememberedCanvasLora(node, registry);
  const selection = node.loras?.[0] ?? defaultQwenLora(node.modelId);
  return availableLora(node.modelId, selection, registry);
}

export function canvasDirective(node: CanvasNode, stylePacks: PresetSnapshot[]): PresetSnapshot | null {
  const preset = node.stylePack ?? stylePacks.find(pack => pack.id === node.directiveId);
  return preset && isVideoDirective(preset) === (mediaMode(node) === 'video') ? preset : null;
}

function lastUsedNodeSettings(config: LastUsedCreationConfig, mode: 'image' | 'video', stylePacks: PresetSnapshot[]) {
  const prefs = config[mode];
  const shared = {
    modelId: prefs.modelId,
    aspectRatio: prefs.aspectRatio,
    count: Math.min(prefs.count, 4),
    prompt: prefs.prompt,
    directiveId: prefs.directiveId,
    stylePack: stylePacks.find(pack => pack.id === prefs.directiveId && isVideoDirective(pack) === (mode === 'video')) ?? null,
  };
  const { image, video } = config;
  return mode === 'video' ? {
    ...shared, resolution: video.resolution, duration: video.duration, fast: video.fast, loras: [],
    motionAmplitude: video.videoMotionAmplitude ?? DEFAULT_VIDEO_MOTION_AMPLITUDE,
    quality: video.videoCinemaQuality ?? 'standard',
  } : {
    ...shared, imageModelId: image.modelId, editModelId: image.editModelId, quality: image.quality,
    rememberedLora: image.loraId ? { id: image.loraId, strength: image.loraStrength } : null,
    loraDisabled: !image.loraEnabled,
  };
}

export function newSmartNode(
  at: Point,
  lastUsed?: LastUsedCreationConfig,
  stylePacks: PresetSnapshot[] = [],
  registry?: KreaLoraRegistryEntry[],
): CanvasNode {
  const mode = lastUsed?.mode ?? 'video';
  const node = {
    ...newNode(mode, at), ...(lastUsed && lastUsedNodeSettings(lastUsed, mode, stylePacks)),
    smart: true, batchEnabled: false, creationMode: mode, batchMode: mode === 'video' ? 'video' as const : 'edit' as const,
  };
  if (lastUsed && mode === 'image') {
    const selection = rememberedCanvasLora(node, registry);
    node.loras = selection ? [selection] : [];
  }
  return node;
}
export const MAX_IMAGE_REFERENCES = 6;
export const IMAGE_REFERENCE_LIMIT = '单次多图参考最多支持 6 张，请移除多余图片或开启批量';
export const videoReferenceLimit = (max: number) => `该视频模型最多支持 ${max} 张参考图`;
export const hasImageReferenceLimit = (node: CanvasNode) => mediaMode(node) === 'image' && !isBatchNode(node);
export const canvasInputLocked = (node: CanvasNode) => active(node.status) || pipelineWaiting(node) || !!node.chainId || node.chainRole === 'merged' || node.pipelineKind === 'video_upscale' || (isCanvasVideoAudio(node) && node.pipelineState === 'running');

export const controlOutputAssetId = (node?: CanvasNode) => node?.type === 'stage3d' ? node.controlVideoAssetId
  : node?.type === 'video' ? node.controlVideoAssetId ?? node.assetId : undefined;

export function canvasControlBinding(doc: CanvasDocument, target: CanvasNode) {
  const edge = doc.edges.find(edge => edge.targetId === target.id && edge.role === 'control_video');
  const source = edge && doc.nodes.find(node => node.id === edge.sourceId);
  return { edge, source, assetId: edge ? controlOutputAssetId(source) : target.controlVideoAssetId };
}

export function canvasAudioBinding(doc: CanvasDocument, target: CanvasNode) {
  const voiceAnchor = target.type === 'audio';
  const edge = doc.edges.find(edge => edge.targetId === target.id && (voiceAnchor
    ? edge.kind === 'reference' && !edge.role
    : edge.role === 'audio_track'));
  const source = edge && doc.nodes.find(node => node.id === edge.sourceId && node.type === 'audio');
  const assetId = edge ? (source && !active(source.status) && !pipelineWaiting(source) ? source.assetId : undefined)
    : voiceAnchor ? referenceIds(target)[0] : target.audioAssetId;
  return { source, assetId, linked: !!edge || !!assetId };
}

export function canvasMuxVideoId(doc: CanvasDocument, target: CanvasNode) {
  const edge = doc.edges.find(edge => edge.targetId === target.id && edge.kind === 'derive');
  const source = edge && doc.nodes.find(node => node.id === edge.sourceId);
  return edge ? (source?.status === 'completed' ? source.assetId : undefined) : referenceIds(target)[0];
}

export function readyAudioId(id: string | undefined, assets: Readonly<Record<string, Asset>>) {
  const asset = id ? assets[id] : undefined;
  return asset?.kind === 'audio' && !asset.missing ? id : undefined;
}

export function speechInputError(node: CanvasNode, linked: boolean, audioId?: string) {
  if (linked && !audioId) return '等待可用的上游音色锚点';
  if (!node.prompt.trim()) return '请输入台词';
  if (node.prompt.length > 1000) return '台词最多 1000 字';
  return '';
}

export function setCanvasControlVideo(doc: CanvasDocument, targetId: string, models: RoutingModel[], assetId?: string, edge?: CanvasEdge): CanvasDocument {
  const target = doc.nodes.find(node => node.id === targetId);
  if (!target || mediaMode(target) !== 'video' || isCanvasVideoAudio(target) || canvasInputLocked(target)) return doc;
  const source = edge && doc.nodes.find(node => node.id === edge.sourceId);
  const next = normalizeCanvasVideoModel({ ...target, controlVideoAssetId: assetId }, models, source);
  const edges = doc.edges.filter(item => item.targetId !== targetId || item.role !== 'control_video');
  return { ...doc, nodes: doc.nodes.map(node => node.id === targetId ? next : node),
    edges: edge ? [...edges, { ...edge, kind: 'reference', role: 'control_video', referenceAssetId: assetId ?? null }] : edges };
}

export function canPreLinkNodes(doc: CanvasDocument, sourceId: string, targetId: string): { ok: true; slotIndex: number } | { ok: false; reason: string } {
  const source = doc.nodes.find(node => node.id === sourceId), target = doc.nodes.find(node => node.id === targetId);
  if (!source || !target || source.type === 'stage3d' || target.type === 'stage3d' || target.type === 'audio' || mediaMode(source) !== 'image' || isBatchNode(source) || active(target.status) || target.chainId || target.pipelineKind === 'video_upscale' || isCanvasVideoAudio(target)) return { ok: false, reason: '不能预连线到此节点' };
  const incoming = doc.edges.filter(edge => edge.targetId === targetId && edge.kind !== 'batch_child' && edge.role !== 'control_video' && edge.role !== 'audio_track');
  if (incoming.some(edge => edge.sourceId === sourceId)) return { ok: false, reason: '这两个节点已经连接' };
  const occupied = Math.max(referenceIds(target).length, incoming.length, ...incoming.map(edge => (edge.slotIndex ?? -1) + 1));
  if (occupied >= (mediaMode(target) === 'video' ? maxVideoReferenceImages(target.modelId) : isBatchNode(target) ? 100 : MAX_IMAGE_REFERENCES)) return { ok: false, reason: '目标参考图已达上限' };
  const pendingIds = [targetId], seen = new Set<string>();
  while (pendingIds.length) {
    const id = pendingIds.pop()!;
    if (id === sourceId) return { ok: false, reason: '这条连线会形成环路' };
    if (seen.has(id)) continue;
    seen.add(id);
    for (const edge of doc.edges) if (edge.sourceId === id) pendingIds.push(edge.targetId);
  }
  return { ok: true, slotIndex: occupied };
}

export function canConnectNodes(doc: CanvasDocument, sourceId: string, targetId: string, assets: Readonly<Record<string, Asset>>, asControl = false):
  { ok: true; role: 'control_video' | 'audio_track' | 'voice_anchor'; assetId?: string } | { ok: true; role: 'reference_image'; asset: Asset } | { ok: false; reason: string } {
  const reject = (reason: string) => ({ ok: false as const, reason });
  if (sourceId === targetId) return reject('节点不能连接到自身');
  const source = doc.nodes.find(node => node.id === sourceId), target = doc.nodes.find(node => node.id === targetId);
  if (!source || !target) return reject('节点已不存在');
  if (target.type === 'stage3d') return reject('3D 舞台是预演的起点');
  const audio = source.type === 'audio' && !asControl;
  if (canvasInputLocked(target) || (isCanvasVideoAudio(target) && !(audio && isCanvasVideoMux(target)))) return reject('目标节点正在运行或已锁定');
  if (audio && target.type !== 'audio' && (mediaMode(target) !== 'video' || isBatchNode(target))) {
    return reject('台词只能连接到台词或单个视频节点');
  }
  if (!audio && target.type === 'audio') return reject('请选择台词节点作为输入');
  const control = asControl || (source.type === 'stage3d' && mediaMode(target) === 'video');
  const controlId = controlOutputAssetId(source);
  if (control && (mediaMode(target) !== 'video' || (source.type !== 'stage3d' && (!controlId || assets[controlId]?.missing)))) {
    return reject('请选择可用的控制视频和视频目标节点');
  }
  if (doc.edges.some(edge => edge.sourceId === sourceId && edge.targetId === targetId && (edge.role === 'control_video') === control)) return reject('这两个节点已经连接');
  const asset = assets[outputAssetId(source) ?? ''];
  if (!control && !audio && (!asset || asset.missing)) return reject('源节点没有可用的输出');
  if (!control && !audio && asset.kind !== 'image') {
    if (asset.kind !== 'video' || source.type !== 'video' || source.status !== 'completed') return reject('源节点没有可用的图片或已完成的视频');
    if (mediaMode(target) !== 'video') return reject('视频尾帧只能连入视频模式节点');
  }
  const refs = referenceIds(target);
  if (!control && !audio && asset.kind === 'image' && hasImageReferenceLimit(target) && refs.length >= MAX_IMAGE_REFERENCES && !refs.includes(asset.asset_id)) {
    return reject('单次多图参考最多支持 6 张（开启批量可突破上限）');
  }
  const videoLimit = maxVideoReferenceImages(target.modelId);
  if (!control && !audio && mediaMode(target) === 'video' && !isBatchNode(target) && videoLimit > 1 &&
      refs.length >= videoLimit && (asset.kind === 'video' || !refs.includes(asset.asset_id))) {
    return reject(videoReferenceLimit(videoLimit));
  }

  const outgoing = new Map<string, string[]>();
  for (const edge of doc.edges) {
    const next = outgoing.get(edge.sourceId);
    if (next) next.push(edge.targetId);
    else outgoing.set(edge.sourceId, [edge.targetId]);
  }
  const pending = [targetId], seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === sourceId) return reject('这条连线会形成环路');
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of outgoing.get(id) ?? []) pending.push(next);
  }
  if (audio) return { ok: true, role: target.type === 'audio' ? 'voice_anchor' : 'audio_track',
    assetId: readyAudioId(active(source.status) || pipelineWaiting(source) ? undefined : source.assetId, assets) };
  return control ? { ok: true, role: 'control_video', assetId: controlId } : { ok: true, role: 'reference_image', asset };
}

export function connectCanvasNodes(doc: CanvasDocument, edge: CanvasEdge, assetId: string | undefined, models: RoutingModel[]): CanvasDocument {
  if (edge.role === 'control_video') return setCanvasControlVideo(doc, edge.targetId, models, assetId, edge);
  const target = doc.nodes.find(node => node.id === edge.targetId);
  if (target && (edge.role === 'audio_track' || target.type === 'audio')) {
    const track = edge.role === 'audio_track';
    const existing = doc.edges.filter(item => item.targetId !== edge.targetId || (track ? item.role !== 'audio_track' : item.kind !== 'reference'));
    return { ...doc, nodes: doc.nodes.map(node => node.id !== target.id ? node : track ? { ...node, audioAssetId: assetId }
      : { ...node, sourceAssetId: assetId, batchAssetIds: assetId ? [assetId] : [] }),
      edges: [...existing, { ...edge, referenceAssetId: assetId ?? null, ...(track ? {} : { slotIndex: 0 }) }] };
  }
  if (!target || !assetId) return doc;
  const refs = referenceIds(target);
  const index = refs.indexOf(assetId);
  const videoLimit = mediaMode(target) === 'video' && !isBatchNode(target) ? maxVideoReferenceImages(target.modelId) : undefined;
  if (videoLimit === 1 && edge.kind === 'reference' && refs.length) {
    const replacing = new Set(refs.map((_, slot) => slot));
    const cleared = removeCanvasReferences(doc, target.id, replacing, models);
    let prompt = target.prompt;
    for (let slot = refs.length; slot > 1; slot--) prompt = remapPromptMentionsOnRemove(prompt, slot);
    const next = normalizeCanvasVideoModel(routeNode(target, { batchAssetIds: [assetId], prompt }, models), models,
      canvasControlBinding(doc, target).source);
    return { ...cleared, nodes: cleared.nodes.map(node => node.id === next.id ? next : node),
      edges: [...cleared.edges, { ...edge, referenceAssetId: assetId }] };
  }
  const multiFrameVideo = videoLimit !== undefined && videoLimit > 1;
  if (multiFrameVideo && refs.length >= videoLimit && index < 0) return doc;
  // Multi-frame video models fill their image slots in connection order.
  const prepend = edge.kind === 'derive' && !multiFrameVideo;
  let prompt = target.prompt;
  if (prepend && index !== 0 && !isBatchNode(target)) {
    prompt = prompt.replace(/@图(\d+)/g, (mention, digits: string) => {
      const slot = Number(digits);
      if (slot === index + 1 && index > 0) return '@图1';
      return slot > 0 && (index < 0 ? slot <= refs.length : slot <= index) ? `@图${slot + 1}` : mention;
    });
  }
  const nextRefs = prepend && index !== 0 ? [assetId, ...refs.filter((_, i) => i !== index)] : index < 0 ? [...refs, assetId] : refs;
  const next = normalizeCanvasVideoModel(routeNode(target, { batchAssetIds: nextRefs, prompt }, models), models,
    canvasControlBinding(doc, target).source);
  return { ...doc, nodes: doc.nodes.map(node => node.id === next.id ? next : node),
    edges: [...doc.edges, { ...edge, referenceAssetId: assetId }] };
}

export function edgeReferenceAssetId(edge: CanvasEdge, source: CanvasNode | undefined, target: CanvasNode): string | undefined {
  if (edge.kind === 'batch_child' || edge.role === 'control_video' || edge.role === 'audio_track') return undefined;
  if (edge.referenceAssetId !== undefined) return edge.referenceAssetId ?? undefined;
  // Older video derivations stored the extracted frame only on the target.
  if (edge.kind === 'derive' && source?.type === 'video' && source.status === 'completed') return referenceIds(target)[edge.slotIndex ?? 0];
  return outputAssetId(source);
}

export function remapPromptMentionsOnRemove(prompt: string, removedIndex1Based: number): string {
  const removed = `@图0*${removedIndex1Based}(?!\\d)`;
  const withoutRemoved = prompt.replace(new RegExp(`[^\\S\\r\\n]*(?:${removed}[^\\S\\r\\n]*)+`, 'g'), (match, offset: number) => {
    const before = prompt[offset - 1], after = prompt[offset + match.length];
    return before && after && !/\s/u.test(before) && !/[\s\p{P}]/u.test(after) && /^[^\S\r\n]|[^\S\r\n]$/u.test(match) ? ' ' : '';
  });
  return withoutRemoved.replace(/@图(\d+)/g, (mention, digits: string) => Number(digits) > removedIndex1Based ? `@图${Number(digits) - 1}` : mention);
}

export const normalizeMentionPrompt = (prompt: string) => prompt.replace(/@图(\d+)/g, '图$1');

export function removeCanvasReferences(doc: CanvasDocument, nodeId: string, indices: ReadonlySet<number>, models: RoutingModel[]): CanvasDocument {
  const target = doc.nodes.find(node => node.id === nodeId);
  if (!target) return doc;
  const refs = referenceIds(target);
  const remaining = refs.filter((_, index) => !indices.has(index));
  if (remaining.length === refs.length) return doc;
  const removed = new Set(refs.filter(id => !remaining.includes(id)));
  let prompt = target.prompt;
  for (let index = refs.length - 1; index >= 0; index--) {
    if (indices.has(index)) prompt = remapPromptMentionsOnRemove(prompt, index + 1);
  }
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  return { ...doc, nodes: doc.nodes.map(node => node.id === nodeId ? routeNode(node, { batchAssetIds: remaining, prompt }, models) : node),
    edges: doc.edges.flatMap(edge => {
      if (edge.targetId !== nodeId || edge.role === 'control_video' || edge.role === 'audio_track') return [edge];
      if (edge.slotIndex === undefined) return removed.has(edgeReferenceAssetId(edge, nodes.get(edge.sourceId), target) ?? '') ? [] : [edge];
      const slot = edge.slotIndex;
      if (indices.has(slot)) return [];
      const offset = [...indices].filter(index => index < slot).length;
      return [offset ? { ...edge, slotIndex: slot - offset } : edge];
    }) };
}

export function disconnectCanvasEdge(doc: CanvasDocument, edgeId: string, models: RoutingModel[]): CanvasDocument {
  const edge = doc.edges.find(item => item.id === edgeId);
  const target = edge && doc.nodes.find(node => node.id === edge.targetId);
  if (!edge || edge.kind === 'batch_child' || !target || canvasInputLocked(target)) return doc;
  if (edge.role === 'control_video') return setCanvasControlVideo(doc, target.id, models);
  if (edge.role === 'audio_track' || target.type === 'audio') return {
    ...doc, edges: doc.edges.filter(item => item.id !== edgeId),
    nodes: doc.nodes.map(node => node.id !== target.id ? node : edge.role === 'audio_track'
      ? { ...node, audioAssetId: undefined } : { ...node, sourceAssetId: undefined, batchAssetIds: [] }),
  };
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  const ref = edgeReferenceAssetId(edge, nodes.get(edge.sourceId), target);
  const edges = doc.edges.filter(item => item.id !== edgeId);
  const next = { ...doc, edges };
  if (!ref || edges.some(item => item.targetId === target.id && edgeReferenceAssetId(item, nodes.get(item.sourceId), target) === ref)) return next;
  const indices = new Set(referenceIds(target).flatMap((id, index) => id === ref ? [index] : []));
  return removeCanvasReferences(next, target.id, indices, models);
}
/** An unambiguous, completed video-only ancestry; reject branches and cycles. */
export function siblingPreviewNodes(doc: CanvasDocument, nodeId: string): CanvasNode[] {
  const target = doc.nodes.find(node => node.id === nodeId);
  if (!target) return [];
  if (target.chainId) {
    return doc.nodes.filter(node => node.chainId === target.chainId)
      .sort((a, b) => (a.chainIndex ?? 0) - (b.chainIndex ?? 0));
  }

  const parentsByNode = new Map<string, Set<string>>();
  for (const { targetId, sourceId } of doc.edges) {
    const parents = parentsByNode.get(targetId) ?? new Set<string>();
    parents.add(sourceId);
    parentsByNode.set(targetId, parents);
  }
  const parents = [...(parentsByNode.get(target.id) ?? [])].sort();
  if (!parents.length) return [target];
  return doc.nodes.filter(node => {
    const candidate = parentsByNode.get(node.id);
    return candidate?.size === parents.length && [...candidate].sort().every((id, index) => id === parents[index]);
  }).sort((a, b) => Math.round(a.y / 60) - Math.round(b.y / 60) || a.x - b.x);
}

export function orderedVideoChain(doc: CanvasDocument, endId: string): CanvasNode[] {
  const chain: CanvasNode[] = [], seen = new Set<string>();
  let node = doc.nodes.find(n => n.id === endId);
  while (node?.type === 'video') {
    if (seen.has(node.id) || !node.assetId || node.status !== 'completed') return [];
    seen.add(node.id); chain.unshift(node);
    // These outputs already contain the upstream footage.
    if (node.chainRole === 'merged' || isCanvasVideoMux(node)) break;
    const parents = doc.edges.filter(e => e.targetId === node!.id).map(e => doc.nodes.find(n => n.id === e.sourceId)).filter((n): n is CanvasNode => n?.type === 'video');
    if (parents.length > 1) return [];
    node = parents[0];
  }
  return chain;
}

/** Only a text-only card without references or an output can be consumed in place. */
export const canReuseNode = (node: CanvasNode) => !node.summaryOfBatchId && !node.assetId && !referenceIds(node).length && !active(node.status);

/** Translate whole groups: original, bounded right, two upper rows, then downward. */
export function placeNodeGroup(doc: CanvasDocument, points: Point[], excludeId?: string): Point[] {
  if (!points.length) return [];
  const left = Math.min(...points.map(p => p.x)), right = Math.max(...points.map(p => p.x)) + NODE_WIDTH;
  const top = Math.min(...points.map(p => p.y)), bottom = Math.max(...points.map(p => p.y)) + NODE_HEIGHT;
  const SAFE_GAP = 24, STEP_X = NODE_WIDTH + GRID_COLUMN_GAP, STEP_Y = NODE_HEIGHT + GRID_ROW_GAP;
  const maxRightShift = Math.max(2 * STEP_X, right - left + GRID_COLUMN_GAP);
  const maxUpShift = Math.max(2 * STEP_Y, 2 * (bottom - top + GRID_ROW_GAP));
  const collisions = (dx: number, dy: number) => doc.nodes.filter(n => n.id !== excludeId
    && left + dx < n.x + NODE_WIDTH + SAFE_GAP && right + dx + SAFE_GAP > n.x
    && top + dy < n.y + NODE_HEIGHT + SAFE_GAP && bottom + dy + SAFE_GAP > n.y);
  const translated = (dx: number, dy: number) => points.map(p => ({ x: p.x + dx, y: p.y + dy }));
  const row = (dy: number): number | null => {
    let dx = 0;
    while (dx <= maxRightShift) {
      const hits = collisions(dx, dy);
      if (!hits.length) return dx;
      dx = Math.max(dx + STEP_X, Math.max(...hits.map(n => n.x + NODE_WIDTH)) + GRID_COLUMN_GAP - left);
    }
    return null;
  };
  const initial = collisions(0, 0);
  if (!initial.length) return translated(0, 0);
  const rightShift = row(0);
  if (rightShift !== null) return translated(rightShift, 0);
  let dy = 0;
  for (let i = 0; i < 2; i++) {
    const hits = collisions(0, dy);
    if (!hits.length) break;
    const nextDy = Math.min(...hits.map(n => n.y)) - GRID_ROW_GAP - bottom;
    if (nextDy < -maxUpShift) break;
    dy = nextDy;
    const dx = row(dy);
    if (dx !== null) return translated(dx, dy);
  }
  // Every failed row has a collision at its first column. Jump strictly below
  // those obstacles; finitely many nodes guarantee a free row and termination.
  dy = 0;
  for (;;) {
    const hits = collisions(0, dy);
    if (!hits.length) return translated(0, dy);
    dy = Math.max(...hits.map(n => n.y + NODE_HEIGHT)) + GRID_ROW_GAP - top;
    const dx = row(dy);
    if (dx !== null) return translated(dx, dy);
  }
}

export function createBatchSummaryNodes(doc: CanvasDocument, models: RoutingModel[]): { doc: CanvasDocument; created: CanvasNode[] } {
  const groups = new Map<string, CanvasNode[]>();
  for (const node of doc.nodes) {
    if (!node.batchId) continue;
    const group = groups.get(node.batchId) ?? [];
    group.push(node);
    groups.set(node.batchId, group);
  }
  const existing = new Set(doc.nodes.map(node => node.summaryOfBatchId));
  const summarized = new Set<string>();
  const created: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const currentDoc = { ...doc, nodes: [...doc.nodes] };
  for (const [batchId, group] of groups) {
    if (existing.has(batchId) || group.some(n => n.batchSummarized || active(n.status) || n.status === 'waiting_prev')) continue;
    const completed = group.filter(n => n.type === 'image' && n.status === 'completed' && n.assetId)
      .sort((a, b) => Math.round(a.y / 60) - Math.round(b.y / 60) || a.x - b.x);
    const assetIds = [...new Set(completed.map(n => n.assetId!))];
    if (assetIds.length < 2) continue;

    const candidate = {
      x: Math.max(...group.map(n => n.x)) + NODE_WIDTH + FAN_OUT_ANCHOR,
      y: (Math.min(...group.map(n => n.y)) + Math.max(...group.map(n => n.y))) / 2,
    };
    const pos = placeNodeGroup(currentDoc, [candidate])[0];
    const summary = routeNode(newSmartNode(pos), {
      smart: true, batchEnabled: true, count: 1, creationMode: 'image', batchAssetIds: assetIds, summaryOfBatchId: batchId,
    }, models);
    currentDoc.nodes.push(summary);
    created.push(summary);
    summarized.add(batchId);
    for (const child of completed) edges.push({ id: uid(), sourceId: child.id, targetId: summary.id, kind: 'reference' });
  }
  if (!created.length) return { doc, created };
  return { created, doc: { ...currentDoc,
    nodes: currentDoc.nodes.map(n => n.batchId && summarized.has(n.batchId) ? { ...n, batchSummarized: true } : n),
    edges: [...doc.edges, ...edges],
  } };
}

export function videoRelay(doc: CanvasDocument, start: CanvasNode): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  const total = segmentCountForDuration(start.duration), chainId = uid(), reuse = canReuseNode(start);
  const base = { ...start, count: 1, chainId, chainTotal: total, chainDuration: start.duration, chainState: 'running' as const, assetId: undefined, jobId: undefined, error: undefined, batchId: undefined, summaryOfBatchId: undefined, batchSummarized: undefined };
  const points = layoutFanOutNodes(doc, start, total + 1, reuse);
  const nodes: CanvasNode[] = points.map((point, i) => ({
    ...base, ...point, id: reuse && i === 0 ? start.id : uid(),
    chainRole: i === total ? 'merged' : 'segment', chainIndex: i + 1,
    duration: i === total ? start.duration : 5,
    sourceAssetId: i ? undefined : referenceIds(start)[0] ?? start.assetId, batchAssetIds: [], batchEnabled: false,
    status: 'waiting_prev',
  }));
  const edges: CanvasEdge[] = nodes.slice(1).map((n, i) => ({ id: uid(), sourceId: nodes[i].id, targetId: n.id, kind: 'derive' }));
  if (!reuse) edges.unshift({ id: uid(), sourceId: start.id, targetId: nodes[0].id, kind: 'derive' });
  return { nodes, edges };
}
/** Compact media-frame grid. Floating controls intentionally do not reserve grid space. */
export function gridDimensions(count: number): { cols: number; rows: number } {
  if (count <= 0) return { cols: 0, rows: 0 };
  const cols = count <= 2 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : count <= 16 ? 4 : Math.min(5, Math.ceil(Math.sqrt(count)));
  return { cols, rows: Math.ceil(count / cols) };
}
export function layoutFanOutNodes(doc: CanvasDocument, parent: CanvasNode, count: number, reuseParent = false): Point[] {
  const { cols, rows } = gridDimensions(count);
  if (!cols) return [];
  const origin = { x: reuseParent ? parent.x : parent.x + NODE_WIDTH + FAN_OUT_ANCHOR,
    y: reuseParent ? parent.y : parent.y + NODE_HEIGHT / 2 - (rows * NODE_HEIGHT + (rows - 1) * GRID_ROW_GAP) / 2 };
  const points = Array.from({ length: count }, (_, i) => ({ x: origin.x + i % cols * (NODE_WIDTH + GRID_COLUMN_GAP), y: origin.y + Math.floor(i / cols) * (NODE_HEIGHT + GRID_ROW_GAP) }));
  return placeNodeGroup(doc, points, reuseParent ? parent.id : undefined);
}

export function layoutChainNextNode(doc: CanvasDocument, source: CanvasNode, wrapCols = 3): Point {
  const chain = orderedVideoChain(doc, source.id);
  const candidate = wrapCols > 0 && chain.length >= wrapCols && chain.length % wrapCols === 0
    ? { x: chain[chain.length - wrapCols].x, y: source.y + NODE_HEIGHT + GRID_ROW_GAP }
    : { x: source.x + NODE_WIDTH + (chain.length > 1 ? GRID_COLUMN_GAP : FAN_OUT_ANCHOR), y: source.y };
  return placeNodeGroup(doc, [candidate])[0];
}

/** Layout only coordinates: chain blocks and sibling grids follow their upstream blocks. */
export function autoLayoutCanvas(doc: CanvasDocument): CanvasDocument {
  if (!doc.nodes.length) return doc;
  const byId = new Map(doc.nodes.map(n => [n.id, n]));
  const neighbors = new Map(doc.nodes.map(n => [n.id, new Set<string>()]));
  const incoming = new Map(doc.nodes.map(n => [n.id, new Set<string>()]));
  for (const edge of doc.edges) {
    if (!byId.has(edge.sourceId) || !byId.has(edge.targetId)) continue;
    neighbors.get(edge.sourceId)!.add(edge.targetId);
    neighbors.get(edge.targetId)!.add(edge.sourceId);
    incoming.get(edge.targetId)!.add(edge.sourceId);
  }
  const components: CanvasNode[][] = [], seen = new Set<string>();
  for (const node of doc.nodes) {
    if (seen.has(node.id)) continue;
    const ids = [node.id], component: CanvasNode[] = [];
    seen.add(node.id);
    for (let i = 0; i < ids.length; i++) {
      component.push(byId.get(ids[i])!);
      for (const next of neighbors.get(ids[i])!) if (!seen.has(next)) { seen.add(next); ids.push(next); }
    }
    components.push(component);
  }
  components.sort((a, b) => Math.min(...a.map(n => n.y)) - Math.min(...b.map(n => n.y)));
  const positions = new Map<string, Point>();
  let componentY = 0;
  for (const component of components) {
    const blocks = new Map<string, CanvasNode[]>(), nodeBlock = new Map<string, string>();
    // A chain stays whole. Ordinary siblings with the same upstream nodes share a grid.
    for (const node of component) {
      const parents = [...incoming.get(node.id)!].sort();
      const key = node.chainId ? `chain:${node.chainId}` : parents.length ? `siblings:${JSON.stringify(parents)}` : `root:${node.id}`;
      if (!blocks.has(key)) blocks.set(key, []);
      blocks.get(key)!.push(node); nodeBlock.set(node.id, key);
    }
    for (const nodes of blocks.values()) nodes.sort((a, b) => a.chainId ? (a.chainIndex ?? 0) - (b.chainIndex ?? 0) : a.y - b.y || a.x - b.x);
    const parents = new Map([...blocks.keys()].map(key => [key, new Set<string>()]));
    for (const node of component) for (const parent of incoming.get(node.id)!) {
      const from = nodeBlock.get(parent)!, to = nodeBlock.get(node.id)!;
      if (from !== to) parents.get(to)!.add(from);
    }
    const bounds = new Map<string, { x: number; y: number; right: number; bottom: number }>();
    const pending = new Set(blocks.keys()), placed: CanvasNode[] = [];
    while (pending.size) {
      // Cyclic/imported graphs also get a deterministic, lossless layout.
      const key = [...pending].find(k => [...parents.get(k)!].every(p => bounds.has(p))) ?? pending.values().next().value!;
      const nodes = blocks.get(key)!, upstream = [...parents.get(key)!].flatMap(p => bounds.has(p) ? [bounds.get(p)!] : []);
      const { cols, rows } = gridDimensions(nodes.length);
      const height = rows * NODE_HEIGHT + (rows - 1) * GRID_ROW_GAP;
      const x = upstream.length ? Math.max(...upstream.map(b => b.right)) + FAN_OUT_ANCHOR : 0;
      const y = upstream.length ? Math.min(...upstream.map(b => b.y)) + (Math.max(...upstream.map(b => b.bottom)) - Math.min(...upstream.map(b => b.y)) - height) / 2 : 0;
      const points = placeNodeGroup({ ...doc, nodes: placed }, nodes.map((_, i) => ({ x: x + i % cols * (NODE_WIDTH + GRID_COLUMN_GAP), y: y + Math.floor(i / cols) * (NODE_HEIGHT + GRID_ROW_GAP) })));
      nodes.forEach((node, i) => placed.push({ ...node, ...points[i] }));
      bounds.set(key, { x: points[0].x, y: points[0].y, right: points[0].x + cols * NODE_WIDTH + (cols - 1) * GRID_COLUMN_GAP, bottom: points[0].y + height });
      pending.delete(key);
    }
    const top = Math.min(...placed.map(n => n.y)), bottom = Math.max(...placed.map(n => n.y + NODE_HEIGHT));
    placed.forEach(n => positions.set(n.id, { x: n.x, y: n.y - top + componentY }));
    componentY += bottom - top + 56;
  }
  return { ...doc, nodes: doc.nodes.map(n => ({ ...n, ...positions.get(n.id)! })) };
}
export function fanOut(doc: CanvasDocument, hub: CanvasNode): { nodes: CanvasNode[]; edges: CanvasEdge[]; batchId: string } {
  const batchId = uid();
  const inputs = referenceIds(hub).flatMap(assetId => Array.from({ length: generationCount(hub.count) }, () => assetId));
  const positions = layoutFanOutNodes(doc, hub, inputs.length);
  const nodes = inputs.map((assetId, index) => ({
    ...newNode(mediaMode(hub) === 'video' ? 'video' : 'image', positions[index], assetId),
    prompt: hub.prompt, modelId: hub.modelId, aspectRatio: hub.aspectRatio, resolution: hub.resolution,
    duration: hub.duration, fast: hub.fast, controlVideoAssetId: hub.controlVideoAssetId,
    motionAmplitude: hub.motionAmplitude,
    cameraSpec: hub.cameraSpec, cameraPreset: hub.cameraPreset, cameraSpeed: hub.cameraSpeed, quality: hub.quality, loraDisabled: hub.loraDisabled, loras: hub.loras?.map(l => ({ ...l })), stylePack: hub.stylePack ? { ...hub.stylePack } : null, batchId, status: 'submitting' as const, delay: index * 40,
  }));
  return { nodes, batchId, edges: nodes.map(node => ({ id: uid(), sourceId: hub.id, targetId: node.id, kind: 'batch_child' })) };
}
export async function submitNode(adapter: BackendAdapter, node: CanvasNode, project?: Pick<CanvasDocument, 'id' | 'title'>, controlSource?: CanvasNode): Promise<Job> {
  if (node.type === 'stage3d') throw new Error('请使用舞台烘焙');
  const origin = project ? { source_surface: 'canvas' as const, canvas_id: project.id, canvas_title: project.title } : {};
  if (node.type === 'audio') {
    const error = speechInputError(node, false);
    if (error) throw new Error(error);
    return adapter.submitJob('generate_speech', { ...origin, model_id: SPEECH_MODEL_ID, text: node.prompt.trim(),
      speaker_name: node.speakerName?.trim() || undefined, voice_instruct: node.voiceInstruct?.trim() || undefined,
      language: node.language?.trim() || 'Chinese', ref_audio_asset_id: referenceIds(node)[0] });
  }
  if (node.pipelineKind === 'video_upscale') {
    const source = node.sourceAssetId || node.rawVideoAssetId || referenceIds(node)[0];
    if (!source) throw new Error('请先选择一段源视频再超分');
    return adapter.submitJob('upscale', { ...origin, source_asset_id: source, scale: 2, kind: 'video' });
  }
  if (isCanvasVideoMux(node)) {
    const videoId = referenceIds(node)[0];
    if (!videoId || !node.audioAssetId) throw new Error('音画合流需要已就绪的视频和台词');
    return adapter.submitJob('mux_video_audio', { ...origin, model_id: MUX_VIDEO_MODEL_ID, video_asset_id: videoId, audio_asset_id: node.audioAssetId });
  }
  if (isCanvasVideoAudio(node)) {
    const source = node.sourceAssetId || referenceIds(node)[0];
    if (!source) throw new Error('请先选择一段源视频再配音');
    return adapter.submitJob('add_video_audio', {
      ...origin, source_asset_id: source, prompt: node.prompt.trim(), duration_sec: node.duration, model_id: AUDIO_VIDEO_MODEL_ID,
    });
  }
  const capabilities = getModelCapabilities(node.modelId);
  const mode = creationRoute(node);
  const style = node.stylePack && isVideoDirective(node.stylePack) === (mode === 'video') ? node.stylePack : null;
  const refs = referenceIds(node);
  if (hasImageReferenceLimit(node) && refs.length > MAX_IMAGE_REFERENCES) throw new Error(IMAGE_REFERENCE_LIMIT);
  const quality: Quality = mode === 'video'
    ? (node.fast ? 'fast' : capabilities.videoCinemaQuality && node.quality === 'hd' ? 'hd' : 'standard')
    : node.quality ?? (node.fast ? 'fast' : 'standard');
  const shared = { ...origin, user_prompt: node.prompt.trim(), style_snapshot: mode !== 'edit' ? style : null, preset_snapshot: mode === 'edit' ? style : null, loras: capabilities.lora ? node.loras || [] : [], prompt: composeDirectivePrompt(normalizeMentionPrompt(node.prompt), style), model_id: node.modelId, aspect_ratio: node.aspectRatio, quality };
  if (mode === 'video') {
    const error = videoModelInputError(node, node.controlVideoAssetId, controlSource, node.audioAssetId);
    if (error) throw new Error(error);
    const camera = stageCameraSpec(controlSource);
    const cameraSpec = camera ? { ...camera } : node.cameraSpec;
    return adapter.submitJob('generate_video', { ...shared, source_asset_id: refs[0] ?? '', resolution: node.resolution,
      ...(capabilities.videoMotionAmplitude && { motion_amplitude: node.motionAmplitude ?? DEFAULT_VIDEO_MOTION_AMPLITUDE }),
      ...(node.modelId === S2V_VIDEO_MODEL_ID ? { audio_asset_id: node.audioAssetId } : { duration_sec: node.duration }),
      ...(capabilities.endFrame && refs[1] && { end_frame_asset_id: refs[1] }),
      fast: node.fast, ...(node.modelId === CAMERA_VIDEO_MODEL_ID
        ? {
          ...(cameraSpec && { camera_spec: cameraSpec }),
          ...(node.cameraPreset?.trim() && { camera_preset: node.cameraPreset.trim() }),
          ...(node.cameraSpeed !== undefined && { camera_speed: node.cameraSpeed }),
        }
        : {
          ...(node.controlVideoAssetId && { control_video_asset_id: node.controlVideoAssetId }),
          ...(node.modelId === CONTROL_VIDEO_MODEL_ID && { lock_start_frame: true, ...(refs[2] && { ref_image_asset_id: refs[2] }) }),
        }) });
  }
  if (refs.length === 1) return adapter.submitJob('edit_image', { ...shared, source_asset_id: refs[0], edit_mode: 'full', mask: { version: 1, source_asset_id: refs[0], width: 1, height: 1, strokes: [], updated_at: new Date().toISOString(), brush_size: 1 } });
  return adapter.submitJob('generate_image', { ...shared, count: 1, reference_asset_ids: refs });
}
export async function cancelBatch(
  adapter: BackendAdapter, nodes: CanvasNode[], batchIds: Set<string>,
  getJob: (id: string) => Job | undefined = () => undefined,
  onResult?: (nodeId: string, result: Job) => void,
) {
  const errors: string[] = [];
  for (const node of nodes) {
    if (!node.batchId || !batchIds.has(node.batchId) || !node.jobId || !active(getJob(node.jobId)?.status ?? node.status)) continue;
    try {
      const result = await adapter.cancelJob(node.jobId);
      if (result) onResult?.(node.id, result);
    } catch (error) { errors.push(error instanceof Error ? error.message : '取消失败'); }
  }
  if (errors.length) throw new Error(errors.join('；'));
}
