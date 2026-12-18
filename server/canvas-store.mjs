import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './runtime.mjs';
import { AGENT_ROLES, ensureCanvasRefCodes } from './canvas-agent/ref-codes.mjs';
import { MemoryStore } from './canvas-agent/memory-store.mjs';
import { JournalStore } from './canvas-agent/journal-store.mjs';
import { normalizeStage3DSpec } from './stage3d-spec.mjs';

export const CANVAS_LIMIT = 2 * 1024 * 1024;
function fault(status, code, message = code) { return Object.assign(new Error(message), { status, code }); }
function validTimeline(timeline) {
  if (timeline === undefined) return true;
  if (!timeline || !Array.isArray(timeline.clips) || timeline.clips.length > 200) return false;
  const ids = new Set();
  return (timeline.playhead === undefined || (Number.isFinite(timeline.playhead) && timeline.playhead >= 0))
    && (timeline.zoom === undefined || (Number.isFinite(timeline.zoom) && timeline.zoom >= 24 && timeline.zoom <= 220))
    && (timeline.updatedAt === undefined || typeof timeline.updatedAt === 'string')
    && timeline.clips.every(clip => {
      if (!clip || typeof clip.id !== 'string' || !clip.id.trim() || ids.has(clip.id)
        || typeof clip.assetId !== 'string' || !clip.assetId.trim()
        || (clip.sourceNodeId !== undefined && typeof clip.sourceNodeId !== 'string')
        || (clip.refCode !== undefined && typeof clip.refCode !== 'string')
        || ![clip.trimStart, clip.trimEnd, clip.sourceDuration].every(Number.isFinite)
        || clip.trimStart < 0 || clip.trimEnd <= clip.trimStart || clip.trimEnd > clip.sourceDuration) return false;
      ids.add(clip.id);
      return true;
    });
}
export function canvasId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw fault(400, 'INVALID_CANVAS_ID');
  return id;
}

