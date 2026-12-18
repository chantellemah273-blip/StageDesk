import { retireWorkAsset } from './asset-library.mjs';
import { isUploadedAsset } from './assets.mjs';

const parse = value => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };
const ids = value => Array.isArray(parse(value)) ? parse(value).filter(id => typeof id === 'string') : [];
const tables = db => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
export const jobCanvasId = job => { const p = parse(job.request_payload) || {}; return p.canvas_id || p.request_snapshot?.canvas_id; };
const canvasSurface = p => p?.source_surface === 'canvas' || p?.origin === 'canvas' || !!p?.canvas_id;
export const isCanvasRequest = request => { const p = parse(request) || {}; return canvasSurface(p) || canvasSurface(p.request_snapshot); };
// Exact IDs, including nested message metadata; never substring-match project ownership.
function references(value, id) {
  if (typeof value === 'string') return value === id || references(parse(value), id);
  if (Array.isArray(value)) return value.some(v => references(v, id));
  return value && typeof value === 'object' && Object.values(value).some(v => references(v, id));
}
const jobReferences = (job, id) => ids(job.input_asset_ids).includes(id) || ids(job.output_asset_ids).includes(id) || references(parse(job.request_payload), id);

export function projectAssetOrigins(db, documents) {
  const result = new Map(), available = tables(db);
  const links = available.has('creation_job_conversations') ? db.prepare(`SELECT l.job_id,c.conversation_id,c.title FROM creation_job_conversations l JOIN creation_conversations c USING(conversation_id)`).all() : [];
  for (const job of db.prepare('SELECT * FROM jobs ORDER BY created_at').all()) {
    const p = parse(job.request_payload) || {}, snapshot = p.request_snapshot || {};
    const canvasId = jobCanvasId(job), canvas = documents.find(d => d.id === canvasId);
    const conversation = links.find(l => l.job_id === job.job_id);
    const origin = isCanvasRequest(p)
      ? { origin_type: 'canvas', origin_id: canvasId || null, origin_title: canvas?.title || snapshot.canvas_title || p.canvas_title || '无限画布' }
      : conversation ? { origin_type: 'conversation', origin_id: conversation.conversation_id, origin_title: conversation.title } : { origin_type: 'conversation', origin_id: null, origin_title: '对话创作' };
    if (origin) for (const id of ids(job.output_asset_ids)) result.set(id, origin);
  }
  // Recover provenance for older saved canvas outputs without source metadata.
  for (const doc of documents) for (const node of doc.nodes || []) if (node.jobId && node.assetId && result.get(node.assetId)?.origin_type !== 'canvas') result.set(node.assetId, { origin_type: 'canvas', origin_id: doc.id, origin_title: doc.title });
  return result;
}

