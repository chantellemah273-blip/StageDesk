import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { ROOT, INPUTS_DIR, OUTPUTS_DIR, STATE_DIR, PYTHON_BIN, FFMPEG_BIN } from './runtime.mjs';
import { kreaModelById } from './krea-registry.mjs';
import { initAssetLibrary } from './asset-library.mjs';
import { imageModelName } from './creation-sampling.mjs';

export const ASSET_ROOTS = [
  INPUTS_DIR,
  OUTPUTS_DIR
];

const EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.mp4', '.mov', '.webm', '.mkv', '.avi']);
const VIDEO = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi']);
export const AUDIO_MIME = Object.freeze({
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg'
});
for (const extension of Object.keys(AUDIO_MIME)) EXT.add(extension);
const execute = promisify(execFile);

async function wavDuration(file, size) {
  const fd = await fs.open(file, 'r');
  try {
    const header = Buffer.alloc(12);
    if ((await fd.read(header, 0, 12, 0)).bytesRead < 12 ||
      header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8) !== 'WAVE') return null;
    let byteRate;
    let audioBytes;
    for (let offset = 12, chunks = 0; offset + 8 <= size && chunks < 1024; chunks++) {
      if ((await fd.read(header, 0, 8, offset)).bytesRead < 8) break;
      const kind = header.toString('ascii', 0, 4);
      const length = header.readUInt32LE(4);
      if (offset + 8 + length > size) return null;
      if (kind === 'data') audioBytes = length;
      if (kind === 'fmt ' && length >= 16) {
        if ((await fd.read(header, 0, 12, offset + 8)).bytesRead < 12) break;
        byteRate = header.readUInt32LE(8);
      }
      if (byteRate > 0 && audioBytes > 0) return audioBytes / byteRate;
      offset += 8 + length + (length % 2);
    }
    return null;
  } finally { await fd.close(); }
}

async function probeAudioDuration(file, size) {
  if (path.extname(file).toLowerCase() === '.wav') {
    const duration = await wavDuration(file, size).catch(() => null);
    if (duration > 0) return { duration, duration_source: 'wav_header' };
  }
  const options = { timeout: 5000, windowsHide: true, maxBuffer: 256 * 1024 };
  try {
    const { stdout } = await execute(process.env.FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file
    ], options);
    const duration = Number(stdout.trim());
    if (Number.isFinite(duration) && duration > 0) return { duration, duration_source: 'ffprobe' };
  } catch {}
  // The bundled imageio FFmpeg can be present without a separate ffprobe.
  const stderr = await execute(FFMPEG_BIN, ['-hide_banner', '-nostdin', '-i', file], options)
    .then(result => result.stderr, error => error.stderr ?? '');
  const match = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(stderr);
  return match ? { duration: +match[1] * 3600 + +match[2] * 60 + +match[3], duration_source: 'ffmpeg' } : {};
}

/** Scopes a single asset can belong to. */
export const ASSET_SCOPES = ['work', 'system_test', 'system', 'unscoped'];
/**
 * Values accepted by the `scope` query argument.
 * `archive` means "everything" and exists so the library and the tool loop can
 * still reach test fixtures without polluting the default view.
 */
export const ASSET_SCOPE_FILTERS = [...ASSET_SCOPES, 'archive'];
/**
 * What the Work asset library shows when no scope is requested.
 *
 * Only `work`. Acceptance fixtures (`system_test`) and app-shipped content
 * (`system`) are excluded too.
 *
 * `unscoped` holds pre-existing assets whose provenance could not be proven.
 * Those are real user files and must never be deleted, but they are NOT part of
 * the default Work listing either -- they stay reachable by explicit
 * `?scope=unscoped` and by `?scope=archive` so nothing is lost. The main agent
 * backfills provable ones into `work`.
 */
export const DEFAULT_VISIBLE_SCOPES = ['work'];

/**
 * Scope for an asset indexed without an explicit one.
 *
 * `work` rather than `unscoped`: the default-visible listing is `['work']`, so
 * defaulting to `unscoped` would silently produce assets that exist in the DB
 * but can never appear in the user's library. Test callers pass an explicit
 * scope; anything that does not is user work content by definition.
 */
export const DEFAULT_INDEX_SCOPE = 'work';

/** Returns a stored scope, or null when the caller passed nothing. */
export function normalizeScope(value) {
  if (value === undefined || value === null || value === '') return null;
  const scope = String(value).trim();
  if (!ASSET_SCOPES.includes(scope)) throw new Error(`INVALID_SCOPE: ${scope}`);
  return scope;
}

/** Coerces a stored scope to a known value, treating null as the index default. */
export function readScope(columnValue) {
  if (columnValue === undefined || columnValue === null || columnValue === '') return DEFAULT_INDEX_SCOPE;
  const scope = String(columnValue).trim();
  return ASSET_SCOPES.includes(scope) ? scope : DEFAULT_INDEX_SCOPE;
}

/** Returns a validated scope filter, defaulting to the hidden-by-default view. */
export function normalizeScopeFilter(value) {
  if (value === undefined || value === null || value === '') return { scopes: DEFAULT_VISIBLE_SCOPES };
  const filter = String(value).trim();
  if (filter === 'archive') return { scopes: null };
  if (!ASSET_SCOPES.includes(filter)) throw new Error(`INVALID_SCOPE_FILTER: ${filter}`);
  return { scopes: [filter] };
}

const normalize = s => String(s || '').normalize('NFKC').toLowerCase();
const text = (v, max = 200) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error('INVALID_TEXT');
  return v.trim();
};
const within = (p, r) => {
  const rel = path.relative(r, p);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};

