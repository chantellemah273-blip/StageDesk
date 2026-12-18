import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { INPUTS_DIR, OUTPUTS_DIR, STATE_DIR, CACHE_DIR } from './runtime.mjs';
import { isGpuJobType } from './graphs/builders.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { status: 409, code }); };
const inside = (file, root) => { const relative = path.relative(root, file); return relative && !relative.startsWith('..') && !path.isAbsolute(relative); };

// Membership stays independent from asset existence and historical references.
export function initAssetLibrary(db) {
  db.exec('CREATE TABLE IF NOT EXISTS asset_library_removed(asset_id TEXT PRIMARY KEY, removed_at TEXT NOT NULL)');
}

export function assetDeletionInfo(index, id) {
  const db = index.db;
  const asset = db.prepare('SELECT * FROM assets WHERE asset_id=?').get(id);
  if (!asset) throw Object.assign(new Error('素材已不存在，请刷新资产库。'), { status: 404, code: 'ASSET_NOT_FOUND' });
  const groups = [];
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const inspect = (table, label, columns, excludeSelf = false) => {
    if (!tables.has(table)) return;
    const available = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    const fields = columns.filter(column => available.has(column));
    if (!fields.length) return;
    const count = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE (${fields.map(column => `${column} LIKE ?`).join(' OR ')}) ${excludeSelf ? 'AND asset_id<>?' : ''}`)
      .get(...fields.map(() => `%${id}%`), ...(excludeSelf ? [id] : [])).n;
    if (count) groups.push({ label, count });
  };
  inspect('jobs', '生成记录', ['input_asset_ids', 'output_asset_ids', 'request_payload', 'request_json']);
  inspect('messages', '对话消息', ['asset_id', 'content', 'metadata_json']);
  inspect('workspaces', '作品配置', ['metadata_json']);
  inspect('workspace_handoffs', '会话交接', ['context_json']);
  inspect('tool_executions', '生成执行记录', ['result', 'request_json', 'response_json']);
  inspect('asset_lineage', '衍生作品', ['parent_asset_id', 'root_asset_id'], true);
  inspect('asset_duplicates', '素材副本', ['canonical_asset_id'], true);
  const protectedAsset = !['work', 'system_test', 'unscoped'].includes(asset.source_scope || 'unscoped');
  return { asset_id: id, removed: !!db.prepare('SELECT 1 FROM asset_library_removed WHERE asset_id=?').get(id),
    protected: protectedAsset, references: groups, can_permanently_delete: !protectedAsset && groups.length === 0,
    reason: protectedAsset ? '这是系统正在管理的素材，请在对应功能中管理。' : groups.length ? '素材仍被创作记录引用，可以移出资产库；原文件会保留供作品使用。' : null };
}

export function changeAssetLibrary(index, id, action, { managedRoots = [INPUTS_DIR, OUTPUTS_DIR], backupRoot = path.join(STATE_DIR, 'maintenance-backups') } = {}) {
  if (!['remove', 'restore', 'permanent'].includes(action)) throw Object.assign(new Error('未知素材操作。'), { status: 400, code: 'INVALID_ASSET_ACTION' });
  const db = index.db;
  const backups = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    const info = assetDeletionInfo(index, id);
    if (info.protected) fail('ASSET_PROTECTED', info.reason);
    if (action === 'remove') db.prepare('INSERT OR REPLACE INTO asset_library_removed VALUES(?,?)').run(id, new Date().toISOString());
    if (action === 'restore') db.prepare('DELETE FROM asset_library_removed WHERE asset_id=?').run(id);
    if (action === 'permanent') {
      if (!info.can_permanently_delete) fail('ASSET_REFERENCED', info.reason);
      if (db.prepare("SELECT count(*) AS n FROM jobs WHERE state IN ('queued','submitting','running','persisting','unknown')").get().n) fail('GENERATION_BUSY', '请等待生成任务完成后再永久删除，或先移出资产库。');
      const asset = db.prepare('SELECT * FROM assets WHERE asset_id=?').get(id);
      const files = [asset.path];
      const staged = path.join(managedRoots[0], 'AgentGateway', id + path.extname(asset.path));
      if (staged !== asset.path && fs.existsSync(staged)) files.push(staged);
      const roots = managedRoots.map(root => fs.realpathSync(root));
      const backupDir = path.resolve(backupRoot, `asset-delete-${randomUUID()}`);
      for (const [position, file] of files.entries()) {
        if (!fs.existsSync(file)) continue;
        const actual = fs.realpathSync(file);
        if (!roots.some(root => inside(actual, root)) || actual.split(path.sep).some(part => ['checkpoints', 'models', 'maintenance-backups'].includes(part.toLowerCase()))) fail('ASSET_PATH_PROTECTED', '此文件不属于 StageDesk 管理的素材目录，只能移出资产库。');
        fs.mkdirSync(backupDir, { recursive: true });
        const backup = path.join(backupDir, `${position}-${path.basename(actual)}`);
        fs.copyFileSync(actual, backup, fs.constants.COPYFILE_EXCL);
        backups.push({ actual, backup });
      }
      // Retain maintenance recovery metadata. Paths never cross the API boundary.
      if (backups.length) fs.writeFileSync(path.join(backupDir, 'asset.json'), JSON.stringify(asset, null, 2));
      for (const item of backups) fs.unlinkSync(item.actual);
      for (const table of ['tags', 'collection_assets', 'asset_library_removed']) db.prepare(`DELETE FROM ${table} WHERE asset_id=?`).run(id);
      for (const table of ['workspace_selected_assets', 'workspace_recent_assets']) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) db.prepare(`DELETE FROM ${table} WHERE asset_id=?`).run(id);
      }
      db.prepare('DELETE FROM asset_duplicates WHERE asset_id=?').run(id);
      db.prepare('DELETE FROM canonical_assets WHERE canonical_asset_id=?').run(id);
      db.prepare('DELETE FROM asset_lineage WHERE asset_id=?').run(id);
      db.prepare('DELETE FROM assets WHERE asset_id=?').run(id);
    }
    index.audit(`asset_library_${action}`, { asset_id: id, physical_delete: action === 'permanent', backup_files: backups.length });
    db.exec('COMMIT');
    return { asset_id: id, action, physical_delete: action === 'permanent' };
  } catch (error) {
    db.exec('ROLLBACK');
    for (const item of backups) if (!fs.existsSync(item.actual)) fs.copyFileSync(item.backup, item.actual);
    throw error;
  }
}

function idList(value) {
  if (value == null || value === '') return [];
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return []; }
  }
  return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string' && id) : [];
}

export function retireWorkAsset(index, id, { managedRoots = [INPUTS_DIR, OUTPUTS_DIR], backupRoot = path.join(STATE_DIR, 'maintenance-backups'), posterRoot = path.join(CACHE_DIR, 'posters') } = {}) {
  const db = index.db;
  const backups = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    const asset = db.prepare('SELECT * FROM assets WHERE asset_id=?').get(id);
    if (!asset) throw Object.assign(new Error('素材已不存在，请刷新资产库。'), { status: 404, code: 'ASSET_NOT_FOUND' });
    const removePoster = () => {
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) return;
      try { fs.unlinkSync(path.join(posterRoot, `${id}.jpg`)); } catch { /* Best-effort derived cache cleanup. */ }
    };
    if (asset.missing) {
      removePoster();
      db.exec('COMMIT');
      return { asset_id: id, action: 'retire', already_retired: true, physical_delete: false };
    }
    const protectedAsset = !['work', 'system_test', 'unscoped'].includes(asset.source_scope || 'unscoped');
    if (protectedAsset) fail('ASSET_PROTECTED', '这是系统正在管理的素材，请在对应功能中管理。');
    const exactReference = value => {
      if (typeof value === 'string') {
        if (value === id) return true;
        try { return exactReference(JSON.parse(value)); } catch { return false; }
      }
      return Array.isArray(value) ? value.some(exactReference) : !!value && typeof value === 'object' && Object.values(value).some(exactReference);
    };
    const live = db.prepare(`SELECT tool, input_asset_ids, output_asset_ids, request_payload FROM jobs WHERE state IN ('queued','running')`).all()
      .some(job => isGpuJobType(job.tool) && Object.values(job).some(exactReference));
    if (live) fail('GENERATION_BUSY', '这张图正在生成，完成后再删除。');
    const files = [asset.path];
    const staged = path.join(managedRoots[0], 'AgentGateway', id + path.extname(asset.path || ''));
    if (asset.path && staged !== asset.path && fs.existsSync(staged)) files.push(staged);
    const roots = managedRoots.filter((root) => fs.existsSync(root)).map((root) => fs.realpathSync(root));
    const backupDir = path.resolve(backupRoot, `asset-delete-${randomUUID()}`);
    for (const [position, file] of files.entries()) {
      if (!file || !fs.existsSync(file)) continue;
      const actual = fs.realpathSync(file);
      if (!roots.some((root) => inside(actual, root)) || actual.split(path.sep).some((part) => ['checkpoints', 'models', 'maintenance-backups'].includes(part.toLowerCase()))) {
        fail('ASSET_PATH_PROTECTED', '此文件不属于 StageDesk 管理的素材目录，只能保留在原处。');
      }
      fs.mkdirSync(backupDir, { recursive: true });
      const backup = path.join(backupDir, `${position}-${path.basename(actual)}`);
      fs.copyFileSync(actual, backup, fs.constants.COPYFILE_EXCL);
      backups.push({ actual, backup });
    }
    if (backups.length) fs.writeFileSync(path.join(backupDir, 'asset.json'), JSON.stringify(asset, null, 2));
    for (const item of backups) fs.unlinkSync(item.actual);
    db.prepare('UPDATE assets SET missing=1 WHERE asset_id=?').run(id);
    db.prepare('INSERT OR REPLACE INTO asset_library_removed VALUES(?,?)').run(id, new Date().toISOString());
    db.prepare('DELETE FROM canonical_assets WHERE canonical_asset_id=?').run(id);
    index.audit('asset_library_retire', { asset_id: id, physical_delete: backups.length > 0, backup_files: backups.length });
    db.exec('COMMIT');
    removePoster();
    return { asset_id: id, action: 'retire', physical_delete: backups.length > 0, image_deleted: true };
  } catch (error) {
    db.exec('ROLLBACK');
    for (const item of backups) if (!fs.existsSync(item.actual)) fs.copyFileSync(item.backup, item.actual);
    throw error;
  }
}

function usedByLivingConversation(db, workspaceId, assetId, exceptConversationId) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
  if (!tables.has('creation_job_conversations') || !tables.has('creation_conversations') || !tables.has('jobs')) return false;
  const rows = db.prepare(`
    SELECT j.input_asset_ids, j.output_asset_ids
    FROM creation_job_conversations c
    JOIN creation_conversations conv ON conv.conversation_id = c.conversation_id
    JOIN jobs j ON j.job_id = c.job_id
    WHERE c.workspace_id = ? AND conv.deleted_at IS NULL AND conv.conversation_id <> ?
  `).all(workspaceId, exceptConversationId);
  return rows.some((row) => idList(row.output_asset_ids).includes(assetId) || idList(row.input_asset_ids).includes(assetId));
}

/** Window delete: retire this conversation's own outputs, and leave images another open conversation still uses. */
export function retireConversationOutputs(index, workspaceId, conversationId, options) {
  const db = index.db;
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
  if (!tables.has('creation_job_conversations') || !tables.has('jobs')) return { retired: [], kept: [] };
  const jobs = db.prepare(`
    SELECT j.output_asset_ids FROM creation_job_conversations c
    JOIN jobs j ON j.job_id = c.job_id
    WHERE c.workspace_id = ? AND c.conversation_id = ?
  `).all(workspaceId, conversationId);
  const outputIds = [...new Set(jobs.flatMap((job) => idList(job.output_asset_ids)))];
  const retired = [];
  const kept = [];
  for (const id of outputIds) {
    const asset = db.prepare('SELECT source_scope, missing FROM assets WHERE asset_id=?').get(id);
    if (!asset || asset.missing) continue;
    if (!['work', 'system_test', 'unscoped'].includes(asset.source_scope || 'unscoped')) { kept.push(id); continue; }
    if (usedByLivingConversation(db, workspaceId, id, conversationId)) { kept.push(id); continue; }
    try {
      retireWorkAsset(index, id, options);
      retired.push(id);
    } catch (error) {
      if (error.code === 'ASSET_PATH_PROTECTED' || error.code === 'GENERATION_BUSY' || error.code === 'ASSET_PROTECTED') {
        kept.push(id);
        continue;
      }
      throw error;
    }
  }
  return { retired, kept };
}
