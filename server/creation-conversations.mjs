import { isCanvasRequest } from './project-assets.mjs';
import { randomUUID } from 'node:crypto';

export function migrateCreationConversations(db) {
  db.exec(`
    CREATE TABLE creation_conversations (
      conversation_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
      title TEXT NOT NULL, auto_title INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    );
    CREATE UNIQUE INDEX creation_default ON creation_conversations(workspace_id) WHERE is_default=1 AND deleted_at IS NULL;
    CREATE TABLE creation_job_conversations (
      workspace_id TEXT NOT NULL, job_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES creation_conversations(conversation_id),
      PRIMARY KEY(workspace_id, job_id)
    );
    CREATE INDEX creation_job_conversation ON creation_job_conversations(conversation_id);
  `);
}

export function creationTitle(prompt) {
  return String(prompt || '').replace(/^\s*(正向提示词[:：]?|prompt[:：]?)\s*/i, '')
    .replace(/\s+/g, ' ').replace(/^(一位|一个|一张)/, '').split(/[，。！？\n]/)[0].trim().slice(0, 24) || '新对话';
}

export class CreationConversations {
  constructor(store) { this.store = store; this.db = store.db; }
  ensureDefault(workspaceId) {
    this.store.getWorkspace(workspaceId);
    let row = this.db.prepare('SELECT * FROM creation_conversations WHERE workspace_id=? AND is_default=1 AND deleted_at IS NULL').get(workspaceId);
    if (!row) row = this.create(workspaceId, true);
    // Only previously unassociated records are adopted. Deleted conversations keep tombstones.
    const insert = this.db.prepare('INSERT OR IGNORE INTO creation_job_conversations(workspace_id,job_id,conversation_id) VALUES(?,?,?)');
    for (const job of this.db.prepare('SELECT a.job_id,j.request_payload FROM workspace_active_jobs a JOIN jobs j ON j.job_id=a.job_id WHERE a.workspace_id=?').all(workspaceId)) {
      if (!isCanvasRequest(job.request_payload)) insert.run(workspaceId, job.job_id, row.conversation_id);
    }
    return row;
  }
  create(workspaceId, isDefault = false) {
    this.store.getWorkspace(workspaceId);
    const id = randomUUID(), at = new Date().toISOString();
    this.db.prepare(`INSERT INTO creation_conversations(conversation_id,workspace_id,title,auto_title,is_default,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)`).run(id, workspaceId, isDefault ? '默认创作' : '新对话', isDefault ? 0 : 1, isDefault ? 1 : 0, at, at);
    return this.get(workspaceId, id);
  }
  createNamed(workspaceId, title) {
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 80) throw Object.assign(new Error('标题需要 1～80 个字符'), { code: 'INVALID_TITLE' });
    const row = this.create(workspaceId);
    return this.rename(workspaceId, row.conversation_id, title);
  }
  get(workspaceId, id) {
    const row = this.db.prepare('SELECT * FROM creation_conversations WHERE workspace_id=? AND conversation_id=? AND deleted_at IS NULL').get(workspaceId, id);
    if (!row) throw Object.assign(new Error('对话不存在或已删除'), { code: 'CONVERSATION_NOT_FOUND' });
    const job_ids = this.db.prepare(`SELECT c.job_id FROM creation_job_conversations c LEFT JOIN hidden_creation_jobs h ON h.workspace_id=c.workspace_id AND h.job_id=c.job_id
      WHERE c.conversation_id=? AND h.job_id IS NULL`).all(row.conversation_id).map(j => j.job_id);
    return { ...row, job_ids };
  }
  list(workspaceId) {
    const legacy = this.db.prepare('SELECT j.request_payload FROM workspace_active_jobs a JOIN jobs j ON j.job_id=a.job_id LEFT JOIN creation_job_conversations l ON l.workspace_id=a.workspace_id AND l.job_id=a.job_id WHERE a.workspace_id=? AND l.job_id IS NULL').all(workspaceId);
    if (legacy.some(j => !isCanvasRequest(j.request_payload))) this.ensureDefault(workspaceId);
    return this.db.prepare('SELECT * FROM creation_conversations WHERE workspace_id=? AND deleted_at IS NULL ORDER BY updated_at DESC,conversation_id').all(workspaceId).map(row => ({
      ...row,
      job_ids: this.db.prepare(`SELECT c.job_id FROM creation_job_conversations c LEFT JOIN hidden_creation_jobs h ON h.workspace_id=c.workspace_id AND h.job_id=c.job_id
        WHERE c.conversation_id=? AND h.job_id IS NULL`).all(row.conversation_id).map(j => j.job_id)
    }));
  }
  rename(workspaceId, id, title) {
    this.get(workspaceId, id);
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 80) throw Object.assign(new Error('标题需要 1～80 个字符'), {code:'INVALID_TITLE'});
    this.db.prepare('UPDATE creation_conversations SET title=?,auto_title=0,updated_at=? WHERE conversation_id=?').run(title.trim(), new Date().toISOString(), id);
    return this.get(workspaceId, id);
  }
  remove(workspaceId, id) {
    this.get(workspaceId, id);
    // Soft-delete only this presentation entity. Jobs, snapshots, assets and files remain intact.
    this.db.prepare('UPDATE creation_conversations SET deleted_at=? WHERE conversation_id=?').run(new Date().toISOString(), id);
    return this.list(workspaceId);
  }
  attach(workspaceId, id, jobId, prompt) {
    const row = this.db.prepare('SELECT * FROM creation_conversations WHERE workspace_id=? AND conversation_id=?').get(workspaceId, id);
    if (!row) throw Object.assign(new Error('对话不存在'), {code:'CONVERSATION_NOT_FOUND'});
    this.db.prepare('INSERT INTO creation_job_conversations(workspace_id,job_id,conversation_id) VALUES(?,?,?) ON CONFLICT(workspace_id,job_id) DO UPDATE SET conversation_id=excluded.conversation_id').run(workspaceId, jobId, id);
    this.db.prepare('UPDATE creation_conversations SET title=?,auto_title=0,updated_at=? WHERE conversation_id=?')
      .run(row.auto_title ? creationTitle(prompt) : row.title, new Date().toISOString(), id);
  }
  forJob(workspaceId, jobId) {
    this.ensureDefault(workspaceId);
    return this.db.prepare('SELECT conversation_id FROM creation_job_conversations WHERE workspace_id=? AND job_id=?').get(workspaceId, jobId)?.conversation_id;
  }
  visibleJobs(workspaceId, conversationId = null) {
    this.list(workspaceId);
    if (conversationId) this.get(workspaceId, conversationId);
    return this.db.prepare(`SELECT j.job_id,j.conversation_id FROM creation_job_conversations j JOIN creation_conversations c USING(conversation_id)
      LEFT JOIN hidden_creation_jobs h ON h.workspace_id=j.workspace_id AND h.job_id=j.job_id
      WHERE j.workspace_id=? AND c.deleted_at IS NULL AND h.job_id IS NULL ${conversationId ? 'AND j.conversation_id=?' : ''}`)
      .all(...(conversationId ? [workspaceId, conversationId] : [workspaceId]));
  }
}