// Legacy upload rows used source=inputs; their upload marker remains authoritative.
export const isUploadedAsset = row => row?.source === 'upload' || row?.workflow === 'mobile-upload' || row?.workflow_source === 'mobile_upload';

export function publicAsset(row) {
  if (!row) return row;
  const out = { ...row, ...(isUploadedAsset(row) ? { source: 'upload' } : {}) };
  let meta = row.metadata ?? row.metadata_json;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); }
    catch { meta = undefined; }
  }
  out.has_audio = [row.has_audio, row.audio, meta?.audio].find(value => typeof value === 'boolean');
  delete out.audio;
  delete out.metadata;
  delete out.metadata_json;
  // The physical path and path-derived keys never leave the gateway.
  delete out.path;
  delete out.path_key;
  delete out.mtime;
  // Internal isolation keys stay server-side; only the scope label is public.
  delete out.source_workspace_id;
  out.source_scope = out.source_scope || 'unscoped';
  out.file_available = out.missing === 0;
  return out;
}

export function publicLineage(lineage) {
  if (!lineage) return lineage;
  return {
    ...lineage,
    chain: (lineage.chain || []).map(step => publicAsset(step))
  };
}

/**
 * Parses a jobs.output_asset_ids column value into a real array of asset_id
 * strings.
 *
 * FROZEN CONTRACT: the column holds a JSON array like `["uuid1","uuid2"]`, or
 * null when there is no output. Historically it held the raw ComfyUI history
 * blob (`{"save":{"images":[{"filename":…}]}}`), so this must be defensive:
 * a legacy blob parses fine but is NOT an array of asset ids, and returning it
 * made the frontend throw `v.includes is not a function`.
 */
export function parseOutputAssetIds(value) {
  if (value === null || value === undefined || value === '') return [];
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(id => typeof id === 'string' && id);
}

export function publicJobs(jobs) {
  return jobs.map(job => {
    const request = job.request_payload && typeof job.request_payload === 'object' ? job.request_payload : {};
    const modelId = request.model_id || request.request_snapshot?.model_id;
    const modelName = imageModelName(modelId) || request.model_name || job.model_name || job.tool || '';
    return {
      job_id: job.job_id,
      session_id: job.session_id,
      tool: job.tool,
      type: job.type,
      prompt_id: job.prompt_id,
      prompt: request.prompt || '',
      model_name: modelName,
      request_snapshot: publicRequestSnapshot(request),
      priority: job.priority ?? 0,
      input_asset_ids: job.input_asset_ids || [],
      // Always a string[] on the wire -- the UI calls .includes() on it and a
      // raw JSON string or a ComfyUI blob used to crash the render.
      output_asset_ids: parseOutputAssetIds(job.output_asset_ids),
      state: job.state,
      status: job.status,
      error: job.error,
      created_at: job.created_at,
      started_at: job.started_at,
      finished_at: job.finished_at,
      updated_at: job.updated_at
    };
  });
}

