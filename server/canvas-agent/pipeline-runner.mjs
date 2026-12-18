
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { JOB_PRIORITY } from '../aigc.mjs';
import { concatVideos, extractVideoLastFrame, fallbackVideoChainPrompts, planVideoChainPrompts } from '../video-chain.mjs';
import { retireProjectAssets } from '../project-assets.mjs';
import { normalizeStage3DSpec } from '../stage3d-spec.mjs';
import { bakeStage3DAssets } from '../stage3d-renderer.mjs';
import { fail, object } from './memory-store.mjs';
import { allocateRefCode, normalizeRefCode } from './ref-codes.mjs';
import { appendVideoUpscale, AUDIO_VIDEO_MODEL_ID, CAMERA_VIDEO_MODEL_ID, CONTROL_VIDEO_MODEL_ID, MUX_MODEL_ID, S2V_MODEL_ID, VIDEO_CONCAT_MODEL_ID,
  audioTrackEdge, controlEdge, gridColumns, isPrimaryShotVideo, maxVideoRefsForModel, modeFor, nodeControlOutput, nodeOutput, pending, pickModel, placeDirectorNodes, refsFor, videoAudioEdge, videoFor, videoUpscaleEdge } from './plan-validator.mjs';
import { buildQcRetryPrompt, inspectGeneratedImage, MAX_QC_RETRIES, QC_AUTO_RETRIES_BEFORE_DIRECTOR, QC_DIRECTOR_RETRIES } from './vision-qc.mjs';

const terminal = new Set(['completed', 'failed', 'cancelled', 'persistence_error']);
const session = claim => 'canvas-director-' + claim;
const isDependency = (edge, node) => controlEdge(edge) || audioTrackEdge(edge) || edge.slotIndex !== undefined || videoUpscaleEdge(edge, node) || videoAudioEdge(edge, node)
  || (node?.pipelineId && (edge.kind === 'reference' || edge.kind === 'derive' && !!edge.referenceAssetId));
const pipelineEdges = (doc, node) => doc.edges.filter(edge => edge.targetId === node.id && isDependency(edge, node));
export function jobPriority(doc, node, tool) {
  if (['generate_image', 'edit_image'].includes(tool) && (node.qcState === 'retrying' || node.qcRetries > 0)) {
    return JOB_PRIORITY.QC_RETRY;
  }
  if (node.directorPriority === 'high') {
    return JOB_PRIORITY.DIRECTOR_URGENT;
  }
  if (node.pipelineId && ['add_video_audio', 'mux_video_audio', 'upscale_video', 'generate_speech'].includes(tool)) {
    return JOB_PRIORITY.SHOT_FINISH;
  }
  if (node.directorPriority === 'low') {
    return JOB_PRIORITY.NORMAL;
  }
  if (node.pipelineId && pipelineEdges(doc, node).some(edge =>
    doc.nodes.some(parent => parent.id === edge.sourceId && parent.status === 'completed'))) {
    return JOB_PRIORITY.PIPELINE_FOLLOWUP;
  }
  return JOB_PRIORITY.NORMAL;
}
function canAutoContinue(doc) {
  const cont = doc?.directorContinuation;
  if (!cont || !Array.isArray(cont.beats) || !cont.beats.length) return false;
  if (cont.paused) return false;
  const act = Number(cont.act) || 1;
  const maxActs = Math.min(8, Math.max(2, Number(cont.maxActs) || 8));
  if (act >= maxActs) return false;
  const scoped = cont.pipelineId ? doc.nodes.filter(node => node.pipelineId === cont.pipelineId) : doc.nodes;
  return !scoped.some(node => !isAutoAssemblyNode(node)
    && !(node.agentRole === 'rejected' && !node.pipelineId && node.pipelineState === 'completed') && (
    ['failed', 'cancelled'].includes(node.status)
    || ['failed', 'paused'].includes(node.pipelineState)
    || node.qcState === 'failed_paused'));
}
const hasPendingDownstream = (doc, nodeId) => {
  const byId = new Map(doc.nodes.map(node => [node.id, node]));
  return doc.edges.some(edge => {
    if (edge.sourceId !== nodeId) return false;
    const child = byId.get(edge.targetId);
    return !!child && isDependency(edge, child) && (pending(child) || ['paused', 'upscaling'].includes(child.pipelineState));
  });
};
const pausedMessage = '上游节点未完成，已自动暂停';
const emptyRuntime = { assetId: undefined, jobId: undefined, pipelineClaim: undefined, pipelinePrevious: undefined, pauseAfter: false, error: undefined, count: 1 };
const stageNeedsBake = node => node.type === 'stage3d' && node.pipelineId
  && !['paused', 'failed'].includes(node.pipelineState) && !['failed', 'cancelled'].includes(node.status)
  && (pending(node) || !node.assetId || !node.controlVideoAssetId);
const unfinished = node => stageNeedsBake(node) || pending(node) || ['running', 'qc_pending', 'upscaling'].includes(node.pipelineState);
const canAddUpscale = doc => doc.nodes.length < 1000 && doc.edges.length < 4000;
const isVideoAudio = node => ['video_audio', 'video_mux'].includes(node.pipelineKind) || [AUDIO_VIDEO_MODEL_ID, MUX_MODEL_ID].includes(node.modelId);
const primaryInputType = node => modeFor(node) === 'audio' ? 'audio' : isVideoAudio(node) || ['video_merge', 'video_upscale'].includes(node.pipelineKind) ? 'video' : 'image';
const readyForVideoUpscale = node => node.assetId
  && node.status === 'completed' && node.pipelineState === 'completed' && modeFor(node) === 'video'
  && !['video_segment', 'video_upscale', 'video_merge'].includes(node.pipelineKind);
const needsVideoUpscale = node => node.autopilotUpscale === true && !node.upscaleState && readyForVideoUpscale(node);
const legacyUpscale = node => node.pipelineState === 'upscaling' && node.pipelineKind !== 'video_upscale';
const isAutoAssemblyNode = node => node?.autoAssembly === true && node.pipelineKind === 'video_merge';

const shotStageWeight = { video_audio: 20, video_mux: 40, video_upscale: 0 };
const failedOrCancelled = node => ['failed', 'cancelled'].includes(node.status) || ['failed', 'cancelled'].includes(node.pipelineState);
function collectAssemblyShots(doc, pipelineIds, usable) {
  if (!Array.isArray(pipelineIds) || !pipelineIds.length) return [];
  const scoped = new Set(pipelineIds);
  // Permanent video refs preserve creation order when the canvas is rearranged.
  const arrayOrder = new Map(doc.nodes.map((node, index) => [node.id, index + 1]));
  const creationOrder = node => Number(node.refCode?.slice(1)) || arrayOrder.get(node.id);
  const byCreation = (a, b) => creationOrder(a) - creationOrder(b) || arrayOrder.get(a.id) - arrayOrder.get(b.id);
  const derived = new Map(doc.nodes.filter(node => modeFor(node) === 'video' && Object.hasOwn(shotStageWeight, node.pipelineKind) && !failedOrCancelled(node))
    .map(node => [node.id, node]));
  const outgoing = new Map();
  for (const edge of doc.edges) {
    const child = derived.get(edge.targetId);
    if (!child || !(videoAudioEdge(edge, child) || videoUpscaleEdge(edge, child))) continue;
    const children = outgoing.get(edge.sourceId) ?? [];
    children.push(child);
    outgoing.set(edge.sourceId, children);
  }
  const selected = new Map();
  const shots = doc.nodes.filter(node => scoped.has(node.pipelineId) && isPrimaryShotVideo(node) && !failedOrCancelled(node))
    .sort(byCreation);
  for (const shot of shots) {
    const visited = new Map();
    const stack = [{ node: shot, weight: 10 }];
    let best, bestScore = 0;
    while (stack.length) {
      const { node, weight } = stack.pop();
      if ((visited.get(node.id) ?? 0) >= weight) continue;
      visited.set(node.id, weight);
      const score = weight + (node.pipelineKind === 'video_upscale' ? 5 : 0);
      if (usable(node) && (score > bestScore || score === bestScore && byCreation(node, best) > 0)) {
        best = node;
        bestScore = score;
      }
      for (const child of outgoing.get(node.id) ?? []) {
        stack.push({ node: child, weight: Math.max(weight, shotStageWeight[child.pipelineKind]) });
      }
    }
    if (best) selected.set(best.id, best);
  }
  return [...selected.values()];
}

export function collectAssemblyShotTargets(doc, pipelineIds) {
  return collectAssemblyShots(doc, pipelineIds, () => true);
}

export function collectAssemblyFinalShots(doc, pipelineIds) {
  return collectAssemblyShots(doc, pipelineIds, node => node.status === 'completed' && node.pipelineState === 'completed' && node.assetId);
}

export function findAssemblyMergeNode(doc) {
  const { mergeNodeId, completedMergeNodeId } = doc.directorAssembly ?? {};
  return doc.nodes.find(node => node.id === mergeNodeId) ?? doc.nodes.find(node => node.id === completedMergeNodeId);
}