/** Caller holds the canvas project lock. All reference checks finish before any file is retired. */
export function retireProjectAssets(index, documents, { canvasId, conversationId, workspaceId, removedNodes, ...options }) {
  const db = index.db, available = tables(db);
  const jobs = db.prepare('SELECT * FROM jobs').all();
  const links = available.has('creation_job_conversations') ? db.prepare(`SELECT l.*, c.deleted_at FROM creation_job_conversations l JOIN creation_conversations c USING(conversation_id)`).all() : [];
  const removedJobs = removedNodes && new Set(removedNodes.map(node => node.jobId).filter(Boolean));
  const owned = jobs.filter(j => removedJobs ? removedJobs.has(j.job_id) : canvasId ? jobCanvasId(j) === canvasId || documents.find(d => d.id === canvasId)?.nodes?.some(n => n.jobId === j.job_id) : links.some(l => l.job_id === j.job_id && l.workspace_id === workspaceId && l.conversation_id === conversationId));
  if (owned.some(j => ['queued','submitting','running','persisting','unknown'].includes(j.state))) throw Object.assign(new Error('项目仍有生成任务，请等待完成后再删除。'), { status: 409, code: 'PROJECT_GENERATION_BUSY' });
  const candidates = new Set(owned.flatMap(j => ids(j.output_asset_ids)));
  const addStageDepth = node => {
    if (node.type === 'stage3d' && node.controlVideoAssetId
      && db.prepare("SELECT 1 FROM assets WHERE asset_id=? AND workflow_source='stage3d'").get(node.controlVideoAssetId)) {
      candidates.add(node.controlVideoAssetId);
    }
  };
  if (removedNodes) for (const node of removedNodes) {
    if (node.summaryOfBatchId) continue;
    const asset = node.assetId || ((node.smart || node.type === 'batch_hub') && node.batchAssetIds?.length === 1 ? node.batchAssetIds[0] : undefined);
    if (asset) candidates.add(asset);
    addStageDepth(node);
  }
  else if (canvasId) for (const n of documents.find(d => d.id === canvasId)?.nodes || []) {
    if (n.assetId) candidates.add(n.assetId);
    addStageDepth(n);
    for (const id of n.batchAssetIds || []) candidates.add(id);
    if (n.sourceAssetId) candidates.add(n.sourceAssetId);
  }
  // Conversation attachments may be uploads; another project's exact references protect them too.
  if (conversationId) for (const j of owned) {
    const p = parse(j.request_payload) || {}, s = p.request_snapshot || {};
    for (const id of [...ids(j.input_asset_ids), ...ids(p.reference_asset_ids), ...ids(s.reference_asset_ids), p.asset_id, p.source_asset_id, s.source_asset_id].filter(id => typeof id === 'string')) candidates.add(id);
  }
  const messages = available.has('messages') ? db.prepare('SELECT * FROM messages').all() : [];
  if (conversationId) {
    const ownMessages = messages.filter(m => m.conversation_id === conversationId);
    for (const { asset_id } of db.prepare('SELECT asset_id FROM assets WHERE missing=0').all()) if (ownMessages.some(m => references(m, asset_id))) candidates.add(asset_id);
  }
  const otherJobs = jobs.filter(j => !owned.includes(j) && ((isCanvasRequest(j.request_payload) && documents.some(d => d.id === jobCanvasId(j) && d.id !== canvasId)) || links.some(l => l.job_id === j.job_id && !l.deleted_at) || ['queued','submitting','running','persisting','unknown'].includes(j.state)));
  const remainingDocs = removedNodes ? documents : documents.filter(d => d.id !== canvasId);
  const sharedJobIds = new Set([
    ...remainingDocs.flatMap(d => (d.nodes || []).map(n => n.jobId).filter(Boolean)),
    ...links.filter(l => !l.deleted_at && l.conversation_id !== conversationId && !owned.some(j => j.job_id === l.job_id)).map(l => l.job_id),
  ]);
  const sharedJobs = jobs.filter(j => sharedJobIds.has(j.job_id));
  const skipped = [], exclusive = [];
  for (const id of candidates) {
    const asset = db.prepare('SELECT * FROM assets WHERE asset_id=?').get(id);
    if (!asset || asset.missing) continue;
    if (removedNodes && isUploadedAsset(asset)) { skipped.push(id); continue; }
    const shared = remainingDocs.some(d => references(d.nodes, id) || d.timeline?.clips.some(clip => clip.assetId === id)
      || d.edges?.some(edge => edge.role === 'control_video' && edge.referenceAssetId === id)) || sharedJobs.some(j => jobReferences(j, id)) || otherJobs.some(j => jobReferences(j, id))
      || messages.some(m => m.conversation_id !== conversationId && (!available.has('creation_conversations') || db.prepare('SELECT 1 FROM creation_conversations WHERE conversation_id=? AND deleted_at IS NULL').get(m.conversation_id)) && references(m, id))
      || db.prepare('SELECT 1 FROM assets WHERE path_key=? AND asset_id<>? AND missing=0').get(asset.path_key, id);
    if (shared) skipped.push(id); else exclusive.push(id);
  }
  const deleted = [];
  for (const id of exclusive) {
    try { retireWorkAsset(index, id, options); deleted.push(id); }
    catch (e) { if (['ASSET_PATH_PROTECTED','GENERATION_BUSY','ASSET_PROTECTED'].includes(e.code)) skipped.push(id); else throw e; }
  }
  index.audit('project_asset_delete', { canvas_id: canvasId, conversation_id: conversationId, deleted_asset_ids: deleted, skipped_shared_asset_ids: skipped, physical_delete: true, recovery: 'maintenance-backups' });
  return { deleted_asset_ids: deleted, skipped_shared_asset_ids: skipped };
}