/** Only the versioned, user-facing creation inputs cross the Jobs API boundary. */
export function publicRequestSnapshot(request) {
  const source = request?.request_snapshot;
  if (!source || ![1, 2].includes(source.version)) return null;
  const textOrNull = value => typeof value === 'string' ? value : null;
  const preset = value => value && typeof value === 'object' && typeof value.prompt === 'string'
    ? { id: textOrNull(value.id), name: textOrNull(value.name), prompt: value.prompt, scope: textOrNull(value.scope), apply_mode: textOrNull(value.apply_mode) } : null;
  const mask = source.mask && typeof source.mask === 'object' ? {
    version: Number(source.mask.version) || 1,
    source_asset_id: textOrNull(source.mask.source_asset_id),
    width: Number(source.mask.width) || 0,
    height: Number(source.mask.height) || 0,
    brush_size: Number(source.mask.brush_size) || 32,
    strokes: Array.isArray(source.mask.strokes) ? source.mask.strokes.map(stroke => ({
      id: textOrNull(stroke?.id), brush_size: Number(stroke?.brush_size) || 32,
      points: Array.isArray(stroke?.points) ? stroke.points.map(point => ({ x: Number(point?.x) || 0, y: Number(point?.y) || 0 })) : []
    })) : [],
    updated_at: textOrNull(source.mask.updated_at)
  } : null;
  const loras = Array.isArray(source.loras) ? source.loras.map(lora => ({
    id: textOrNull(lora?.id),
    display_name: textOrNull(lora?.display_name),
    filename: textOrNull(lora?.filename),
    strength: Number.isFinite(Number(lora?.strength)) ? Number(lora.strength) : null,
    sha256: textOrNull(lora?.sha256),
    version: textOrNull(lora?.version),
    version_id: Number.isFinite(Number(lora?.version_id)) ? Number(lora.version_id) : null
  })).filter(lora => lora.id && lora.filename) : [];
  const camera = source.camera_spec;
  const cameraSpec = camera && typeof camera === 'object' && !Array.isArray(camera) ? Object.fromEntries([
    ...['from', 'to', 'lookAtFrom', 'lookAtTo'].filter(key => Array.isArray(camera[key]) && camera[key].length === 3 && camera[key].every(Number.isFinite)).map(key => [key, camera[key]]),
    ...['fov', 'fovTo', 'focalLength'].filter(key => Number.isFinite(camera[key])).map(key => [key, camera[key]]),
    ...(typeof camera.preset === 'string' ? [['preset', camera.preset]] : [])
  ]) : null;
  return {
    ...(source.source_surface === 'canvas' ? { source_surface: 'canvas', canvas_id: textOrNull(source.canvas_id), canvas_title: textOrNull(source.canvas_title) } : {}),
    version: source.version,
    mode: textOrNull(source.mode), prompt: textOrNull(source.prompt), user_prompt: textOrNull(source.user_prompt),
    model_id: textOrNull(source.model_id), aspect_ratio: textOrNull(source.aspect_ratio), quality: source.quality === null ? null : textOrNull(source.quality),
    count: Number(source.count) || 1, seed: Number(source.seed) || 0,
    source_asset_id: textOrNull(source.source_asset_id),
    reference_asset_ids: Array.isArray(source.reference_asset_ids) ? source.reference_asset_ids.filter(id => typeof id === 'string') : [],
    style_snapshot: preset(source.style_snapshot), preset_snapshot: preset(source.preset_snapshot),
    ...(source.version >= 2 ? { width: Number(source.width) || null, height: Number(source.height) || null, steps: Number(source.steps) || null, cfg: Number(source.cfg) || 1, sampler: textOrNull(source.sampler), scheduler: textOrNull(source.scheduler), loras } : {}),
    ...(source.mode === 'edit' ? { edit_mode: textOrNull(source.edit_mode), mask } : {}),
    ...(source.mode === 'video' ? {
      width: Number(source.width) || null,
      height: Number(source.height) || null,
      steps: Number(source.steps) || null,
      ...(Number.isInteger(source.high_steps) ? { high_steps: source.high_steps } : {}),
      ...(Number.isFinite(source.motion_amplitude) ? { motion_amplitude: source.motion_amplitude } : {}),
      frames: Number(source.frames) || null,
      fps: Number(source.fps) || null,
      resolution: textOrNull(source.resolution),
      duration_sec: Number(source.duration_sec) || null,
      ...(typeof source.control_video_asset_id === 'string' ? { control_video_asset_id: source.control_video_asset_id } : {}),
      ...(typeof source.audio_asset_id === 'string' ? { audio_asset_id: source.audio_asset_id } : {}),
      ...(Number.isFinite(source.control_strength) ? { control_strength: source.control_strength } : {}),
      ...Object.fromEntries(['end_frame_asset_id', 'ref_image_asset_id']
        .filter(key => typeof source[key] === 'string' && source[key].trim()).map(key => [key, source[key]])),
      ...(typeof source.lock_start_frame === 'boolean' ? { lock_start_frame: source.lock_start_frame } : {}),
      ...(cameraSpec ? { camera_spec: cameraSpec } : {}),
      ...(typeof source.camera_preset === 'string' ? { camera_preset: source.camera_preset } : {}),
      ...(Number.isFinite(source.camera_speed) ? { camera_speed: source.camera_speed } : {}),
      ...(typeof source.fast === 'boolean' ? { fast: source.fast } : {})
    } : {}),
    ...(source.mode === 'audio' ? {
      operation: textOrNull(source.operation),
      ...Object.fromEntries(['text', 'voice_mode', 'voice_instruct', 'language', 'ref_audio_asset_id', 'ref_text', 'speaker_name',
        'video_asset_id', 'audio_asset_id', 'ambience_video_asset_id'].filter(key => typeof source[key] === 'string').map(key => [key, source[key]])),
      ...(Number.isFinite(source.ambience_volume_db) ? { ambience_volume_db: source.ambience_volume_db } : {}),
      negative_prompt: textOrNull(source.negative_prompt),
      duration_sec: Number(source.duration_sec) || null,
      steps: Number(source.steps) || null,
      cfg: Number.isFinite(source.cfg) ? source.cfg : null
    } : {}),
    ...(source.mode === 'upscale' ? {
      operation: textOrNull(source.operation),
      scale: Number(source.scale) || 2,
      target_resolution: Number(source.target_resolution) || 1024,
      engine: textOrNull(source.engine)
    } : {})
  };
}

const fields = {
  asset_id: { type: 'string' },
  tag: { type: 'string', minLength: 1, maxLength: 100 },
  collection_id: { type: 'string' }
};
const paging = {
  offset: { type: 'integer', minimum: 0, maximum: 100000 },
  limit: { type: 'integer', minimum: 1, maximum: 50 }
};
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const ASSET_TOOLS = [
  {
    name: 'search_assets',
    description: 'Search filename, prompt metadata, workflow, virtual tags and collections. Keyword/substring matching. Deduplicated by default (returns canonical assets).',
    inputSchema: schema({
      query: { type: 'string', maxLength: 500 },
      type: { type: 'string', enum: ['image', 'video', 'audio'] },
      tag: fields.tag,
      created_after: { type: 'string' },
      created_before: { type: 'string' },
      min_width: { type: 'integer', minimum: 1 },
      min_height: { type: 'integer', minimum: 1 },
      min_duration: { type: 'number', minimum: 0 },
      max_duration: { type: 'number', minimum: 0 },
      workflow: { type: 'string' },
      scope: { type: 'string', enum: ASSET_SCOPE_FILTERS },
      include_duplicates: { type: 'boolean' },
      ...paging
    })
  },
  {
    name: 'get_asset',
    description: 'Resolve an indexed asset_id to verified local metadata. Never returns filesystem paths; media references are always asset_id.',
    inputSchema: schema({ asset_id: fields.asset_id }, ['asset_id'])
  },
  {
    name: 'get_asset_lineage',
    description: 'Trace the complete derivation chain (e.g. Z-Image -> Klein -> SeedVR2 -> H3) back to root asset.',
    inputSchema: schema({ asset_id: fields.asset_id }, ['asset_id'])
  },
  {
    name: 'list_recent_assets',
    description: 'Recently used assets first, otherwise recently created. Returns canonical assets. Defaults to the user Work library; pass scope="archive" to include acceptance fixtures.',
    inputSchema: schema({ limit: { type: 'integer', minimum: 1, maximum: 50 }, scope: { type: 'string', enum: ASSET_SCOPE_FILTERS } })
  },
  {
    name: 'list_assets_by_tag',
    description: 'List canonical assets carrying a virtual tag.',
    inputSchema: schema({ tag: fields.tag, ...paging }, ['tag'])
  },
  {
    name: 'tag_asset',
    description: 'Attach a virtual tag in the SQLite index; never modifies the real file.',
    inputSchema: schema({ asset_id: fields.asset_id, tag: fields.tag }, ['asset_id', 'tag'])
  },
  {
    name: 'create_collection',
    description: 'Create or find a virtual collection by name. Stored in index.',
    inputSchema: schema({ name: { type: 'string', minLength: 1, maxLength: 100 } }, ['name'])
  },
  {
    name: 'add_to_collection',
    description: 'Add an asset reference to a virtual collection.',
    inputSchema: schema({ asset_id: fields.asset_id, collection_id: fields.collection_id }, ['asset_id', 'collection_id'])
  }
];

