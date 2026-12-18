import { AgentGatewayAdapter } from '../../adapters/gateway/AgentGatewayAdapter';
import { newCanvas, type CanvasDocument, type CanvasSummary } from './canvasModel';
import { notifyAssetDeleted } from '../../utils/assetChanges';
import { pruneTimelineAsset, validTimeline } from './timelineModel';

type CanvasChange = { canvas: CanvasDocument } | { deleted: string };
const subscribers = new Set<(change: CanvasChange) => void>();
export const subscribeCanvasChanges = (listener: (change: CanvasChange) => void) => {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
};
const notify = (change: CanvasChange) => subscribers.forEach(listener => listener(change));

const PREFIX = 'stagedesk_canvas_v1:';
const deletedIds = new Set<string>();
const savesInFlight = new Map<string, number>();
const activePipelineStates = new Set(['running', 'qc_pending', 'waiting_upstream', 'upscaling']);
export function pruneCanvasAsset(doc: CanvasDocument, id: string): CanvasDocument {
  const removed = new Set(doc.nodes.filter(n => n.type !== 'stage3d' && n.assetId === id
    && !(n.pipelineId && activePipelineStates.has(n.pipelineState ?? ''))
    && n.qcState !== 'retrying' && n.qcState !== 'checking').map(n => n.id));
  const removedSpeech = new Set(doc.nodes.filter(n => n.type === 'audio' && removed.has(n.id)).map(n => n.id));
  const lostAudioEdges = doc.edges.filter(e => removedSpeech.has(e.sourceId));
  const lostTrack = new Set(lostAudioEdges.filter(e => e.role === 'audio_track').map(e => e.targetId));
  const lostAnchor = new Set(lostAudioEdges.filter(e => e.kind === 'reference' && !e.role).map(e => e.targetId));
  const timeline = pruneTimelineAsset(doc.timeline, id);
  return { ...doc, ...(timeline !== doc.timeline && { timeline }), nodes: doc.nodes.filter(n => !removed.has(n.id)).map(n => ({ ...n,
    ...(n.type === 'stage3d' && (n.assetId === id || n.controlVideoAssetId === id) ? { stage3dBakeHash: undefined } : {}),
    assetId: n.assetId === id ? undefined : n.assetId,
    controlVideoAssetId: n.controlVideoAssetId === id ? undefined : n.controlVideoAssetId,
    audioAssetId: n.audioAssetId === id || lostTrack.has(n.id) ? undefined : n.audioAssetId,
    sourceAssetId: n.sourceAssetId === id || lostAnchor.has(n.id) ? undefined : n.sourceAssetId,
    batchAssetIds: lostAnchor.has(n.id) ? [] : n.pipelineId && n.status === 'waiting_upstream'
      ? n.batchAssetIds.map(a => a === id ? '' : a) : n.batchAssetIds.filter(a => a !== id),
  })), edges: doc.edges.filter(e => !removed.has(e.sourceId) && !removed.has(e.targetId))
    .map(e => e.role === 'audio_track' && e.referenceAssetId === id ? { ...e, referenceAssetId: null } : e) };
}
function removeCached(id: string) {
  deletedIds.add(id);
  localStorage.removeItem(PREFIX + id);
  notify({ deleted: id });
}
window.addEventListener('stagedesk:canvas-deleted', event => { const id = (event as CustomEvent<string>).detail; if (id) removeCached(id); });
interface Cached { canvas: CanvasDocument; pending: boolean }
export function validCanvas(value: unknown): value is CanvasDocument {
  const d = value as CanvasDocument | null;
  return !!d && typeof d.id === 'string' && /^[\w-]{1,64}$/.test(d.id) && typeof d.title === 'string'
    && Array.isArray(d.nodes) && Array.isArray(d.edges) && !!d.viewport
    && ['x', 'y', 'zoom'].every(k => Number.isFinite(d.viewport[k as keyof typeof d.viewport]))
    && d.viewport.zoom >= .25 && d.viewport.zoom <= 2
    && validTimeline(d.timeline)
    && d.nodes.every(n => n && typeof n.id === 'string' && ['image', 'video', 'audio', 'batch_hub', 'stage3d'].includes(n.type)
      && Number.isFinite(n.x) && Number.isFinite(n.y) && typeof n.prompt === 'string'
      && (n.type === 'stage3d' ? (n.modelId === undefined || typeof n.modelId === 'string') : typeof n.modelId === 'string')
      && Array.isArray(n.batchAssetIds) && n.batchAssetIds.every(a => typeof a === 'string'))
    && d.edges.every(e => e && typeof e.id === 'string' && typeof e.sourceId === 'string' && typeof e.targetId === 'string');
}
export class CanvasRepository {
  constructor(readonly remote = true, readonly gateway = new AgentGatewayAdapter()) {}
  cached(id: string): Cached | null {
    try { const data = JSON.parse(localStorage.getItem(PREFIX + id) ?? 'null'); return validCanvas(data?.canvas) ? data : null; } catch { return null; }
  }
  cache(canvas: CanvasDocument, pending = true) {
    if (deletedIds.has(canvas.id)) return;
    localStorage.setItem(PREFIX + canvas.id, JSON.stringify({ canvas, pending }));
    notify({ canvas });
  }
  async list(): Promise<CanvasSummary[]> {
    const local: CanvasSummary[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const d = this.cached(key.slice(PREFIX.length))?.canvas;
      if (d) local.push({ id: d.id, title: d.title, updated_at: d.updated_at, node_count: d.nodes.length });
    }
    if (!this.remote) return local;
    let canvases: CanvasSummary[];
    try { ({ canvases } = await this.gateway.fetchJson<{ canvases: CanvasSummary[] }>('/api/canvases', { signal: AbortSignal.timeout(20000) })); }
    catch (error) {
      // HTTP errors are an online failure, not permission to resurrect stale projects.
      if ((error as { status?: number }).status) throw error;
      return local;
    }
    for (const entry of local) if (!canvases.some(c => c.id === entry.id)) {
      // A list requested before a new PUT completes is authoritative for the list,
      // but is not evidence that the in-flight creation was deleted.
      if (savesInFlight.has(entry.id)) localStorage.removeItem(PREFIX + entry.id);
      else removeCached(entry.id);
    }
    return canvases;
  }
  async delete(id: string): Promise<void> {
    if (!/^[\w-]{1,64}$/.test(id)) throw new Error('画布 ID 无效');
    if (this.remote) {
      const result = await this.gateway.fetchJson<{ deleted_asset_ids?: string[] }>(`/api/canvases/${id}?delete_assets=1`, { method: 'DELETE', signal: AbortSignal.timeout(120000) });
      result.deleted_asset_ids?.forEach(asset_id => notifyAssetDeleted({ asset_id }));
    }
    removeCached(id);
  }
  async load(id: string): Promise<{ canvas: CanvasDocument; synced: boolean }> {
    if (!/^[\w-]{1,64}$/.test(id)) throw new Error('画布 ID 无效');
    const cached = this.cached(id);
    if (this.remote) {
      try {
        const canvas = await this.remoteCanvas(id);
        if (cached?.pending && cached.canvas.updated_at > canvas.updated_at) return { canvas: cached.canvas, synced: false };
        try { this.cache(canvas, false); } catch { /* A full browser cache must not discard a valid server document. */ }
        return { canvas, synced: true };
      } catch (error) {
        if ((error as { code?: string }).code === 'CANVAS_DELETED' || ((error as { status?: number }).status === 404 && cached)) { removeCached(id); throw error; }
        if (deletedIds.has(id)) throw error;
      }
    }
    return { canvas: cached?.canvas ?? newCanvas(id), synced: false };
  }
  async remoteCanvas(id: string): Promise<CanvasDocument> {
    const { canvas } = await this.gateway.fetchJson<{ canvas: CanvasDocument }>(`/api/canvases/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20000) });
    if (!validCanvas(canvas)) throw new Error('画布格式无效');
    return canvas;
  }
  async save(canvas: CanvasDocument, onSaved?: (saved: CanvasDocument) => void): Promise<boolean> {
    if (deletedIds.has(canvas.id)) return false;
    if (this.remote) savesInFlight.set(canvas.id, (savesInFlight.get(canvas.id) || 0) + 1);
    try { this.cache(canvas); } catch { /* Still save remotely when browser storage is full. */ }
    if (!this.remote) return false;
    try {
      const result = await this.gateway.fetchJson<{ canvas: CanvasDocument }>(`/api/canvases/${canvas.id}`, { method: 'PUT', body: JSON.stringify(canvas), signal: AbortSignal.timeout(20000) });
      // A slow response must never mark a newer local edit as synchronized.
      if (!this.cached(canvas.id) || this.cached(canvas.id)?.canvas.updated_at === canvas.updated_at) {
        try { this.cache(result.canvas, false); } catch { /* Remote save succeeded. */ }
      }
      notify({ canvas: this.cached(canvas.id)?.canvas ?? canvas });
      onSaved?.(result.canvas);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === 'CANVAS_DELETED') removeCached(canvas.id);
      if ((error as { code?: string }).code === 'CANVAS_REVISION_CONFLICT') throw error;
      return false;
    } finally {
      const remaining = (savesInFlight.get(canvas.id) || 1) - 1;
      if (remaining) savesInFlight.set(canvas.id, remaining); else savesInFlight.delete(canvas.id);
    }
  }
}