export function syncAssemblyPlaceholder(doc) {
  const assembly = doc?.directorAssembly;
  if (!assembly?.enabled || !Array.isArray(assembly.pipelineIds) || !assembly.pipelineIds.length) return false;
  let mergeNode = findAssemblyMergeNode(doc);
  if (mergeNode && !pending(mergeNode)) return false;
  const targets = collectAssemblyShotTargets(doc, assembly.pipelineIds);
  const remaining = doc.directorContinuation?.beats?.length ?? 0;
  const pipelineId = assembly.pipelineIds.at(-1);
  let changed = false;
  if (!mergeNode) {
    if (!targets.length || targets.length < 2 && !remaining || doc.nodes.length >= 1000 || doc.edges.length >= 3950
      || doc.edges.length + targets.length > 4000) return false;
    const scoped = new Set(assembly.pipelineIds);
    const scopedVideos = doc.nodes.filter(node => scoped.has(node.pipelineId) && modeFor(node) === 'video');
    const anchors = scopedVideos.length ? scopedVideos : targets;
    const [position] = placeDirectorNodes(doc, [{ x: Math.min(...anchors.map(node => node.x)), y: Math.max(...anchors.map(node => node.y)) + 312 }]);
    const { refCode, counters } = allocateRefCode(doc.refCounters, 'V');
    mergeNode = {
      ...position, id: randomUUID(), refCode, type: 'video', modelId: VIDEO_CONCAT_MODEL_ID,
      pipelineKind: 'video_merge', mergeTrimFirstFrame: false, autopilotUpscale: false, autoAssembly: true,
      agentRole: 'final', noteSource: 'agent', prompt: '', count: 1, batchAssetIds: [],
      status: 'waiting_upstream', pipelineState: 'waiting_upstream', pipelineId,
    };
    doc.refCounters = counters;
    doc.nodes.push(mergeNode);
    changed = true;
  }
  if (assembly.mergeNodeId !== mergeNode.id) {
    assembly.mergeNodeId = mergeNode.id;
    changed = true;
  }
  const fields = {
    ...(typeof mergeNode.prompt !== 'string' ? { prompt: '' } : {}),
    ...(targets[0] ? { aspectRatio: targets[0].aspectRatio, resolution: targets[0].resolution } : {}),
    duration: Math.round(targets.reduce((sum, node) => sum + (Number(node.duration) || 5), 0) * 10) / 10,
    pipelineId,
    agentNote: remaining ? `最终整片拼接（已入列 ${targets.length} 镜 · 待续 ${remaining} 幕）`
      : `最终整片拼接（共 ${targets.length} 镜 · 无转场硬切）`,
  };
  if (Object.entries(fields).some(([key, value]) => mergeNode[key] !== value)) {
    Object.assign(mergeNode, fields);
    changed = true;
  }
  const isAssemblyInput = edge => edge.targetId === mergeNode.id && edge.kind === 'derive';
  const current = doc.edges.filter(isAssemblyInput);
  if (doc.edges.length - current.length + targets.length <= 4000 && (current.length !== targets.length
    || current.some((edge, slotIndex) => edge.slotIndex !== slotIndex || edge.sourceId !== targets[slotIndex].id
      || edge.referenceAssetId !== (targets[slotIndex].assetId ?? null)))) {
    doc.edges = doc.edges.filter(edge => !isAssemblyInput(edge));
    doc.edges.push(...targets.map((target, slotIndex) => ({
      id: randomUUID(), sourceId: target.id, targetId: mergeNode.id, kind: 'derive', slotIndex, referenceAssetId: target.assetId ?? null,
    })));
    changed = true;
  }
  return changed;
}

function hasBlockedAssemblyUpstream(doc, pipelineIds, mergeId) {
  const scoped = new Set(pipelineIds);
  return doc.nodes.some(node => node.id !== mergeId && scoped.has(node.pipelineId) && (
    failedOrCancelled(node) || node.status === 'paused' || node.pipelineState === 'paused' || node.qcState === 'failed_paused'));
}

function isDeferredAutoAssembly(doc, node) {
  if (!isAutoAssemblyNode(node)) return false;
  const assembly = doc.directorAssembly;
  return !assembly?.enabled || findAssemblyMergeNode(doc)?.id !== node.id || node.pipelineState === 'paused'
    || doc.directorContinuation?.beats?.length > 0
    || doc.nodes.some(other => other.id !== node.id && (unfinished(other) || (canAddUpscale(doc) && needsVideoUpscale(other))))
    || hasBlockedAssemblyUpstream(doc, assembly.pipelineIds, node.id)
    || collectAssemblyFinalShots(doc, assembly.pipelineIds).length < 2;
}

const activeUnfinished = (doc, node) => unfinished(node) && !(pending(node) && isDeferredAutoAssembly(doc, node));
const hasWork = doc => doc.nodes.some(node => activeUnfinished(doc, node))
  || (canAddUpscale(doc) && doc.nodes.some(needsVideoUpscale));

function needsFinalAssembly(doc) {
  const assembly = doc?.directorAssembly;
  if (assembly?.enabled !== true || findAssemblyMergeNode(doc) || !Array.isArray(assembly.pipelineIds)
    || hasWork(doc) || canAutoContinue(doc) || doc.directorContinuation?.beats?.length
    || doc.nodes.length >= 1000 || doc.edges.length >= 3950) return false;
  return !hasBlockedAssemblyUpstream(doc, assembly.pipelineIds)
    && collectAssemblyFinalShots(doc, assembly.pipelineIds).length >= 2;
}

function spawnVideoUpscale(doc, parent, sourceAssetId, previous = {}) {
  if (doc.edges.some(edge => edge.sourceId === parent.id && edge.kind === 'derive'
    && doc.nodes.some(node => node.id === edge.targetId && node.pipelineKind === 'video_upscale'))) {
    parent.upscaleState = 'completed';
    return true;
  }
  if (!canAddUpscale(doc)) return false;
  const [position] = placeDirectorNodes(doc, [{ x: parent.x + 372, y: parent.y }]);
  appendVideoUpscale(doc, parent, position, { sourceAssetId, rawVideoAssetId: sourceAssetId, ...previous });
  parent.upscaleState = 'completed';
  return true;
}

function followAudioForUpscale(doc) {
  const byId = new Map(doc.nodes.map(node => [node.id, node]));
  const audioChildren = new Map(), upscaleEdges = new Map();
  for (const edge of doc.edges) {
    const child = byId.get(edge.targetId);
    if (videoAudioEdge(edge, child)) {
      const children = audioChildren.get(edge.sourceId) ?? [];
      children.push(child);
      audioChildren.set(edge.sourceId, children);
    } else if (videoUpscaleEdge(edge, child)) {
      upscaleEdges.set(edge.sourceId, edge);
    }
  }
  let changed = false;
  for (const parent of doc.nodes) {
    if (!audioChildren.has(parent.id) || parent.autopilotUpscale !== true || !readyForVideoUpscale(parent)) continue;
    const edge = upscaleEdges.get(parent.id);
    const placeholder = edge && byId.get(edge.targetId);
    const canMove = placeholder?.upscaleState === 'pending' && !placeholder.jobId && !placeholder.pipelineClaim;
    if (parent.upscaleState && !canMove) continue;

    const queue = [...audioChildren.get(parent.id)], visited = new Set([parent.id]), finalNodes = [];
    while (queue.length) {
      const child = queue.pop();
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const next = audioChildren.get(child.id);
      if (next) queue.push(...next);
      else finalNodes.push(child);
    }
    if (!finalNodes.length) continue;
    for (const child of finalNodes) child.autopilotUpscale = true;
    parent.upscaleState = 'skipped';
    changed = true;

    if (canMove) {
      const target = finalNodes.find(node => !upscaleEdges.has(node.id));
      if (target) {
        // Reuse the existing card and resolve its input when the final audio job completes.
        Object.assign(edge, { sourceId: target.id, referenceAssetId: null });
        Object.assign(placeholder, { sourceAssetId: undefined, rawVideoAssetId: undefined });
        upscaleEdges.delete(parent.id);
        upscaleEdges.set(target.id, edge);
      } else {
        Object.assign(placeholder, { status: 'cancelled', pipelineState: 'failed', upscaleState: 'skipped',
          error: '下游有声视频已有 2× 超分节点' });
      }
    }
  }
  return changed;
}

function failVideoUpscale(node) {
  Object.assign(node, { status: 'failed', pipelineState: 'failed', upscaleState: 'skipped', pipelineClaim: undefined,
    error: '2× 超分未完成，原 480p 视频已完整保留' });
}

export function pipelineJobInput(canvas, node) {
  const refs = refsFor(node);
  const userPrompt = String(node.prompt ?? '').trim();
  const origin = { source_surface: 'canvas', canvas_id: canvas.id, canvas_title: canvas.title };
  const mode = modeFor(node);
  if (mode === 'audio') {
    return { tool: 'generate_speech', input: { ...origin, text: userPrompt, voice_instruct: node.voiceInstruct,
      speaker_name: node.speakerName, language: node.language || 'Chinese', ref_audio_asset_id: refs[0], model_id: node.modelId } };
  }
  if (node.modelId === MUX_MODEL_ID) {
    return { tool: 'mux_video_audio', input: { ...origin, video_asset_id: refs[0], audio_asset_id: node.audioAssetId } };
  }
  if (isVideoAudio(node)) {
    return { tool: 'add_video_audio', input: {
      ...origin, source_asset_id: refs[0], prompt: userPrompt, duration_sec: node.duration, model_id: AUDIO_VIDEO_MODEL_ID
    } };
  }
  const tool = mode === 'video' ? 'generate_video' : refs.length === 1 ? 'edit_image' : 'generate_image';
  const style = node.stylePack && (node.stylePack.scope === 'video') === (mode === 'video') ? node.stylePack : null;
  const linkedControl = tool === 'generate_video' && canvas.edges?.find(edge => edge.targetId === node.id && controlEdge(edge));
  const controlParent = linkedControl && canvas.nodes.find(parent => parent.id === linkedControl.sourceId);
  const controlId = node.controlVideoAssetId || nodeControlOutput(controlParent);
  const isCamera = node.modelId === CAMERA_VIDEO_MODEL_ID;
  const isControl = node.modelId === CONTROL_VIDEO_MODEL_ID;
  const stageSpec = isCamera && controlParent?.type === 'stage3d' ? controlParent.stage3dSpec : undefined;
  const cameraSpec = stageSpec?.camera ?? node.cameraSpec;
  return { tool, input: {
    ...origin, user_prompt: userPrompt,
    prompt: [style?.prompt?.trim(), userPrompt.replace(/@图(\d+)/g, '图$1')].filter(Boolean).join('\n'),
    style_snapshot: tool !== 'edit_image' ? style : null, preset_snapshot: tool === 'edit_image' ? style : null,
    loras: node.loraDisabled ? [] : node.loras ?? [], model_id: node.modelId, aspect_ratio: stageSpec?.aspectRatio ?? node.aspectRatio,
    quality: mode !== 'video' && node.quality ? node.quality : node.fast ? 'fast' : 'standard',
    ...(tool === 'generate_video' ? { source_asset_id: refs[0] ?? '', ...(refs[0] ? { first_frame_asset_id: refs[0] } : {}),
      resolution: node.resolution, duration_sec: stageSpec?.duration ?? node.duration,
      ...(node.modelId === S2V_MODEL_ID ? { audio_asset_id: node.audioAssetId } : {}),
       ...((isCamera || isControl) && refs[1] ? { end_frame_asset_id: refs[1] } : {}),
       ...(isCamera ? { camera_spec: cameraSpec, camera_preset: node.cameraPreset, camera_speed: node.cameraSpeed }
        : { ...(controlId ? { control_video_asset_id: controlId } : {}),
           ...(isControl ? { lock_start_frame: true, ...(refs[2] ? { ref_image_asset_id: refs[2] } : {}) } : {}) }) }
      : tool === 'edit_image' ? { source_asset_id: refs[0], edit_mode: 'full' } : { reference_asset_ids: refs, count: 1 }),
  } };
}