class MetadataReader {
  constructor() {
    this.pending = [];
    this.p = spawn(PYTHON_BIN, ['-u', path.join(ROOT, 'media-metadata.py')], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });
    createInterface({ input: this.p.stdout }).on('line', line => {
      const resolve = this.pending.shift();
      if (resolve) {
        try { resolve(JSON.parse(line)); } catch { resolve({ metadata_error: 'invalid metadata response' }); }
      }
    });
    this.p.stderr.resume();
    this.p.on('error', () => {
      this.failed = true;
      while (this.pending.length) this.pending.shift()({ metadata_error: 'metadata process unavailable' });
    });
    this.p.on('exit', () => {
      this.failed = true;
      while (this.pending.length) this.pending.shift()({ metadata_error: 'metadata process exited' });
    });
  }
  read(file) {
    if (this.failed) return Promise.resolve({ metadata_error: 'metadata unavailable' });
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.failed = true;
        this.p.kill();
      }, 20000);
      this.pending.push(result => {
        clearTimeout(timer);
        resolve(result);
      });
      this.p.stdin.write(JSON.stringify(file) + '\n');
    });
  }
  close() {
    try { this.p.stdin.end(); } catch {}
  }
}

export class AssetIndex {
  constructor(dbFile = path.join(STATE_DIR, 'assets.sqlite'), roots = ASSET_ROOTS) {
    this.roots = roots.map(r => path.resolve(r));
    this.db = new DatabaseSync(dbFile);
    this.db.function('normalize_text', { deterministic: true }, value => normalize(String(value || '')));
    this.initSchema();
    initAssetLibrary(this.db);
  }

