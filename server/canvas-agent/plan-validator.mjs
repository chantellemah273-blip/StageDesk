
import { randomUUID } from 'node:crypto';
import { DEFAULT_VIDEO_MODEL_ID, modelSupportsLora } from '../models/registry.mjs';
import { normalizeKreaLoraSelections } from '../krea-registry.mjs';
import { coerceStage3DSpec } from '../stage3d-spec.mjs';
import { resolveWanCameraCondition } from '../graphs/builders.mjs';
import { fail, mergeMemory, object } from './memory-store.mjs';
import { normalizeJournalEntry } from './journal-store.mjs';
import { AGENT_ROLES, allocateRefCode, ensureCanvasRefCodes, normalizeRefCode } from './ref-codes.mjs';

export const ASPECT_RATIOS = ['1:1', '16:9', '9:16', '3:4', '4:3', '2:3', '3:2', '21:9'];
export const VIDEO_RESOLUTIONS = ['360p', '480p', '720p'];
export const VIDEO_DURATIONS = [3.5, 5, 7, 10, 15, 20, 25, 30];
export const IMAGE_QUALITIES = ['fast', 'standard', 'hd'];
export const DIRECTOR_PRIORITIES = ['high', 'normal', 'low'];
export const NODE_LAYOUTS = ['grid', 'row', 'column'];
export const LAYOUT_ANCHORS = ['in_place', 'right_of', 'below', 'free_space'];

export const pending = node => node.status === 'waiting_upstream' || node.pipelineState === 'waiting_upstream';
export const busy = node => ['submitting', 'queued', 'running', 'persisting', 'unknown'].includes(node.status) || node.chainState === 'running';
export const refsFor = node => node.batchAssetIds?.length ? node.batchAssetIds : node.sourceAssetId ? [node.sourceAssetId] : [];
export const videoFor = node => node.type !== 'stage3d' && (node.creationMode ?? (node.type === 'batch_hub' ? node.batchMode : node.type)) === 'video';
export const modeFor = node => ['stage3d', 'audio'].includes(node.type) ? node.type : (node.batchEnabled ?? node.type === 'batch_hub') ? 'batch' : videoFor(node) ? 'video' : 'image';
export const isPrimaryShotVideo = node => modeFor(node) === 'video'
  && !['video_audio', 'video_mux', 'video_upscale', 'video_segment', 'video_merge'].includes(node.pipelineKind);
export const nodeOutput = node => node?.assetId || (!node?.jobId && !node?.chainId && !pending(node ?? {}) &&
  !['speech_tts', 'video_mux'].includes(node?.pipelineKind) && node?.modelId !== 'wan22_s2v' &&
  node?.status !== 'failed' && node?.status !== 'cancelled' ? refsFor(node ?? {})[0] : undefined);
export const nodeControlOutput = node => node?.type === 'stage3d' ? node.controlVideoAssetId : nodeOutput(node);
export const controlEdge = edge => edge.role === 'control_video';
export const audioTrackEdge = edge => edge.role === 'audio_track';
export const videoUpscaleEdge = (edge, node) => edge.kind === 'derive' && node?.pipelineKind === 'video_upscale';
export const videoAudioEdge = (edge, node) => ['derive', 'reference'].includes(edge.kind)
  && !controlEdge(edge) && !audioTrackEdge(edge) && ['video_audio', 'video_mux'].includes(node?.pipelineKind);
const planInputEdge = (edge, node) => edge.slotIndex !== undefined || controlEdge(edge) || audioTrackEdge(edge) || videoAudioEdge(edge, node);
const invalid = message => fail(400, 'INVALID_CANVAS_PLAN', message);
const route = (mode, size) => mode === 'video' ? 'video' : mode === 'batch' || size === 1 ? 'edit' : 'image';
const defaultFor = { video: DEFAULT_VIDEO_MODEL_ID, edit: 'qwen21_stock_edit', image: 'qwen21_stock_t2i' };
const CINEMA_VIDEO_MODEL_ID = 'wan22_cinema_i2v';
export const CONTROL_VIDEO_MODEL_ID = 'wan22_fun_control';
export const CAMERA_VIDEO_MODEL_ID = 'wan22_fun_camera';
export const AUDIO_VIDEO_MODEL_ID = 'mmaudio_v2a';
export const SPEECH_MODEL_ID = 'qwen3_tts';
export const S2V_MODEL_ID = 'wan22_s2v';
export const MUX_MODEL_ID = 'video_audio_mux';
export const VIDEO_CONCAT_MODEL_ID = 'video_concat';
const isShotConcat = node => node.pipelineKind === 'video_merge'
  && (node.modelId === VIDEO_CONCAT_MODEL_ID || node.mergeTrimFirstFrame === false);
const IMAGE_REQUIRED_VIDEO_MODELS = [CINEMA_VIDEO_MODEL_ID, 'wan22_i2v_lightning', CAMERA_VIDEO_MODEL_ID, S2V_MODEL_ID];
export const maxVideoRefsForModel = modelId => modelId === CONTROL_VIDEO_MODEL_ID ? 3 : modelId === CAMERA_VIDEO_MODEL_ID ? 2 : 1;

export function pickModel(catalog, id, mode, size, { hasControlVideo = false, hasStageControl = false, hasCamera = false } = {}) {
  const kind = route(mode, size);
  const options = catalog.filter(model => model.available && !model.hidden && model.mode === kind
    && (kind !== 'image' || size < 2 || model.capabilities?.reference_images)
    && (kind !== 'video' || (model.model_id !== CONTROL_VIDEO_MODEL_ID || hasControlVideo)
      && size <= maxVideoRefsForModel(model.model_id)
      && (model.model_id !== CAMERA_VIDEO_MODEL_ID || hasStageControl || (id === CAMERA_VIDEO_MODEL_ID && hasCamera))
      && (model.model_id !== S2V_MODEL_ID || id === S2V_MODEL_ID)
      && (!IMAGE_REQUIRED_VIDEO_MODELS.includes(model.model_id) || size >= 1)));
  const find = modelId => options.find(model => model.model_id === modelId);
  if (kind === 'video' && hasStageControl && id !== CONTROL_VIDEO_MODEL_ID && size >= 1) {
    const camera = find(CAMERA_VIDEO_MODEL_ID);
    if (camera) return camera;
  }
  return find(id)
    || (kind === 'video' && hasControlVideo ? find(CONTROL_VIDEO_MODEL_ID) : undefined)
    || (kind === 'video' && size >= 1 ? find(CINEMA_VIDEO_MODEL_ID) : undefined)
    || find(defaultFor[kind]) || options[0];
}

const NODE_WIDTH = 340, NODE_HEIGHT = 264;
const STEP_X = 372, STEP_Y = 312, CLEARANCE = 24, GROUP_GAP = 140;
const layoutBounds = points => ({
  left: Math.min(...points.map(point => point.x)),
  top: Math.min(...points.map(point => point.y)),
  right: Math.max(...points.map(point => point.x)) + NODE_WIDTH,
  bottom: Math.max(...points.map(point => point.y)) + NODE_HEIGHT,
});
const freeSpace = (nodes, gap = GROUP_GAP) => nodes.length
  ? { x: Math.min(...nodes.map(node => node.x)), y: Math.max(...nodes.map(node => node.y)) + NODE_HEIGHT + gap }
  : { x: 60, y: 100 };

export function placeDirectorNodes(doc, points, groupAxis) {
  if (groupAxis && points.length) {
    const { left, top, right, bottom } = layoutBounds(points);
    const across = groupAxis === 'x';
    const [start, end, crossStart, crossEnd] = across ? [left, right, top, bottom] : [top, bottom, left, right];
    const [axis, crossAxis, width, crossWidth] = across
      ? ['x', 'y', NODE_WIDTH, NODE_HEIGHT] : ['y', 'x', NODE_HEIGHT, NODE_WIDTH];
    const blockers = doc.nodes.filter(node => node[crossAxis] + crossWidth + CLEARANCE > crossStart && node[crossAxis] < crossEnd + CLEARANCE)
      .sort((a, b) => a[axis] - b[axis]);
    let shift = 0;
    // Slide the full rectangle along one axis, keeping the requested edge aligned.
    for (const node of blockers) {
      const edge = node[axis];
      if (edge >= end + shift + CLEARANCE) break;
      shift = Math.max(shift, edge + width + CLEARANCE - start);
    }
    return points.map(point => across ? { x: point.x + shift, y: point.y } : { x: point.x, y: point.y + shift });
  }
  const bounds = [...doc.nodes];
  return points.map(point => {
    const at = { ...point };
    while (bounds.some(node => Math.abs(node.x - at.x) < 368 && Math.abs(node.y - at.y) < 300)) at.y += 312;
    bounds.push(at); return at;
  });
}

export function gridColumns(count) {
  if (count === 10) return 5;
  if (count <= 1) return 1;
  return Math.min(5, Math.ceil(Math.sqrt(count)));
}