/** Independent JSON storage; deletion optionally invokes the guarded project asset cleanup. */
export class CanvasStore {
  writes = new Map();
  constructor(directory = path.join(DATA_DIR, 'canvases')) {
    this.directory = directory;
    this.memory = new MemoryStore(this);
    this.journal = new JournalStore(this);
  }
  serialize(id, operation) {
    // Serialize project writes with reference scans/deletion, including other canvases.
    id = 'projects';
    const pending = (this.writes.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.writes.set(id, pending);
    pending.finally(() => { if (this.writes.get(id) === pending) this.writes.delete(id); }).catch(() => {});
    return pending;
  }
  file(id) { return path.join(this.directory, `${canvasId(id)}.json`); }
  tombstone(id) { return path.join(this.directory, `.deleted-${canvasId(id)}`); }
  async load(id) {
    try {
      try { await fs.access(this.tombstone(id)); throw fault(404, 'CANVAS_DELETED'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const file = this.file(id);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw fault(400, 'INVALID_CANVAS_FILE');
      if (stat.size > CANVAS_LIMIT) throw fault(413, 'CANVAS_TOO_LARGE');
      const document = JSON.parse(await fs.readFile(file, 'utf8'));
      return ensureCanvasRefCodes({ ...document, revision: document.revision ?? 0 });
    } catch (error) {
      if (error.code === 'ENOENT') throw fault(404, 'CANVAS_NOT_FOUND');
      throw error;
    }
  }
  async documents() {
    await fs.mkdir(this.directory, { recursive: true });
    const names = await fs.readdir(this.directory);
    // Fail closed: a corrupt document must never be ignored during a destructive scan.
    return Promise.all(names.filter(n => /^[a-zA-Z0-9_-]{1,64}\.json$/.test(n)).map(n => this.load(n.slice(0, -5))));
  }
  async list() {
    await fs.mkdir(this.directory, { recursive: true });
    const summaries = [];
    for (const name of await fs.readdir(this.directory)) {
      if (!/^[a-zA-Z0-9_-]{1,64}\.json$/.test(name)) continue;
      try {
        const doc = await this.load(name.slice(0, -5));
        summaries.push({ id: doc.id, title: doc.title, updated_at: doc.updated_at, node_count: doc.nodes?.length ?? 0 });
      } catch { /* An incomplete/corrupt file must not hide other canvases. */ }
    }
    return summaries.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  }
  async save(id, input, sanitize = canvas => canvas, { optimistic = false } = {}) {
    return this.serialize(id, async () => {
      const existing = await this.load(id).catch(error => { if (error.code === 'CANVAS_NOT_FOUND') return null; throw error; });
      if (optimistic && existing && (Number.isSafeInteger(input?.revision) || existing.nodes.some(node => node.pipelineId))
        && input?.revision !== (existing.revision ?? 0)) {
        throw fault(409, 'CANVAS_REVISION_CONFLICT', '画布有更新，正在合并本地修改');
      }
      return this.write(id, input, existing, sanitize);
    });
  }
  async patch(id, mutator, afterSave) {
    return this.serialize(id, async () => {
      const existing = await this.load(id);
      const next = await mutator(existing);
      if (!next || next === existing) return existing;
      const saved = await this.write(id, next, existing);
      await afterSave?.(saved, existing);
      return saved;
    });
  }
  async write(id, input, existing, sanitize = canvas => canvas) {
    canvasId(id);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw fault(400, 'INVALID_CANVAS_DOCUMENT');
    if (Buffer.byteLength(JSON.stringify(input)) > CANVAS_LIMIT) throw fault(413, 'CANVAS_TOO_LARGE');
    if (!validTimeline(input.timeline)) throw fault(400, 'INVALID_CANVAS_TIMELINE');
    if (typeof input.title !== 'string' || input.title.length > 160 || !Array.isArray(input.nodes) || !Array.isArray(input.edges)
      || input.nodes.length > 1000 || input.edges.length > 4000
      || !input.viewport || !['x', 'y', 'zoom'].every(k => Number.isFinite(input.viewport[k]))
      || input.viewport.zoom < .25 || input.viewport.zoom > 2) throw fault(400, 'INVALID_CANVAS_DOCUMENT');
    const ids = new Set(), controlTargets = new Set(), audioTargets = new Set(), audioSources = new Set();
    const nodes = [];
    for (const node of input.nodes) {
      if (!node || typeof node !== 'object' || !['image', 'video', 'audio', 'batch_hub', 'stage3d'].includes(node.type)
        || typeof node.id !== 'string' || !/^[\w-]{1,64}$/.test(node.id) || ids.has(node.id)
        || !Number.isFinite(node.x) || !Number.isFinite(node.y)) throw fault(400, 'INVALID_CANVAS_NODE');
      ids.add(node.id);
      if (node.type === 'audio') audioSources.add(node.id);
      const stage3dSpec = node.type === 'stage3d' && node.stage3dSpec !== undefined ? normalizeStage3DSpec(node.stage3dSpec) : undefined;
      nodes.push(stage3dSpec ? { ...node, stage3dSpec } : node);
      if ((node.agentNote !== undefined && (typeof node.agentNote !== 'string' || Array.from(node.agentNote).length > 40))
        || (node.agentRole !== undefined && !AGENT_ROLES.includes(node.agentRole))
        || (node.noteSource !== undefined && !['agent', 'user', 'prompt', 'vision'].includes(node.noteSource))
        || (node.pipelineState !== undefined && !['waiting_upstream', 'running', 'qc_pending', 'upscaling', 'paused', 'completed', 'failed'].includes(node.pipelineState))
        || (node.pauseAfter !== undefined && typeof node.pauseAfter !== 'boolean')
        || (node.autopilotQc !== undefined && typeof node.autopilotQc !== 'boolean')
        || (node.autopilotUpscale !== undefined && typeof node.autopilotUpscale !== 'boolean')
        || (node.upscaleState !== undefined && !['pending', 'running', 'completed', 'skipped'].includes(node.upscaleState))
        || (node.stage3dSpec !== undefined && node.type !== 'stage3d')
        || (node.controlVideoAssetId !== undefined && (typeof node.controlVideoAssetId !== 'string' || !node.controlVideoAssetId.trim()))
        || (node.stage3dBakeHash !== undefined && typeof node.stage3dBakeHash !== 'string')
        || (node.rawVideoAssetId !== undefined && typeof node.rawVideoAssetId !== 'string')
        || (node.qcState !== undefined && !['checking', 'retrying', 'passed', 'skipped', 'failed_paused'].includes(node.qcState))) throw fault(400, 'INVALID_CANVAS_NODE');
    }
    const edgeIds = new Set(), edgeSlots = new Set();
    for (const edge of input.edges) {
      if (!edge || !/^[\w-]{1,64}$/.test(edge.id) || edgeIds.has(edge.id) || !ids.has(edge.sourceId) || !ids.has(edge.targetId)
        || !['reference', 'derive', 'batch_child'].includes(edge.kind)
        || (edge.role !== undefined && (!['reference_image', 'control_video', 'audio_track'].includes(edge.role) || edge.kind !== 'reference'))
        || (edge.role === 'control_video' && (edge.tailFrame || controlTargets.has(edge.targetId)))
        || (edge.role === 'audio_track' && (edge.tailFrame || edge.slotIndex !== undefined || audioTargets.has(edge.targetId)
          || !audioSources.has(edge.sourceId) || audioSources.has(edge.targetId)))
        || (edge.slotIndex !== undefined && (!Number.isInteger(edge.slotIndex) || edge.slotIndex < 0 || edge.slotIndex >= 1000))) throw fault(400, 'INVALID_CANVAS_EDGE');
      edgeIds.add(edge.id);
      if (edge.role === 'control_video') controlTargets.add(edge.targetId);
      else if (edge.role === 'audio_track') audioTargets.add(edge.targetId);
      else if (edge.slotIndex !== undefined) {
        const key = edge.targetId + ':' + edge.slotIndex;
        if (edgeSlots.has(key)) throw fault(400, 'INVALID_CANVAS_EDGE');
        edgeSlots.add(key);
      }
    }
      const version = n => Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER ? n : 0;
      const canvas = ensureCanvasRefCodes(sanitize({ ...input, nodes, id, title: input.title.trim() || '未命名画布',
        revision: Math.max(version(existing?.revision), version(input.revision)) + 1,
        updated_at: new Date(Math.max(Date.now(), (Date.parse(existing?.updated_at) || 0) + 1)).toISOString() }), existing);
      const json = JSON.stringify(canvas);
      if (Buffer.byteLength(json) > CANVAS_LIMIT) throw fault(413, 'CANVAS_TOO_LARGE');
      await fs.mkdir(this.directory, { recursive: true });
      const temporary = path.join(this.directory, `.${id}-${randomUUID()}.tmp`);
      try {
        await fs.writeFile(temporary, json, { encoding: 'utf8', flag: 'wx' });
        for (let attempt = 0; ; attempt++) {
          try { await fs.rename(temporary, this.file(id)); break; }
          catch (error) {
            // Antivirus/file-indexer handles can briefly block replacement on Windows.
            if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 4) throw error;
            await new Promise(resolve => setTimeout(resolve, 15 * 2 ** attempt));
          }
        }
      } finally { await fs.unlink(temporary).catch(() => {}); }
      if (existing) {
        const kept = new Set(canvas.nodes.map(node => node.id));
        await this.memory.pruneDeletedRefs(id, existing.nodes.filter(node => !kept.has(node.id)).map(node => node.refCode))
          .catch(() => console.warn('[CANVAS_MEMORY_PRUNE_FAILED]'));
      }
      return canvas;
  }
  async delete(id, beforeDelete) {
    const file = this.file(id);
    return this.serialize(id, async () => {
      const assets = beforeDelete ? await beforeDelete() : null;
      await fs.mkdir(this.directory, { recursive: true });
      await fs.writeFile(this.tombstone(id), new Date().toISOString());
      try { await fs.unlink(file); }
      catch (error) { if (error.code !== 'ENOENT') { await fs.unlink(this.tombstone(id)); throw error; } }
      await Promise.all([this.memory.delete(id), this.journal.delete(id)]);
      return assets ? { deleted: id, ...assets } : id;
    });
  }

  /** Stage document pruning first; roll it back if guarded file/DB retirement fails. */
  async pruneAsset(assetId, retire) {
    return this.serialize('projects', async () => {
      const originals = [], changed = [];
      const replace = async (id, text) => {
        const temporary = path.join(this.directory, `.${id}-${randomUUID()}.tmp`);
        try { await fs.writeFile(temporary, text, { flag: 'wx' }); await fs.rename(temporary, this.file(id)); }
        finally { await fs.unlink(temporary).catch(() => {}); }
      };
      let result;
      try {
        const documents = await this.documents();
        for (const doc of documents) {
          const removed = new Set(doc.nodes.filter(n => n.assetId === assetId).map(n => n.id));
          const lostAudio = new Set(doc.edges.filter(edge => (edge.role === 'audio_track' || removed.has(edge.sourceId) &&
            doc.nodes.some(node => node.id === edge.sourceId && node.type === 'audio')) &&
            (removed.has(edge.sourceId) || edge.referenceAssetId === assetId)).map(edge => edge.targetId));
          const nodes = doc.nodes.filter(n => !removed.has(n.id)).map(n => {
            const next = { ...n };
            if (next.sourceAssetId === assetId) delete next.sourceAssetId;
            if (next.audioAssetId === assetId) delete next.audioAssetId;
            if (next.status === 'waiting_upstream' && lostAudio.has(next.id)) {
              Object.assign(next, { pipelineState: 'paused', pipelineBlocked: true, error: '上游台词音频已移除' });
            }
            if (next.controlVideoAssetId === assetId) {
              delete next.controlVideoAssetId;
              if (next.type === 'stage3d') {
                delete next.stage3dBakeHash;
                Object.assign(next, { status: 'idle', pipelineState: undefined });
              }
            }
            if (Array.isArray(next.batchAssetIds)) next.batchAssetIds = next.pipelineId && next.status === 'waiting_upstream'
              ? next.batchAssetIds.map(id => id === assetId ? '' : id) : next.batchAssetIds.filter(id => id !== assetId);
            return next;
          });
          const edges = doc.edges.filter(e => !removed.has(e.sourceId) && !removed.has(e.targetId))
            .map(e => ['control_video', 'audio_track'].includes(e.role) && e.referenceAssetId === assetId ? { ...e, referenceAssetId: null } : e);
          let timeline = doc.timeline;
          if (timeline?.clips.some(clip => clip.assetId === assetId)) {
            const clips = timeline.clips.filter(clip => clip.assetId !== assetId);
            const duration = clips.reduce((total, clip) => total + Math.max(.2, clip.trimEnd - clip.trimStart), 0);
            timeline = { ...timeline, clips, playhead: Math.min(timeline.playhead ?? 0, duration) };
          }
          if (timeline === doc.timeline && JSON.stringify(nodes) === JSON.stringify(doc.nodes) && JSON.stringify(edges) === JSON.stringify(doc.edges)) continue;
          originals.push({ id: doc.id, text: await fs.readFile(this.file(doc.id), 'utf8') });
          const next = { ...doc, nodes, edges, ...(timeline !== doc.timeline && { timeline }), revision: (doc.revision ?? 0) + 1,
            updated_at: new Date(Math.max(Date.now(), Date.parse(doc.updated_at || '') + 1 || 0)).toISOString() };
          await replace(doc.id, JSON.stringify(next));
          changed.push(doc.id);
        }
        result = await retire();
      } catch (error) {
        for (const original of originals) await replace(original.id, original.text);
        throw error;
      }
      for (const original of originals) {
        const before = ensureCanvasRefCodes(JSON.parse(original.text));
        await this.memory.pruneDeletedRefs(original.id, before.nodes.filter(node => node.assetId === assetId).map(node => node.refCode))
          .catch(() => console.warn('[CANVAS_MEMORY_PRUNE_FAILED]'));
      }
      return { ...result, pruned_canvas_ids: changed };
    });
  }
}

async function readDocument(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > CANVAS_LIMIT) throw fault(413, 'CANVAS_TOO_LARGE');
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw fault(400, 'INVALID_JSON_BODY'); }
}