  initSchema() {
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=10000;

      CREATE TABLE IF NOT EXISTS assets(
        asset_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        path_key TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        bytes INTEGER,
        mtime REAL,
        created_at TEXT,
        width INTEGER,
        height INTEGER,
        duration REAL,
        duration_source TEXT,
        prompt TEXT DEFAULT '',
        workflow TEXT DEFAULT '',
        workflow_source TEXT,
        metadata_error TEXT,
        last_used_at TEXT,
        missing INTEGER DEFAULT 0,
        source TEXT,
        scan_id TEXT
      );

      CREATE TABLE IF NOT EXISTS tags(
        asset_id TEXT NOT NULL REFERENCES assets(asset_id),
        tag TEXT NOT NULL,
        PRIMARY KEY(asset_id,tag)
      );

      CREATE TABLE IF NOT EXISTS collections(
        collection_id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS collection_assets(
        collection_id TEXT NOT NULL REFERENCES collections(collection_id),
        asset_id TEXT NOT NULL REFERENCES assets(asset_id),
        PRIMARY KEY(collection_id,asset_id)
      );

      CREATE TABLE IF NOT EXISTS audit(
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        operation TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS asset_lineage(
        asset_id TEXT PRIMARY KEY,
        parent_asset_id TEXT,
        root_asset_id TEXT,
        operation TEXT NOT NULL,
        model TEXT NOT NULL,
        job_id TEXT,
        session_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS canonical_assets(
        sha256 TEXT PRIMARY KEY,
        canonical_asset_id TEXT NOT NULL REFERENCES assets(asset_id),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS asset_duplicates(
        asset_id TEXT PRIMARY KEY REFERENCES assets(asset_id),
        canonical_asset_id TEXT NOT NULL REFERENCES assets(asset_id),
        sha256 TEXT NOT NULL,
        path TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs(
        job_id TEXT PRIMARY KEY,
        session_id TEXT,
        tool TEXT NOT NULL,
        prompt_id TEXT,
        idempotency_key TEXT UNIQUE,
        input_asset_ids TEXT,
        output_asset_ids TEXT,
        state TEXT NOT NULL,
        request_payload TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS tool_executions(
        tool_call_id TEXT PRIMARY KEY,
        job_id TEXT,
        session_id TEXT,
        idempotency_key TEXT,
        status TEXT NOT NULL,
        result TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS assets_created ON assets(created_at);
      CREATE INDEX IF NOT EXISTS assets_used ON assets(last_used_at);
      CREATE INDEX IF NOT EXISTS tags_tag ON tags(tag);
      CREATE INDEX IF NOT EXISTS lineage_parent ON asset_lineage(parent_asset_id);
      CREATE INDEX IF NOT EXISTS lineage_root ON asset_lineage(root_asset_id);
      CREATE INDEX IF NOT EXISTS jobs_prompt ON jobs(prompt_id);
      CREATE INDEX IF NOT EXISTS jobs_session ON jobs(session_id);
    `);
    this.ensureCompatibilityColumns();
  }

  ensureCompatibilityColumns() {
    const ensure = (table, column, ddl) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (!cols.includes(column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
      }
    };
    // Columns added during the Stage 1 formalization but not yet present in the
    // original CREATE TABLE statements. Idempotent on the production database.
    ensure('jobs', 'status', 'TEXT');
    ensure('jobs', 'type', 'TEXT');
    ensure('jobs', 'request_json', 'TEXT');
    ensure('jobs', 'result_json', 'TEXT');
    ensure('jobs', 'updated_at', 'TEXT');
    ensure('jobs', 'priority', 'INTEGER NOT NULL DEFAULT 0');
    ensure('tool_executions', 'tool_name', 'TEXT');
    ensure('tool_executions', 'call_hash', 'TEXT');
    ensure('tool_executions', 'request_json', 'TEXT');
    ensure('tool_executions', 'response_json', 'TEXT');
    // Provenance: which product surface produced this file. Without it the
    // library was one global listing and real Work output sat behind fixtures.
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('assets') WHERE name='path_key'").get()) {
      // WorkspaceStore may have created a minimal table before the first upload.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const [column, ddl] of Object.entries({
          path: 'TEXT', path_key: 'TEXT', bytes: 'INTEGER', mtime: 'REAL',
          duration_source: 'TEXT', workflow_source: 'TEXT', metadata_error: 'TEXT',
          missing: 'INTEGER DEFAULT 0', source: 'TEXT', scan_id: 'TEXT'
        })) ensure('assets', column, ddl);
        this.db.exec('UPDATE assets SET missing=1 WHERE path IS NULL');
        this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS assets_path_key ON assets(path_key)');
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    ensure('assets', 'source_scope', 'TEXT');
    ensure('assets', 'source_workspace_id', 'TEXT');
    ensure('assets', 'created_by', 'TEXT');
    // Provenance on the JOB, not just the asset. `output()` needs it when it
    // indexes the finished render, and it must survive a gateway restart that
    // happens while the render is still running -- the in-memory `ctx` does not.
    // Without these columns the scope assigned at submit time was silently
    // dropped by the INSERT, so a restart mid-render lost the attribution.
    ensure('jobs', 'source_scope', 'TEXT');
    ensure('jobs', 'workspace_id', 'TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS assets_scope_created ON assets(source_scope, created_at DESC)');
  }

  close() {
    this.db.close();
  }

  audit(op, payload) {
    try {
      this.db.prepare('INSERT INTO audit(at,operation,payload) VALUES(?,?,?)')
        .run(new Date().toISOString(), op, JSON.stringify(payload));
    } catch {}
  }

  async approved(file) {
    const resolved = await fs.realpath(file);
    let allowed = false;
    for (const root of this.roots) {
      try {
        const r = await fs.realpath(root);
        if (within(resolved, r)) { allowed = true; break; }
      } catch {}
    }
    if (!allowed || !EXT.has(path.extname(resolved).toLowerCase())) throw new Error('ASSET_PATH_REJECTED');
    return resolved;
  }

  async computeFileHash(filePath) {
    try {
      const buffer = await fs.readFile(filePath);
      return createHash('sha256').update(buffer).digest('hex');
    } catch {
      return null;
    }
  }

  async indexFile(file, meta = {}, scanId = 'manual') {
    const actual = await this.approved(file);
    const st = await fs.stat(actual);
    if (!st.isFile()) throw new Error('ASSET_NOT_FILE');
    const key = normalize(actual);
    const old = this.db.prepare('SELECT * FROM assets WHERE path_key=?').get(key);
    const id = old?.asset_id || randomUUID();
    const ext = path.extname(actual).toLowerCase();
    const type = Object.hasOwn(AUDIO_MIME, ext) ? 'audio' : VIDEO.has(ext) ? 'video' : 'image';
    const v = { ...old, ...meta };
    if (type === 'audio' && (!(v.duration > 0) || (meta.duration == null && old?.mtime !== st.mtimeMs))) {
      Object.assign(v, { duration: null, duration_source: null }, await probeAudioDuration(actual, st.size));
    }
    if ((v.width == null || v.height == null) && actual.toLowerCase().endsWith('.png') && st.size >= 24) {
      try {
        const fd = await fs.open(actual, 'r');
        const header = Buffer.alloc(24);
        await fd.read(header, 0, 24, 0);
        await fd.close();
        if (header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
          v.width = header.readUInt32BE(16);
          v.height = header.readUInt32BE(20);
        }
      } catch (_) {}
    }
    const source = isUploadedAsset(v) || scanId === 'mobile_upload' ? 'upload'
      : actual.toLowerCase().includes(path.sep + 'inputs' + path.sep)
        ? 'inputs'
        : 'outputs';

    this.db.prepare(`
      INSERT INTO assets(
        asset_id,path,path_key,name,type,bytes,mtime,created_at,width,height,
        duration,duration_source,prompt,workflow,workflow_source,metadata_error,
        last_used_at,missing,source,scan_id,
        source_scope,source_workspace_id,created_by
      )
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)
      ON CONFLICT(path_key) DO UPDATE SET
        name=excluded.name,bytes=excluded.bytes,mtime=excluded.mtime,source=excluded.source,
        width=excluded.width,height=excluded.height,duration=excluded.duration,
        duration_source=excluded.duration_source,prompt=excluded.prompt,
        workflow=excluded.workflow,workflow_source=excluded.workflow_source,
        metadata_error=excluded.metadata_error,missing=0,scan_id=excluded.scan_id,
        -- COALESCE keeps an existing attribution when a rescan passes no scope,
        -- so re-indexing a file can never silently drop its provenance.
        source_scope=COALESCE(excluded.source_scope, assets.source_scope),
        source_workspace_id=COALESCE(excluded.source_workspace_id, assets.source_workspace_id),
        created_by=COALESCE(excluded.created_by, assets.created_by)
    `).run(
      id, actual, key, path.basename(actual),
      type,
      st.size, st.mtimeMs, old?.created_at || st.birthtime.toISOString(),
      v.width ?? null, v.height ?? null, v.duration ?? null, v.duration_source ?? null,
      v.prompt || '', v.workflow || '', v.workflow_source ?? null, v.metadata_error ?? null,
      old?.last_used_at ?? null, source, scanId,
      // On conflict these arrive as `excluded.*`. Passing NULL for an absent
      // argument would therefore overwrite a known value with NULL, and
      // COALESCE(excluded.x, assets.x) cannot help because the conflict target
      // resolves to NULL, not to the stored row. So an absent argument must
      // fall back to the value already in the table, making attribution
      // durable across rescans for every column, not just source_scope.
      // Precedence for every provenance column: an explicitly provided value
      // wins; otherwise keep what the row already has; otherwise fall back to
      // the default. The middle step is essential -- on conflict these arrive
      // as `excluded.*`, so passing NULL (or a bare default) would overwrite a
      // known test attribution on any rescan that omits a scope.
      normalizeScope(meta.source_scope) ?? old?.source_scope ?? DEFAULT_INDEX_SCOPE,
      meta.source_workspace_id ?? old?.source_workspace_id ?? null,
      meta.created_by ?? old?.created_by ?? null
    );
    // Another Gateway may have won the path_key UPSERT between our initial
    // lookup and this write. Use the durable row id for lineage and dedupe.
    const persistedId = this.db.prepare('SELECT asset_id FROM assets WHERE path_key=?').get(key).asset_id;

    // Compute SHA256 and register canonical / duplicate
    const fileHash = await this.computeFileHash(actual);
    if (fileHash) {
      const canon = this.db.prepare('SELECT canonical_asset_id FROM canonical_assets WHERE sha256=?').get(fileHash);
      if (!canon) {
        this.db.prepare('INSERT OR REPLACE INTO canonical_assets(sha256,canonical_asset_id,created_at) VALUES(?,?,?)')
          .run(fileHash, persistedId, new Date().toISOString());
      } else if (canon.canonical_asset_id !== persistedId) {
        this.db.prepare('INSERT OR REPLACE INTO asset_duplicates(asset_id,canonical_asset_id,sha256,path) VALUES(?,?,?,?)')
          .run(persistedId, canon.canonical_asset_id, fileHash, actual);
      }
    }

    return persistedId;
  }

  recordLineage({ asset_id, parent_asset_id = null, operation, model, job_id = null, session_id = null }) {
    text(asset_id);
    text(operation);
    text(model);
    let root_asset_id = asset_id;
    if (parent_asset_id) {
      const parentLineage = this.db.prepare('SELECT root_asset_id FROM asset_lineage WHERE asset_id=?').get(parent_asset_id);
      root_asset_id = parentLineage?.root_asset_id || parent_asset_id;
    }
    const createdAt = new Date().toISOString();
    this.db.prepare(`
      INSERT OR REPLACE INTO asset_lineage(asset_id,parent_asset_id,root_asset_id,operation,model,job_id,session_id,created_at)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(asset_id, parent_asset_id, root_asset_id, operation, model, job_id, session_id, createdAt);
    return { asset_id, parent_asset_id, root_asset_id, operation, model, job_id, session_id, created_at: createdAt };
  }

  getLineage(id) {
    text(id);
    const chain = [];
    let currentId = id;
    const visited = new Set();
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const line = this.db.prepare(`
        SELECT l.*, a.name, a.path, a.type, a.width, a.height, a.bytes
        FROM asset_lineage l
        LEFT JOIN assets a ON a.asset_id = l.asset_id
        WHERE l.asset_id = ?
      `).get(currentId);
      if (!line) {
        const a = this.db.prepare('SELECT * FROM assets WHERE asset_id=?').get(currentId);
        if (a) {
          chain.unshift({
            asset_id: a.asset_id,
            parent_asset_id: null,
            root_asset_id: a.asset_id,
            operation: 'source',
            model: a.workflow || 'initial_source',
            job_id: null,
            session_id: null,
            created_at: a.created_at,
            name: a.name,
            path: a.path,
            type: a.type,
            width: a.width,
            height: a.height,
            bytes: a.bytes
          });
        }
        break;
      }
      chain.unshift(line);
      currentId = line.parent_asset_id;
    }
    return {
      asset_id: id,
      count: chain.length,
      root_asset_id: chain[0]?.asset_id || id,
      chain
    };
  }

  // Job management methods
  recordJob({ job_id, session_id = null, tool, prompt_id = null, idempotency_key = null, input_asset_ids = [], request_payload = {} }) {
    text(job_id);
    text(tool);
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT OR REPLACE INTO jobs(
        job_id,session_id,tool,prompt_id,idempotency_key,input_asset_ids,
        output_asset_ids,state,request_payload,error,created_at
      )
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      job_id, session_id, tool, prompt_id, idempotency_key,
      JSON.stringify(input_asset_ids), JSON.stringify([]),
      'queued', JSON.stringify(request_payload), null, now
    );
    return this.getJob(job_id);
  }

  updateJob(job_id, updates = {}) {
    text(job_id);
    const job = this.getJob(job_id);
    if (!job) throw new Error('JOB_NOT_FOUND');
    const state = updates.state || job.state;
    const prompt_id = updates.prompt_id !== undefined ? updates.prompt_id : job.prompt_id;
    const output_asset_ids = updates.output_asset_ids ? JSON.stringify(updates.output_asset_ids) : JSON.stringify(job.output_asset_ids || []);
    const error = updates.error ? (typeof updates.error === 'string' ? updates.error : JSON.stringify(updates.error)) : job.error;
    const started_at = updates.started_at || job.started_at;
    const finished_at = updates.finished_at || job.finished_at;

    this.db.prepare(`
      UPDATE jobs SET
        state=?, prompt_id=?, output_asset_ids=?, error=?,
        started_at=?, finished_at=?
      WHERE job_id=?
    `).run(state, prompt_id, output_asset_ids, error, started_at, finished_at, job_id);

    return this.getJob(job_id);
  }

  getJob(job_id) {
    text(job_id);
    const row = this.db.prepare('SELECT * FROM jobs WHERE job_id=?').get(job_id);
    if (!row) return null;
    return {
      ...row,
      input_asset_ids: row.input_asset_ids ? JSON.parse(row.input_asset_ids) : [],
      output_asset_ids: row.output_asset_ids ? JSON.parse(row.output_asset_ids) : [],
      request_payload: row.request_payload ? JSON.parse(row.request_payload) : {},
      error: row.error ? (row.error.startsWith('{') ? JSON.parse(row.error) : row.error) : null
    };
  }

  getJobByIdempotencyKey(key) {
    if (!key) return null;
    const row = this.db.prepare('SELECT * FROM jobs WHERE idempotency_key=?').get(key);
    if (!row) return null;
    return this.getJob(row.job_id);
  }

  listJobs({ status = null, limit = 20, offset = 0, jobIds = null } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('INVALID_LIMIT');
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new Error('INVALID_OFFSET');
    if (jobIds && !jobIds.length) return { jobs: [], limit, offset, has_more: false };
    let sql = 'SELECT * FROM jobs';
    const params = [];
    const where = [];
    if (status) {
      where.push('(state=? OR status=?)');
      params.push(status, status);
    }
    if (jobIds) { where.push(`job_id IN (SELECT value FROM json_each(?))`); params.push(JSON.stringify(jobIds)); }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY created_at DESC,job_id LIMIT ? OFFSET ?';
    params.push(limit + 1, offset);
    const rows = this.db.prepare(sql).all(...params);
    return {
      jobs: rows.slice(0, limit).map(r => this.getJob(r.job_id)),
      limit,
      offset,
      has_more: rows.length > limit
    };
  }

  recordToolExecution({ tool_call_id, job_id = null, session_id = null, idempotency_key = null, status = 'completed', result = {} }) {
    text(tool_call_id);
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT OR REPLACE INTO tool_executions(
        tool_call_id,job_id,session_id,idempotency_key,status,result,created_at,finished_at
      )
      VALUES(?,?,?,?,?,?,?,?)
    `).run(
      tool_call_id, job_id, session_id, idempotency_key, status,
      JSON.stringify(result), now, now
    );
  }

  getToolExecution(tool_call_id) {
    text(tool_call_id);
    const row = this.db.prepare('SELECT * FROM tool_executions WHERE tool_call_id=?').get(tool_call_id);
    if (!row) return null;
    return {
      ...row,
      result: row.result ? JSON.parse(row.result) : null
    };
  }

  decorate(row) {
    if (!row) return row;
    const canon = this.db.prepare('SELECT canonical_asset_id FROM asset_duplicates WHERE asset_id=?').get(row.asset_id);
    // Internal and host-only fields are stripped here, at the single point
    // every caller funnels through, so no route or tool can leak them by
    // accident. `path` is a local filesystem path the gateway never exposes.
    const safe = { ...row, ...(isUploadedAsset(row) ? { source: 'upload' } : {}) };
    delete safe.source_workspace_id;
    delete safe.path;
    delete safe.path_key;
    delete safe.mtime;
    return {
      ...safe,
      is_canonical: !canon,
      canonical_asset_id: canon?.canonical_asset_id || row.asset_id,
      tags: this.db.prepare('SELECT tag FROM tags WHERE asset_id=? ORDER BY tag').all(row.asset_id).map(r => r.tag),
      collections: this.db.prepare('SELECT c.collection_id,c.name FROM collections c JOIN collection_assets ca USING(collection_id) WHERE ca.asset_id=?').all(row.asset_id)
    };
  }

  async get(id, { touch = true, withPath = false } = {}) {
    text(id);
    const row = this.db.prepare('SELECT * FROM assets WHERE asset_id=?').get(id);
    if (!row) throw new Error('ASSET_NOT_FOUND');
    if (row.missing) {
      if (withPath) throw Object.assign(new Error('图片已删除'), { status: 404, code: 'ASSET_DELETED' });
      const decorated = this.decorate(row);
      decorated.missing = true;
      return decorated;
    }
    await this.approved(row.path);
    const stat = await fs.stat(row.path);
    if (stat.size !== row.bytes || stat.mtimeMs !== row.mtime) throw new Error('ASSET_CHANGED_RESCAN_REQUIRED');
    if (touch) {
      row.last_used_at = new Date().toISOString();
      this.db.prepare('UPDATE assets SET last_used_at=? WHERE asset_id=?').run(row.last_used_at, id);
      this.audit('get_asset', { asset_id: id });
    }
    const decorated = this.decorate(row);
    // `decorate()` strips the host filesystem path so no outbound payload can
    // leak it. The file-serving route legitimately needs it, so it must ask --
    // an explicit opt-in rather than the old behaviour, where the path simply
    // rode along on every response.
    if (withPath) decorated.path = row.path;
    return decorated;
  }

  search(args = {}) {
    let sql = 'SELECT a.* FROM assets a WHERE missing=0', params = [];
    if (!args.include_uploads) sql += " AND COALESCE(a.source,'') <> 'upload' AND COALESCE(a.workflow,'') <> 'mobile-upload' AND COALESCE(a.workflow_source,'') <> 'mobile_upload'";
    if (Array.isArray(args.originIds)) {
      sql += args.originIds.length ? ` AND a.asset_id IN (${args.originIds.map(() => '?').join(',')})` : ' AND 0';
      params.push(...args.originIds);
    }
    sql += args.removed ? ' AND a.asset_id IN (SELECT asset_id FROM asset_library_removed)' : ' AND a.asset_id NOT IN (SELECT asset_id FROM asset_library_removed)';
    if (!args.include_duplicates) {
      sql += ' AND a.asset_id NOT IN (SELECT asset_id FROM asset_duplicates)';
    }
    // Scope isolation. No `scope` argument means the user's own library, which
    // hides only the scopes we can prove are not theirs.
    const filter = normalizeScopeFilter(args.scope);
    if (filter.scopes) {
      const placeholders = filter.scopes.map(() => '?').join(',');
      sql += ` AND COALESCE(a.source_scope,'unscoped') IN (${placeholders})`;
      params.push(...filter.scopes);
    }
    const escaped = v => '%' + normalize(v).replace(/[\\%_]/g, '\\$&') + '%';
    for (const token of (args.query || '').trim().split(/\s+/).filter(Boolean)) {
      sql += ` AND (normalize_text(a.name||' '||a.prompt||' '||a.workflow) LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM tags t WHERE t.asset_id=a.asset_id AND t.tag LIKE ? ESCAPE '\\') OR EXISTS(SELECT 1 FROM collection_assets ca JOIN collections c USING(collection_id) WHERE ca.asset_id=a.asset_id AND normalize_text(c.name) LIKE ? ESCAPE '\\'))`;
      params.push(escaped(token), escaped(token), escaped(token));
    }
    for (const [key, col, op] of [
      ['type', 'type', '='],
      ['created_after', 'created_at', '>='],
      ['created_before', 'created_at', '<'],
      ['min_width', 'width', '>='],
      ['min_height', 'height', '>='],
      ['min_duration', 'duration', '>='],
      ['max_duration', 'duration', '<=']
    ]) {
      if (args[key] !== undefined) {
        sql += ` AND a.${col}${op}?`;
        let value = args[key];
        if (key.startsWith('created_')) {
          if (!/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error('ISO_TIME_WITH_ZONE_REQUIRED');
          value = new Date(value).toISOString();
        }
        params.push(value);
      }
    }
    if (args.tag) {
      sql += ' AND EXISTS(SELECT 1 FROM tags t WHERE t.asset_id=a.asset_id AND t.tag=?)';
      params.push(normalize(text(args.tag, 100)));
    }
    if (args.workflow) {
      sql += " AND normalize_text(a.workflow) LIKE ? ESCAPE '\\'";
      params.push(escaped(args.workflow));
    }
    const limit = args.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('INVALID_LIMIT');
    const offset = args.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new Error('INVALID_OFFSET');
    sql += ' ORDER BY a.created_at DESC,a.asset_id LIMIT ? OFFSET ?';
    params.push(limit + 1, offset);
    const rows = this.db.prepare(sql).all(...params);
    return {
      assets: rows.slice(0, limit).map(r => this.decorate(r)),
      limit,
      next_offset: rows.length > limit ? offset + limit : null,
      search_mode: 'keyword_substring',
      created_time_basis: 'filesystem_birthtime'
    };
  }

  async call(name, args) {
    if (name === 'search_assets') return this.search(args);
    if (name === 'get_asset') return this.get(args.asset_id);
    if (name === 'get_asset_lineage') return this.getLineage(args.asset_id);
    if (name === 'list_assets_by_tag') return this.search(args);
    if (name === 'list_recent_assets') {
      const limit = args.limit ?? 20;
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('INVALID_LIMIT');
      const filter = normalizeScopeFilter(args.scope);
      let sql = `
          SELECT * FROM assets
          WHERE missing=0 AND asset_id NOT IN (SELECT asset_id FROM asset_duplicates) AND asset_id NOT IN (SELECT asset_id FROM asset_library_removed)`;
      const params = [];
      if (filter.scopes) {
        sql += ` AND COALESCE(source_scope,'unscoped') IN (${filter.scopes.map(() => '?').join(',')})`;
        params.push(...filter.scopes);
      }
      sql += `
          ORDER BY last_used_at IS NOT NULL DESC, last_used_at DESC, created_at DESC
          LIMIT ?`;
      params.push(limit);
      return { assets: this.db.prepare(sql).all(...params).map(r => this.decorate(r)) };
    }
    if (name === 'tag_asset') {
      await this.get(args.asset_id, { touch: false });
      const tag = normalize(text(args.tag, 100));
      this.db.prepare('INSERT OR IGNORE INTO tags VALUES(?,?)').run(args.asset_id, tag);
      this.audit(name, { ...args, tag });
      return { asset_id: args.asset_id, tag };
    }
    if (name === 'create_collection') {
      const n = text(args.name, 100);
      const collection_id = randomUUID();
      this.db.prepare('INSERT OR IGNORE INTO collections VALUES(?,?)').run(collection_id, n);
      const result = { ...this.db.prepare('SELECT * FROM collections WHERE name=?').get(n) };
      this.audit(name, result);
      return result;
    }
    if (name === 'add_to_collection') {
      await this.get(args.asset_id, { touch: false });
      text(args.collection_id);
      if (!this.db.prepare('SELECT 1 FROM collections WHERE collection_id=?').get(args.collection_id)) throw new Error('COLLECTION_NOT_FOUND');
      this.db.prepare('INSERT OR IGNORE INTO collection_assets VALUES(?,?)').run(args.collection_id, args.asset_id);
      this.audit(name, args);
      return { ...args, added: true };
    }
    throw new Error('UNKNOWN_ASSET_TOOL: ' + name);
  }
}