export function appendVideoUpscale(doc, parent, position, runtime = {}) {
  const { refCode, counters } = allocateRefCode(doc.refCounters, 'V');
  const child = {
    ...position, id: randomUUID(), refCode, type: 'video', count: 1, batchAssetIds: [],
    pipelineId: parent.pipelineId, pipelineWorkspaceId: parent.pipelineWorkspaceId,
    pipelineKind: 'video_upscale', pipelineState: 'waiting_upstream', status: 'waiting_upstream',
    upscaleState: 'pending', autopilotUpscale: false, modelId: 'nomos2x_video', fast: false,
    aspectRatio: parent.aspectRatio, resolution: parent.resolution, duration: parent.duration, prompt: parent.prompt,
    agentNote: '2× 极速超分 · 准1080p', noteSource: 'agent', ...runtime,
  };
  doc.refCounters = counters;
  doc.nodes.push(child);
  doc.edges.push({ id: randomUUID(), sourceId: parent.id, targetId: child.id, kind: 'derive', referenceAssetId: child.sourceAssetId ?? null });
  return child;
}

export function validateGraph(doc, touched) {
  const incoming = new Map(), outgoing = new Map();
  for (const edge of doc.edges) {
    if (edge.kind === 'batch_child') continue;
    if (!incoming.has(edge.targetId)) incoming.set(edge.targetId, []);
    if (!outgoing.has(edge.sourceId)) outgoing.set(edge.sourceId, []);
    incoming.get(edge.targetId).push(edge.sourceId);
    outgoing.get(edge.sourceId).push(edge.targetId);
  }
  function depth(id, graph, path, seen) {
    if (path.has(id)) throw invalid('连线会形成环路');
    if (seen.has(id)) return seen.get(id);
    if (path.size > 12) throw invalid('流水线依赖深度最多为 12 层');
    path.add(id);
    let max = 0;
    for (const child of graph.get(id) ?? []) max = Math.max(max, 1 + depth(child, graph, path, seen));
    path.delete(id);
    seen.set(id, max);
    return max;
  }
  const up = new Map(), down = new Map();
  for (const id of touched) if (depth(id, incoming, new Set(), up) + depth(id, outgoing, new Set(), down) > 12) throw invalid('流水线依赖深度最多为 12 层');
}

function string(value, max, label) {
  if (typeof value !== 'string' || Array.from(value).length > max || /reasoning_content|tool_calls|<\/?think\b/i.test(value)) throw invalid(label + '格式无效');
  return value.trim();
}
function sequence(value, max, label) {
  if (!Array.isArray(value) || value.length > max) throw invalid(label + '数量无效');
  return value;
}
const owns = (object, key) => Object.hasOwn(object, key);
function enumValue(value, allowed, label) {
  if (!allowed.includes(value)) throw invalid(label + '无效');
  return value;
}
function integerInRange(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(label + '无效');
  return value;
}

function cleanMemoryPatch(patch, memory, mapRef) {
  if (!object(patch)) return {};
  const clean = { ...patch };
  // The strict store counts UTF-16 code units. Keep a surrogate pair intact at the limit.
  const clip = (value, max) => typeof value === 'string' ? value.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : value;
  const fields = (value, limits) => {
    const result = { ...value };
    for (const [key, max] of Object.entries(limits)) if (owns(result, key)) result[key] = clip(result[key], max);
    return result;
  };
  const records = value => object(value) && Object.keys(value).length > 0;
  const nonempty = value => typeof value === 'string' && value.trim();
  const list = (target, key, max, keep, map) => {
    const value = target[key];
    if (!Array.isArray(value)) return;
    const entries = value.filter(keep).slice(0, max).map(map);
    if (value.length && !entries.length) delete target[key];
    else target[key] = entries;
  };
  if (owns(clean, 'premise')) clean.premise = clip(clean.premise, 4000);
  if (object(clean.style_bible)) {
    clean.style_bible = fields(clean.style_bible, { visual_style: 4000, default_aspect_ratio: 12, default_image_model: 100, default_directive_id: 100 });
    list(clean.style_bible, 'default_loras', 8, value => records(value) && nonempty(value.id) && Number.isFinite(value.strength), value => fields(value, { id: 100 }));
    list(clean.style_bible, 'forbidden', 100, nonempty, value => clip(value, 100));
    if (!Object.keys(clean.style_bible).length) delete clean.style_bible;
  }
  const existingIds = new Set(memory.entities.map(entity => entity.id));
  const usableEntity = value => records(value) && nonempty(value.id)
    && (existingIds.has(clip(value.id, 100)) || nonempty(value.kind) && nonempty(value.name));
  list(clean, 'entities', 128, usableEntity, value => {
    const entity = fields(value, { id: 100, name: 200, anchors: 2500, voice_instruct: 400, voice_anchor_ref: 16 });
    list(entity, 'ref_nodes', 32, nonempty, value => mapRef(value.trim()));
    if (nonempty(entity.voice_anchor_ref)) entity.voice_anchor_ref = mapRef(entity.voice_anchor_ref);
    return entity;
  });
  list(clean, 'milestones', 128, value => records(value) && nonempty(value.node_ref) && nonempty(value.label), value => ({
    ...value, node_ref: mapRef(value.node_ref.trim()), label: clip(value.label, 200),
  }));
  list(clean, 'director_notes', 128, nonempty, value => clip(value, 1000));
  return clean;
}

