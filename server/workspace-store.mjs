import { migrateCreationConversations } from './creation-conversations.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { STATE_DIR } from './runtime.mjs';

const ROLES = new Set(['user', 'assistant', 'system', 'tool', 'director']);
const MESSAGE_TYPES = new Set(['text', 'image', 'video', 'tool', 'system', 'dialogue', 'action', 'creator_event']);
const MAX_CONTENT = 40000;
const MAX_NAME = 200;

function now() {
  return new Date().toISOString();
}

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function text(value, max = MAX_NAME, field = 'value') {
  if (typeof value !== 'string') throw err('INVALID_ARGUMENT', `${field} must be a string`);
  const t = value.trim();
  if (!t) throw err('INVALID_ARGUMENT', `${field} must not be empty`);
  if (t.length > max) throw err('INVALID_ARGUMENT', `${field} exceeds ${max} characters`);
  return t;
}

function int(value, min, max, field = 'value') {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw err('INVALID_ARGUMENT', `${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function jsonText(value, field = 'metadata') {
  if (value === undefined || value === null) return '{}';
  if (typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string') {
    try {
      JSON.parse(value);
      return value;
    } catch {
      throw err('INVALID_ARGUMENT', `${field} must be valid JSON`);
    }
  }
  throw err('INVALID_ARGUMENT', `${field} must be a JSON object`);
}

/**
 * Prompt presets carry one SQLite flag, so normalise it for the API.
 *
 * `active` is used by 画风包 only: the one style pack that keeps being appended
 * to 文生图 prompts until the user switches it off. 改图提示词包 (scope 'edit')
 * is a one-shot template and is never active.
 */
function presetRow(row) {
  if (!row) return row;
  return { ...row, active: row.active === 1 };
}

function assetSafeSelect() {
  return `a.asset_id, a.name, a.type, a.width, a.height, a.duration, a.prompt, a.workflow, a.created_at`;
}

/** Product surfaces that must not share logical context. */
export const WORKSPACE_SCOPES = ['work', 'system_test'];

/** Throws unless `value` is a known scope; never silently falls back to work. */
export function workspaceScope(value) {
  const scope = String(value ?? '').trim();
  if (!WORKSPACE_SCOPES.includes(scope)) {
    throw err('INVALID_SCOPE', `scope must be one of ${WORKSPACE_SCOPES.join(', ')}`);
  }
  return scope;
}

export class WorkspaceStore {
  constructor(dbFile = path.join(STATE_DIR, 'assets.sqlite')) {
    this.dbFile = dbFile;
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    this.db = new DatabaseSync(dbFile);
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=10000;

      CREATE TABLE IF NOT EXISTS schema_migrations(
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      -- Minimal assets shadow table for fresh/temporary databases only.
      -- CREATE TABLE IF NOT EXISTS never modifies the existing Stage 1 assets table.
      -- source_scope is owned by assets.mjs (it adds the column when it opens a
      -- real database); it is mirrored here so a temporary database behaves like
      -- production instead of failing a scope lookup on a missing column.
      CREATE TABLE IF NOT EXISTS assets(
        asset_id TEXT PRIMARY KEY,
        name TEXT,
        type TEXT,
        width INTEGER,
        height INTEGER,
        duration REAL,
        prompt TEXT DEFAULT '',
        workflow TEXT DEFAULT '',
        created_at TEXT,
        last_used_at TEXT,
        source_scope TEXT
      );
    `);
    this.applyMigrations();
  }

  ensureColumn(table, column, ddl) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!cols.includes(column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }

  applyMigrations() {
    const migrations = [
      {
        version: 1,
        name: 'stage2-shared-workspace',
        up: (db) => {
          db.exec(`
            CREATE TABLE IF NOT EXISTS workspaces(
              workspace_id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              active_provider TEXT NOT NULL DEFAULT 'mock-qwen',
              last_provider TEXT,
              metadata_json TEXT NOT NULL DEFAULT '{}'
            );

            CREATE TABLE IF NOT EXISTS conversations(
              conversation_id TEXT PRIMARY KEY,
              workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
              title TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              summary TEXT
            );

            CREATE TABLE IF NOT EXISTS messages(
              message_id TEXT PRIMARY KEY,
              conversation_id TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
              role TEXT NOT NULL,
              content TEXT NOT NULL,
              message_type TEXT NOT NULL DEFAULT 'text',
              provider TEXT,
              status TEXT NOT NULL DEFAULT 'completed',
              asset_id TEXT,
              metadata_json TEXT NOT NULL DEFAULT '{}',
              created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS workspace_selected_assets(
              workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
              asset_id TEXT NOT NULL,
              position INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL,
              PRIMARY KEY(workspace_id, asset_id)
            );

            CREATE TABLE IF NOT EXISTS workspace_recent_assets(
              workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
              asset_id TEXT NOT NULL,
              used_at TEXT NOT NULL,
              created_at TEXT NOT NULL,
              PRIMARY KEY(workspace_id, asset_id)
            );

            CREATE TABLE IF NOT EXISTS workspace_active_jobs(
              workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
              job_id TEXT NOT NULL,
              created_at TEXT NOT NULL,
              PRIMARY KEY(workspace_id, job_id)
            );

            CREATE TABLE IF NOT EXISTS workspace_handoffs(
              handoff_id TEXT PRIMARY KEY,
              workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
              from_provider TEXT,
              to_provider TEXT NOT NULL,
              reason TEXT,
              context_json TEXT NOT NULL,
              created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS provider_sessions(
              provider_id TEXT NOT NULL,
              workspace_id TEXT NOT NULL,
              conversation_id TEXT NOT NULL,
              external_session_id TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              PRIMARY KEY(provider_id, conversation_id)
            );

            CREATE INDEX IF NOT EXISTS conversations_workspace ON conversations(workspace_id);
            CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, created_at);
            CREATE INDEX IF NOT EXISTS selected_assets_workspace ON workspace_selected_assets(workspace_id);
            CREATE INDEX IF NOT EXISTS recent_assets_workspace ON workspace_recent_assets(workspace_id);
            CREATE INDEX IF NOT EXISTS active_jobs_workspace ON workspace_active_jobs(workspace_id);
            CREATE INDEX IF NOT EXISTS handoffs_workspace ON workspace_handoffs(workspace_id);
          `);
        }
      },
      {
        version: 5,
        name: 'phase-d-realuse-workspace-scope',
        up: () => {
          // Separate creation workspaces from test fixtures so acceptance data
          // never mixes with the user's own library.
          this.ensureColumn('workspaces', 'scope', "TEXT NOT NULL DEFAULT 'work'");
          this.db.exec('CREATE INDEX IF NOT EXISTS workspaces_scope ON workspaces(scope, updated_at DESC)');
          this.db.exec(`
            UPDATE workspaces SET scope='system_test'
              WHERE name LIKE 'PhaseB-%' OR name LIKE 'PhaseB2-%';
          `);
        }
      },
      {
        version: 6,
        name: 'work-creation-history-and-prompt-presets',
        up: (db) => {
          db.exec(`
            CREATE TABLE IF NOT EXISTS hidden_creation_jobs(
              workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
              job_id TEXT NOT NULL,
              hidden_at TEXT NOT NULL,
              PRIMARY KEY(workspace_id, job_id)
            );

            CREATE TABLE IF NOT EXISTS prompt_presets(
              id TEXT PRIMARY KEY,
              workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
              name TEXT NOT NULL,
              prompt TEXT NOT NULL,
              scope TEXT NOT NULL CHECK(scope IN ('all','image','edit')),
              apply_mode TEXT NOT NULL CHECK(apply_mode IN ('append','replace')),
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS prompt_presets_workspace
              ON prompt_presets(workspace_id, updated_at DESC);
          `);
        }
      },
      {
        version: 7,
        name: 'style-pack-active',
        up: (db) => {
          // Which 画风包 is currently mounted, per workspace. Only one row of a
          // given scope may carry it; deleting that row falls back to 未启用.
          db.exec(`
            ALTER TABLE prompt_presets ADD COLUMN active INTEGER NOT NULL DEFAULT 0;
          `);
        }
      }
      ,{ version: 8, name: 'desktop-creation-conversations', up: migrateCreationConversations }
      ,{
        version: 9,
        name: 'unified-image-and-video-directives',
        up: (db) => {
          // Rebuild only to widen SQLite's CHECK constraint. Copy every row and
          // preserve identity, timestamps and activation, including legacy edit data.
          db.exec(`
            CREATE TABLE prompt_presets_v9(
              id TEXT PRIMARY KEY,
              workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
              name TEXT NOT NULL,
              prompt TEXT NOT NULL,
              scope TEXT NOT NULL CHECK(scope IN ('all','image','edit','video')),
              apply_mode TEXT NOT NULL CHECK(apply_mode IN ('append','replace')),
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              active INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO prompt_presets_v9
              SELECT id,workspace_id,name,prompt,
                CASE WHEN scope='edit' THEN 'image' ELSE scope END,
                CASE WHEN scope='edit' THEN 'append' ELSE apply_mode END,
                created_at,updated_at,active FROM prompt_presets;
            DROP TABLE prompt_presets;
            ALTER TABLE prompt_presets_v9 RENAME TO prompt_presets;
            CREATE INDEX prompt_presets_workspace ON prompt_presets(workspace_id, updated_at DESC);
          `);
        }
      }
    ];

    for (const migration of migrations) {
      const applied = this.db.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(migration.version);
      if (applied) continue;
      this.db.exec('BEGIN');
      try {
        migration.up(this.db);
        this.db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)')
          .run(migration.version, migration.name, now());
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
  }

  close() {
    this.db.close();
  }

  hideCreationJob(workspaceId, jobId) {
    this.getWorkspace(workspaceId);
    const linked = this.db.prepare('SELECT 1 FROM workspace_active_jobs WHERE workspace_id=? AND job_id=?').get(workspaceId, jobId);
    if (!linked) throw err('JOB_NOT_FOUND', `Job ${jobId} is not part of workspace ${workspaceId}`);
    this.db.prepare('INSERT OR REPLACE INTO hidden_creation_jobs(workspace_id,job_id,hidden_at) VALUES(?,?,?)')
      .run(workspaceId, jobId, now());
    return true;
  }

  getHiddenCreationJobIds(workspaceId) {
    this.getWorkspace(workspaceId);
    return this.db.prepare('SELECT job_id FROM hidden_creation_jobs WHERE workspace_id=?').all(workspaceId).map(row => row.job_id);
  }

  listPromptPresets(workspaceId) {
    this.getWorkspace(workspaceId);
    return this.db.prepare('SELECT id,name,prompt,scope,apply_mode,active,created_at,updated_at FROM prompt_presets WHERE workspace_id=? ORDER BY updated_at DESC,id')
      .all(workspaceId)
      .map(presetRow);
  }

  /** Image (all/image/edit) and video each have an independent active directive. */
  clearActivePresets(workspaceId, scope) {
    this.db.prepare(`UPDATE prompt_presets SET active=0 WHERE workspace_id=? AND scope ${scope === 'video' ? '=' : '!='} 'video' AND active=1`)
      .run(workspaceId);
  }

  createPromptPreset(workspaceId, input) {
    this.getWorkspace(workspaceId);
    const id = randomUUID();
    const stamp = now();
    const name = text(input.name, 80, 'name');
    const prompt = text(input.prompt, MAX_CONTENT, 'prompt');
    const scope = ['all', 'image', 'edit', 'video'].includes(input.scope) ? input.scope : 'all';
    const applyMode = ['append', 'replace'].includes(input.apply_mode) ? input.apply_mode : 'append';
    const active = input.active === true ? 1 : 0;
    // Activation replaces the previous choice within the same image/video group.
    if (active) this.clearActivePresets(workspaceId, scope);
    this.db.prepare('INSERT INTO prompt_presets(id,workspace_id,name,prompt,scope,apply_mode,active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, workspaceId, name, prompt, scope, applyMode, active, stamp, stamp);
    return presetRow(this.db.prepare('SELECT id,name,prompt,scope,apply_mode,active,created_at,updated_at FROM prompt_presets WHERE id=?').get(id));
  }

  updatePromptPreset(workspaceId, presetId, input) {
    const current = this.db.prepare('SELECT * FROM prompt_presets WHERE id=? AND workspace_id=?').get(presetId, workspaceId);
    if (!current) throw err('PROMPT_PRESET_NOT_FOUND', `Prompt preset ${presetId} not found`);
    const name = input.name === undefined ? current.name : text(input.name, 80, 'name');
    const prompt = input.prompt === undefined ? current.prompt : text(input.prompt, MAX_CONTENT, 'prompt');
    const scope = input.scope === undefined ? current.scope : input.scope;
    const applyMode = input.apply_mode === undefined ? current.apply_mode : input.apply_mode;
    const active = input.active === undefined ? current.active : (input.active ? 1 : 0);
    if (!['all', 'image', 'edit', 'video'].includes(scope)) throw err('INVALID_ARGUMENT', 'scope must be all, image, edit or video');
    if (!['append', 'replace'].includes(applyMode)) throw err('INVALID_ARGUMENT', 'apply_mode must be append or replace');
    // Switching directives clears only the matching group.
    if (active) this.clearActivePresets(workspaceId, scope);
    this.db.prepare('UPDATE prompt_presets SET name=?,prompt=?,scope=?,apply_mode=?,active=?,updated_at=? WHERE id=? AND workspace_id=?')
      .run(name, prompt, scope, applyMode, active, now(), presetId, workspaceId);
    return presetRow(this.db.prepare('SELECT id,name,prompt,scope,apply_mode,active,created_at,updated_at FROM prompt_presets WHERE id=?').get(presetId));
  }

  deletePromptPreset(workspaceId, presetId) {
    const result = this.db.prepare('DELETE FROM prompt_presets WHERE id=? AND workspace_id=?').run(presetId, workspaceId);
    if (!result.changes) throw err('PROMPT_PRESET_NOT_FOUND', `Prompt preset ${presetId} not found`);
    return true;
  }

  // ------------------------------------------------------------------ workspaces
  createWorkspace({ name = '未命名工作区', active_provider = 'mock-qwen', metadata = {}, scope = 'work' } = {}) {
    const workspaceId = randomUUID();
    const createdAt = now();
    const resolvedScope = workspaceScope(scope);
    this.db.prepare(`
      INSERT INTO workspaces(workspace_id,name,created_at,updated_at,active_provider,last_provider,metadata_json,scope)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(
      workspaceId,
      text(name, MAX_NAME, 'name'),
      createdAt,
      createdAt,
      text(active_provider, 64, 'active_provider'),
      null,
      jsonText(metadata),
      resolvedScope
    );
    return this.getWorkspace(workspaceId);
  }

  getWorkspaceRaw(workspaceId) {
    return this.db.prepare('SELECT * FROM workspaces WHERE workspace_id=?').get(workspaceId);
  }

  getWorkspace(workspaceId) {
    const row = this.getWorkspaceRaw(workspaceId);
    if (!row) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`);
    return {
      workspace_id: row.workspace_id,
      name: row.name,
      scope: row.scope || 'work',
      created_at: row.created_at,
      updated_at: row.updated_at,
      active_provider: row.active_provider,
      last_provider: row.last_provider,
      metadata: JSON.parse(row.metadata_json || '{}'),
      selected_assets: this.getSelectedAssets(workspaceId),
      recent_assets: this.getRecentAssets(workspaceId),
      active_jobs: this.getActiveJobs(workspaceId),
      last_handoff: this.getLastHandoff(workspaceId)
    };
  }

  listWorkspaces({ limit = 20, offset = 0, scope = null } = {}) {
    int(limit, 1, 100, 'limit');
    int(offset, 0, 100000, 'offset');
    const resolved = scope === null || scope === undefined || scope === '' ? null : workspaceScope(scope);
    const rows = resolved
      ? this.db.prepare(`
          SELECT workspace_id,name,scope,created_at,updated_at,active_provider,last_provider,metadata_json
          FROM workspaces WHERE scope=? ORDER BY updated_at DESC,created_at DESC LIMIT ? OFFSET ?
        `).all(resolved, limit + 1, offset)
      : this.db.prepare(`
          SELECT workspace_id,name,scope,created_at,updated_at,active_provider,last_provider,metadata_json
          FROM workspaces ORDER BY updated_at DESC,created_at DESC LIMIT ? OFFSET ?
        `).all(limit + 1, offset);
    return {
      workspaces: rows.slice(0, limit).map(r => ({
        workspace_id: r.workspace_id,
        name: r.name,
        scope: r.scope || 'work',
        created_at: r.created_at,
        updated_at: r.updated_at,
        active_provider: r.active_provider,
        last_provider: r.last_provider,
        metadata: JSON.parse(r.metadata_json || '{}')
      })),
      limit,
      offset,
      has_more: rows.length > limit
    };
  }

  markProviderUsed(workspaceId, providerId) {
    const current = this.getWorkspaceRaw(workspaceId);
    if (!current) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`);
    text(providerId, 64, 'provider_id');
    this.db.prepare('UPDATE workspaces SET last_provider=?, updated_at=? WHERE workspace_id=?')
      .run(providerId, now(), workspaceId);
    return this.getWorkspace(workspaceId);
  }

  updateWorkspace(workspaceId, { name, active_provider, metadata } = {}) {
    const current = this.getWorkspaceRaw(workspaceId);
    if (!current) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`);
    this.db.prepare(`
      UPDATE workspaces SET
        name=?, active_provider=?, metadata_json=?, updated_at=?
      WHERE workspace_id=?
    `).run(
      name !== undefined ? text(name, MAX_NAME, 'name') : current.name,
      active_provider !== undefined ? text(active_provider, 64, 'active_provider') : current.active_provider,
      metadata !== undefined ? jsonText(metadata) : current.metadata_json,
      now(),
      workspaceId
    );
    return this.getWorkspace(workspaceId);
  }

  getCreationPreferences(workspaceId) {
    const ws = this.getWorkspace(workspaceId);
    return ws.metadata?.creation_preferences || null;
  }

  saveCreationPreferences(workspaceId, preferences) {
    const ws = this.getWorkspace(workspaceId);
    const metadata = {
      ...(ws.metadata || {}),
      creation_preferences: preferences
    };
    return this.updateWorkspace(workspaceId, { metadata });
  }

  setActiveProvider(workspaceId, toProvider, { fromProvider = null, reason = 'user_switch', context = null } = {}) {
    const current = this.getWorkspaceRaw(workspaceId);
    if (!current) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`);
    toProvider = text(toProvider, 64, 'to_provider');
    const from = fromProvider || current.active_provider;
    const createdAt = now();
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`
        UPDATE workspaces SET active_provider=?, last_provider=?, updated_at=? WHERE workspace_id=?
      `).run(toProvider, from, createdAt, workspaceId);
      this.db.prepare(`
        INSERT INTO workspace_handoffs(handoff_id,workspace_id,from_provider,to_provider,reason,context_json,created_at)
        VALUES(?,?,?,?,?,?,?)
      `).run(
        randomUUID(), workspaceId, from, toProvider,
        reason ? text(reason, 200, 'reason') : null,
        JSON.stringify(context || {}),
        createdAt
      );
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return {
      workspace: this.getWorkspace(workspaceId),
      handoff: this.getLastHandoff(workspaceId)
    };
  }

  // ------------------------------------------------------------------ assets in workspace
  assertAssetExists(assetId) {
    text(assetId, 64, 'asset_id');
    const row = this.db.prepare('SELECT 1 FROM assets WHERE asset_id=?').get(assetId);
    if (!row) throw err('ASSET_NOT_FOUND', `Asset ${assetId} is not in the index`);
    return assetId;
  }

  /**
   * Which asset scopes a workspace may carry in its own selected/recent lists.
   *
   * Different surfaces (work / system_test) must not see each other's files.
   * `unscoped` (provenance unproven) and `system` stay universally usable so
   * real user output is never stranded.
   */
  allowedAssetScopes(workspaceId) {
    const row = this.getWorkspaceRaw(workspaceId);
    if (!row) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`);
    const own = row.scope || 'work';
    return new Set([own, 'unscoped', 'system']);
  }

  /** True when the assets table carries the scope column assets.mjs owns. */
  _assetsHaveScope() {
    if (this._assetsScopeColumn === undefined) {
      const cols = this.db.prepare('PRAGMA table_info(assets)').all().map(c => c.name);
      this._assetsScopeColumn = cols.includes('source_scope');
    }
    return this._assetsScopeColumn;
  }

  /** Rejects an asset whose scope does not belong to this workspace. */
  assertAssetInScope(workspaceId, assetId) {
    const allowed = this.allowedAssetScopes(workspaceId);
    // A database that never saw assets.mjs has no scope column at all; every
    // asset in it is then provenance-unknown, which is universally usable.
    if (!this._assetsHaveScope()) return;
    const row = this.db.prepare('SELECT source_scope, name FROM assets WHERE asset_id=?').get(assetId);
    if (!row) return;
    const assetScope = row.source_scope || 'unscoped';
    if (!allowed.has(assetScope)) {
      throw err('ASSET_SCOPE_MISMATCH', `Asset ${assetId} belongs to scope '${assetScope}' and cannot be attached to a '${this.getWorkspaceRaw(workspaceId).scope || 'work'}' workspace`);
    }
  }

  selectAssets(workspaceId, assetIds) {
    if (!this.getWorkspaceRaw(workspaceId)) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`);
    if (!Array.isArray(assetIds) || assetIds.length > 100) throw err('INVALID_ARGUMENT', 'asset_ids must be an array with at most 100 entries');
    const unique = [...new Set(assetIds.map(id => text(id, 64, 'asset_id')))];
    for (const assetId of unique) this.assertAssetInScope(workspaceId, assetId);
    const createdAt = now();
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM workspace_selected_assets WHERE workspace_id=?').run(workspaceId);
      const insert = this.db.prepare(`
        INSERT INTO workspace_selected_assets(workspace_id,asset_id,position,created_at)
        VALUES(?,?,?,?)
      `);
      unique.forEach((assetId, index) => insert.run(workspaceId, assetId, index, createdAt));
      this.db.prepare('UPDATE workspaces SET updated_at=? WHERE workspace_id=?').run(createdAt, workspaceId);
      const recents = this.db.prepare(`
        INSERT INTO workspace_recent_assets(workspace_id,asset_id,used_at,created_at)
        VALUES(?,?,?,?)
        ON CONFLICT(workspace_id,asset_id) DO UPDATE SET used_at=excluded.used_at
      `);
      unique.forEach(assetId => recents.run(workspaceId, assetId, createdAt, createdAt));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.getSelectedAssets(workspaceId);
  }

  getSelectedAssets(workspaceId) {
    const rows = this.db.prepare(`
      SELECT w.position, w.created_at AS selected_at, ${assetSafeSelect()}
      FROM workspace_selected_assets w LEFT JOIN assets a ON a.asset_id=w.asset_id
      WHERE w.workspace_id=? ORDER BY w.position
    `).all(workspaceId);
    return rows.map(r => ({
      asset_id: r.asset_id,
      position: r.position,
      selected_at: r.selected_at,
      asset: r.asset_id ? {
        asset_id: r.asset_id,
        name: r.name,
        type: r.type,
        width: r.width,
        height: r.height,
        duration: r.duration,
        prompt: r.prompt,
        workflow: r.workflow,
        created_at: r.created_at
      } : null
    }));
  }

  recordRecentAssets(workspaceId, assetIds) {
    if (!this.getWorkspaceRaw(workspaceId)) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`);
    if (!Array.isArray(assetIds)) throw err('INVALID_ARGUMENT', 'asset_ids must be an array');
    const unique = [...new Set(assetIds.map(id => text(id, 64, 'asset_id')))];
    for (const assetId of unique) this.assertAssetInScope(workspaceId, assetId);
    const usedAt = now();
    const insert = this.db.prepare(`
      INSERT INTO workspace_recent_assets(workspace_id,asset_id,used_at,created_at)
      VALUES(?,?,?,?)
      ON CONFLICT(workspace_id,asset_id) DO UPDATE SET used_at=excluded.used_at
    `);
    this.db.exec('BEGIN');
    try {
      for (const assetId of unique) insert.run(workspaceId, assetId, usedAt, usedAt);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.getRecentAssets(workspaceId);
  }

  getRecentAssets(workspaceId, limit = 20) {
    int(limit, 1, 100, 'limit');
    const rows = this.db.prepare(`
      SELECT w.used_at, ${assetSafeSelect()}
      FROM workspace_recent_assets w LEFT JOIN assets a ON a.asset_id=w.asset_id
      WHERE w.workspace_id=? ORDER BY w.used_at DESC LIMIT ?
    `).all(workspaceId, limit);
    return rows.map(r => ({
      asset_id: r.asset_id,
      used_at: r.used_at,
      asset: r.asset_id ? {
        asset_id: r.asset_id,
        name: r.name,
        type: r.type,
        width: r.width,
        height: r.height,
        duration: r.duration,
        prompt: r.prompt,
        workflow: r.workflow,
        created_at: r.created_at
      } : null
    }));
  }

  addActiveJob(workspaceId, jobId) {
    if (!this.getWorkspaceRaw(workspaceId)) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`);
    text(jobId, 64, 'job_id');
    this.db.prepare(`
      INSERT OR IGNORE INTO workspace_active_jobs(workspace_id,job_id,created_at) VALUES(?,?,?)
    `).run(workspaceId, jobId, now());
    return this.getActiveJobs(workspaceId);
  }

  removeActiveJob(workspaceId, jobId) {
    text(jobId, 64, 'job_id');
    this.db.prepare('DELETE FROM workspace_active_jobs WHERE workspace_id=? AND job_id=?').run(workspaceId, jobId);
    return this.getActiveJobs(workspaceId);
  }

  getActiveJobs(workspaceId) {
    return this.db.prepare(`
      SELECT job_id, created_at AS added_at FROM workspace_active_jobs
      WHERE workspace_id=? ORDER BY created_at DESC
    `).all(workspaceId);
  }

  getLastHandoff(workspaceId) {
    const row = this.db.prepare(`
      SELECT * FROM workspace_handoffs WHERE workspace_id=? ORDER BY created_at DESC, handoff_id DESC LIMIT 1
    `).get(workspaceId);
    if (!row) return null;
    return {
      handoff_id: row.handoff_id,
      workspace_id: row.workspace_id,
      from_provider: row.from_provider,
      to_provider: row.to_provider,
      reason: row.reason,
      context: JSON.parse(row.context_json || '{}'),
      created_at: row.created_at
    };
  }

  // ------------------------------------------------------------------ conversations
  createConversation({ workspace_id, title = null, summary = null } = {}) {
    if (!this.getWorkspaceRaw(workspace_id)) throw err('WORKSPACE_NOT_FOUND', `Workspace ${workspace_id} not found`);
    const conversationId = randomUUID();
    const createdAt = now();
    this.db.prepare(`
      INSERT INTO conversations(conversation_id,workspace_id,title,created_at,updated_at,summary)
      VALUES(?,?,?,?,?,?)
    `).run(
      conversationId,
      workspace_id,
      title ? text(title, 200, 'title') : null,
      createdAt,
      createdAt,
      summary ? text(summary, 4000, 'summary') : null
    );
    this.db.prepare('UPDATE workspaces SET updated_at=? WHERE workspace_id=?').run(createdAt, workspace_id);
    return this.getConversation(conversationId);
  }

  getConversationRaw(conversationId) {
    return this.db.prepare('SELECT * FROM conversations WHERE conversation_id=?').get(conversationId);
  }

  getConversation(conversationId) {
    const row = this.getConversationRaw(conversationId);
    if (!row) throw err('CONVERSATION_NOT_FOUND', `Conversation ${conversationId} not found`);
    return {
      conversation_id: row.conversation_id,
      workspace_id: row.workspace_id,
      title: row.title,
      created_at: row.created_at,
      updated_at: row.updated_at,
      summary: row.summary,
      message_count: this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?').get(conversationId).n
    };
  }

  listConversations(workspaceId, { limit = 50, offset = 0 } = {}) {
    int(limit, 1, 100, 'limit');
    int(offset, 0, 100000, 'offset');
    const rows = this.db.prepare(`
      SELECT conversation_id,workspace_id,title,created_at,updated_at,summary
      FROM conversations WHERE workspace_id=? ORDER BY updated_at DESC,created_at DESC LIMIT ? OFFSET ?
    `).all(workspaceId, limit + 1, offset);
    return {
      conversations: rows.slice(0, limit).map(r => ({
        ...r,
        message_count: this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?').get(r.conversation_id).n
      })),
      limit,
      offset,
      has_more: rows.length > limit
    };
  }

  updateConversation(conversationId, { title, summary } = {}) {
    const current = this.getConversationRaw(conversationId);
    if (!current) throw err('CONVERSATION_NOT_FOUND', `Conversation ${conversationId} not found`);
    this.db.prepare(`
      UPDATE conversations SET title=?, summary=?, updated_at=? WHERE conversation_id=?
    `).run(
      title !== undefined ? (title ? text(title, 200, 'title') : null) : current.title,
      summary !== undefined ? (summary ? text(summary, 4000, 'summary') : null) : current.summary,
      now(),
      conversationId
    );
    return this.getConversation(conversationId);
  }

  // ------------------------------------------------------------------ messages
  appendMessage({
    conversation_id,
    role,
    content,
    message_type = 'text',
    provider = null,
    status = 'completed',
    asset_id = null,
    metadata = {}
  } = {}) {
    const conversation = this.getConversationRaw(conversation_id);
    if (!conversation) throw err('CONVERSATION_NOT_FOUND', `Conversation ${conversation_id} not found`);
    if (!ROLES.has(role)) throw err('INVALID_ROLE', `role must be one of ${[...ROLES].join(', ')}`);
    if (!MESSAGE_TYPES.has(message_type)) throw err('INVALID_MESSAGE_TYPE', `message_type must be one of ${[...MESSAGE_TYPES].join(', ')}`);
    if (!['completed', 'error', 'streaming'].includes(status)) throw err('INVALID_STATUS', 'status must be completed, error or streaming');

    let storedContent;
    if (typeof content === 'string') {
      storedContent = content;
    } else {
      storedContent = JSON.stringify(content);
    }
    if (storedContent.length > MAX_CONTENT) throw err('CONTENT_TOO_LARGE', `content exceeds ${MAX_CONTENT} characters`);
    if ((message_type === 'image' || message_type === 'video') && !asset_id) {
      throw err('ASSET_ID_REQUIRED', `${message_type} messages require asset_id`);
    }
    if (asset_id) text(asset_id, 64, 'asset_id');

    const messageId = randomUUID();
    const createdAt = now();
    this.db.prepare(`
      INSERT INTO messages(
        message_id,conversation_id,role,content,message_type,provider,status,asset_id,metadata_json,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(
      messageId, conversation_id, role, storedContent, message_type,
      provider ? text(provider, 64, 'provider') : null,
      status, asset_id, jsonText(metadata), createdAt
    );
    this.db.prepare('UPDATE conversations SET updated_at=? WHERE conversation_id=?').run(createdAt, conversation_id);
    this.db.prepare('UPDATE workspaces SET updated_at=? WHERE workspace_id=?').run(createdAt, conversation.workspace_id);
    return this.getMessage(messageId);
  }

  serializeMessage(row) {
    if (!row) return null;
    let content = row.content;
    if (row.message_type === 'image' || row.message_type === 'video' || row.message_type === 'tool') {
      try { content = JSON.parse(row.content); } catch { content = { raw: row.content }; }
    }
    return {
      message_id: row.message_id,
      conversation_id: row.conversation_id,
      role: row.role,
      type: row.message_type,
      message_type: row.message_type,
      content,
      provider: row.provider,
      status: row.status,
      asset_id: row.asset_id,
      metadata: JSON.parse(row.metadata_json || '{}'),
      created_at: row.created_at
    };
  }

  getMessage(messageId) {
    const row = this.db.prepare('SELECT * FROM messages WHERE message_id=?').get(messageId);
    if (!row) throw err('MESSAGE_NOT_FOUND', `Message ${messageId} not found`);
    return this.serializeMessage(row);
  }

  listMessages({ conversation_id, limit = 50, before = null } = {}) {
    int(limit, 1, 1000, 'limit');
    if (!this.getConversationRaw(conversation_id)) throw err('CONVERSATION_NOT_FOUND', `Conversation ${conversation_id} not found`);
    let rows;
    if (before) {
      const beforeRow = this.db.prepare('SELECT rowid FROM messages WHERE message_id=?').get(before);
      if (!beforeRow) throw err('MESSAGE_NOT_FOUND', `Message ${before} not found`);
      rows = this.db.prepare(`
        SELECT * FROM messages WHERE conversation_id=? AND rowid < ?
        ORDER BY rowid DESC LIMIT ?
      `).all(conversation_id, beforeRow.rowid, limit + 1);
    } else {
      rows = this.db.prepare(`
        SELECT * FROM messages WHERE conversation_id=?
        ORDER BY rowid DESC LIMIT ?
      `).all(conversation_id, limit + 1);
    }
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    return {
      messages: page.map(r => this.serializeMessage(r)),
      limit,
      has_more: hasMore,
      next_before: hasMore ? page[0]?.message_id : null
    };
  }

  listRecentMessages(conversationId, limit = 20) {
    int(limit, 1, 100, 'limit');
    const rows = this.db.prepare(`
      SELECT * FROM messages WHERE conversation_id=? ORDER BY rowid DESC LIMIT ?
    `).all(conversationId, limit);
    return rows.reverse().map(r => this.serializeMessage(r));
  }

  // ------------------------------------------------------------------ provider sessions
  getProviderSession(providerId, conversationId) {
    return this.db.prepare(`
      SELECT * FROM provider_sessions WHERE provider_id=? AND conversation_id=?
    `).get(providerId, conversationId);
  }

  setProviderSession({ provider_id, workspace_id, conversation_id, external_session_id }) {
    text(provider_id, 64, 'provider_id');
    text(workspace_id, 64, 'workspace_id');
    text(conversation_id, 64, 'conversation_id');
    const createdAt = now();
    this.db.prepare(`
      INSERT INTO provider_sessions(provider_id,workspace_id,conversation_id,external_session_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(provider_id,conversation_id) DO UPDATE SET
        external_session_id=excluded.external_session_id,
        workspace_id=excluded.workspace_id,
        updated_at=excluded.updated_at
    `).run(provider_id, workspace_id, conversation_id, external_session_id || null, createdAt, createdAt);
    return this.getProviderSession(provider_id, conversation_id);
  }
}