export function pauseDescendants(doc, parents, error = pausedMessage) {
  const pendingIds = [...parents], seen = new Set(pendingIds);
  const nodesById = new Map(doc.nodes.map(node => [node.id, node]));
  let changed = false;
  while (pendingIds.length) {
    const parent = pendingIds.pop();
    for (const edge of doc.edges) if (edge.sourceId === parent && isDependency(edge, nodesById.get(edge.targetId)) && !seen.has(edge.targetId)) {
      seen.add(edge.targetId);
      const child = nodesById.get(edge.targetId);
      if (child && pending(child) && child.pipelineState !== 'paused' && !isAutoAssemblyNode(child)) {
        child.pipelineState = 'paused'; child.error = error; changed = true;
      }
      pendingIds.push(edge.targetId);
    }
  }
  return changed;
}

export class CanvasPipelineRunner {
  tracked = new Set();
  continuing = new Set();
  operations = new Map();
  listeners = new Map();
  stopped = false;
  constructor({ canvasStore, aigcSvc, events, openIndex, mapInput, registerJob, videoOptions = {},
    configStore = null, journalStore = null, fetchImpl, projectAssetOptions = {},
    inspectImage = inspectGeneratedImage,
    planVideo = planVideoChainPrompts, lastFrame = extractVideoLastFrame, joinVideos = concatVideos,
    bakeStage3D = bakeStage3DAssets, stage3dOutputDir, onContinueAct = null, onQcDirectorRepair = null }) {
    Object.assign(this, { canvasStore, aigcSvc, events, openIndex, mapInput, registerJob, videoOptions,
      configStore, journalStore, fetchImpl, projectAssetOptions, inspectImage, planVideo, lastFrame, joinVideos, bakeStage3D, stage3dOutputDir,
      onContinueAct, onQcDirectorRepair });
    for (const name of ['job.completed', 'job.failed', 'job.cancelled']) {
      const listener = event => { void this.onTerminal(event.job_id).catch(() => {}); };
      this.listeners.set(name, listener);
      events?.on?.(name, listener);
    }
  }
  async start() {
    if (this.timer || this.stopped) return;
    const projects = await this.canvasStore.list();
    for (const { id } of projects) {
      const doc = await this.canvasStore.load(id).catch(() => null);
      if (doc && (hasWork(doc) || canAutoContinue(doc) || needsFinalAssembly(doc))) this.tracked.add(id);
    }
    const tick = () => { for (const id of this.tracked) if (!this.operations.has(id)) void this.advance(id).catch(() => {}); };
    this.timer = setInterval(tick, 12000);
    this.timer.unref?.();
    tick();
  }
  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const [name, listener] of this.listeners) this.events?.off?.(name, listener);
    await Promise.allSettled(this.operations.values());
  }
  async onTerminal(id) {
    if (!id || this.stopped) return;
    const job = await this.aigcSvc.load(id).catch(() => null);
    if (!job) return;
    const canvasId = job.request?.canvas_id || job.request?.request_snapshot?.canvas_id;
    if (canvasId) {
      if (this.tracked.has(canvasId)) await this.advance(canvasId, job);
    } else {
      for (const canvasId of this.tracked) {
        const doc = await this.canvasStore.load(canvasId).catch(() => null);
        if (doc?.nodes.some(node => node.jobId === id)) await this.advance(canvasId, job);
      }
    }
  }
  publish(saved, before, reason = 'pipeline_advance') {
    if (saved === before) return;
    const old = new Map(before.nodes.map(n => [n.id, JSON.stringify(n)]));
    const touched = saved.nodes.filter(n => old.get(n.id) !== JSON.stringify(n)).map(n => n.id);
    const kept = new Set(saved.nodes.map(n => n.id));
    this.events?.publish('canvas.updated', { data: { canvas_id: saved.id, revision: saved.revision, reason,
      touched_node_ids: [...touched, ...before.nodes.filter(n => !kept.has(n.id)).map(n => n.id)] } });
  }
  async patch(id, mutator, reason, afterSave) {
    let previous;
    const saved = await this.canvasStore.patch(id, doc => {
      previous = doc;
      return mutator(structuredClone(doc));
    }, afterSave);
    this.publish(saved, previous, reason);
    return saved;
  }
  asset(id, type) {
    if (!id) return false;
    const index = this.openIndex();
    try {
      const row = index.db.prepare('SELECT type,missing FROM assets WHERE asset_id=?').get(id);
      return !!row && !row.missing && (!type || row.type === type);
    } finally { index.close(); }
  }
  claimJob(claim) {
    const index = this.openIndex();
    try { return index.db.prepare('SELECT job_id FROM jobs WHERE session_id=? ORDER BY created_at DESC LIMIT 1').get(session(claim))?.job_id; }
    finally { index.close(); }
  }
  advance(canvasId, job) {
    if (this.stopped) return Promise.resolve([]);
    this.tracked.add(canvasId);
    return this.schedule(canvasId, () => this.run(canvasId, job));
  }
  schedule(canvasId, operation) {
    const next = (this.operations.get(canvasId) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.operations.set(canvasId, next);
    next.finally(() => { if (this.operations.get(canvasId) === next) this.operations.delete(canvasId); }).catch(() => {});
    return next;
  }
  async syncJobs(id, job) {
    const doc = await this.canvasStore.load(id);
    const linked = new Set(doc.nodes.filter(n => pending(n) || n.pipelineId).flatMap(n => pipelineEdges(doc, n).map(e => e.sourceId)));
    const observed = doc.nodes.filter(n => n.jobId && (n.pipelineState === 'running'
      || (n.pipelineState === 'upscaling' && n.upscaleState === 'running')
      || (linked.has(n.id) && !['completed', 'failed'].includes(n.pipelineState)
        && (pending(n) || ['queued', 'running', 'submitting', 'completed', 'failed', 'cancelled'].includes(n.status)))));
    const jobs = new Map((await Promise.all(observed.map(async n => [n.jobId, n.jobId === job?.job_id ? job : await this.aigcSvc.load(n.jobId).catch(() => null)]))).filter(([, j]) => terminal.has(j?.status)));
    if (job && terminal.has(job.status)) jobs.set(job.job_id, job);
    if (!jobs.size && !doc.nodes.some(legacyUpscale)) return doc;
    return this.patch(id, draft => {
      let changed = false;
      // Move pending or already submitted legacy upscales over to their own cards.
      for (const parent of draft.nodes.filter(legacyUpscale)) {
        const source = parent.rawVideoAssetId || parent.assetId;
        const previous = parent.upscaleState === 'running' && (parent.jobId || parent.pipelineClaim)
          ? { pipelineState: 'upscaling', status: parent.jobId ? parent.status : 'submitting', upscaleState: 'running',
              jobId: parent.jobId, pipelineClaim: parent.pipelineClaim } : {};
        const spawned = this.asset(source, 'video') && spawnVideoUpscale(draft, parent, source, previous);
        Object.assign(parent, { status: 'completed', pipelineState: 'completed', assetId: source,
          jobId: undefined, pipelineClaim: undefined, upscaleState: spawned ? 'completed' : 'skipped', error: undefined });
        changed = true;
      }
      for (const node of draft.nodes) {
        const result = jobs.get(node.jobId);
        if (!result || (!node.pipelineId && !linked.has(node.id) && node.pipelineKind !== 'video_upscale')) continue;
        const mode = modeFor(node);
        const type = ['video', 'audio'].includes(mode) ? mode : 'image';
        const upscaling = type === 'video' && node.pipelineState === 'upscaling' && node.upscaleState === 'running';
        if (type === 'video' && node.upscaleState && !upscaling) continue;
        const output = result.status === 'completed' && result.output_asset_ids?.find(a => !result.retired_output_asset_ids?.includes(a) && this.asset(a, type));
        if (upscaling && !output) {
          failVideoUpscale(node);
          pauseDescendants(draft, [node.id]);
          changed = true;
          continue;
        }
        const status = output ? 'completed' : result.status === 'cancelled' ? 'cancelled' : 'failed';
        const needsQc = !!output && type === 'image' && !!node.autopilotQc
          && !['passed', 'skipped', 'failed_paused'].includes(node.qcState) && hasPendingDownstream(draft, node.id);
        const nextPipelineState = output ? (needsQc ? 'qc_pending' : 'completed') : 'failed';
        if (node.status === status && node.pipelineState === nextPipelineState && (!output || node.assetId === output)) continue;
        Object.assign(node, { status, assetId: output || undefined, pipelineState: nextPipelineState,
          ...(needsQc ? { qcState: 'checking', qcNote: undefined } : {}),
          ...(upscaling ? { upscaleState: output ? 'completed' : undefined } : {}),
          error: output ? undefined : result.status === 'completed' ? '生成任务没有可用产出' : status === 'cancelled' ? '任务已取消' : '生成任务失败，请查看任务详情' });
        changed = true;
        if (!output) pauseDescendants(draft, [node.id]);
        if (output && !needsQc && node.pauseAfter) {
          for (const child of draft.nodes) if (pending(child) && pipelineEdges(draft, child).some(edge => edge.sourceId === node.id)) {
              child.pipelineState = 'paused';
              child.pipelineHold = true;
              child.error = '等待确认上游画面';
          }
        }
      }
      return changed ? draft : undefined;
    });
  }
  inputs(doc, node) {
    const edges = pipelineEdges(doc, node);
    const incoming = edges.filter(edge => !controlEdge(edge) && !audioTrackEdge(edge));
    const control = edges.find(controlEdge);
    const audioTrack = edges.find(audioTrackEdge);
    const byId = new Map(doc.nodes.map(n => [n.id, n]));
    const states = incoming.map(edge => byId.get(edge.sourceId));
    const reserved = new Set(incoming.flatMap(edge => edge.slotIndex === undefined ? [] : [edge.slotIndex]));
    let nextSlot = 0;
    const slots = incoming.map(edge => {
      if (edge.slotIndex !== undefined) return edge.slotIndex;
      while (reserved.has(nextSlot)) nextSlot++;
      return nextSlot++;
    });
    const remembered = refsFor(node);
    const ids = Array.from({ length: Math.max(remembered.length, ...slots.map(slot => slot + 1)) }, (_, index) => remembered[index]);
    const ready = parent => parent && !['failed', 'cancelled', 'submitting', 'queued', 'running', 'persisting'].includes(parent.status)
      && !['paused', 'qc_pending', 'upscaling'].includes(parent.pipelineState) && !pending(parent);
    for (const [index, parent] of states.entries()) {
      const edge = incoming[index];
      const output = ready(parent) ? nodeOutput(parent) : undefined;
      ids[slots[index]] = output && this.asset(output, edge.tailFrame ? 'video' : primaryInputType(node)) ? output : undefined;
    }
    const controlParent = control && byId.get(control.sourceId);
    const controlInput = control ? (ready(controlParent) ? nodeControlOutput(controlParent) : undefined) : node.controlVideoAssetId;
    const controlId = controlInput && this.asset(controlInput, 'video') ? controlInput : undefined;
    const controlReady = node.modelId === CAMERA_VIDEO_MODEL_ID
      ? controlParent?.type !== 'stage3d' || (ready(controlParent) && !!controlParent.stage3dSpec?.camera)
      : !!controlId;
    if (control) states.push(controlParent);
    const audioParent = audioTrack && byId.get(audioTrack.sourceId);
    if (audioTrack) states.push(audioParent);
    const audioOutput = ready(audioParent) ? nodeOutput(audioParent) : undefined;
    const audioId = audioOutput && this.asset(audioOutput, 'audio') ? audioOutput : undefined;
    return { ids, states, incoming, slots, control, controlId, controlReady, audioTrack, audioId };
  }
  bakeStage3DFromRequest(id, nodeId, body) {
    return this.schedule(id, async () => {
      if (!object(body)) throw fail(400, 'INVALID_STAGE3D_SPEC', '3D 烘焙请求必须为 JSON 对象');
      const doc = await this.canvasStore.load(id);
      const node = doc.nodes.find(item => item.id === nodeId);
      if (!node) throw fail(404, 'CANVAS_NODE_NOT_FOUND', '画布节点不存在');
      if (node.type !== 'stage3d') throw fail(400, 'INVALID_STAGE3D_NODE', '请选择 3D 舞台节点');
      const result = await this.bakeStage3DNode(doc, node, body);
      // The bake and the advance share a per-canvas schedule. Queue the next
      // pass here and let the response return as soon as the assets are bound.
      void this.advance(id).catch(() => {});
      return result;
    });
  }
  async bakeStage3DNode(doc, node, body = {}) {
    const previous = JSON.stringify(normalizeStage3DSpec(node.stage3dSpec));
    const spec = normalizeStage3DSpec(Object.hasOwn(body, 'stage3dSpec') ? body.stage3dSpec : node.stage3dSpec);
    const hash = createHash('sha256').update(JSON.stringify(spec)).digest('hex');
    const { preview_asset_id: preview, control_video_asset_id: control } = body;
    for (const id of [preview, control]) if (id !== undefined && (typeof id !== 'string' || !id.trim())) {
      throw fail(400, 'INVALID_STAGE3D_ASSET', '烘焙资产编号无效');
    }
    const verifyPair = async (index, imageId, videoId) => {
      const [image, video] = await Promise.all([index.get(imageId, { withPath: true, touch: false }), index.get(videoId, { withPath: true, touch: false })]).catch(() => []);
      if (image?.type !== 'image' || video?.type !== 'video') {
        throw fail(400, 'INVALID_STAGE3D_ASSET', '请提供可读取的白模预览图和控制视频');
      }
    };
    let previewAssetId = preview, controlVideoAssetId = control;
    if (!preview || !control) {
      const index = this.openIndex();
      try {
        ({ previewAssetId, controlVideoAssetId } = await this.bakeStage3D({ spec, index, outputDir: this.stage3dOutputDir,
          canvasId: doc.id, nodeId: node.id, workspaceId: node.pipelineWorkspaceId }));
      } catch {
        throw fail(500, 'STAGE3D_BAKE_FAILED', '3D 白模预演烘焙失败，请检查 FFmpeg 和资产目录后重试');
      } finally { index.close(); }
    }
    const canvas = await this.patch(doc.id, async draft => {
      const target = draft.nodes.find(item => item.id === node.id);
      if (!target || target.type !== 'stage3d' || target.pipelineId !== node.pipelineId || target.status !== node.status
        || target.pipelineState !== node.pipelineState || target.assetId !== node.assetId || target.controlVideoAssetId !== node.controlVideoAssetId
        || JSON.stringify(normalizeStage3DSpec(target.stage3dSpec)) !== previous) {
        throw fail(409, 'STAGE3D_BAKE_CONFLICT', '烘焙期间舞台已修改，请重试');
      }
      if (preview && control) {
        const index = this.openIndex();
        try { await verifyPair(index, previewAssetId, controlVideoAssetId); }
        finally { index.close(); }
      } else if (!this.asset(previewAssetId, 'image') || !this.asset(controlVideoAssetId, 'video')) {
        throw fail(500, 'STAGE3D_BAKE_FAILED', '烘焙结果未成功注册');
      }
      Object.assign(target, { stage3dSpec: spec, stage3dBakeHash: hash, aspectRatio: spec.aspectRatio, duration: spec.duration,
        assetId: previewAssetId, controlVideoAssetId, status: 'completed', pipelineState: 'completed',
        pipelineHold: undefined, pipelineClaim: undefined, pipelinePrevious: undefined, error: undefined });
      if (target.pauseAfter) for (const child of draft.nodes) {
        if (!pending(child) || !pipelineEdges(draft, child).some(edge => edge.sourceId === target.id)) continue;
        Object.assign(child, { pipelineState: 'paused', pipelineHold: true, error: '等待确认上游画面' });
      }
      return draft;
    }, 'stage3d_baked');
    return { canvas, node: canvas.nodes.find(item => item.id === node.id), preview_asset_id: previewAssetId, control_video_asset_id: controlVideoAssetId };
  }
  async run(id, job) {
    const submitted = [];
    try {
      await this.syncJobs(id, job);
      while (!this.stopped) {
        let action;
        const doc = await this.patch(id, draft => {
          let changed = followAudioForUpscale(draft);
          if (canAddUpscale(draft)) {
            for (const parent of draft.nodes.filter(needsVideoUpscale)) {
              if (this.asset(parent.assetId, 'video')) spawnVideoUpscale(draft, parent, parent.assetId);
              else parent.upscaleState = 'skipped';
              changed = true;
              if (!canAddUpscale(draft)) break;
            }
          }
          if (syncAssemblyPlaceholder(draft)) changed = true;
          const nodeDispatchRank = item =>
            (item.qcState === 'retrying' || item.qcRetries > 0) ? 0
            : item.directorPriority === 'high' ? 1
            : (item.pipelineKind && ['video_audio', 'video_mux', 'video_upscale'].includes(item.pipelineKind)) ? 2
            : item.directorPriority === 'low' ? 4
            : 3;
          const orderedNodes = [...draft.nodes].sort((a, b) => nodeDispatchRank(a) - nodeDispatchRank(b));
          for (const node of orderedNodes) {
            if (stageNeedsBake(node)) {
              action = { node, runStage: true };
              break;
            }
            if (node.pipelineState === 'qc_pending' && node.assetId) {
              action = { node, runQc: true };
              break;
            }
            if (node.pipelineKind === 'video_upscale' && node.upscaleState === 'pending'
              && ['waiting_upstream', 'upscaling'].includes(node.pipelineState)) {
              if (node.pipelineState === 'waiting_upstream') {
                const edge = draft.edges.find(edge => edge.targetId === node.id && videoUpscaleEdge(edge, node));
                const parent = edge && draft.nodes.find(parent => parent.id === edge.sourceId);
                if (!parent || ['failed', 'cancelled'].includes(parent.status) || parent.pipelineState === 'failed') {
                  Object.assign(node, { pipelineState: 'paused', pipelineBlocked: !parent || undefined, error: pausedMessage });
                  pauseDescendants(draft, [node.id]);
                  changed = true;
                  continue;
                }
                if (parent.status !== 'completed' || parent.pipelineState !== 'completed' || parent.pipelineHold) continue;
                if (node.pipelineHold || (parent.pauseAfter && node.pipelineHold !== false)) {
                  Object.assign(node, { pipelineState: 'paused', pipelineHold: true, error: '等待确认上游画面' });
                  changed = true;
                  continue;
                }
                if (!this.asset(parent.assetId, 'video')) continue;
                edge.referenceAssetId = parent.assetId;
                Object.assign(node, { sourceAssetId: parent.assetId, rawVideoAssetId: parent.assetId });
                parent.upscaleState = 'completed';
              }
              action = { node, runUpscale: true };
              Object.assign(node, { status: 'submitting', pipelineState: 'upscaling', upscaleState: 'running', pipelineClaim: randomUUID(), error: undefined });
              changed = true;
              break;
            }
            if (node.pipelineKind === 'batch_hub' && node.pipelineState === 'running') {
              const children = draft.edges.filter(e => e.sourceId === node.id && e.kind === 'batch_child').map(e => draft.nodes.find(n => n.id === e.targetId));
              if (children.length && children.every(child => child && terminal.has(child.status))) {
                node.pipelineState = children.every(child => child.status === 'completed') ? 'completed' : 'failed';
                node.status = node.pipelineState;
                node.error = node.status === 'failed' ? '部分批量生成未完成' : undefined;
                changed = true;
              }
              continue;
            }
            if (node.pipelineClaim && !node.jobId && (node.status === 'submitting' || node.pipelineState === 'upscaling')) {
              action = { node, recover: true };
              break;
            }
            if (node.pipelineKind === 'video_upscale' || !pending(node) || node.pipelineState === 'paused' || !node.pipelineId) continue;
            if (isAutoAssemblyNode(node)) {
              action = this.claimFinalAssembly(draft, node);
              if (!action) continue;
              changed = true;
              break;
            }
            const { ids, states, incoming, slots, control, controlId, controlReady, audioTrack, audioId } = this.inputs(draft, node);
            if (states.some(parent => !parent || ['failed', 'cancelled'].includes(parent.status))) {
              Object.assign(node, { pipelineState: 'paused', error: pausedMessage });
              pauseDescendants(draft, [node.id]); changed = true;
              continue;
            }
            if (control && (control.referenceAssetId !== (controlId ?? null) || node.controlVideoAssetId !== controlId)) {
              control.referenceAssetId = controlId ?? null;
              node.controlVideoAssetId = controlId;
              changed = true;
            }
            if (audioTrack && (audioTrack.referenceAssetId !== (audioId ?? null) || node.audioAssetId !== audioId)) {
              audioTrack.referenceAssetId = audioId ?? null;
              node.audioAssetId = audioId;
              changed = true;
            }
            for (const [i, edge] of incoming.entries()) if (ids[slots[i]] && edge.referenceAssetId !== ids[slots[i]]) {
              edge.referenceAssetId = ids[slots[i]]; changed = true;
            }
            if (node.pipelineKind !== 'video_merge' && !incoming.some(edge => edge.tailFrame) && incoming.length) {
              const inputs = ids.map(assetId => assetId || '');
              if (JSON.stringify(node.batchAssetIds) !== JSON.stringify(inputs)) {
                node.batchAssetIds = inputs; node.sourceAssetId = inputs[0] || undefined; changed = true;
              }
            }
            if (ids.some(assetId => !assetId) || control && !controlReady || audioTrack && !audioId || states.some(parent => parent?.pipelineHold)) continue;
            const kind = modeFor(node);
            if (kind === 'image' && ids.length > 6 ||
                kind === 'video' && node.pipelineKind !== 'video_merge' && ids.length > maxVideoRefsForModel(node.modelId)) {
              Object.assign(node, { status: 'failed', pipelineState: 'failed', error: '参考图槽位超过模型支持的上限' });
              pauseDescendants(draft, [node.id]); changed = true; continue;
            }
            if (kind === 'batch' || (node.count ?? 1) > 1 && node.pipelineKind !== 'video_merge') {
              const sources = kind === 'batch' ? ids.flatMap(assetId => Array.from({ length: node.count ?? 1 }, () => [assetId]))
                : Array.from({ length: (node.count ?? 1) - 1 }, () => ids);
              if (draft.nodes.length + sources.length > 1000 || draft.edges.length + sources.length * Math.max(1, incoming.length) > 4000) {
                Object.assign(node, { status: 'failed', pipelineState: 'failed', error: '画布已达容量上限' });
                pauseDescendants(draft, [node.id]); changed = true; continue;
              }
              const columns = gridColumns(sources.length);
              const positions = placeDirectorNodes(draft, sources.map((_, i) => ({
                x: node.x + 372 + i % columns * 372, y: node.y + Math.floor(i / columns) * 312,
              })), sources.length >= 4 ? 'x' : undefined);
              const children = sources.map((refs, i) => ({ ...node, ...positions[i], ...emptyRuntime, id: randomUUID(), refCode: undefined,
                type: videoFor(node) ? 'video' : 'image', batchEnabled: false, batchId: kind === 'batch' ? node.id : undefined,
                batchAssetIds: refs, sourceAssetId: refs[0], pipelineState: 'waiting_upstream', status: 'waiting_upstream' }));
              for (const child of children) {
                draft.nodes.push(child);
                if (kind !== 'batch' && incoming.length) draft.edges.push(...incoming.map(edge => ({ ...edge, id: randomUUID(), targetId: child.id })));
                else draft.edges.push({ id: randomUUID(), sourceId: node.id, targetId: child.id, kind: kind === 'batch' ? 'batch_child' : 'derive', referenceAssetId: null });
              }
              if (kind === 'batch') Object.assign(node, { pipelineKind: 'batch_hub', pipelineState: 'running', status: 'running' });
              else node.count = 1;
              changed = true;
              if (kind === 'batch') continue;
            }
            const controlled = node.modelId === CAMERA_VIDEO_MODEL_ID || !!controlId;
            if (kind === 'video' && !node.pipelineKind && !isVideoAudio(node) && ((controlled && node.duration > 7)
              || (!controlled && (node.controlVideoAssetId || node.modelId === CONTROL_VIDEO_MODEL_ID)))) {
              Object.assign(node, { status: 'failed', pipelineState: 'failed', error: controlled
                ? '控制视频支持最长 7 秒单段' : '控制视频资产不可用，请重新绑定后重跑' });
              pauseDescendants(draft, [node.id]); changed = true; continue;
            }
            if (kind === 'video' && node.duration > 7 && !node.pipelineKind && !isVideoAudio(node) && node.modelId !== S2V_MODEL_ID) {
              action = { node, ids, expandVideo: true };
              break;
            }
            action = { node, ids, tailFrame: incoming.some(edge => edge.tailFrame) };
            Object.assign(node, { status: 'submitting', pipelineState: 'running', pipelineClaim: randomUUID() });
            changed = true;
            break;
          }
          return changed ? draft : undefined;
        });
        if (!action) break;
        const { node, ids, recover, tailFrame, expandVideo, runQc, runUpscale, runStage, final } = action;
        if (final) {
          await this.finishFinalAssembly(doc, node, ids);
          continue;
        }
        if (runStage) {
          try { await this.bakeStage3DNode(doc, node); }
          catch (error) {
            if (error.code !== 'STAGE3D_BAKE_CONFLICT') {
              await this.patch(id, draft => {
                const target = draft.nodes.find(item => item.id === node.id);
                if (!target || target.type !== 'stage3d' || target.pipelineId !== node.pipelineId || !stageNeedsBake(target)
                  || JSON.stringify(target.stage3dSpec) !== JSON.stringify(node.stage3dSpec)) return;
                Object.assign(target, { status: 'failed', pipelineState: 'failed', error: '3D 白模预演烘焙失败，请检查 FFmpeg 和资产目录后重跑' });
                pauseDescendants(draft, [node.id]);
                return draft;
              });
            }
          }
          continue;
        }
        if (runQc) {
          await this.runVisionQc(doc, node);
          continue;
        }
        if (expandVideo) {
          await this.expandVideo(doc, node).catch(() => this.failNode(id, node.id));
          continue;
        }
        let accepted;
        try {
          if (recover) {
            const recovered = this.claimJob(node.pipelineClaim);
            if (!recovered) {
              if (node.pipelineState === 'upscaling') await this.fallbackUpscale(id, node);
              else await this.failNode(id, node.id, '上次提交中断，请核对任务后重跑');
              continue;
            }
            accepted = { job_id: recovered, status: 'queued' };
            await this.attachJob(id, node, accepted);
            await this.syncJobs(id);
            continue;
          }
          if (runUpscale) {
            const sourceId = node.sourceAssetId || node.rawVideoAssetId;
            if (!this.asset(sourceId, 'video')) throw new Error('MISSING_INPUT');
            const source = { asset_id: sourceId, scale: 2, upscaler: 'nomos2x' };
            let args = source;
            try {
              const mapped = this.mapInput('upscale_video', { source_asset_id: sourceId, scale: 2, upscaler: 'nomos2x',
                source_surface: 'canvas', canvas_id: doc.id, canvas_title: doc.title });
              if (mapped?.asset_id === source.asset_id && mapped.scale === source.scale && mapped.upscaler === source.upscaler) args = mapped;
            } catch { /* Use the core tool arguments if the mapper does not support video upscaling. */ }
            accepted = await this.submitJob(doc, node, 'upscale_video', args, 'upscaleVideo');
            await this.attachJob(id, node, accepted);
            await this.syncJobs(id);
            submitted.push({ node_id: node.id, job_id: accepted.job_id });
            continue;
          }
          if (node.pipelineKind === 'video_merge') {
            await this.mergeVideos(doc, node, ids);
            continue;
          }
          let sourceIds = ids;
          if (tailFrame && ids[0]) {
            const index = this.openIndex();
            try { sourceIds = [(await this.lastFrame(index, ids[0], this.videoOptions)).asset_id, ...ids.slice(1)]; }
            finally { index.close(); }
          }
          const audioVideo = isVideoAudio(node);
          const audioRequired = [S2V_MODEL_ID, MUX_MODEL_ID].includes(node.modelId);
          if (((audioVideo || audioRequired) && sourceIds.length !== 1) ||
            (audioRequired && !this.asset(node.audioAssetId, 'audio')) ||
            sourceIds.some(assetId => !this.asset(assetId, primaryInputType(node)))) throw new Error('MISSING_INPUT');
          let modelId = node.modelId;
          if (!audioVideo && modeFor(node) === 'video' && node.controlVideoAssetId && !node.videoModelExplicit && ![CONTROL_VIDEO_MODEL_ID, CAMERA_VIDEO_MODEL_ID, S2V_MODEL_ID].includes(modelId)) {
            const control = doc.edges.find(edge => edge.targetId === node.id && controlEdge(edge));
            const stage = control && doc.nodes.find(parent => parent.id === control.sourceId && parent.type === 'stage3d');
            const models = await this.aigcSvc.models?.();
            modelId = pickModel(models?.catalog ?? [], undefined, 'video', sourceIds.length,
              { hasControlVideo: true, hasStageControl: !!stage?.stage3dSpec })?.model_id ?? modelId;
          }
          const { tool, input } = pipelineJobInput(doc, { ...node, modelId, batchAssetIds: sourceIds, sourceAssetId: sourceIds[0] });
          const args = this.mapInput(tool, input);
          const method = { generate_image: 'generate', edit_image: 'edit', generate_video: 'video', add_video_audio: 'addVideoAudio',
            generate_speech: 'generateSpeech', mux_video_audio: 'muxVideoAudio' }[tool];
          accepted = await this.submitJob(doc, node, tool, args, method);
          submitted.push({ node_id: node.id, job_id: accepted.job_id });
          await this.attachJob(id, node, accepted, tailFrame ? sourceIds : undefined, tool === 'generate_video' ? args.model_id : undefined);
          await this.syncJobs(id);
        } catch {
          if (accepted?.job_id) throw fail(503, 'PIPELINE_SYNC_PENDING', '任务已排队，画布将在后台补齐状态');
          if (node.pipelineState === 'upscaling') await this.fallbackUpscale(id, node);
          else await this.failNode(id, node.id);
        }
      }
      const latest = await this.canvasStore.load(id);
      if (!hasWork(latest)) {
        this.tracked.delete(id);
        if (!this.stopped && typeof this.onContinueAct === 'function' && !this.continuing.has(id) && canAutoContinue(latest)) {
          void this.continueAct(id, latest.directorContinuation).catch(error => {
            if (!['CANVAS_NOT_FOUND', 'CANVAS_DELETED'].includes(error?.code)) {
              console.warn('[DIRECTOR_CONTINUATION_ERROR]', error?.code || 'UNKNOWN', error?.message || error);
            }
          });
        } else if (!this.stopped && needsFinalAssembly(latest)) {
          await this.runFinalAssembly(id);
        }
      }
      return submitted;
    } catch (error) {
      if (['CANVAS_NOT_FOUND', 'CANVAS_DELETED'].includes(error.code)) { this.tracked.delete(id); return submitted; }
      throw error;
    }
  }
  async mergeVideos(doc, node, assetIds, final = false) {
    const index = this.openIndex();
    let output;
    try {
      output = await this.joinVideos(index, {
        asset_ids: assetIds, canvas_id: doc.id, canvas_title: doc.title, prompt: final ? node.agentNote : node.prompt,
        trim_first_frame: node.mergeTrimFirstFrame !== false,
      }, this.videoOptions);
    } finally { index.close(); }
    let completed = false;
    await this.patch(doc.id, draft => {
      const result = draft.nodes.find(item => item.id === node.id);
      if (!result || result.pipelineClaim !== node.pipelineClaim) return;
      Object.assign(result, { status: 'completed', pipelineState: 'completed', assetId: output.asset_id, pipelineClaim: undefined });
      if (final && draft.directorAssembly?.mergeNodeId === node.id) {
        Object.assign(draft.directorAssembly, { completedMergeNodeId: node.id, updatedAt: new Date().toISOString() });
      }
      completed = true;
      return draft;
    }, final ? 'director_final_merge_completed' : undefined);
    return completed;
  }
  claimFinalAssembly(doc, node) {
    if (isDeferredAutoAssembly(doc, node)) return;
    const shots = collectAssemblyFinalShots(doc, doc.directorAssembly.pipelineIds);
    const incoming = doc.edges.filter(edge => edge.targetId === node.id && edge.kind === 'derive');
    if (incoming.length !== shots.length || !shots.every((shot, slotIndex) => {
      const edge = incoming[slotIndex];
      return edge.slotIndex === slotIndex && edge.sourceId === shot.id && edge.referenceAssetId === shot.assetId
        && !shot.pipelineHold && this.asset(shot.assetId, 'video');
    })) return;
    Object.assign(node, { status: 'submitting', pipelineState: 'running', pipelineClaim: randomUUID() });
    return { node, ids: shots.map(shot => shot.assetId), final: true };
  }
  async runFinalAssembly(id) {
    let action;
    const doc = await this.patch(id, draft => {
      if (!needsFinalAssembly(draft)) return;
      if (!syncAssemblyPlaceholder(draft)) return;
      action = this.claimFinalAssembly(draft, findAssemblyMergeNode(draft));
      return draft;
    }, 'director_final_merge_started');
    if (action) await this.finishFinalAssembly(doc, action.node, action.ids);
    else if (hasWork(doc)) this.tracked.add(id);
  }
  async finishFinalAssembly(doc, mergeNode, assetIds) {
    const { id } = doc;
    try {
      if (await this.mergeVideos(doc, mergeNode, assetIds, true)) {
        await this.journalStore?.append(id, { summary: mergeNode.agentNote + '已完成', touched_refs: [mergeNode.refCode] }).catch(() => {});
      }
    } catch (error) {
      const detail = error?.cmd ? 'FFmpeg 执行失败，请检查各镜头的媒体文件后重跑'
        : String(error?.message || 'FFmpeg 执行失败').slice(0, 200);
      await this.patch(id, draft => {
        const target = draft.nodes.find(node => node.id === mergeNode.id);
        if (!target || target.pipelineClaim !== mergeNode.pipelineClaim) return;
        Object.assign(target, { status: 'failed', pipelineState: 'failed', pipelineClaim: undefined, error: '最终整片拼接失败：' + detail });
        pauseDescendants(draft, [target.id]);
        return draft;
      }, 'director_final_merge_failed');
    }
  }
  async continueAct(id, cont) {
    this.continuing.add(id);
    const [beat, ...rest] = cont.beats;
    const act = (Number(cont.act) || 1) + 1;
    const maxActs = Math.min(8, Math.max(2, Number(cont.maxActs) || 8));
    const matches = draft => isDeepStrictEqual(draft.directorContinuation, cont);
    // Keep the head on disk until the router saves the new nodes in the same write.
    const consume = (draft, pipelineId = cont.pipelineId) => {
      if (!matches(draft)) return;
      if (rest.length) {
        draft.directorContinuation = { ...cont, beats: rest, act, pipelineId, retries: 0, paused: false, updatedAt: new Date().toISOString() };
        delete draft.directorContinuation.lastError;
      } else {
        delete draft.directorContinuation;
      }
      return draft;
    };
    const nextBeat = {
      beat, act, remaining: rest.length,
      meta: {
        workspaceId: cont.workspaceId ?? null,
        styleSkillId: cont.styleSkillId ?? null,
        autopilot: !!cont.autopilot,
        pipelineId: cont.pipelineId ?? null,
        maxActs,
      },
    };
    try {
      await this.onContinueAct(id, nextBeat, consume);
      if (!this.stopped) await this.patch(id, consume, 'director_continuation_pop');
    } catch (error) {
      const lastError = String(error?.message || '续拍失败').slice(0, 200);
      console.warn('[DIRECTOR_CONTINUATION_ERROR]', error?.code || 'UNKNOWN', lastError);
      await this.patch(id, draft => {
        if (this.stopped || !matches(draft)) return;
        const retries = (Number(cont.retries) || 0) + 1;
        draft.directorContinuation = { ...cont, retries, paused: retries >= 2, lastError, updatedAt: new Date().toISOString() };
        return draft;
      }, 'director_continuation_error');
    } finally {
      const current = await this.canvasStore.load(id).catch(() => null);
      if (!this.stopped && current && (hasWork(current) || canAutoContinue(current) || needsFinalAssembly(current))) this.tracked.add(id);
      this.continuing.delete(id);
    }
  }
  async submitJob(doc, node, tool, args, method) {
    args = { ...args, priority: jobPriority(doc, node, tool) };
    const context = { session_id: session(node.pipelineClaim), workspace_id: node.pipelineWorkspaceId ?? null, source_scope: 'work', allow_queue: true };
    try {
      const accepted = typeof this.aigcSvc[method] === 'function'
        ? await this.aigcSvc[method](args, context)
        : await this.aigcSvc.call(tool, args, context);
      if (!accepted?.job_id) throw new Error('NO_JOB_ID');
      return accepted;
    } catch (error) {
      const recovered = this.claimJob(node.pipelineClaim);
      if (!recovered) throw error;
      return { job_id: recovered, status: 'queued' };
    }
  }
  async fallbackUpscale(id, node) {
    return this.patch(id, draft => {
      const target = draft.nodes.find(n => n.id === node.id);
      if (!target || target.pipelineState !== 'upscaling' || target.pipelineClaim !== node.pipelineClaim) return;
      failVideoUpscale(target);
      pauseDescendants(draft, [target.id]);
      return draft;
    });
  }
  applyQcDirectorRepair(draft, target, diagnosis, catalog) {
    const changes = [];
    const prompt = typeof diagnosis.prompt === 'string' ? diagnosis.prompt.trim() : '';
    const requestedRefs = diagnosis.ref_node_refs;
    const oldEdges = pipelineEdges(draft, target).filter(edge => !controlEdge(edge) && !audioTrackEdge(edge))
      .sort((a, b) => (a.slotIndex ?? Infinity) - (b.slotIndex ?? Infinity));
    const oldCount = Math.max(oldEdges.length, refsFor(target).length);
    let nextRefs;
    if (requestedRefs !== undefined) {
      if (!Array.isArray(requestedRefs) || requestedRefs.length > 6 || !requestedRefs.every(ref => typeof ref === 'string')
          || draft.edges.length - oldEdges.length + requestedRefs.length > 4000) return { changes };
      const excluded = new Set([target.id]);
      for (const id of excluded) for (const edge of draft.edges) {
        if (edge.sourceId === id) excluded.add(edge.targetId);
      }
      nextRefs = [];
      for (const ref of requestedRefs) {
        const refCode = normalizeRefCode(ref);
        const parent = refCode && draft.nodes.find(item => item.refCode === refCode);
        if (!parent || excluded.has(parent.id) || parent.agentRole === 'rejected' || parent.pipelineHold
            || !['image', 'stage3d'].includes(parent.type) || (parent.status && parent.status !== 'completed')
            || (parent.pipelineState && parent.pipelineState !== 'completed')) return { changes };
        const assetId = nodeOutput(parent);
        if (!this.asset(assetId, 'image')) return { changes };
        nextRefs.push({ parent, assetId });
      }
      if ([...(prompt || target.prompt || '').matchAll(/@图(\d+)/g)].some(([, slot]) => Number(slot) < 1 || Number(slot) > nextRefs.length)) {
        return { changes };
      }
    }

    const nextCount = nextRefs?.length ?? oldCount;
    const routeChanged = (oldCount === 1) !== (nextCount === 1);
    const requestedModel = diagnosis.model_id ?? target.modelId;
    let modelChange;
    if (requestedModel !== target.modelId || routeChanged || nextCount !== oldCount) {
      const preferred = pickModel(catalog, requestedModel, 'image', nextCount);
      const current = pickModel(catalog, target.modelId, 'image', nextCount);
      const model = preferred?.model_id === requestedModel ? preferred : current;
      if (!model && (routeChanged || (oldCount < 2 && nextCount > 1 && catalog.length))) return { changes };
      if (model && model.model_id !== target.modelId
          && (model.model_id === requestedModel || routeChanged || nextCount !== oldCount)) {
        modelChange = '调模型：' + target.modelId + ' → ' + model.model_id;
        target.modelId = model.model_id;
      }
    }
    if (nextRefs && (oldEdges.length !== nextRefs.length || nextRefs.some(({ parent, assetId }, slot) =>
      oldEdges[slot].sourceId !== parent.id || oldEdges[slot].referenceAssetId !== assetId || oldEdges[slot].slotIndex !== slot)
      || !isDeepStrictEqual(refsFor(target), nextRefs.map(ref => ref.assetId)))) {
      const replaced = new Set(oldEdges.map(edge => edge.id));
      draft.edges = draft.edges.filter(edge => !replaced.has(edge.id));
      draft.edges.push(...nextRefs.map(({ parent, assetId }, slotIndex) => ({
        id: randomUUID(), sourceId: parent.id, targetId: target.id, kind: 'reference', slotIndex, referenceAssetId: assetId,
      })));
      target.batchAssetIds = nextRefs.map(ref => ref.assetId);
      target.sourceAssetId = target.batchAssetIds[0];
      changes.push('调参考图：' + (nextRefs.map(ref => ref.parent.refCode).join('、') || '清空'));
    }
    if (prompt) changes.unshift('调提示词：重写成图提示词');
    if (modelChange) changes.push(modelChange);
    return { prompt, changes };
  }

  async runVisionQc(doc, node) {
    const config = await this.configStore?.read?.().catch(() => null);
    let asset = null;
    const referenceAssets = [];
    if (config && node.assetId) {
      const index = this.openIndex();
      try {
        asset = await index.get(node.assetId, { touch: false, withPath: true }).catch(() => null);
        const byId = new Map(doc.nodes.map(n => [n.id, n]));
        const edges = pipelineEdges(doc, node).filter(edge => !controlEdge(edge) && !audioTrackEdge(edge))
          .sort((a, b) => (a.slotIndex ?? Infinity) - (b.slotIndex ?? Infinity));
        for (const edge of edges) {
          const parent = byId.get(edge.sourceId);
          const refId = parent ? nodeOutput(parent) : edge.referenceAssetId;
          if (!refId || refId === node.assetId) continue;
          const refData = await index.get(refId, { touch: false, withPath: true }).catch(() => null);
          if (refData && refData.type === 'image' && !refData.missing) {
            referenceAssets.push({ asset: refData, label: parent?.refCode || '上游参考' });
            if (referenceAssets.length === 2) break;
          }
        }
      } finally { index.close(); }
    }
    const verdict = asset && config
      ? await this.inspectImage({ asset, node, referenceAssets, config, options: this.videoOptions, fetchImpl: this.fetchImpl }).catch(() => ({ skipped: true, reason: 'qc_error' }))
      : { skipped: true, reason: 'missing_asset_or_config' };
    const retries = Number(node.qcRetries || 0);
    const askDirector = !verdict.skipped && !verdict.pass && retries === QC_AUTO_RETRIES_BEFORE_DIRECTOR;
    let diagnosis = null;
    if (askDirector && this.onQcDirectorRepair) {
      try {
        diagnosis = await this.onQcDirectorRepair(doc.id, { doc, node, asset, referenceAssets, defect: verdict.defect, fixHint: verdict.fixHint });
      } catch { /* Fall back to the automatic repair prompt. */ }
    }
    const targetFor = draft => draft.nodes.find(n => n.id === node.id && n.pipelineState === 'qc_pending'
      && n.assetId === node.assetId && n.jobId === node.jobId && Number(n.qcRetries || 0) === retries);
    const approved = diagnosis?.action === 'approve';
    if (verdict.skipped || verdict.pass || approved) {
      let applied = false;
      await this.patch(doc.id, draft => {
        const target = targetFor(draft);
        if (!target) return;
        Object.assign(target, { pipelineState: 'completed', qcState: 'passed', qcNote: undefined, qcBasePrompt: undefined,
          ...(approved ? { qcDirectorIntervened: true } : {}) });
        if (target.pauseAfter) {
          for (const child of draft.nodes) if (pending(child) && pipelineEdges(draft, child).some(edge => edge.sourceId === target.id)) {
            child.pipelineState = 'paused';
            child.pipelineHold = true;
            child.error = '等待确认上游画面';
          }
        }
        applied = true;
        return draft;
      }, approved ? 'vision_qc_director_approve' : 'vision_qc_pass');
      if (approved && applied) await this.journalStore?.append?.(doc.id, {
        summary: `导演介入审片放行 ${node.refCode}：${diagnosis.reason || '画面已达标'}`,
        touched_refs: [node.refCode].filter(Boolean),
      }, { secret: config?.api_key }).catch(() => {});
      return;
    }
    if (retries < MAX_QC_RETRIES) {
      let catalog = [];
      if (diagnosis?.action === 'repair' && (diagnosis.ref_node_refs !== undefined || diagnosis.model_id !== undefined)) {
        try { catalog = (await this.aigcSvc.models?.())?.catalog ?? []; }
        catch { /* A missing catalog must not block a prompt-only retry. */ }
      }
      let rejected, changes;
      let retirement = null;
      await this.patch(doc.id, draft => {
        const target = targetFor(draft);
        if (!target) return;
        rejected = { ...target };
        const repair = diagnosis?.action === 'repair' ? this.applyQcDirectorRepair(draft, target, diagnosis, catalog) : null;
        const { base, prompt } = repair?.prompt ? { base: repair.prompt, prompt: repair.prompt } : buildQcRetryPrompt(target, verdict.fixHint);
        changes = repair?.changes ?? [];
        if (!repair?.prompt && verdict.fixHint) changes.push('质检追加提示：' + verdict.fixHint);
        const qcNote = askDirector && changes.some(change => change.startsWith('调')) && diagnosis?.reason
          ? '导演调整：' + diagnosis.reason : verdict.defect || (askDirector ? '导演介入重抽' : '画面质检未通过，自动重抽');
        Object.assign(target, {
          status: 'waiting_upstream', pipelineState: 'waiting_upstream',
          assetId: undefined, jobId: undefined, pipelineClaim: undefined, error: undefined,
          qcRetries: retries + 1, qcState: 'retrying', qcNote: qcNote.slice(0, 60), qcBasePrompt: base, prompt,
          ...(askDirector ? { qcDirectorIntervened: true } : {}),
        });
        return draft;
      }, 'vision_qc_retry', async () => {
        if (!rejected?.assetId) return;
        const index = this.openIndex();
        try {
          retirement = retireProjectAssets(index, await this.canvasStore.documents(), {
            ...this.projectAssetOptions, canvasId: doc.id, removedNodes: [rejected],
          });
        } catch { /* Never block retry if cleanup is skipped or protected. */ }
        finally { index.close(); }
      });
      for (const asset_id of retirement?.deleted_asset_ids ?? []) {
        this.events?.publish('asset.deleted', { asset_id, data: { asset_id, pruned_canvas_ids: [doc.id], reason: 'qc_retry' } });
      }
      if (!rejected) return;
      const adjusted = changes.filter(change => change.startsWith('调')).map(change => change.split('：', 1)[0]);
      const summary = askDirector
        ? `第 2 次质检未通过，${adjusted.length ? `导演介入调整 ${node.refCode}（${adjusted.join(' / ')}）后发起重抽` : `导演诊治降级，${node.refCode} 按质检建议重抽`}`
        : retries > QC_AUTO_RETRIES_BEFORE_DIRECTOR
          ? `导演介入后自动补抽 ${node.refCode}（第 ${retries + 1 - QC_AUTO_RETRIES_BEFORE_DIRECTOR} 次）`
          : `视觉质检自动重抽 ${node.refCode}（第 ${retries + 1} 次）`;
      await this.journalStore?.append?.(doc.id, {
        summary: summary + '：' + (verdict.defect || '画面结构或一致性异常'),
        touched_refs: [node.refCode].filter(Boolean),
        changes,
      }, { secret: config?.api_key }).catch(() => {});
      return;
    }
    let rejectedCard, applied = false;
    const defect = verdict.defect || '未过检';
    const reject = allowExtraction => this.patch(doc.id, draft => {
      const target = targetFor(draft);
      if (!target) return;
      if (allowExtraction && draft.nodes.length < 1000 && target.assetId) {
        const { refCode, counters } = allocateRefCode(draft.refCounters, 'I');
        const [position] = placeDirectorNodes(draft, [{ x: target.x, y: target.y + 312 }]);
        const { aspectRatio, quality, resolution, duration, fast, loras, loraDisabled } = target;
        rejectedCard = {
          ...position, id: randomUUID(), refCode, type: 'image',
          prompt: String(target.prompt ?? ''), modelId: String(target.modelId || 'qwen21_stock_t2i'), batchAssetIds: [],
          agentRole: 'rejected', agentNote: Array.from(`质检废片(${target.refCode})：${defect}`).slice(0, 40).join(''),
          noteSource: 'agent', noteUpdatedAt: new Date().toISOString(), assetId: target.assetId,
          status: 'completed', pipelineState: 'completed', qcState: 'failed_paused', autopilotQc: false,
          count: 1, batchEnabled: false, batchMode: 'edit', aspectRatio, quality, resolution, duration, fast, loras, loraDisabled,
        };
        draft.refCounters = counters;
        draft.nodes.push(rejectedCard);
      }
      const outcome = rejectedCard ? '废片已抽离为 ' + rejectedCard.refCode : '画布容量已满，废片保留在原卡';
      Object.assign(target, {
        ...(rejectedCard ? { assetId: undefined } : {}),
        // Detach the completed job so syncJobs cannot restore the rejected output.
        jobId: undefined, pipelineClaim: undefined, status: 'failed', pipelineState: 'paused', qcState: 'failed_paused',
        qcNote: `导演介入后再试 ${QC_DIRECTOR_RETRIES} 次仍未过检，${outcome}`,
        error: rejectedCard ? `质检未通过，废片已另存为 ${rejectedCard.refCode}，请调整后重跑` : `质检未通过，${outcome}，请调整后重跑`,
      });
      pauseDescendants(draft, [target.id], '上游画面质检未通过，已暂停下游');
      applied = true;
      return draft;
    }, 'vision_qc_reject_extract');
    try { await reject(true); }
    catch (error) {
      if (error?.code !== 'CANVAS_TOO_LARGE' || !rejectedCard) throw error;
      rejectedCard = undefined;
      applied = false;
      await reject(false);
    }
    if (!applied) return;
    const outcome = rejectedCard ? `已将废片抽离保存为 ${rejectedCard.refCode} 并暂停下游` : '画布容量已满，废片保留在原卡，并暂停下游';
    await this.journalStore?.append?.(doc.id, {
      summary: `${node.refCode} 经导演介入后再试 ${QC_DIRECTOR_RETRIES} 次仍未通过质检（${defect}），${outcome}`,
      touched_refs: [node.refCode, rejectedCard?.refCode].filter(Boolean),
      next_hint: `待用户核对或调整 ${node.refCode} 后继续下游`,
    }, { secret: config?.api_key }).catch(() => {});
  }
  async attachJob(id, node, result, refs, modelId) {
    if (node.pipelineWorkspaceId) this.registerJob?.(node.pipelineWorkspaceId, result.job_id);
    return this.patch(id, draft => {
      const target = draft.nodes.find(n => n.id === node.id);
      if (!target || target.pipelineClaim !== node.pipelineClaim) return;
      Object.assign(target, { status: result.status === 'running' ? 'running' : 'queued', jobId: result.job_id, pipelineClaim: undefined,
        ...(refs ? { batchAssetIds: refs, sourceAssetId: refs[0] } : {}),
        ...(modelId ? { modelId } : {}) });
      return draft;
    });
  }
  async failNode(id, nodeId, error = '生成提交失败，请核对模型与参考素材后重跑') {
    return this.patch(id, draft => {
      const target = draft.nodes.find(n => n.id === nodeId);
      if (!target) return;
      Object.assign(target, { status: 'failed', pipelineState: 'failed', pipelineClaim: undefined, error });
      pauseDescendants(draft, [nodeId]);
      return draft;
    });
  }
  async expandVideo(doc, node) {
    const segments = Math.ceil(node.duration / 5);
    const input = { prompt: node.prompt, segments, segment_duration_sec: 5 };
    const plan = await this.planVideo(input, this.videoOptions).catch(() => null);
    const prompts = plan?.prompts?.length === segments ? plan.prompts : fallbackVideoChainPrompts(node.prompt, segments);
    return this.patch(doc.id, draft => {
      const master = draft.nodes.find(n => n.id === node.id);
      if (!master || master.pipelineState !== 'waiting_upstream' || master.pipelineKind) return;
      const incoming = pipelineEdges(draft, master);
      if (draft.nodes.length + segments > 1000 || draft.edges.length + segments * 2 > 4000) throw new Error('CANVAS_CAPACITY');
      const columns = gridColumns(segments);
      const positions = placeDirectorNodes(draft, prompts.map((_, i) => ({
        x: master.x + 372 + i % columns * 372, y: master.y + Math.floor(i / columns) * 312,
      })), segments >= 4 ? 'x' : undefined);
      const parts = prompts.map((prompt, index) => ({ ...master, ...positions[index], ...emptyRuntime, id: randomUUID(), refCode: undefined,
        prompt, agentNote: '长视频第 ' + (index + 1) + ' 段，延续前段的画面与人物动作', duration: 5,
        pipelineKind: 'video_segment', autopilotUpscale: false, batchAssetIds: index ? [] : refsFor(master), sourceAssetId: index ? undefined : refsFor(master)[0] }));
      draft.nodes.push(...parts);
      for (const edge of incoming) edge.targetId = parts[0].id;
      for (const [i, part] of parts.entries()) {
        if (i) draft.edges.push({ id: randomUUID(), sourceId: parts[i - 1].id, targetId: part.id, kind: 'derive', slotIndex: 0, tailFrame: true });
        draft.edges.push({ id: randomUUID(), sourceId: part.id, targetId: master.id, kind: 'derive', slotIndex: i });
      }
      master.pipelineKind = 'video_merge';
      master.batchAssetIds = []; master.sourceAssetId = undefined;
      master.count = 1;
      return draft;
    });
  }
  async resume(id, { node_ids = [], ref_codes = [] } = {}) {
    if (![node_ids, ref_codes].every(values => Array.isArray(values) && values.length <= 100 && values.every(value => typeof value === 'string'))) {
      throw fail(400, 'INVALID_PIPELINE_NODES', '流水线节点参数无效');
    }
    const refs = new Set(ref_codes.map(normalizeRefCode)), ids = new Set(node_ids);
    await this.patch(id, doc => {
      const selected = doc.nodes.filter(node => !refs.size && !ids.size ? node.pipelineState === 'paused' : ids.has(node.id) || refs.has(node.refCode));
      const targets = new Set(selected.filter(n => n.pipelineState === 'paused').map(n => n.id));
      const visited = new Set(selected.map(n => n.id));
      const queue = [...visited];
      const byId = new Map(doc.nodes.map(n => [n.id, n]));
      while (queue.length) {
        const source = queue.shift();
        for (const edge of doc.edges) {
          const child = byId.get(edge.targetId);
          if (edge.sourceId !== source || visited.has(edge.targetId)
            || !(edge.slotIndex !== undefined || controlEdge(edge) || videoUpscaleEdge(edge, child) || videoAudioEdge(edge, child))) continue;
          visited.add(edge.targetId);
          queue.push(edge.targetId);
          if (child?.pipelineState === 'paused') targets.add(child.id);
        }
      }
      let changed = false;
      for (const node of selected) if (node.status === 'completed' && node.pauseAfter) {
        for (const edge of doc.edges) if (edge.sourceId === node.id && targets.has(edge.targetId)) byId.get(edge.targetId).pipelineHold = false;
      }
      for (const node of doc.nodes) if (targets.has(node.id) && !node.pipelineBlocked) {
        if (this.inputs(doc, node).states.some(parent => !parent || ['failed', 'cancelled'].includes(parent.status))) continue;
        if (node.qcState === 'failed_paused') Object.assign(node, {
          status: 'waiting_upstream', qcState: undefined, qcRetries: 0, qcDirectorIntervened: undefined, qcNote: undefined, qcBasePrompt: undefined,
        });
        Object.assign(node, { pipelineState: 'waiting_upstream', pipelineHold: false, error: undefined }); changed = true;
      }
      return changed ? doc : undefined;
    });
    const jobs = await this.advance(id);
    return { canvas: await this.canvasStore.load(id), jobs };
  }
  async cancel(id, nodeIds) {
    return this.schedule(id, () => this.cancelSelected(id, nodeIds));
  }
  async cancelSelected(id, nodeIds) {
    const doc = await this.syncJobs(id);
    const selectedIds = new Set(nodeIds);
    for (const node of doc.nodes) if (selectedIds.has(node.id)) {
      if (node.pipelineKind === 'batch_hub' || modeFor(node) === 'batch') {
        for (const edge of doc.edges) if (edge.sourceId === node.id && edge.kind === 'batch_child') selectedIds.add(edge.targetId);
      }
      if (node.pipelineKind === 'video_merge' && node.modelId !== VIDEO_CONCAT_MODEL_ID && node.mergeTrimFirstFrame !== false) {
        for (const edge of pipelineEdges(doc, node)) selectedIds.add(edge.sourceId);
      }
    }
    const selected = doc.nodes.filter(n => selectedIds.has(n.id));
    const stopped = [], warnings = [];
    for (const node of selected) {
      if (!node.jobId && (pending(node) && node.status !== 'submitting' || node.upscaleState === 'pending')) {
        stopped.push(node.id);
        continue;
      }
      if (!node.jobId || terminal.has(node.status)) continue;
      try {
        const result = await this.aigcSvc.cancel(node.jobId);
        if (result?.status === 'cancelled') stopped.push(node.id);
        else warnings.push(node.refCode + ' 当前无法取消');
      } catch { warnings.push(node.refCode + ' 取消失败'); }
    }
    if (stopped.length || selected.some(node => node.status === 'cancelled')) await this.patch(id, draft => {
      const cancelled = new Set();
      let changed = false;
      for (const node of draft.nodes) if (stopped.includes(node.id) && (pending(node) || node.upscaleState === 'pending'
        || node.jobId && node.jobId === selected.find(n => n.id === node.id)?.jobId && !terminal.has(node.status))) {
        if (node.pipelineKind === 'video_upscale') failVideoUpscale(node);
        else Object.assign(node, { status: 'cancelled', pipelineState: 'failed', error: '任务已取消' });
        pauseDescendants(draft, [node.id]);
        cancelled.add(node.id);
        changed = true;
      }
      const merge = findAssemblyMergeNode(draft);
      const assembly = draft.directorAssembly;
      const scoped = new Set(assembly?.pipelineIds);
      const cancelsAssembly = assembly && draft.nodes.some(node => (node.id === merge?.id || scoped.has(node.pipelineId))
        && (cancelled.has(node.id) || selectedIds.has(node.id) && node.status === 'cancelled'));
      if (cancelsAssembly) {
        if (isAutoAssemblyNode(merge) && pending(merge)) {
          Object.assign(merge, { status: 'cancelled', pipelineState: 'failed', error: '整片拼接已取消' });
          stopped.push(merge.id);
          pauseDescendants(draft, [merge.id]);
        }
        delete draft.directorAssembly;
        delete draft.directorContinuation;
        changed = true;
      } else if (!assembly && stopped.length && draft.directorContinuation) {
        delete draft.directorContinuation;
        changed = true;
      }
      return changed ? draft : undefined;
    }, 'director_cancel');
    return { stopped, warnings };
  }
}