export function validatePlan(raw, source, { catalog = [], presets = [], memory, workspace, autoExecute = true, autopilot = false, assetExists = () => true, jobBusy = () => false, styleSkill } = {}) {
  if (!object(raw)) throw invalid('派单计划格式不正确');
  const doc = ensureCanvasRefCodes(structuredClone(source));
  const lookup = new Map(doc.nodes.map(n => [n.refCode, n]));
  const nodesById = new Map(doc.nodes.map(n => [n.id, n]));
  const originalIds = new Set(nodesById.keys());
  const newGroups = new Map(), arrangements = [];
  const pendingMux = new Map(), speechDesigns = [];
  const initialSpot = freeSpace(doc.nodes);
  const warnings = [], previews = [], touched = new Set(), graphTouched = new Set(), launches = new Set(), deleted = [], cancellations = new Set(), cancelledInPlan = new Set(), preemptJobIds = new Set(), inPlaceReruns = [], cascadedRefs = [], memoryOps = [];
  const pipelineId = randomUUID();
  const continuationBeats = owns(raw, 'continuation_beats') && raw.continuation_beats !== undefined && raw.continuation_beats !== null
    ? sequence(raw.continuation_beats, 8, '续拍分幕队列').map(item => string(item, 600, '续拍分幕内容')).filter(Boolean)
    : [];
  const stats = { created: 0, updated: 0, arranged: 0, rerun: 0, deleted: 0, cancelled: 0, memoryUpdated: false, gpuJobCount: 0, pipelineCount: 0, links: 0 };
  let organize = false;
  const initialEdges = new Set(doc.edges.map(edge => edge.id));
  const normalizeTempRef = value => {
    const text = String(value ?? '').trim();
    const num = text.match(/^@?T[-_]?0*([1-9][0-9]{0,3})$/i);
    if (num) return 'T' + num[1];
    const named = text.match(/^@?([A-Za-z][A-Za-z0-9_-]{1,31})$/);
    if (named && !normalizeRefCode(named[1])) return named[1].toUpperCase();
    return null;
  };
  const find = (value, context) => {
    const key = normalizeRefCode(value) ?? normalizeTempRef(value);
    const node = lookup.get(key);
    if (!node || !nodesById.has(node.id)) {
      const display = typeof value === 'string' ? JSON.stringify(value.slice(0, 64)) : String(value);
      throw invalid(`${context} 引用了不存在的节点 ${display}`);
    }
    return node;
  };
  const uniqueRefs = (values, context) => [...new Set(sequence(values, 100, context).map(ref => find(ref, context)))];
  const available = modelId => catalog.some(model => model.model_id === modelId && model.available);
  const readyParentOutput = (parent, expectedType) => {
    if (!parent || launches.has(parent.id)) return undefined;
    if (expectedType === 'video' && modeFor(parent) === 'video' && !parent.assetId && (parent.modelId || parent.prompt)) return undefined;
    return nodeOutput(parent);
  };
  const audioParent = (ref, context) => {
    const parent = find(ref, context);
    if (modeFor(parent) !== 'audio') throw invalid('台词音频须引用 Axx 节点');
    const output = readyParentOutput(parent, 'audio');
    if (output && !assetExists(output, 'audio')) throw invalid(parent.refCode + ' 的音频资产不可用');
    return parent;
  };
  function bindAudioTrack(node, parent) {
    doc.edges = doc.edges.filter(edge => edge.targetId !== node.id || !audioTrackEdge(edge));
    node.audioAssetId = readyParentOutput(parent, 'audio');
    doc.edges.push({ id: randomUUID(), sourceId: parent.id, targetId: node.id, kind: 'reference',
      role: 'audio_track', referenceAssetId: node.audioAssetId ?? null });
    node.pipelineBlocked = undefined;
    graphTouched.add(node.id);
  }
  const patchNote = (node, action, creating = false) => {
    if (owns(action, 'agent_note') || (creating && node.type === 'stage3d')) {
      const note = action.agent_note ?? (node.type === 'stage3d' && creating ? '3D 白模预演' : undefined);
      const chars = Array.from(string(creating && note === undefined ? '' : note, 80, '画面注释'));
      if (!creating && chars.length < 2) throw invalid('导演注释至少需要 2 字');
      if (chars.length && node.noteSource !== 'user') Object.assign(node, { agentNote: chars.slice(0, 40).join('').trimEnd(), noteSource: 'agent', noteUpdatedAt: new Date().toISOString() });
    }
    if (owns(action, 'agent_role')) node.agentRole = enumValue(action.agent_role, AGENT_ROLES, '节点角色');
    else if (creating) node.agentRole = 'draft';
  };
  function settings(node, action, refContext, creating = false) {
    const mode = modeFor(node);
    if (owns(action, 'prompt')) node.prompt = string(creating ? action.prompt ?? '' : action.prompt, 16000, '生成提示词');
    if (owns(action, 'count')) node.count = enumValue(action.count, [1, 2, 3, 4], '数量');
    if (owns(action, 'fast')) node.fast = enumValue(action.fast, [true, false], '快速模式');
    if (owns(action, 'pause_after')) node.pauseAfter = enumValue(action.pause_after, [true, false], '确认暂停');
    if (owns(action, 'priority')) {
      const priority = enumValue(action.priority, DIRECTOR_PRIORITIES, '调度优先级');
      node.directorPriority = priority === 'normal' ? undefined : priority;
    }
    patchNote(node, action, creating);
    if (isShotConcat(node)) {
      if (owns(action, 'model_id') && action.model_id !== VIDEO_CONCAT_MODEL_ID) throw invalid('多镜拼接节点使用 video_concat 模型');
      if (creating || owns(action, 'ref_node_refs')) {
        const refs = sequence(action.ref_node_refs, 32, '多镜拼接视频引用');
        if (refs.length < 2) throw invalid('多镜拼接须按顺序引用 2–32 个视频节点');
        const parents = refs.map(ref => find(ref, refContext('ref_node_refs')));
        doc.edges = doc.edges.filter(edge => edge.targetId !== node.id || edge.slotIndex === undefined);
        for (const [slotIndex, parent] of parents.entries()) {
          if (modeFor(parent) !== 'video') throw invalid(parent.refCode + ' 不是视频节点，无法用于多镜拼接');
          const output = readyParentOutput(parent, 'video');
          if (output && !assetExists(output, 'video')) throw invalid(parent.refCode + ' 的视频资产不可用');
          doc.edges.push({ id: randomUUID(), sourceId: parent.id, targetId: node.id, kind: 'derive', slotIndex, referenceAssetId: output ?? null });
        }
        Object.assign(node, { aspectRatio: parents[0].aspectRatio ?? node.aspectRatio, resolution: parents[0].resolution ?? node.resolution,
          duration: Math.round(parents.reduce((sum, parent) => sum + (Number(parent.duration) || 5), 0) * 10) / 10 });
        graphTouched.add(node.id);
      }
      Object.assign(node, { count: 1, mergeTrimFirstFrame: false, autopilotUpscale: false });
      touched.add(node.id);
      return;
    }
    if (mode === 'audio') {
      if (owns(action, 'model_id') && action.model_id !== SPEECH_MODEL_ID) throw invalid('台词节点使用 Qwen3-TTS 模型');
      if (!available(SPEECH_MODEL_ID)) throw invalid('Qwen3-TTS 台词生成当前不可用');
      if (owns(action, 'audio_node_ref') || owns(action, 'control_node_ref')) throw invalid('克隆音色请在参考节点中引用一个 Axx 锚点');
      if (!node.prompt?.trim() || node.prompt.length > 1000) throw invalid('台词须为 1 至 1000 字');
      for (const [field, key, max] of [['voiceInstruct', 'voice_instruct', 400], ['speakerName', 'speaker_name', 120], ['language', 'language', 32]]) {
        if (owns(action, key)) node[field] = string(action[key], max, key);
      }
      Object.assign(node, { modelId: SPEECH_MODEL_ID, pipelineKind: 'speech_tts', language: node.language || 'Chinese', count: 1, autopilotUpscale: false });
      if (owns(action, 'ref_node_refs')) {
        const refs = sequence(action.ref_node_refs, 1, '音色锚点');
        const parent = refs.length ? audioParent(refs[0], refContext('ref_node_refs')) : null;
        doc.edges = doc.edges.filter(edge => edge.targetId !== node.id || edge.kind !== 'reference');
        const output = readyParentOutput(parent, 'audio');
        if (parent) doc.edges.push({ id: randomUUID(), sourceId: parent.id, targetId: node.id, kind: 'reference',
          slotIndex: 0, referenceAssetId: output ?? null });
        Object.assign(node, { sourceAssetId: output, batchAssetIds: output ? [output] : [], pipelineBlocked: undefined });
        graphTouched.add(node.id);
      }
      if (creating && node.speakerName && !action.ref_node_refs?.length) speechDesigns.push(node);
      touched.add(node.id);
      return;
    }
    if (['video_audio', 'video_mux'].includes(node.pipelineKind)) {
      const mux = node.pipelineKind === 'video_mux';
      if (owns(action, 'model_id') && action.model_id !== node.modelId) throw invalid('音频处理节点的模型固定');
      if (owns(action, 'control_node_ref') || (!mux && owns(action, 'audio_node_ref'))) throw invalid('MMAudio 仅需一个视频参考，合流需要视频和台词');
      if (mux && (creating || owns(action, 'audio_node_ref'))) bindAudioTrack(node, audioParent(action.audio_node_ref, refContext('audio_node_ref')));
      if (owns(action, 'duration') && !mux) node.duration = enumValue(action.duration, VIDEO_DURATIONS, '时长');
      if (owns(action, 'ref_node_refs') || creating) {
        const refs = sequence(action.ref_node_refs, 1, '配音视频引用');
        const parent = refs.length && find(refs[0], refContext('ref_node_refs'));
        if (!parent || modeFor(parent) !== 'video') throw invalid('配音节点须引用一个上游视频节点');
        const output = readyParentOutput(parent, 'video');
        if (output && !assetExists(output, 'video')) throw invalid(parent.refCode + ' 的视频资产不可用');
        doc.edges = doc.edges.filter(edge => edge.targetId !== node.id || !videoAudioEdge(edge, node));
        doc.edges.push({ id: randomUUID(), sourceId: parent.id, targetId: node.id, kind: 'derive', referenceAssetId: output ?? null });
        Object.assign(node, { aspectRatio: parent.aspectRatio, resolution: parent.resolution,
          duration: (mux ? parent.duration : action.duration ?? parent.duration), sourceAssetId: output, batchAssetIds: output ? [output] : [],
          pipelineBlocked: undefined });
        graphTouched.add(node.id);
      }
      if (!node.agentNote) Object.assign(node, { agentNote: mux ? '台词音画合流' : '44kHz 视频配音', noteSource: 'agent' });
      Object.assign(node, { count: 1, autopilotUpscale: node.autopilotUpscale ?? false });
      touched.add(node.id);
      return;
    }
    if (mode === 'stage3d') {
      if (creating || owns(action, 'stage3d_spec') || owns(action, 'aspect_ratio') || owns(action, 'duration')) {
        const previous = creating ? undefined : node.stage3dSpec;
        let raw = action.stage3d_spec;
        if (previous && !object(raw)) {
          if (raw !== undefined) warnings.push(node.refCode + ' 的 stage3d_spec 格式无效，已保留现有参数');
          raw = {};
        }
        let next = raw;
        if (previous) {
          const camera = object(raw.camera) ? { ...previous.camera, ...raw.camera }
            : owns(raw, 'camera') ? raw.camera : previous.camera;
          if (object(raw.camera) && raw.camera.preset && raw.camera.preset !== previous.camera.preset) {
            if (!owns(raw.camera, 'to')) delete camera.to;
            if (!owns(raw.camera, 'lookAtTo')) delete camera.lookAtTo;
          }
          if (object(raw.camera) && owns(raw.camera, 'focalLength') && !owns(raw.camera, 'fov')) {
            delete camera.fov;
            if (!owns(raw.camera, 'fovTo')) delete camera.fovTo;
          }
          next = { ...previous, ...raw, camera };
          if (!owns(raw, 'aspectRatio') && (owns(raw, 'aspect_ratio') || owns(action, 'aspect_ratio'))) delete next.aspectRatio;
          if (!owns(raw, 'duration') && owns(action, 'duration')) delete next.duration;
        }
        const { spec, warnings: stageWarnings } = coerceStage3DSpec(next, {
          aspectRatio: action.aspect_ratio ?? previous?.aspectRatio, duration: action.duration ?? previous?.duration,
        });
        warnings.push(...stageWarnings.map(warning => node.refCode + ' 的 ' + warning));
        Object.assign(node, { stage3dSpec: spec, duration: spec.duration, aspectRatio: spec.aspectRatio });
        if (!creating) {
          const auto = !owns(action, 'auto_run') || enumValue(action.auto_run, [true, false], '自动烘焙');
          if (auto) launches.add(node.id);
          else Object.assign(node, { assetId: undefined, controlVideoAssetId: undefined, stage3dBakeHash: undefined,
            status: 'idle', pipelineState: undefined, pipelineId: undefined, error: undefined });
        }
      }
      touched.add(node.id);
      return;
    }
    if (owns(action, 'stage3d_spec')) throw invalid('预演参数仅用于 3D 舞台节点');
    if (owns(action, 'aspect_ratio')) node.aspectRatio = enumValue(action.aspect_ratio, ASPECT_RATIOS, '画幅');
    if (owns(action, 'duration')) node.duration = enumValue(action.duration, VIDEO_DURATIONS, '时长');
    if (mode === 'batch' && catalog.some(model => model.mode === 'video' && model.model_id === action.model_id)) {
      node.batchMode = 'video'; node.creationMode = 'video';
    }
    const video = videoFor(node);
    if (video) {
      if (owns(action, 'camera_spec') || owns(action, 'cameraSpec')) node.cameraSpec = action.camera_spec ?? action.cameraSpec;
      if (owns(action, 'camera_preset') || owns(action, 'cameraPreset')) node.cameraPreset = action.camera_preset ?? action.cameraPreset;
      if (owns(action, 'camera_speed')) {
        if (!Number.isFinite(action.camera_speed) || action.camera_speed < 0 || action.camera_speed > 5) throw invalid('相机速度须在 0 到 5 之间');
        node.cameraSpeed = action.camera_speed;
      }
    }
    const imageStyle = creating && !video ? styleSkill : null;
    if (video && owns(action, 'resolution')) node.resolution = enumValue(action.resolution, VIDEO_RESOLUTIONS, '分辨率');
    if (!video) {
      if (owns(action, 'quality')) node.quality = enumValue(action.quality, IMAGE_QUALITIES, '画质');
      // Older plans sometimes put the image quality in the video-only field.
      else if (IMAGE_QUALITIES.includes(action.resolution)) node.quality = action.resolution;
      else if (IMAGE_QUALITIES.includes(imageStyle?.default_quality)) node.quality = imageStyle.default_quality;
    }
    if (owns(action, 'directive_id') || creating) {
      const id = owns(action, 'directive_id') ? action.directive_id : video ? null : memory?.style_bible.default_directive_id;
      node.stylePack = id ? presets.find(p => p.id === id && (p.scope === 'video') === video) ?? null : null;
      if (id && !node.stylePack) warnings.push(node.refCode + ' 的指令包不可用');
    }
    if (creating && !node.prompt.trim()) {
      const note = action.agent_note?.trim();
      if (note) {
        node.prompt = note;
        warnings.push(node.refCode + ' 缺少生成提示词，已使用导演注释');
      } else if (!node.stylePack?.prompt?.trim()) {
        throw invalid(node.refCode + ' 缺少生成提示词');
      }
    }
    if (owns(action, 'ref_node_refs')) {
      const upstream = uniqueRefs(action.ref_node_refs, refContext('ref_node_refs'));
      if (upstream.some(n => !['image', 'stage3d'].includes(modeFor(n)))) throw invalid('生成参考须来自图片或 3D 舞台节点');
      if (mode === 'image' && upstream.length > 6 || mode === 'batch' && upstream.length > 100) throw invalid('单次多图参考最多 6 张');
      doc.edges = doc.edges.filter(edge => edge.targetId !== node.id || edge.kind === 'batch_child' || controlEdge(edge) || audioTrackEdge(edge));
      doc.edges.push(...upstream.map((parent, slotIndex) => ({ id: randomUUID(), sourceId: parent.id, targetId: node.id, kind: 'reference',
        slotIndex, referenceAssetId: readyParentOutput(parent, 'image') ?? null })));
      const assets = upstream.map(parent => readyParentOutput(parent, 'image'));
      node.batchAssetIds = assets.every(Boolean) ? assets : [];
      node.sourceAssetId = node.batchAssetIds[0];
      node.pipelineBlocked = undefined;
      graphTouched.add(node.id);
    }
    if (owns(action, 'control_node_ref')) {
      if (mode !== 'video') throw invalid('控制视频仅用于视频节点');
      const ref = action.control_node_ref;
      const parent = ref === null ? null : find(ref, refContext('control_node_ref'));
      if (parent && !['stage3d', 'video'].includes(modeFor(parent))) throw invalid('控制视频须来自 3D 舞台或视频节点');
      doc.edges = doc.edges.filter(edge => edge.targetId !== node.id || !controlEdge(edge));
      const output = parent && !launches.has(parent.id) && nodeControlOutput(parent);
      node.controlVideoAssetId = output && assetExists(output, 'video') ? output : undefined;
      if (parent) {
        doc.edges.push({ id: randomUUID(), sourceId: parent.id, targetId: node.id, kind: 'reference',
          role: 'control_video', referenceAssetId: node.controlVideoAssetId ?? null });
        if (parent.type === 'stage3d') {
          if (!owns(action, 'duration')) node.duration = parent.stage3dSpec?.duration ?? parent.duration ?? node.duration;
          if (!owns(action, 'aspect_ratio')) node.aspectRatio = parent.stage3dSpec?.aspectRatio ?? parent.aspectRatio ?? node.aspectRatio;
        }
      }
      node.pipelineBlocked = undefined;
      graphTouched.add(node.id);
    }
    const slots = doc.edges.filter(edge => edge.targetId === node.id && edge.slotIndex !== undefined && !controlEdge(edge));
    const size = Math.max(refsFor(node).length, ...slots.map(edge => edge.slotIndex + 1));
    const control = video && doc.edges.find(edge => edge.targetId === node.id && controlEdge(edge));
    const stage = control && nodesById.get(control.sourceId);
    const stageSpec = stage?.type === 'stage3d' ? stage.stage3dSpec : undefined;
    const hasControlVideo = video && (!!node.controlVideoAssetId || !!control);
    const hasCamera = !!(node.cameraSpec || node.cameraPreset);
    const styleModel = size === 1 || mode === 'batch' ? imageStyle?.default_edit_model : imageStyle?.default_t2i_model;
    const explicitVideoModel = !creating && node.videoModelExplicit ? node.modelId : undefined;
    const preferred = action.model_id ?? (video ? explicitVideoModel
      : styleModel ?? node.modelId ?? (mode === 'image' && size !== 1 ? memory?.style_bible.default_image_model : null));
    if (owns(action, 'model_id') && typeof action.model_id !== 'string') throw invalid('生成模型无效');
    const videoRefLimit = maxVideoRefsForModel(preferred || (hasControlVideo ? CONTROL_VIDEO_MODEL_ID : undefined));
    if (video && size > videoRefLimit) {
      throw invalid(`视频参考图最多 ${videoRefLimit} 张`);
    }
    if (preferred === S2V_MODEL_ID) {
      if (mode !== 'video' || !available(S2V_MODEL_ID)) throw invalid('Wan 2.2 对口型当前不可用');
      if (size !== 1 || slots.some(edge => modeFor(nodesById.get(edge.sourceId)) !== 'image')) throw invalid('对口型需要一张精绘首帧图片');
      if (hasControlVideo || hasCamera) throw invalid('对口型镜头使用精绘首帧和台词音频');
      node.count = 1;
    }
    if (video && preferred === CAMERA_VIDEO_MODEL_ID) {
      if (!size) throw invalid('3D 运镜需要一张首帧图片');
      if (!stageSpec && !hasCamera) throw invalid('3D 运镜需要 3D 舞台或相机轨迹预设');
    }
    if (creating || owns(action, 'model_id') || owns(action, 'ref_node_refs') || owns(action, 'control_node_ref') || launches.has(node.id) || hasControlVideo) {
      if (action.model_id === CONTROL_VIDEO_MODEL_ID && !hasControlVideo) throw invalid('Fun Control 需要控制视频');
      const chosen = pickModel(catalog, preferred, video ? 'video' : mode, size, { hasControlVideo, hasStageControl: !!stageSpec, hasCamera });
      if (!chosen) throw invalid('当前没有支持 ' + node.refCode + ' 生成方式的可用模型');
      if (preferred && preferred !== chosen.model_id) warnings.push(node.refCode + ' 已改用 ' + chosen.display_name);
      if (hasControlVideo && ![CONTROL_VIDEO_MODEL_ID, CAMERA_VIDEO_MODEL_ID].includes(chosen.model_id) && !chosen.capabilities?.control_video) {
        warnings.push(node.refCode + ' 的模型不会使用控制视频');
      }
      node.modelId = chosen.model_id;
      if (video) node.videoModelExplicit = preferred === chosen.model_id || undefined;
      const ratios = chosen.capabilities?.supported_aspect_ratios ?? chosen.capabilities?.aspect_ratios;
      if (ratios?.length && !ratios.includes(node.aspectRatio)) node.aspectRatio = ratios[0];
      const resolutions = chosen.capabilities?.resolutions;
      if (video && resolutions?.length && !resolutions.includes(node.resolution)) node.resolution = resolutions[0];
    }
    if (owns(action, 'audio_node_ref')) {
      if (mode !== 'video') throw invalid('台词音轨仅用于视频节点');
      const parent = audioParent(action.audio_node_ref, refContext('audio_node_ref'));
      if (node.modelId === S2V_MODEL_ID) bindAudioTrack(node, parent);
      else pendingMux.set(node.id, { audio: parent, refContext });
    }
    if (node.modelId === S2V_MODEL_ID && !doc.edges.some(edge => edge.targetId === node.id && audioTrackEdge(edge))) {
      throw invalid('对口型需要 audio_node_ref 指向台词节点');
    }
    if (node.modelId !== S2V_MODEL_ID && video) {
      doc.edges = doc.edges.filter(edge => edge.targetId !== node.id || !audioTrackEdge(edge));
      delete node.audioAssetId;
    }
    if (video && node.modelId === CAMERA_VIDEO_MODEL_ID) {
      if (stageSpec) Object.assign(node, { aspectRatio: stageSpec.aspectRatio, duration: stageSpec.duration, cameraSpec: stageSpec.camera });
      if (node.duration > 7) throw invalid('3D 运镜仅支持 3.5、5 或 7 秒单段');
      try { resolveWanCameraCondition(node.cameraSpec, node.cameraPreset); }
      catch (error) { throw invalid(error.message); }
    }
    if (owns(action, 'loras') || creating) {
      const loras = owns(action, 'loras') ? action.loras : imageStyle?.disable_lora ? [] : memory?.style_bible.default_loras ?? [];
      if (!Array.isArray(loras)) throw invalid('LoRA 列表格式无效');
      try { node.loras = modelSupportsLora(node.modelId) ? normalizeKreaLoraSelections(loras, node.modelId) : []; }
      catch { node.loras = []; }
      node.loraDisabled = !node.loras.length;
      if (loras.length && !node.loras.length) warnings.push(node.refCode + ' 的 LoRA 与模型不兼容');
    }
    touched.add(node.id);
  }
  function create(mode, at, fields = {}) {
    const { refCode, counters } = allocateRefCode(doc.refCounters, { image: 'I', video: 'V', audio: 'A', batch: 'B', stage3d: 'S' }[mode]);
    doc.refCounters = counters;
    const node = { id: randomUUID(), ...at, type: mode === 'batch' ? 'batch_hub' : mode,
      ...(mode === 'stage3d' ? { modelId: 'stage3d' } : {}),
      batchEnabled: mode === 'batch', batchMode: 'edit', prompt: '', count: 1, aspectRatio: memory?.style_bible.default_aspect_ratio || '16:9',
      resolution: '480p', duration: 5, fast: false, batchAssetIds: [], ...fields, refCode };
    nodesById.set(node.id, node); lookup.set(refCode, node); doc.nodes.push(node);
    stats.created++;
    return node;
  }
  function enroll(node) {
    const mode = modeFor(node);
    if (node.chainId) throw invalid('请在原视频接力卡片中操作 ' + node.refCode);
    if (mode === 'stage3d') {
      launches.add(node.id);
      return;
    }
    if (isShotConcat(node)) {
      const inputs = doc.edges.filter(edge => edge.targetId === node.id && edge.slotIndex !== undefined && !controlEdge(edge));
      if (inputs.length < 2) throw invalid('多镜拼接须按顺序引用至少 2 个视频节点');
      launches.add(node.id);
      return;
    }
    if (['video_audio', 'video_mux', 'speech_tts'].includes(node.pipelineKind)) {
      if (node.pipelineKind === 'speech_tts') {
        for (const assetId of refsFor(node).filter(Boolean)) if (!assetExists(assetId, 'audio')) throw invalid('音色锚点资产不可用');
        launches.add(node.id);
        return;
      }
      if (!doc.edges.some(edge => edge.targetId === node.id && videoAudioEdge(edge, node))) throw invalid('配音节点须引用一个上游视频节点');
      if (node.pipelineKind === 'video_mux' && !doc.edges.some(edge => edge.targetId === node.id && audioTrackEdge(edge))) {
        throw invalid('合流节点须有台词音频');
      }
      launches.add(node.id);
      return;
    }
    const controlled = node.controlVideoAssetId || doc.edges.some(edge => edge.targetId === node.id && controlEdge(edge));
    if ((node.modelId === CONTROL_VIDEO_MODEL_ID || controlled) && node.duration > 7) throw invalid('Fun Control 控制视频仅支持 3.5、5 或 7 秒单段');
    if (node.controlVideoAssetId && !assetExists(node.controlVideoAssetId, 'video')) throw invalid(node.refCode + ' 的控制视频不可用');
    const slots = doc.edges.filter(edge => edge.targetId === node.id && edge.slotIndex !== undefined && !controlEdge(edge));
    const size = Math.max(refsFor(node).length, ...slots.map(edge => edge.slotIndex + 1));
    if (size > (mode === 'video' ? maxVideoRefsForModel(node.modelId) : mode === 'image' ? 6 : 100)) {
      throw invalid('参考图数量超过 ' + node.refCode + ' 的上限');
    }
    if (mode === 'batch' && !size) throw invalid('批量节点需要参考图片');
    if (!(node.prompt?.trim() || node.stylePack?.prompt?.trim())) throw invalid(node.refCode + ' 缺少生成提示词');
    for (const assetId of refsFor(node).filter(Boolean)) if (!assetExists(assetId, 'image')) throw invalid(node.refCode + ' 含有不可用的参考图');
    launches.add(node.id);
  }
  const actions = sequence(raw.actions, 60, '操作');
  actions.forEach((rawAction, index) => {
    if (!object(rawAction)) throw invalid('操作格式无效');
    const action = { ...rawAction };
    if (action.type === 'create_node' || action.type === 'update_node') {
      for (const field of ['audio_node_ref', 'control_node_ref']) {
        if (typeof action[field] === 'string' && !action[field].trim()) delete action[field];
      }
    }
    const actionTarget = action.type === 'create_node' ? action.temp_ref : action.type === 'update_node' ? action.ref : undefined;
    const targetLabel = typeof actionTarget === 'string' && actionTarget.trim() ? ` ${actionTarget.trim().slice(0, 32)}` : '';
    const refContext = field => `动作 #${index + 1} (${action.type}${targetLabel}) 的 ${field}`;
    if (Array.isArray(action.ref_node_refs)) {
      const blank = action.ref_node_refs.find(ref => typeof ref === 'string' && !ref.trim());
      if (blank !== undefined) find(blank, refContext('ref_node_refs'));
    }
    let label;
    switch (action.type) {
      case 'create_node': {
        const temp = normalizeTempRef(action.temp_ref);
        if (!temp) throw invalid(`临时编号「${String(action.temp_ref ?? '').slice(0, 24)}」无效，请使用 T1、T2、T3 递增编号`);
        if (lookup.has(temp)) throw invalid(`临时编号 ${temp} 重复，请为每个新建节点使用唯一的 T1、T2、T3 递增编号`);
        const requestedModel = typeof action.model_id === 'string' ? action.model_id : '';
        const upstream = Array.isArray(action.ref_node_refs) && action.ref_node_refs.length
          ? find(action.ref_node_refs[0], refContext('ref_node_refs')) : null;
        const isAudio = requestedModel === AUDIO_VIDEO_MODEL_ID || (!requestedModel && action.mode === 'audio' && upstream && modeFor(upstream) === 'video');
        const isMux = requestedModel === MUX_MODEL_ID;
        const isConcat = requestedModel === VIDEO_CONCAT_MODEL_ID;
        if (isConcat && action.mode !== 'video') throw invalid('多镜硬切拼接 video_concat 使用 video 节点');
        if (isAudio && !catalog.some(model => model.model_id === AUDIO_VIDEO_MODEL_ID && model.available && !model.hidden)) {
          throw invalid('MMAudio 视频配音当前不可用');
        }
        if (isMux && !available(MUX_MODEL_ID)) throw invalid('FFmpeg 台词音画合流当前不可用');
        const isUpscaleModel = ['nomos2x_video', 'seedvr2_upscale'].includes(requestedModel)
          || catalog.some(model => model.model_id === requestedModel && model.mode === 'upscale');
        if (isUpscaleModel) {
          const parent = upstream ?? (action.control_node_ref == null ? null : find(action.control_node_ref, refContext('control_node_ref')));
          if (!parent || !videoFor(parent)) throw invalid('超分节点须引用视频节点');
          const existingUpscale = doc.edges
            .filter(edge => edge.sourceId === parent.id && videoUpscaleEdge(edge, nodesById.get(edge.targetId)))
            .map(edge => nodesById.get(edge.targetId))[0];
          const upscale = existingUpscale ?? appendVideoUpscale(
            doc,
            { ...parent, pipelineId, pipelineWorkspaceId: workspace ?? parent.pipelineWorkspaceId },
            { x: parent.x + STEP_X, y: parent.y }
          );
          if (!existingUpscale) {
            nodesById.set(upscale.id, upscale);
            lookup.set(upscale.refCode, upscale);
            newGroups.set(upscale.id, owns(action, 'layout_group') ? string(action.layout_group, 80, '布局组名') : '');
            touched.add(upscale.id);
            graphTouched.add(upscale.id);
            stats.created++;
          }
          parent.autopilotUpscale = true;
          lookup.set(temp, upscale);
          warnings.push('已自动承接 ' + parent.refCode + ' 的 2× 超分节点 ' + upscale.refCode);
          label = '新建 ' + upscale.refCode + ' · ' + upscale.agentNote;
          break;
        }
        const requestedMode = enumValue(action.mode, (isAudio || isMux) ? ['video', 'audio'] : ['image', 'video', 'audio', 'batch', 'stage3d'], `${temp} 的节点类型`);
        const mode = (isAudio || isMux) ? 'video' : requestedMode;
        if (requestedModel === SPEECH_MODEL_ID && mode !== 'audio') throw invalid('Qwen3-TTS 使用 audio 节点');
        const at = upstream ? { x: upstream.x + STEP_X, y: upstream.y } : initialSpot;
        const node = create(mode, at, isAudio ? { modelId: AUDIO_VIDEO_MODEL_ID, pipelineKind: 'video_audio' }
          : isMux ? { modelId: MUX_MODEL_ID, pipelineKind: 'video_mux' }
            : isConcat ? { modelId: VIDEO_CONCAT_MODEL_ID, pipelineKind: 'video_merge', mergeTrimFirstFrame: false } : {});
        settings(node, isConcat ? { ...action, agent_role: action.agent_role ?? 'final', agent_note: action.agent_note ?? '多镜硬切拼接成片' } : action, refContext, true);
        newGroups.set(node.id, owns(action, 'layout_group') ? string(action.layout_group, 80, '布局组名') : '');
        lookup.set(temp, node);
        if (!owns(action, 'auto_run') || enumValue(action.auto_run, [true, false], '自动入队')) enroll(node);
        label = '新建 ' + node.refCode + (node.agentNote ? ' · ' + node.agentNote : '');
        break;
      }
      case 'update_node': {
        const node = find(action.ref, refContext('ref'));
        if (node.pipelineKind === 'video_upscale') throw invalid(node.refCode + ' 是自动超分节点，可单独调整位置或注释');
        if (busy(node) && !cancelledInPlan.has(node.id)) throw invalid(node.refCode + ' 正在生成，请等待或先取消');
        settings(node, action, refContext);
        stats.updated++; label = '更新 ' + node.refCode;
        break;
      }
      case 'annotate_nodes': {
        const list = sequence(action.items, 60, '注释');
        const codes = [];
        for (const [itemIndex, item] of list.entries()) {
          if (!object(item)) throw invalid('注释格式无效');
          const node = find(item.ref, refContext(`items[${itemIndex}].ref`));
          if (node.noteSource === 'user') { warnings.push(node.refCode + ' 保留手写注释'); continue; }
          patchNote(node, item); touched.add(node.id); stats.updated++; codes.push(node.refCode);
        }
        if (codes.length) label = '更新注释 ' + codes.join('、');
        break;
      }
      case 'rerun_nodes': {
        const strategy = enumValue(action.strategy ?? 'in_place', ['in_place', 'branch_variant'], '重跑方式');
        const cascadeDownstream = !owns(action, 'cascade_downstream') || enumValue(action.cascade_downstream, [true, false], '级联下游') === true;
        const codes = [];
        for (const original of uniqueRefs(action.refs, refContext('refs'))) {
          if (original.pipelineKind === 'video_upscale') throw invalid(original.refCode + ' 是自动超分节点');
          if (busy(original) && strategy !== 'in_place' && !cancelledInPlan.has(original.id)) throw invalid(original.refCode + ' 正在生成');
          let node = original;
          if (strategy === 'in_place') {
            if (original.jobId && (busy(original) || jobBusy(original.jobId) || cancelledInPlan.has(original.id))) {
              preemptJobIds.add(original.jobId);
            }
            cancellations.delete(original.id);
            if (cascadeDownstream) inPlaceReruns.push({ id: original.id, prevPipelineId: original.pipelineId });
          } else {
            const at = placeDirectorNodes(doc, [{ x: original.x + 372, y: original.y }])[0];
            const { id, assetId, jobId, batchId, chainId, chainRole, chainState, pipelineState, pipelineId, pipelineKind, pipelineClaim, autoAssembly, error, ...fields } = original;
            const specialized = ['video_audio', 'video_mux', 'speech_tts'].includes(pipelineKind) || original.modelId === S2V_MODEL_ID || isShotConcat(original);
            node = create(modeFor(original), at, { ...fields, ...at, ...(specialized && pipelineKind ? { pipelineKind } : {}) });
            doc.edges.push(...doc.edges.filter(edge => edge.targetId === id && edge.kind !== 'batch_child').map(edge => ({ ...edge, id: randomUUID(), targetId: node.id })));
            if (!specialized && !doc.edges.some(edge => edge.sourceId === id && edge.targetId === node.id))
              doc.edges.push({ id: randomUUID(), sourceId: id, targetId: node.id, kind: 'derive', referenceAssetId: null });
          }
          if (original.pipelineKind === 'video_merge' && !isShotConcat(original)) {
            const first = nodesById.get(doc.edges.find(edge => edge.targetId === original.id && edge.slotIndex === 0)?.sourceId);
            const inputEdges = first ? doc.edges.filter(edge => edge.targetId === first.id && edge.slotIndex !== undefined && !edge.tailFrame) : [];
            doc.edges = doc.edges.filter(edge => edge.targetId !== node.id || edge.slotIndex === undefined);
            doc.edges.push(...inputEdges.map(edge => ({ ...edge, id: randomUUID(), targetId: node.id })));
            node.batchAssetIds = refsFor(first ?? {});
            node.sourceAssetId = node.batchAssetIds[0];
          }
          launches.add(node.id);
          const rerunSettings = {
            ...action,
            ...(owns(action, 'prompt_override') ? { prompt: action.prompt_override } : {}),
            ...(strategy === 'in_place' && !owns(action, 'priority') ? { priority: 'high' } : {}),
          };
          settings(node, rerunSettings, refContext);
          enroll(node); stats.rerun++; codes.push(node.refCode);
        }
        if (codes.length) label = '重跑 ' + codes.join('、');
        break;
      }
      case 'delete_nodes': {
        const codes = [];
        for (const node of uniqueRefs(action.refs, refContext('refs'))) {
          if (busy(node) || node.jobId && jobBusy(node.jobId)) { warnings.push(node.refCode + ' 正在运行或排队，请先取消'); continue; }
          deleted.push(node); nodesById.delete(node.id); launches.delete(node.id); codes.push(node.refCode);
        }
        if (codes.length) label = '移除 ' + codes.join('、') + ' 及其专属生成作品';
        stats.deleted += codes.length;
        break;
      }
      case 'cancel_nodes': {
        const codes = [];
        for (const node of uniqueRefs(action.refs, refContext('refs'))) {
          const jobs = modeFor(node) === 'batch' ? doc.edges.filter(edge => edge.sourceId === node.id && edge.kind === 'batch_child').map(edge => nodesById.get(edge.targetId)).filter(Boolean) : [node];
          if (jobs.some(job => (job.jobId && busy(job)) || pending(job))) codes.push(node.refCode);
          for (const job of jobs) if ((job.jobId && busy(job)) || pending(job)) {
            cancellations.add(job.id);
            cancelledInPlan.add(job.id);
            launches.delete(job.id);
          }
        }
        if (codes.length) label = '取消 ' + codes.join('、');
        stats.cancelled = cancellations.size;
        break;
      }
      case 'arrange_nodes': {
        const nodes = uniqueRefs(action.refs, refContext('refs'));
        if (!nodes.length) throw invalid('至少选择一个待排布节点');
        const requestedLayout = enumValue(action.layout ?? 'grid', NODE_LAYOUTS, '排布方式');
        const compactRow = autopilot && requestedLayout === 'row' && nodes.length >= 2;
        const layout = compactRow ? 'grid' : requestedLayout;
        const anchor = enumValue(action.anchor ?? (nodes.every(node => !originalIds.has(node.id)) ? 'free_space' : 'in_place'), LAYOUT_ANCHORS, '排布锚点');
        const anchors = ['right_of', 'below'].includes(anchor) ? uniqueRefs(action.anchor_refs ?? [], refContext('anchor_refs')) : [];
        if (['right_of', 'below'].includes(anchor) && !anchors.length) throw invalid('请选择排布参考组');
        if (anchors.some(node => nodes.includes(node))) throw invalid('排布参考组不能包含待排布节点');
        const columns = layout === 'grid' && !compactRow && owns(action, 'columns') ? integerInRange(action.columns, 1, 8, '宫格列数') : undefined;
        const gap = owns(action, 'group_gap') ? integerInRange(action.group_gap, 40, 400, '组间距') : GROUP_GAP;
        arrangements.push({ nodes, layout, anchor, anchors, columns, gap });
        label = '排布 ' + nodes.length + ' 个节点（' + nodes.slice(0, 5).map(node => node.refCode).join('、') + (nodes.length > 5 ? ' 等' : '') + '）';
        break;
      }
      case 'organize_canvas':
        organize = true; label = '整理画布布局'; break;
      case 'update_project_memory':
        memoryOps.push({ patch: action.patch, index }); break;
      default: throw invalid('不支持此类画布操作');
    }
    if (label) previews.push({ index, label });
  });
  const removed = new Set(deleted.map(n => n.id));
  for (const [id, { audio, refContext }] of pendingMux) {
    const parent = nodesById.get(id);
    if (!parent || parent.modelId === S2V_MODEL_ID || removed.has(id)) continue;
    if (removed.has(audio.id)) throw invalid('合流的台词音频已被同一计划移除');
    if (!available(MUX_MODEL_ID)) throw invalid('FFmpeg 台词音画合流当前不可用');
    const existing = doc.edges.filter(edge => edge.sourceId === id && videoAudioEdge(edge, nodesById.get(edge.targetId)))
      .map(edge => nodesById.get(edge.targetId)).find(node => node.pipelineKind === 'video_mux' && !removed.has(node.id)
        && doc.edges.some(edge => edge.targetId === node.id && audioTrackEdge(edge) && edge.sourceId === audio.id));
    if (existing) continue;
    const mux = create('video', { x: parent.x + STEP_X, y: parent.y }, { modelId: MUX_MODEL_ID, pipelineKind: 'video_mux' });
    settings(mux, { ref_node_refs: [parent.refCode], audio_node_ref: audio.refCode }, refContext, true);
    newGroups.set(mux.id, '');
    if (launches.has(id) || originalIds.has(id)) enroll(mux);
  }
  if (removed.size) {
    for (const edge of doc.edges) {
      if (!removed.has(edge.sourceId) || removed.has(edge.targetId)) continue;
      const child = nodesById.get(edge.targetId);
      if (!planInputEdge(edge, child) && !videoUpscaleEdge(edge, child)) continue;
      if (child && (launches.has(child.id) || pending(child))) {
        if (launches.has(child.id)) throw invalid(child.refCode + ' 的上游已被同一计划移除');
        Object.assign(child, { pipelineState: 'paused', error: '上游节点已移除，已自动暂停', pipelineBlocked: true });
        touched.add(child.id);
      }
    }
    doc.nodes = doc.nodes.filter(n => !removed.has(n.id));
    doc.edges = doc.edges.filter(e => !removed.has(e.sourceId) && !removed.has(e.targetId));
  }
  if (inPlaceReruns.length) {
    const rootIds = new Set(inPlaceReruns.map(item => item.id).filter(id => !removed.has(id)));
    const rootPipelines = new Set(inPlaceReruns.map(item => item.prevPipelineId).filter(Boolean));
    const childrenOf = new Map();
    for (const edge of doc.edges) {
      const child = nodesById.get(edge.targetId);
      if (!child || removed.has(child.id) || edge.kind === 'batch_child') continue;
      if (!planInputEdge(edge, child) && !videoUpscaleEdge(edge, child)) continue;
      const list = childrenOf.get(edge.sourceId) ?? [];
      list.push(child.id);
      childrenOf.set(edge.sourceId, list);
    }
    const visited = new Set(rootIds);
    const order = [];
    const queue = [...rootIds];
    while (queue.length) {
      const current = queue.shift();
      for (const childId of childrenOf.get(current) ?? []) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        order.push(childId);
        queue.push(childId);
      }
    }
    const activeDesc = new Set();
    const isInFlight = node => node.pipelineState !== 'paused' && !node.pipelineHold && (
      busy(node) || pending(node)
      || ['running', 'qc_pending', 'upscaling'].includes(node.pipelineState)
      || ['queued', 'running', 'submitting', 'waiting_upstream'].includes(node.status)
      || node.upscaleState === 'pending'
      || (node.pipelineId && rootPipelines.has(node.pipelineId))
    );
    for (let i = order.length - 1; i >= 0; i--) {
      const childId = order[i];
      const child = nodesById.get(childId);
      if (!child) continue;
      if (isInFlight(child) || (childrenOf.get(childId) ?? []).some(nextId => activeDesc.has(nextId))) {
        activeDesc.add(childId);
      }
    }
    for (const childId of order) {
      if (!activeDesc.has(childId)) continue;
      const child = nodesById.get(childId);
      if (!child || launches.has(childId) || child.pipelineKind === 'video_segment'
        || child.id === doc.directorAssembly?.mergeNodeId || child.id === doc.directorAssembly?.completedMergeNodeId) continue;
      if (child.jobId && (busy(child) || jobBusy(child.jobId))) preemptJobIds.add(child.jobId);
      cancellations.delete(childId);
      if (child.pipelineKind === 'video_upscale') {
        Object.assign(child, {
          status: 'waiting_upstream', pipelineState: 'waiting_upstream', upscaleState: 'pending',
          assetId: undefined, sourceAssetId: undefined, rawVideoAssetId: undefined,
          jobId: undefined, pipelineClaim: undefined, error: undefined, pipelineId,
        });
        touched.add(childId);
        cascadedRefs.push(child.refCode);
        continue;
      }
      child.batchAssetIds = [];
      child.sourceAssetId = undefined;
      delete child.directorPriority;
      launches.add(childId);
      touched.add(childId);
      cascadedRefs.push(child.refCode);
    }
  }
  const isVideoProcessingStep = node => ['video_audio', 'video_mux'].includes(node.pipelineKind) || isShotConcat(node);
  const isPureRerun = stats.created === 0 && stats.rerun > 0;
  if (autopilot) {
    const upscaleParents = new Set(doc.edges.filter(edge => videoUpscaleEdge(edge, nodesById.get(edge.targetId))).map(edge => edge.sourceId));
    const audioParents = new Set(doc.edges.filter(edge => videoAudioEdge(edge, nodesById.get(edge.targetId))).map(edge => edge.sourceId));
    for (const id of launches) {
      const node = nodesById.get(id);
      if (!videoFor(node) || modeFor(node) === 'batch' || isVideoProcessingStep(node)
        || ['video_segment', 'video_upscale'].includes(node.pipelineKind) || upscaleParents.has(id) || audioParents.has(id)) continue;
      const upscale = appendVideoUpscale(doc, { ...node, pipelineId, pipelineWorkspaceId: workspace ?? node.pipelineWorkspaceId }, { x: node.x + STEP_X, y: node.y });
      nodesById.set(upscale.id, upscale);
      lookup.set(upscale.refCode, upscale);
      newGroups.set(upscale.id, '');
      touched.add(upscale.id);
      graphTouched.add(upscale.id);
      stats.created++;
    }
  }
  validateGraph(doc, [...graphTouched].filter(id => nodesById.has(id)));
  const newImageNodes = doc.nodes.filter(node => !originalIds.has(node.id) && modeFor(node) === 'image');
  const newScenes = newImageNodes.filter(node => node.agentRole === 'scene');
  const newStoryboards = newImageNodes.filter(node => node.agentRole === 'storyboard');
  if (newScenes.length && newStoryboards.length) {
    const orphanScene = newScenes.find(sceneNode => !doc.edges.some(edge => edge.sourceId === sceneNode.id));
    if (orphanScene) {
      throw invalid('新建的场景资产节点 ' + orphanScene.refCode + ' 未被任何分镜首/尾帧引用，请将该场景节点加入对应分镜的 ref_node_refs');
    }
  }
  if (newGroups.size || arrangements.length) {
    const sources = new Map();
    for (const edge of doc.edges) if (!sources.has(edge.targetId)) sources.set(edge.targetId, nodesById.get(edge.sourceId));
    const unplaced = new Set(doc.nodes.filter(node => newGroups.has(node.id)).map(node => node.id));
    const created = doc.nodes.filter(node => !originalIds.has(node.id));
    const batchArrangements = arrangements.filter(({ nodes }) => nodes.some(node => !originalIds.has(node.id)));
    const layoutGroups = new Map();
    for (const node of created) {
      const group = newGroups.get(node.id);
      if (!group) continue;
      const key = JSON.stringify([modeFor(node), group]);
      layoutGroups.set(key, (layoutGroups.get(key) ?? 0) + 1);
    }
    const grouped = !batchArrangements.length && layoutGroups.size > 1 && [...layoutGroups.values()].some(size => size >= 2);
    const compact = created.length >= 2 && created.length <= 6 && !grouped && batchArrangements.every(({ nodes }) => nodes.length === 1);
    const arranged = new Set();
    const explicit = new Set(arrangements.flatMap(action => action.nodes.map(node => node.id)));
    const available = () => doc.nodes.filter(node => !unplaced.has(node.id));
    function assignGroup(nodes, columns, origin, axis, obstacles) {
      const points = nodes.map((_, index) => ({ x: origin.x + index % columns * STEP_X, y: origin.y + Math.floor(index / columns) * STEP_Y }));
      const positions = placeDirectorNodes({ nodes: obstacles }, points, axis);
      nodes.forEach((node, index) => {
        Object.assign(node, positions[index]);
        unplaced.delete(node.id);
      });
    }
    if (compact) {
      for (const node of created) unplaced.add(node.id);
      const obstacles = available();
      assignGroup(created, gridColumns(created.length), freeSpace(obstacles), 'y', obstacles);
    }
    const groups = new Map();
    for (const node of doc.nodes) {
      if (!unplaced.has(node.id) || explicit.has(node.id) || node.pipelineKind === 'video_upscale') continue;
      const key = JSON.stringify([modeFor(node), newGroups.get(node.id)]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(node);
    }
    const linkedGroups = new Map();
    for (const nodes of groups.values()) {
      if (nodes.length >= 2 && nodes.some(node => sources.has(node.id))) {
        for (const node of nodes) linkedGroups.set(node.id, nodes);
        continue;
      }
      const standalone = nodes.filter(node => !sources.has(node.id));
      if (!standalone.length) continue;
      const obstacles = available();
      assignGroup(standalone, gridColumns(standalone.length), freeSpace(obstacles), 'y', obstacles);
    }
    function placeRemaining(node) {
      if (!unplaced.has(node.id)) return;
      const group = linkedGroups.get(node.id);
      if (group) {
        const obstacles = available();
        assignGroup(group, gridColumns(group.length), freeSpace(obstacles), 'y', obstacles);
        return;
      }
      const parent = sources.get(node.id);
      if (parent) placeRemaining(parent);
      const obstacles = available();
      const at = parent ? { x: parent.x + STEP_X, y: parent.y } : freeSpace(obstacles);
      assignGroup([node], 1, at, 'y', obstacles);
    }
    for (const { nodes, layout, anchor, anchors, columns, gap } of arrangements) {
      const targets = nodes.filter(node => !removed.has(node.id));
      if (!targets.length) continue;
      if (anchors.some(node => removed.has(node.id))) throw invalid('排布参考组包含同一计划中删除的节点');
      for (const node of targets) { touched.add(node.id); arranged.add(node.id); }
      if (compact && targets.length === 1 && !originalIds.has(targets[0].id)) continue;
      for (const node of anchors) placeRemaining(node);
      const targetIds = new Set(targets.map(node => node.id));
      const obstacles = available().filter(node => !targetIds.has(node.id));
      const bounds = anchor === 'in_place' ? layoutBounds(targets) : anchors.length ? layoutBounds(anchors) : null;
      const origin = bounds ? {
        x: anchor === 'right_of' ? bounds.right + gap : bounds.left,
        y: anchor === 'below' ? bounds.bottom + gap : bounds.top,
      } : freeSpace(obstacles, gap);
      const cols = layout === 'row' ? targets.length : layout === 'column' ? 1 : columns ?? gridColumns(targets.length);
      assignGroup(targets, cols, origin, anchor === 'right_of' ? 'x' : 'y', obstacles);
    }
    const upscales = doc.nodes.filter(node => unplaced.has(node.id) && node.pipelineKind === 'video_upscale');
    for (const node of doc.nodes) if (node.pipelineKind !== 'video_upscale') placeRemaining(node);
    for (const node of upscales) {
      const parent = sources.get(node.id);
      const obstacles = { nodes: available() };
      const [right] = placeDirectorNodes(obstacles, [{ x: parent.x + STEP_X, y: parent.y }], 'x');
      const [below] = placeDirectorNodes(obstacles, [{ x: parent.x, y: parent.y + STEP_Y }], 'y');
      Object.assign(node, (right.x - parent.x) / STEP_X <= (below.y - parent.y) / STEP_Y ? right : below);
      unplaced.delete(node.id);
    }
    stats.arranged = arranged.size;
  }
  const permanent = new Set(doc.nodes.map(n => n.refCode));
  let nextMemory = memory;
  for (const { patch, index } of memoryOps) {
    const mapRef = value => lookup.get(normalizeTempRef(value) ?? value.replace(/^@/, '').toUpperCase())?.refCode ?? value;
    try {
      const cleaned = nextMemory && cleanMemoryPatch(patch, nextMemory, mapRef);
      if (!cleaned || !Object.keys(cleaned).length) throw fail(400, 'INVALID_MEMORY', '项目记忆格式无效');
      const result = mergeMemory(nextMemory, cleaned, true, permanent);
      nextMemory = result.memory;
      stats.memoryUpdated = true;
      previews.push({ index, label: '更新创作设定' });
      if (result.skippedLocked.length) warnings.push('保留已锁定的 ' + result.skippedLocked.length + ' 个项目设定');
    } catch (error) {
      if (!['INVALID_MEMORY', 'MEMORY_TOO_LARGE'].includes(error.code)) throw error;
      warnings.push('已忽略一条格式不规范的项目记忆更新');
    }
  }
  for (const node of speechDesigns) {
    if (!nextMemory || !permanent.has(node.refCode)) continue;
    const character = nextMemory.entities.find(entity => entity.kind === 'character' &&
      entity.name.toLowerCase() === node.speakerName.toLowerCase());
    if (character?.locked || (character?.voice_anchor_ref && permanent.has(character.voice_anchor_ref))) continue;
    if (!character && nextMemory.entities.length >= 128) continue;
    const voice = { id: character?.id ?? 'voice-' + node.id, kind: 'character', name: character?.name ?? node.speakerName,
      voice_anchor_ref: node.refCode, voice_instruct: node.voiceInstruct || character?.voice_instruct || '自然清晰的中文影视配音，语速适中，咬字清楚' };
    try {
      nextMemory = mergeMemory(nextMemory, { entities: [voice] }, true, permanent).memory;
      stats.memoryUpdated = true;
    } catch (error) {
      if (error.code !== 'MEMORY_TOO_LARGE') throw error;
      warnings.push('项目记忆已满，未保存 ' + node.refCode + ' 音色锚点');
    }
  }
  if (stats.memoryUpdated) previews.sort((a, b) => a.index - b.index);
  const downstreamSources = new Set(doc.edges.filter(edge => planInputEdge(edge, nodesById.get(edge.targetId)) && launches.has(edge.targetId)).map(edge => edge.sourceId));
  for (const id of launches) {
    const node = nodesById.get(id);
    const mode = modeFor(node);
    const upstream = doc.edges.filter(edge => edge.targetId === id && planInputEdge(edge, node));
    const needsUpstream = upstream.some(edge => launches.has(edge.sourceId) || !(controlEdge(edge) ? nodeControlOutput : nodeOutput)(nodesById.get(edge.sourceId)));
    const count = node.count ?? 1;
    const videoProcessing = isVideoProcessingStep(node);
    const shotConcat = isShotConcat(node);
    const units = !videoProcessing && node.modelId !== S2V_MODEL_ID && videoFor(node) && node.duration > 7 ? Math.ceil(node.duration / 5) : 1;
    if (mode !== 'stage3d' && node.pipelineKind !== 'video_mux' && !shotConcat) stats.gpuJobCount += count * units * (mode === 'batch' ? upstream.length || refsFor(node).length : 1);
    if (needsUpstream) stats.pipelineCount++;
    const { jobId, assetId } = node;
    if (jobId || assetId) node.pipelinePrevious = { jobId, assetId, ...(mode === 'stage3d' ? { controlVideoAssetId: node.controlVideoAssetId } : {}) };
    if (mode === 'stage3d') Object.assign(node, { controlVideoAssetId: undefined, stage3dBakeHash: undefined });
    const enableQc = autopilot && mode === 'image' && downstreamSources.has(id);
    Object.assign(node, { pipelineId, pipelineWorkspaceId: workspace ?? node.pipelineWorkspaceId, pipelineState: 'waiting_upstream', pipelineBlocked: undefined, status: 'waiting_upstream',
      jobId: undefined, assetId: undefined, error: undefined, pipelineClaim: undefined,
      pipelineKind: videoProcessing || mode === 'audio' ? node.pipelineKind : undefined, pipelineHold: undefined,
      autopilotQc: enableQc ? true : node.autopilotQc, qcState: undefined, qcRetries: 0, qcNote: undefined, qcBasePrompt: undefined,
      qcDirectorIntervened: undefined,
      autopilotUpscale: shotConcat ? false
        : !videoProcessing && autopilot && videoFor(node) && !['video_segment', 'video_upscale'].includes(node.pipelineKind) ? true : node.autopilotUpscale,
      upscaleState: undefined, rawVideoAssetId: undefined });
    touched.add(id);
  }
  if (launches.size) {
    for (const edge of doc.edges) {
      if (!launches.has(edge.sourceId)) continue;
      edge.referenceAssetId = null;
      const target = nodesById.get(edge.targetId);
      if (!target) continue;
      if (controlEdge(edge)) target.controlVideoAssetId = undefined;
      if (audioTrackEdge(edge)) target.audioAssetId = undefined;
    }
  }
  stats.cancelled = cancellations.size;
  if (doc.nodes.length > 1000 || doc.edges.length > 4000) throw invalid('画布节点或连线已达上限');
  if (organize) {
    doc.nodes.sort((a, b) => Math.round(a.y / 80) - Math.round(b.y / 80) || a.x - b.x).forEach((node, index) => {
      Object.assign(node, { x: 70 + index % 5 * 372, y: 100 + Math.floor(index / 5) * 320 });
      touched.add(node.id);
    });
  }
  stats.links = doc.edges.filter(edge => !initialEdges.has(edge.id)).length;
  const gpuLimit = autopilot ? 28 : 12;
  const breakerReason = deleted.filter(n => n.status === 'completed' || n.assetId).length >= 8 ? '本次涉及至少 8 个已完成节点'
    : stats.gpuJobCount >= gpuLimit ? '本次将提交至少 ' + gpuLimit + ' 个生成任务' : undefined;
  const journalEntry = normalizeJournalEntry(raw.journal_entry, { resolveRef: value => {
    const key = String(value).trim().replace(/^@/, '').toUpperCase();
    return lookup.get(normalizeRefCode(key) ?? normalizeTempRef(key))?.refCode ?? null;
  } });
  return { doc, stats, warnings, previews, touched: [...touched], deleted, cancellations: [...cancellations],
    launches: [...launches], memory: stats.memoryUpdated ? nextMemory : null, organize, journalEntry,
    continuationBeats, pipelineId, preemptJobIds: [...preemptJobIds], cascadedRefs,
    isPureRerun,
    requiresConfirmation: previews.length > 0 && (!autoExecute || !!breakerReason), breakerReason };
}
