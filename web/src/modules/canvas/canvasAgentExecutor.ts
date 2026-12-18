
import type { AgentGatewayAdapter } from '../../adapters/gateway/AgentGatewayAdapter';
import { ensureCanvasRefCodes, type CanvasDocument, type CanvasNode, type Stage3DSpec } from './canvasModel';
import { layoutTimelineClips, pruneTimelineAsset } from './timelineModel';

export type DirectorEffort = 'none' | 'low' | 'high' | 'max';
export type DirectorModelId = 'deepseek-flash' | 'local-qwen';
export type DirectorSettings = { model: DirectorModelId; reasoning_effort: DirectorEffort; auto_execute: boolean; autopilot_mode?: boolean; active_style_skill: string | null };
export type DirectorStyleSkill = { id: string; name: string; summary: string };
export type DirectorConfig = DirectorSettings & {
  provider: string; base_url: string; vision_auto_caption: boolean; has_api_key: boolean; api_key_masked: string;
  models: { id: DirectorModelId; label: string; vision: boolean; efforts: DirectorEffort[] }[];
  style_skills?: DirectorStyleSkill[];
};
export type DirectorConfigPatch = Partial<DirectorSettings & Pick<DirectorConfig, 'base_url' | 'vision_auto_caption'> & { api_key: string }>;
export type DirectorEntity = { id: string; kind: 'character' | 'scene' | 'prop' | 'other'; name: string; anchors: string; ref_nodes: string[]; locked: boolean;
  voice_instruct?: string; voice_anchor_ref?: string };
export type DirectorMemory = {
  version: 1; canvas_id: string; updated_at: string; premise: string;
  style_bible: { visual_style: string; default_aspect_ratio: string; default_image_model: string; default_directive_id: string | null;
    default_loras: { id: string; strength: number }[]; forbidden: string[] };
  entities: DirectorEntity[]; milestones: { node_ref: string; label: string }[]; director_notes: string[];
};
export type DirectorResult = {
  reply: string; plan_id?: string; plan: { index: number; label: string }[]; requiresConfirmation: boolean; breakerReason?: string;
  warnings?: string[]; canvas?: CanvasDocument; touched_node_ids?: string[]; active_node_ids?: string[];
  created_node_ids?: string[]; organized?: boolean;
  stats?: { created: number; updated: number; rerun: number; deleted: number; cancelled: number; memoryUpdated: boolean; gpuJobCount: number; pipelineCount: number; links: number } | null;
};
export type DirectorSkill = { id: string; title: string; summary: string; content: string };

export class CanvasAgentExecutor {
  constructor(private readonly gateway: AgentGatewayAdapter, readonly id: string) {}
  private get root() { return '/api/canvases/' + encodeURIComponent(this.id); }
  private write<T>(path: string, method: 'POST' | 'PUT', body: unknown, timeout = 120000) {
    return this.gateway.fetchJson<T>(path, { method, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
  }
  async config() { return (await this.gateway.fetchJson<{ config: DirectorConfig }>('/api/canvas-agent/config')).config; }
  async saveConfig(patch: DirectorConfigPatch) { return (await this.write<{ config: DirectorConfig }>('/api/canvas-agent/config', 'PUT', patch)).config; }
  async test(settings: Pick<DirectorSettings, 'model' | 'reasoning_effort'>) { return (await this.write<{ message: string }>('/api/canvas-agent/test', 'POST', settings, 20000)).message; }
  async skills() { return (await this.gateway.fetchJson<{ skills: DirectorSkill[] }>('/api/canvas-agent/skills')).skills; }
  async memory() { return (await this.gateway.fetchJson<{ memory: DirectorMemory }>(this.root + '/memory')).memory; }
  async saveMemory(memory: DirectorMemory) { return (await this.write<{ memory: DirectorMemory }>(this.root + '/memory', 'PUT', { memory })).memory; }
  caption(nodeId: string, assetId: string) { return this.write(this.root + '/agent/caption', 'POST', { node_ids: [nodeId], asset_ids: [assetId] }, 35000); }
  remove(nodeId: string) { return this.write<DirectorResult>(this.root + '/agent/remove', 'POST', { node_id: nodeId }); }
  rerun(nodeId: string, workspace_id?: string) { return this.write<DirectorResult>(this.root + '/agent/rerun', 'POST', { node_id: nodeId, workspace_id }); }
  resume(nodeId: string) { return this.write<{ canvas: CanvasDocument }>(this.root + '/pipeline/resume', 'POST', { node_ids: [nodeId] }); }
  async importBlockingDraft(draft: unknown) {
    return (await this.write<{ stage3dSpec: Stage3DSpec }>('/api/stage3d/import-blocking-draft', 'POST', draft, 30000)).stage3dSpec;
  }
  bakeStage3D(nodeId: string, stage3dSpec: Stage3DSpec) {
    return this.write<{ canvas: CanvasDocument; node: CanvasNode; preview_asset_id: string; control_video_asset_id: string }>(
      this.root + '/nodes/' + encodeURIComponent(nodeId) + '/stage3d-bake', 'POST', { stage3dSpec: { ...stage3dSpec, controlMode: stage3dSpec.controlMode ?? 'pose' } });
  }
  cancel(ids: string[]) { return this.write<{ canvas: CanvasDocument; warnings: string[] }>(this.root + '/agent/cancel', 'POST', { node_ids: ids }); }
  execute(planId: string, indices: number[]) {
    return this.write<DirectorResult>(this.root + '/agent/execute', 'POST', { plan_id: planId, action_indices: indices });
  }
  async dispatch(task: string, canvas: CanvasDocument, selected_refs: string[], settings: DirectorSettings, workspace_id: string | undefined, status: (text: string) => void, signal: AbortSignal) {
    const response = await fetch(this.gateway.baseUrl + this.root + '/agent/dispatch', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ task, selected_refs, canvas_snapshot: { revision: canvas.revision ?? 0 }, workspace_id, ...settings }), signal,
    });
    if (!response.ok || !response.body || !response.headers.get('Content-Type')?.includes('text/event-stream')) {
      const payload = await response.json().catch(() => null) as { message?: string } | null;
      throw new Error(payload?.message || '无法连接画布导演');
    }
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() ?? '';
        for (const event of events) {
          const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
          if (!data) continue;
          const frame = JSON.parse(data) as ({ type: 'status'; text: string } | { type: 'error'; message: string } | (DirectorResult & { type: 'result' }));
          if (frame.type === 'status') status(frame.text);
          else if (frame.type === 'error') throw new Error(frame.message);
          else if (frame.type === 'result') return frame;
        }
      }
      throw new Error('导演连接已结束，请重试');
    } finally { void reader.cancel().catch(() => {}); }
  }
}