/** Returns false for unrelated paths; handles its own errors for isolated testing. */
export async function routeCanvas(req, res, url, store, deleteAssets, sanitize, onDeleted) {
  if (url.pathname !== '/api/canvases' && !url.pathname.startsWith('/api/canvases/')) return false;
  const send = (status, payload) => {
    res.writeHead(status, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    res.end(JSON.stringify(payload));
  };
  try {
    const raw = url.pathname.slice('/api/canvases/'.length);
    if (url.pathname === '/api/canvases' && req.method === 'GET') send(200, { ok: true, canvases: await store.list() });
    else {
      let id;
      try { id = canvasId(decodeURIComponent(raw)); } catch { throw fault(400, 'INVALID_CANVAS_ID'); }
      if (req.method === 'GET') send(200, { ok: true, canvas: await store.load(id) });
      else if (req.method === 'PUT') send(200, { ok: true, canvas: await store.save(id, await readDocument(req), sanitize, { optimistic: true }) });
      else if (req.method === 'DELETE') {
        const result = await store.delete(id, url.searchParams.get('delete_assets') === '1' && deleteAssets ? () => deleteAssets(id) : null);
        onDeleted?.(id, result);
        send(200, { ok: true, ...(typeof result === 'string' ? { deleted: result } : result) });
      }
      else send(405, { ok: false, error_code: 'METHOD_NOT_ALLOWED' });
    }
  } catch (error) { send(error.status || 500, { ok: false, error_code: error.code || 'CANVAS_STORE_ERROR', message: error.status ? error.message : '画布存储失败' }); }
  return true;
}