const equal = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const backendFields = new Set(['status', 'jobId', 'assetId', 'sourceAssetId', 'batchAssetIds', 'pipelineId', 'pipelineState', 'pipelineClaim', 'pipelineKind', 'pipelineWorkspaceId',
  'pipelineHold', 'pipelineBlocked', 'pipelinePrevious', 'autopilotQc', 'qcState', 'qcRetries', 'qcDirectorIntervened', 'qcNote',
  'autopilotUpscale', 'upscaleState', 'rawVideoAssetId', 'stage3dBakeHash', 'error', 'referenceAssetId', 'slotIndex', 'refCode',
  'audioAssetId', 'speakerName', 'voiceInstruct', 'language']);
function mergeFields<T extends object>(base: T, local: T, remote: T): T {
  const merged = { ...remote };
  for (const key of Object.keys({ ...base, ...local }) as (keyof T)[]) {
    const stage3dControl = key === 'controlVideoAssetId' && 'type' in base && base.type === 'stage3d';
    if (!equal(local[key], base[key]) && (!(stage3dControl || backendFields.has(String(key))) || equal(remote[key], base[key]))) {
      if (Object.hasOwn(local, key)) merged[key] = local[key];
      else delete merged[key];
    }
  }
  if ('type' in merged && merged.type === 'stage3d' && 'stage3dSpec' in merged && 'stage3dSpec' in remote
    && !equal(merged.stage3dSpec, remote.stage3dSpec)) {
    delete (merged as T & Pick<CanvasNode, 'stage3dBakeHash'>).stage3dBakeHash;
  }
  return merged;
}
function mergeRows<T extends { id: string }>(base: T[], local: T[], remote: T[]): T[] {
  const baseRows = new Map(base.map(row => [row.id, row]));
  const localRows = new Map(local.map(row => [row.id, row]));
  const remoteRows = new Set(remote.map(row => row.id));
  return [...remote.flatMap(row => {
    const ancestor = baseRows.get(row.id), edit = localRows.get(row.id);
    if (!edit && ancestor && equal(row, ancestor)) return [];
    return [ancestor && edit ? mergeFields(ancestor, edit, row) : row];
  }), ...local.filter(row => !baseRows.has(row.id) && !remoteRows.has(row.id))];
}

export function mergeCanvasUpdate(base: CanvasDocument, local: CanvasDocument, remote: CanvasDocument): CanvasDocument {
  if (local === base) return ensureCanvasRefCodes(remote);
  const nodes = mergeRows(base.nodes, local.nodes, remote.nodes);
  const ids = new Set(nodes.map(node => node.id));
  let timeline = remote.timeline;
  if (local.timeline && !equal(local.timeline, base.timeline)) {
    const baseTimeline = base.timeline ?? { clips: [] };
    const remoteTimeline = remote.timeline ?? { clips: [] };
    timeline = mergeFields(baseTimeline, local.timeline, remoteTimeline);
    // A concurrent asset retirement removes every occurrence of the asset.
    const remoteAssets = new Set(remoteTimeline.clips.map(clip => clip.assetId));
    for (const { assetId } of baseTimeline.clips) {
      if (!remoteAssets.has(assetId)) timeline = pruneTimelineAsset(timeline, assetId)!;
    }
    if (timeline.playhead !== undefined) timeline.playhead = Math.min(timeline.playhead, layoutTimelineClips(timeline.clips).totalDuration);
  }
  const merged = ensureCanvasRefCodes({ ...remote, nodes,
    edges: mergeRows(base.edges, local.edges, remote.edges).filter(edge => ids.has(edge.sourceId) && ids.has(edge.targetId)),
    viewport: equal(local.viewport, base.viewport) ? remote.viewport : local.viewport,
    ...(timeline !== undefined && { timeline }),
    title: local.title === base.title ? remote.title : local.title,
    refCounters: { I: Math.max(remote.refCounters?.I ?? 0, local.refCounters?.I ?? 0),
      V: Math.max(remote.refCounters?.V ?? 0, local.refCounters?.V ?? 0), B: Math.max(remote.refCounters?.B ?? 0, local.refCounters?.B ?? 0),
      S: Math.max(remote.refCounters?.S ?? 0, local.refCounters?.S ?? 0), A: Math.max(remote.refCounters?.A ?? 0, local.refCounters?.A ?? 0) },
  }, remote);
  return equal(merged, remote) ? remote : { ...merged, updated_at: new Date(Math.max(Date.now(), Date.parse(remote.updated_at) + 1 || 0)).toISOString() };
}
