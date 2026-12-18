import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ROOT, INPUTS_DIR, OUTPUTS_DIR, STATE_DIR, COMFYUI_URL, FFMPEG_BIN } from './runtime.mjs';
import { ASSET_TOOLS, AssetIndex, publicAsset, publicLineage, parseOutputAssetIds } from './assets.mjs';
import { rasterizeMaskPng } from './mask-image.mjs';
import { kreaModelById, isKreaModel, modelSupportsLora, resolveKreaLoraSelections } from './krea-registry.mjs';
import { GenerationObserver } from './generation-observer.mjs';
import { probeVideo } from './video-chain.mjs';
import { MODELS, evaluateModelReadiness, resolveModelForTool, qwenTtsModelDir } from './models/registry.mjs';
import { isLocalMediaJob, LOCAL_MEDIA_TIMEOUT, runQwenSpeech, runVideoMux } from './local-media-jobs.mjs';
import {
  buildZImageGraph,
  buildKrea2T2IGraph,
  appendLoraChain,
  buildQwen21T2IGraph,
  validateImageReferences,
  buildQwen21EditGraph,
  buildKleinEditGraph,
  buildKleinMaskEditGraph,
  buildVOSR2UpscaleGraph,
  buildSeedVR2UpscaleGraph,
  videoHasAudio,
  buildSeedVR2VideoUpscaleGraph,
  buildWan22I2VGraph,
  buildWan22FunControlGraph,
  buildWan22FunCameraGraph,
  buildWan22S2VGraph,
  wan22SpeechFrames,
  buildMMAudioVideoGraph,
  resolveWanCameraCondition,
  buildMiniMaxH3VideoGraph,
  GPU_JOB_TYPES,
  isGpuJobType,
  gpuJobTypesSqlList,
  MODEL_PIPELINES,
  getModelPipeline
} from './graphs/builders.mjs';

export {
  MODELS,
  buildZImageGraph,
  buildKrea2T2IGraph,
  appendLoraChain,
  buildQwen21T2IGraph,
  validateImageReferences,
  buildQwen21EditGraph,
  buildKleinEditGraph,
  buildKleinMaskEditGraph,
  buildVOSR2UpscaleGraph,
  buildSeedVR2UpscaleGraph,
  videoHasAudio,
  buildSeedVR2VideoUpscaleGraph,
  buildWan22I2VGraph,
  buildWan22FunControlGraph,
  buildWan22FunCameraGraph,
  buildWan22S2VGraph,
  buildMMAudioVideoGraph,
  buildMiniMaxH3VideoGraph,
  GPU_JOB_TYPES,
  isGpuJobType,
  gpuJobTypesSqlList,
  MODEL_PIPELINES,
  getModelPipeline
};

export const BASE = COMFYUI_URL;
export { INPUTS_DIR, OUTPUTS_DIR };
export const JOB_PRIORITY = Object.freeze({ NORMAL: 0, PIPELINE_FOLLOWUP: 50, SHOT_FINISH: 75, DIRECTOR_URGENT: 90, QC_RETRY: 100 });
const prioritySchema = { type: 'integer', minimum: 0, maximum: 200, default: JOB_PRIORITY.NORMAL };

export function formatError(errorCode, message, { retryable = false, context = {} } = {}) {
  return {
    ok: false,
    error_code: errorCode,
    message: typeof message === 'string' ? message : JSON.stringify(message),
    retryable,
    context
  };
}

export function formatSuccess(data = {}) {
  return {
    ok: true,
    ...data
  };
}

const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const jobSchema = schema({ job_id: { type: 'string', pattern: '^[a-f0-9-]{36}$' } }, ['job_id']);
const VIDEO_AUDIO_WORKFLOW = 'MMAudio 44kHz 视频配音';

const RAW_TOOLS = [
  {
    name: 'generate_image',
    description: 'Generate ONE image using an installed local model (Qwen Image 2.1 stock or Z-Image Turbo). Supply prompt or an asset_id to reuse its prompt. Returns job_id; poll get_job_status then get_output.',
    inputSchema: schema({
      prompt: { type: 'string', minLength: 1, maxLength: 4000 },
      asset_id: { type: 'string' },
      width: { type: 'integer', minimum: 256, maximum: 2048, multipleOf: 64, default: 1024 },
      height: { type: 'integer', minimum: 256, maximum: 2048, multipleOf: 64, default: 1024 },
      seed: { type: 'integer', minimum: 0, maximum: 4294967295, default: 42 }
      ,use_qwen21: { type: 'boolean', default: false }
      ,model_id: { type: 'string' }
      ,loras: { type: 'array' }
      ,reference_asset_ids: { type: 'array' }
      ,aspect_ratio: { type: 'string' }
      ,steps: { type: 'integer', minimum: 1, maximum: 100 }
      ,request_snapshot: { type: 'object' }
    })
  },
  {
    name: 'edit_image',
    description: 'Edit an existing image asset using Qwen Image 2.1 or FLUX.2 Klein 4B. Requires an existing asset_id as source and an edit prompt describing changes. Returns job_id.',
    inputSchema: schema({
      asset_id: { type: 'string', minLength: 1 },
      loras: { type: 'array' },
      prompt: { type: 'string', minLength: 1, maxLength: 4000 },
      steps: { type: 'integer', minimum: 1, maximum: 20, default: 4 },
      seed: { type: 'integer', minimum: 0, maximum: 4294967295, default: 42 },
      use_qwen21: { type: 'boolean', default: false },
      model_id: { type: 'string' },
      width: { type: 'integer', minimum: 256, maximum: 2048, multipleOf: 32, default: 1024 },
      height: { type: 'integer', minimum: 256, maximum: 2048, multipleOf: 32, default: 1024 },
      aspect_ratio: { type: 'string' },
      mask: {
        type: 'object',
        properties: {
          width: { type: 'integer', minimum: 1, maximum: 4096 },
          height: { type: 'integer', minimum: 1, maximum: 4096 },
          strokes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                brush_size: { type: 'number', minimum: 1, maximum: 512 },
                points: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { x: { type: 'number' }, y: { type: 'number' } },
                    required: ['x', 'y']
                  }
                }
              }
            }
          }
        },
        required: ['width', 'height', 'strokes']
      },
      request_snapshot: { type: 'object' }
    }, ['asset_id', 'prompt'])
  },
  {
    name: 'upscale_image',
    description: 'Upscale an existing image asset using VOSR 2.0 or SeedVR2. Requires an existing asset_id. Returns job_id.',
    inputSchema: schema({
      asset_id: { type: 'string', minLength: 1 },
      scale: { type: 'integer', minimum: 2, maximum: 4, default: 2 },
      target_resolution: { type: 'integer', minimum: 512, maximum: 4096, default: 1024, multipleOf: 2 },
      upscaler: { type: 'string' },
      seed: { type: 'integer', minimum: 0, maximum: 4294967295, default: 42 },
      request_snapshot: { type: 'object' }
    }, ['asset_id'])
  },
  {
    name: 'upscale_video',
    description: 'Upscale an existing video asset using Nomos 2x fast GPU upscaler or SeedVR2. Requires an existing asset_id. Returns job_id.',
    inputSchema: schema({
      asset_id: { type: 'string', minLength: 1 },
      scale: { type: 'integer', minimum: 2, maximum: 4, default: 2 },
      target_resolution: { type: 'integer', minimum: 128, maximum: 4096, multipleOf: 2 },
      upscaler: { type: 'string' },
      seed: { type: 'integer', minimum: 0, maximum: 4294967295, default: 42 },
      request_snapshot: { type: 'object' }
    }, ['asset_id'])
  },
  {
    name: 'generate_video',
    description: 'Generate video using Wan 2.2. Fun Control takes a control video and optional first-frame and appearance images. Control-Camera takes a first frame, optional end frame, and a camera trajectory or preset. Returns job_id.',
    inputSchema: schema({
      prompt: { type: 'string', minLength: 1, maxLength: 4000 },
      negative_prompt: { type: 'string', maxLength: 2000 },
      asset_id: { type: 'string' },
      first_frame_asset_id: { type: 'string' },
      end_frame_asset_id: { type: 'string', minLength: 1 },
      control_video_asset_id: { type: 'string' },
      audio_asset_id: { type: 'string', minLength: 1 },
      ref_image_asset_id: { type: 'string', minLength: 1 },
      lock_start_frame: { type: 'boolean', default: true },
      camera_spec: { type: 'object' },
      camera_preset: { type: 'string', minLength: 1, maxLength: 80 },
      camera_speed: { type: 'number', minimum: 0, maximum: 5, default: 1 },
      motion_amplitude: { type: 'number', minimum: 1, maximum: 1.5, default: 1 },
      high_steps: { type: 'integer', minimum: 1, maximum: 12 },
      style_snapshot: { type: 'object' },
      control_strength: { type: 'number', minimum: 0, maximum: 2, default: 1.0, description: 'Retained in the request snapshot. The native Fun Control node uses its built-in conditioning strength.' },
      fast: { type: 'boolean', default: false },
      model_id: { type: 'string' },
      aspect_ratio: { type: 'string' },
      resolution: { type: 'string' },
      duration_sec: { type: 'number' },
      width: { type: 'integer', minimum: 352, maximum: 1344, default: 864, multipleOf: 16 },
      height: { type: 'integer', minimum: 352, maximum: 1344, default: 480, multipleOf: 16 },
      frames: { type: 'integer', minimum: 5, maximum: 256, default: 81 },
      fps: { type: 'number', minimum: 1, maximum: 60, default: 16 },
      steps: { type: 'integer', minimum: 1, maximum: 24, default: 6 },
      seed: { type: 'integer', minimum: 0, maximum: 4294967295, default: 42 },
      request_snapshot: { type: 'object' }
    }, ['prompt'])
  },
  {
    name: 'add_video_audio',
    description: 'Add synchronized sound effects and ambience to a video asset with local MMAudio 44.1 kHz. Describe the sounds in English. Returns job_id.',
    inputSchema: schema({
      asset_id: { type: 'string', minLength: 1 },
      prompt: { type: 'string', maxLength: 4000 },
      negative_prompt: { type: 'string', maxLength: 2000 },
      duration_sec: { type: 'number', exclusiveMinimum: 0 },
      steps: { type: 'integer', minimum: 1, default: 25 },
      cfg: { type: 'number', minimum: 0, default: 4.5 },
      seed: { type: 'integer', minimum: 0, maximum: 4294967295, default: 42 },
      model_id: { type: 'string', enum: ['mmaudio_v2a'] },
      request_snapshot: { type: 'object' }
    }, ['asset_id'])
  },
  {
    name: 'generate_speech',
    description: 'Generate 24 kHz speech using Qwen3-TTS VoiceDesign or clone a prior audio asset. Returns job_id.',
    inputSchema: schema({
      text: { type: 'string', minLength: 1, maxLength: 1000 },
      voice_instruct: { type: 'string', maxLength: 400 },
      language: { type: 'string', maxLength: 32 },
      ref_audio_asset_id: { type: 'string', minLength: 1 },
      ref_text: { type: 'string', maxLength: 1000 },
      speaker_name: { type: 'string', maxLength: 120 },
      model_id: { type: 'string', enum: ['qwen3_tts'] },
      request_snapshot: { type: 'object' }
    }, ['text'])
  },
  {
    name: 'mux_video_audio',
    description: 'Mux speech into a video, mixing existing or supplied ambience underneath. Returns job_id.',
    inputSchema: schema({
      video_asset_id: { type: 'string', minLength: 1 },
      audio_asset_id: { type: 'string', minLength: 1 },
      ambience_video_asset_id: { type: 'string', minLength: 1 },
      ambience_volume_db: { type: 'number', minimum: -60, maximum: 0 },
      model_id: { type: 'string', enum: ['video_audio_mux'] },
      request_snapshot: { type: 'object' }
    }, ['video_asset_id', 'audio_asset_id'])
  },
  {
    name: 'cancel_job',
    description: 'Cancel a pending or currently running job by job_id without affecting unrelated work in queue.',
    inputSchema: schema({ job_id: { type: 'string', pattern: '^[a-f0-9-]{36}$' } }, ['job_id'])
  },
  {
    name: 'get_asset_lineage',
    description: 'Query the derivation history and full lineage chain for an asset_id.',
    inputSchema: schema({ asset_id: { type: 'string', minLength: 1 } }, ['asset_id'])
  },
  {
    name: 'get_job_status',
    description: 'Check owned job; waits up to 15 seconds for completion, without submitting work.',
    inputSchema: jobSchema
  },
  {
    name: 'get_output',
    description: 'Return verified output asset_ids for a completed owned job. Never returns filesystem paths.',
    inputSchema: jobSchema
  },
  {
    name: 'list_available_models',
    description: 'Report status of all installed local models and tool routes.',
    inputSchema: schema({})
  },
  ...ASSET_TOOLS
];

export const TOOLS = Array.from(new Map(RAW_TOOLS.map(t => [t.name, t])).values(), tool =>
  isGpuJobType(tool.name) ? {
    ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, priority: prioritySchema } }
  } : tool
);

export function validate(name, args) {
  const spec = TOOLS.find(t => t.name === name)?.inputSchema;
  if (!spec || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('INVALID_ARGUMENTS');
  for (const k of Object.keys(args)) if (!Object.hasOwn(spec.properties, k)) throw new Error('UNKNOWN_ARGUMENT: ' + k);
  for (const k of spec.required || []) if (!Object.hasOwn(args, k)) throw new Error('MISSING_ARGUMENT: ' + k);
  for (const [k, v] of Object.entries(args)) {
    const s = spec.properties[k];
    if (!s) continue;
    if (s.type === 'boolean' && typeof v !== 'boolean') throw new Error('INVALID_ARGUMENT: ' + k + ' must be boolean');
    if (s.type === 'integer' && (!Number.isInteger(v) || v < s.minimum || v > s.maximum || (s.multipleOf && v % s.multipleOf))) throw new Error('INVALID_ARGUMENT: ' + k);
    if (s.type === 'number' && (typeof v !== 'number' || !Number.isFinite(v) || v < s.minimum || v > s.maximum || v <= s.exclusiveMinimum)) throw new Error('INVALID_ARGUMENT: ' + k);
    if (s.enum && !s.enum.includes(v)) throw new Error('INVALID_ARGUMENT: ' + k);
    if (s.type === 'string' && (typeof v !== 'string' || (s.minLength && !v.trim()) || (s.maxLength && v.length > s.maxLength) || (s.pattern && !new RegExp(s.pattern).test(v)))) throw new Error('INVALID_ARGUMENT: ' + k);
  }
}

function sanitizeOutputs(result) {
  if (!result || result.ok === false || !Array.isArray(result.outputs)) return result;
  return {
    ...result,
    outputs: result.outputs.map(o => ({ asset_id: o.asset_id, name: o.name, type: o.type, bytes: o.bytes }))
  };
}

export function sanitizeToolResult(name, result) {
  if (!result || result.ok === false) return result;
  if (name === 'get_asset' && result.asset_id) return publicAsset(result);
  if (name === 'search_assets' || name === 'list_recent_assets' || name === 'list_assets_by_tag') {
    return { ...result, assets: (result.assets || []).map(a => publicAsset(a)) };
  }
  if (name === 'get_asset_lineage') return publicLineage(result);
  if (name === 'get_output') return sanitizeOutputs(result);
  return result;
}

const JOB_EVENT = {
  queued: 'job.queued',
  running: 'job.running',
  completed: 'job.completed',
  failed: 'job.failed',
  cancelled: 'job.cancelled',
  // The render succeeded but the backend could not persist it. Distinct from
  // `failed` so the UI can say "generated, but the file could not be saved"
  // instead of a plain failure.
  persistence_error: 'job.failed'
};

/**
 * Verifies the backend persistence chain before a job may be called completed.
 *
 * Called with the index still open. Returns a human-readable reason string when
 * the chain is incomplete, or null when every hop checks out. Cheap by design:
 * it re-stats the files and re-reads the asset rows that `indexFile` just wrote,
 * which is exactly what a later `GET /api/assets/:id` would do.
 */
function verifyOutputs(index, outputs) {
  if (!Array.isArray(outputs) || outputs.length === 0) {
    return 'job produced no output files to persist';
  }
  for (const output of outputs) {
    if (!output?.asset_id) return 'indexFile returned no asset_id';
    if (!output.path) return `asset ${output.asset_id} has no resolved file path`;
    try {
      const stat = fsSync.statSync(output.path);
      if (!stat.isFile() || stat.size === 0) {
        return `output file is missing or empty: ${path.basename(output.path)}`;
      }
    } catch (e) {
      return `output file is not readable (${e.code || e.message}): ${path.basename(output.path)}`;
    }
    let row = null;
    try {
      row = index.db.prepare('SELECT asset_id, missing, source_scope FROM assets WHERE asset_id=?').get(output.asset_id);
    } catch (e) {
      return `asset row lookup failed for ${output.asset_id}: ${e.message}`;
    }
    if (!row) return `no assets row was written for ${output.asset_id}`;
    if (row.missing === 1) return `asset ${output.asset_id} is recorded as missing on disk`;
    if (!row.source_scope) return `asset ${output.asset_id} has no source_scope stamped`;
  }
  return null;
}

export class AigcService {
  constructor(runDir, {
    fetcher = fetch,
    live = false,
    dbFile = path.join(STATE_DIR, 'assets.sqlite'),
    onEvent = null,
    schedulerIntervalMs = 5000,
    unknownDispatchGraceMs = 5 * 60 * 1000,
    providerMissingGraceMs = 2 * 60 * 1000,
    speechRunner = runQwenSpeech,
    gpuLease = null,
    comfyUrl = COMFYUI_URL,
    outputsDir = OUTPUTS_DIR,
    inputsDir = INPUTS_DIR,
    assetRoots = [inputsDir, outputsDir]
  } = {}) {
    this.baseUrl = String(comfyUrl || COMFYUI_URL).replace(/\/+$/, '');
    this.outputsDir = outputsDir;
    this.inputsDir = inputsDir;
    this.assetRoots = assetRoots;
    this.dir = runDir;
    this.fetcher = fetcher;
    this.live = live;
    this.dbFile = dbFile;
    this.onEvent = onEvent;
    this.activeGpuJobId = null;
    this.lastComfyJobType = null;
    this.isScheduling = false;
    this.schedulerIntervalMs = schedulerIntervalMs;
    this.unknownDispatchGraceMs = unknownDispatchGraceMs;
    this.providerMissingGraceMs = providerMissingGraceMs;
    this.schedulerTimer = null;
    this.schedulerStartPromise = null;
    this.schedulerStopped = false;
    this.observer = new GenerationObserver(this.baseUrl);
    this.monitors = new Map();
    this.monitorWaiters = new Set();
    this.speechRunner = speechRunner;
    this.gpuLease = gpuLease;
    this.localMediaJobs = new Map();
    this.localMediaPersistence = new Map();
  }

  emit(type, fields = {}) {
    if (!this.onEvent) return;
    try {
      this.onEvent({ type, ...fields });
    } catch (_) {}
  }

  async api(route, body, signal) {
    const timeout = AbortSignal.timeout(30000);
    const r = await this.fetcher(this.baseUrl + route, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
    });
    if (!r.ok) {
      const errText = await r.text().catch(() => '');
      throw new Error(`COMFY_HTTP_${r.status}: ${errText.slice(0, 700)}`);
    }
    const text = await r.text();
    return text.trim() ? JSON.parse(text) : {};
  }

  async save(job) {
    // SQLite is the durable state machine. The JSON file is a recovery cache.
    await fs.mkdir(path.dirname(this.dbFile), { recursive: true });
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    let previousStatus = null;
    try {
      const previous = index.db.prepare('SELECT status,state,created_at,started_at,priority FROM jobs WHERE job_id=?').get(job.job_id);
      previousStatus = previous?.status || previous?.state || null;
      const status = job.status || 'unknown';
      const request = JSON.stringify(job.request || {});
      const stamp = new Date().toISOString();
      const startedAt = job.started_at || previous?.started_at || null;
      const priority = job.priority ?? previous?.priority ?? JOB_PRIORITY.NORMAL;
      const finishedAt = ['completed', 'failed', 'cancelled', 'persistence_error'].includes(status)
        ? (job.finished_at || stamp) : null;
      const sql = [
        'INSERT INTO jobs (job_id,session_id,tool,prompt_id,idempotency_key,input_asset_ids,',
        'output_asset_ids,state,request_payload,error,created_at,started_at,finished_at,',
        'status,type,request_json,result_json,updated_at,source_scope,workspace_id,priority)',
        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        'ON CONFLICT(job_id) DO UPDATE SET',
        'session_id=excluded.session_id,tool=excluded.tool,prompt_id=excluded.prompt_id,',
        'input_asset_ids=excluded.input_asset_ids,output_asset_ids=excluded.output_asset_ids,',
        'state=excluded.state,request_payload=excluded.request_payload,error=excluded.error,',
        'started_at=excluded.started_at,finished_at=excluded.finished_at,',
        'status=excluded.status,type=excluded.type,request_json=excluded.request_json,',
        'result_json=excluded.result_json,updated_at=excluded.updated_at,',
        'source_scope=excluded.source_scope,workspace_id=excluded.workspace_id,',
        'priority=excluded.priority',
        "WHERE NOT (COALESCE(jobs.status,jobs.state,'') IN ('completed','failed','cancelled','persistence_error')",
        'AND COALESCE(jobs.status,jobs.state)<>excluded.status)'
      ].join(' ');
      const inputIds = [...new Set([job.request?.asset_id, ...(job.request?.reference_asset_ids || []),
        job.request?.control_video_asset_id, job.request?.end_frame_asset_id, job.request?.ref_image_asset_id, job.request?.ref_audio_asset_id,
        job.request?.video_asset_id, job.request?.audio_asset_id, job.request?.ambience_video_asset_id].filter(Boolean))];
      const result = index.db.prepare(sql).run(
        job.job_id,
        job.session_id || null,
        job.type || 'unknown',
        job.prompt_id || null,
        job.job_id,
        inputIds.length ? JSON.stringify(inputIds) : null,
        Array.isArray(job.output_asset_ids) && job.output_asset_ids.length
          ? JSON.stringify(job.output_asset_ids) : null,
        status,
        request,
        job.error ? (typeof job.error === 'string' ? job.error : JSON.stringify(job.error)) : null,
        previous?.created_at || job.created_at || stamp,
        startedAt,
        finishedAt,
        status,
        job.type || 'unknown',
        request,
        job.outputs ? JSON.stringify(job.outputs) : null,
        stamp,
        job.source_scope || null,
        job.workspace_id || null,
        priority
      );
      if (result.changes !== 1) throw new Error('JOB_STATE_CONFLICT: ' + job.job_id);
      job.created_at = previous?.created_at || job.created_at || stamp;
      job.started_at = startedAt;
      job.finished_at = finishedAt;
      job.priority = priority;
      if (previousStatus && previousStatus !== status && JOB_EVENT[status]) {
        this.emit(JOB_EVENT[status], {
          job_id: job.job_id, status, tool: job.type || 'unknown',
          session_id: job.session_id || null, workspace_id: job.workspace_id || null
        });
      }
    } finally {
      index.close();
    }
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(path.join(this.dir, job.job_id + '.json'), JSON.stringify(job, null, 2))
      .catch(error => console.error('[job cache write failed]', job.job_id, error.message));
  }

  async load(id) {
    validate('get_job_status', { job_id: id });
    const cached = await fs.readFile(path.join(this.dir, id + '.json'), 'utf8')
      .then(text => JSON.parse(text)).catch(() => null);
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    try {
      const row = index.db.prepare('SELECT * FROM jobs WHERE job_id=?').get(id);
      if (!row) {
        if (cached) return { ...cached, priority: cached.priority ?? JOB_PRIORITY.NORMAL };
        throw new Error('JOB_NOT_FOUND: ' + id);
      }
      let request = {};
      try { request = JSON.parse(row.request_json || row.request_payload || '{}'); } catch (_) {}
      let outputs = null;
      try { outputs = JSON.parse(row.result_json || 'null'); } catch (_) {}
      const modelName = kreaModelById(request.model_id || request.request_snapshot?.model_id)?.display_name
        || cached?.model_name || request.model_name
        || (row.type === 'add_video_audio' ? VIDEO_AUDIO_WORKFLOW : null)
        || (row.type === 'upscale_image' ? (request.upscaler === 'vosr2' || !request.upscaler ? 'VOSR 2.0' : 'SeedVR2 8GB') : null)
        || null;
      return {
        ...(cached || {}),
        job_id: row.job_id,
        type: row.type || row.tool,
        model_name: modelName,
        status: row.status || row.state,
        priority: row.priority ?? JOB_PRIORITY.NORMAL,
        request,
        prompt_id: row.prompt_id || null,
        outputs,
        output_asset_ids: parseOutputAssetIds(row.output_asset_ids),
        source_scope: row.source_scope || null,
        workspace_id: row.workspace_id || null,
        session_id: row.session_id || null,
        error: row.error,
        created_at: row.created_at,
        started_at: row.started_at,
        finished_at: row.finished_at,
        updated_at: row.updated_at
      };
    } finally {
      index.close();
    }
  }

  async stageAsset(assetId) {
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    let asset;
    try {
      // Staging is a trusted host-only operation. AssetIndex.get deliberately
      // strips physical paths from normal API payloads, so opt in here only.
      asset = await index.get(assetId, { withPath: true });
    } finally {
      index.close();
    }
    if (!asset || !asset.path) {
      throw new Error('ASSET_NOT_FOUND: ' + assetId);
    }
    const ext = path.extname(asset.path) || '.png';
    const targetSubdir = path.join(this.inputsDir, 'AgentGateway');
    await fs.mkdir(targetSubdir, { recursive: true });
    const targetFile = path.join(targetSubdir, `${asset.asset_id}${ext}`);
    await fs.copyFile(asset.path, targetFile);
    return {
      relativePath: `AgentGateway/${asset.asset_id}${ext}`,
      targetFile,
      asset
    };
  }

  async models() {
    let info;
    try {
      info = await this.api('/object_info');
    } catch (e) {
      return { ...formatError('COMFY_UNAVAILABLE', 'ComfyUI is not reachable at ' + this.baseUrl, { retryable: true }), ...evaluateModelReadiness() };
    }
    return formatSuccess(evaluateModelReadiness(info));
  }

  wakeScheduler() {
    if (this.schedulerStopped || !this.live) return;
    setImmediate(() => this.triggerQueueScheduler().catch(error => {
      console.error('[QUEUE_SCHEDULER_ERROR]', error.message);
    }));
  }

  async startScheduler() {
    if (!this.live || this.schedulerTimer) return;
    if (this.schedulerStartPromise) return this.schedulerStartPromise;
    this.schedulerStopped = false;
    this.schedulerStartPromise = (async () => {
      await this.reconcileActiveJobs();
      if (this.schedulerStopped) return;
      this.schedulerTimer = setInterval(() => this.wakeScheduler(), this.schedulerIntervalMs);
      this.schedulerTimer.unref?.();
      this.wakeScheduler();
    })();
    try { await this.schedulerStartPromise; }
    finally { this.schedulerStartPromise = null; }
  }

  stopScheduler() {
    this.observer?.close();
    this.schedulerStopped = true;
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.schedulerTimer = null;
    for (const controller of this.localMediaJobs.values()) controller?.abort();
    for (const waiter of this.monitorWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.monitorWaiters.clear();
  }

  waitForMonitor(ms) {
    return new Promise(resolve => {
      const waiter = { timer: null, resolve };
      waiter.timer = setTimeout(() => {
        this.monitorWaiters.delete(waiter);
        resolve();
      }, ms);
      this.monitorWaiters.add(waiter);
    });
  }

  activeGpuRows() {
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    try {
      return index.db.prepare([
        'SELECT job_id,prompt_id,COALESCE(type,tool) type,COALESCE(status,state) status,created_at,started_at,updated_at FROM jobs',
        `WHERE COALESCE(type,tool) IN (${gpuJobTypesSqlList()})`,
        "AND (COALESCE(status,state) IN ('submitting','running','persisting')",
        "OR (COALESCE(status,state) IN ('queued','unknown') AND prompt_id IS NOT NULL AND prompt_id<>''))",
        'ORDER BY created_at,job_id'
      ].join(' ')).all();
    } finally {
      index.close();
    }
  }

  async isGpuBusy(signal) {
    const queue = await this.api('/queue', undefined, signal);
    if (!Array.isArray(queue.queue_running) || !Array.isArray(queue.queue_pending)) {
      throw new Error('COMFY_QUEUE_INVALID');
    }
    return queue.queue_running.length > 0 || queue.queue_pending.length > 0;
  }

  claimNextGpuJob() {
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    let inTransaction = false;
    try {
      index.db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      const active = index.db.prepare([
        'SELECT job_id FROM jobs',
        `WHERE COALESCE(type,tool) IN (${gpuJobTypesSqlList()})`,
        "AND (COALESCE(status,state) IN ('submitting','running','persisting')",
        "OR (COALESCE(status,state) IN ('queued','unknown') AND prompt_id IS NOT NULL AND prompt_id<>''))",
        'LIMIT 1'
      ].join(' ')).get();
      if (active) {
        index.db.exec('COMMIT');
        inTransaction = false;
        return null;
      }
      const next = index.db.prepare([
        'SELECT job_id FROM jobs',
        `WHERE COALESCE(type,tool) IN (${gpuJobTypesSqlList()})`,
        "AND COALESCE(status,state)='queued' AND (prompt_id IS NULL OR prompt_id='')",
        'ORDER BY COALESCE(priority,0) DESC, created_at ASC, job_id ASC LIMIT 1'
      ].join(' ')).get();
      if (!next) {
        index.db.exec('COMMIT');
        inTransaction = false;
        return null;
      }
      const stamp = new Date().toISOString();
      const result = index.db.prepare([
        "UPDATE jobs SET status='submitting',state='submitting',started_at=?,updated_at=?",
        "WHERE job_id=? AND COALESCE(status,state)='queued' AND (prompt_id IS NULL OR prompt_id='')"
      ].join(' ')).run(stamp, stamp, next.job_id);
      index.db.exec('COMMIT');
      inTransaction = false;
      return result.changes === 1 ? next.job_id : null;
    } finally {
      if (inTransaction) index.db.exec('ROLLBACK');
      index.close();
    }
  }

  watchJob(jobId, context = {}) {
    if (this.monitors.has(jobId)) return this.monitors.get(jobId);
    const promise = this.monitor(jobId, context)
      .catch(error => {
        console.error('[JOB_MONITOR_ERROR]', jobId, error.message);
        return formatError('JOB_MONITOR_ERROR', error.message, { retryable: true });
      })
      .finally(() => {
        this.monitors.delete(jobId);
        this.wakeScheduler();
      });
    this.monitors.set(jobId, promise);
    return promise;
  }

  async reconcileClaimWithoutPrompt(row) {
    const job = await this.load(row.job_id);
    if (job.status !== 'submitting' || job.prompt_id) return;
    // The POST may have reached Comfy before the Gateway crashed. Search by
    // Comfy's persisted client_id; never blindly send the graph again.
    const queue = await this.api('/queue');
    const clientId = 'aigc-' + job.job_id;
    const running = (queue.queue_running || []).find(item => item[3]?.client_id === clientId);
    const pending = (queue.queue_pending || []).find(item => item[3]?.client_id === clientId);
    let matched = running || pending;
    if (!matched) {
      const history = await this.api('/history?max_items=200');
      const entry = Object.entries(history).find(([, value]) => value?.prompt?.[3]?.client_id === clientId);
      if (entry) matched = [null, entry[0]];
    }
    if (matched?.[1]) {
      job.prompt_id = matched[1];
      job.status = running ? 'running' : 'queued';
      job.error = null;
      await this.save(job);
      this.watchJob(job.job_id, {
        workspace_id: job.workspace_id, source_scope: job.source_scope,
        session_id: job.session_id
      });
      return;
    }
    const outputDir = path.join(this.outputsDir, 'AgentGateway');
    const names = await fs.readdir(outputDir).catch(() => []);
    const items = [];
    for (const filename of names.filter(name => name.startsWith(job.job_id + '_'))) {
      const ext = path.extname(filename).toLowerCase();
      const kind = ['.mp4', '.webm'].includes(ext) ? 'videos'
        : ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) ? 'images' : null;
      if (!kind) continue;
      const stat = await fs.stat(path.join(outputDir, filename)).catch(() => null);
      if (stat?.isFile() && stat.size > 0) items.push({ kind, filename });
    }
    if (items.length) {
      job.outputs = { save: {} };
      for (const item of items) {
        (job.outputs.save[item.kind] ||= []).push({
          filename: item.filename, subfolder: 'AgentGateway', type: 'output'
        });
      }
      job.status = 'persisting';
      await this.save(job);
      await this.output(job.job_id, {
        workspace_id: job.workspace_id, source_scope: job.source_scope,
        session_id: job.session_id
      });
      this.wakeScheduler();
      return;
    }
    const since = Date.parse(row.updated_at || job.started_at || job.created_at);
    if (Number.isFinite(since) && Date.now() - since >= this.unknownDispatchGraceMs) {
      job.status = 'failed';
      job.error = 'DISPATCH_OUTCOME_UNKNOWN_AFTER_RESTART; no Comfy queue/history/output evidence; never resubmitted';
      await this.save(job);
      this.wakeScheduler();
    }
  }

  async reconcileActiveJobs() {
    for (const row of this.activeGpuRows()) {
      if (this.schedulerStopped) return;
      if (isLocalMediaJob(row.type)) {
        if (this.localMediaJobs.has(row.job_id)) continue;
        if (row.status === 'persisting') await this.output(row.job_id);
        else if (Date.now() - Date.parse(row.updated_at) > LOCAL_MEDIA_TIMEOUT + this.unknownDispatchGraceMs) {
          const job = await this.load(row.job_id);
          if (['running', 'submitting'].includes(job.status) && job.updated_at === row.updated_at) {
            Object.assign(job, { status: 'failed', error: 'LOCAL_MEDIA_WORKER_LOST' });
            await this.save(job);
          }
        }
        continue;
      }
      if (row.status === 'submitting' && !row.prompt_id) {
        try { await this.reconcileClaimWithoutPrompt(row); }
        catch (error) { console.error('[QUEUE_RECOVERY_WAIT]', row.job_id, error.message); }
        continue;
      }
      if (!row.prompt_id || this.monitors.has(row.job_id)) continue;
      try {
        const current = await this.status(row.job_id);
        if (current.ok && current.status === 'persisting') {
          const job = await this.load(row.job_id);
          await this.output(row.job_id, {
            workspace_id: job.workspace_id, source_scope: job.source_scope,
            session_id: job.session_id
          });
          this.wakeScheduler();
        } else if (!current.ok || !['failed', 'cancelled', 'persistence_error'].includes(current.status)) {
          const job = await this.load(row.job_id);
          this.observer.attachRecovered(job).catch(() => {});
          this.watchJob(row.job_id, {
            workspace_id: job.workspace_id, source_scope: job.source_scope,
            session_id: job.session_id
          });
        }
      } catch (error) {
        console.error('[QUEUE_RECOVERY_WAIT]', row.job_id, error.message);
      }
    }
  }

  async triggerQueueScheduler() {
    if (this.isScheduling || !this.live || this.schedulerStopped) return;
    this.isScheduling = true;
    try {
      await this.reconcileActiveJobs();
      if (this.activeGpuRows().length || await this.isGpuBusy()) return;
      const jobId = this.claimNextGpuJob();
      if (!jobId) return;
      const job = await this.load(jobId);
      this.activeGpuJobId = jobId;
      void (isLocalMediaJob(job.type) ? this.dispatchLocalMediaJob(job) : this.dispatchJobToComfy(job));
    } catch (error) {
      console.error('[QUEUE_SCHEDULER_ERROR]', error.message);
    } finally {
      this.isScheduling = false;
    }
  }

  async dispatchJobToComfy(job) {
    let postAttempted = false;
    let accepted = false;
    try {
      const pipeline = getModelPipeline(job);
      if (!pipeline) {
        throw new Error('UNKNOWN_JOB_TYPE: ' + job.type);
      }
      const graph = await pipeline.buildGraph(job, this);

      const latest = await this.load(job.job_id);
      if (latest.status !== 'submitting' || latest.prompt_id) return;
      await this.observer.watch(job, graph).catch(() => {});
      const previousType = this.lastComfyJobType;
      const shouldFree = (job.type === 'generate_video' && previousType !== 'generate_video') ||
        (job.type === 'add_video_audio' && (!previousType || previousType === 'generate_video'));
      if (this.gpuLease) {
        await this.gpuLease.acquireForComfy({ freeComfy: shouldFree });
      } else if (shouldFree) {
        await this.api('/free', { unload_models: true, free_memory: true }).catch(() => {});
      }
      if (this.gpuLease || shouldFree) {
        const current = await this.load(job.job_id);
        if (current.status !== 'submitting' || current.prompt_id) return;
      }
      postAttempted = true;
      const response = await this.api('/prompt', { prompt: graph, client_id: 'aigc-' + job.job_id });
      if (!response.prompt_id) throw new Error('COMFY_REJECTED: ' + JSON.stringify(response));
      accepted = true;
      this.lastComfyJobType = job.type;
      job.prompt_id = response.prompt_id;
      job.status = 'queued';
      job.error = null;
      await this.save(job);
      await this.watchJob(job.job_id, {
        workspace_id: job.workspace_id,
        source_scope: job.source_scope,
        session_id: job.session_id
      });
    } catch (error) {
      console.error('[JOB_DISPATCH_ERROR]', job.job_id, error.message);
      const latest = await this.load(job.job_id).catch(() => null);
      if (latest && ['completed', 'failed', 'cancelled', 'persistence_error'].includes(latest.status)) return;
      const rejected = error.message.startsWith('COMFY_REJECTED') || /^COMFY_HTTP_4\d\d/.test(error.message);
      if (accepted || (postAttempted && !rejected)) {
        // A timeout or lost response may follow a successful Comfy submission.
        // Keep the claim and recover by client_id; never submit this job twice.
        if (!latest?.prompt_id) {
          job.status = 'submitting';
          job.error = 'DISPATCH_OUTCOME_UNCERTAIN: ' + error.message;
          await this.save(job).catch(saveError =>
            console.error('[JOB_DISPATCH_STATE_ERROR]', job.job_id, saveError.message));
        }
      } else {
        this.observer.stop(job.job_id);
        job.status = 'failed';
        job.error = error.message;
        await this.save(job);
      }
    } finally {
      const latest = await this.load(job.job_id).catch(() => null);
      if (latest && ['completed', 'failed', 'cancelled', 'persistence_error'].includes(latest.status)) {
        if (this.activeGpuJobId === job.job_id) this.activeGpuJobId = null;
      }
      this.wakeScheduler();
    }
  }

  async enqueueGpuJob(type, args, ctx, modelName) {
    const priority = args.priority === undefined ? JOB_PRIORITY.NORMAL : args.priority;
    if (!Number.isInteger(priority) || priority < 0 || priority > prioritySchema.maximum) {
      throw Object.assign(new Error('priority must be an integer from 0 to 200'), { status: 400, code: 'INVALID_JOB_PRIORITY' });
    }
    const job_id = randomUUID();
    const job = {
      job_id, type, model_name: modelName, status: 'queued', priority,
      created_at: new Date().toISOString(),
      session_id: ctx.session_id || null,
      workspace_id: ctx.workspace_id || null,
      source_scope: ctx.source_scope || 'work',
      request: args, prompt_id: null
    };
    await this.save(job);
    this.emit('job.queued', {
      job_id, status: 'queued', tool: type,
      session_id: job.session_id, workspace_id: job.workspace_id
    });
    this.wakeScheduler();
    return formatSuccess({
      job_id, prompt_id: null, status: 'queued', priority,
      ...((args.asset_id || args.video_asset_id || args.ref_audio_asset_id) ?
        { parent_asset_id: args.asset_id || args.video_asset_id || args.ref_audio_asset_id } : {})
    });
  }

  async generate(args, ctx = {}) {
    validate('generate_image', args);
    const modelId = args.model_id || args.request_snapshot?.model_id || (args.use_qwen21 === false ? 'krea2_turbo' : 'qwen21_stock_t2i');
    const requestedLoras = args.request_snapshot?.loras ?? args.loras ?? [];
    const krea = isKreaModel(modelId);
    const supportsLora = modelSupportsLora(modelId);
    if (supportsLora) {
      const kreaConfig = kreaModelById(modelId);
      const refs = args.reference_asset_ids || args.request_snapshot?.reference_asset_ids || [];
      if (krea && refs.length) throw new Error('REFERENCE_MODEL_UNSUPPORTED');
      const loras = await resolveKreaLoraSelections(requestedLoras, modelId);
      const seed = Number.isInteger(args.seed) ? args.seed : 42;
      const request_snapshot = {
        ...(args.request_snapshot && typeof args.request_snapshot === 'object' ? args.request_snapshot : {}),
        version: 2,
        mode: 'image',
        prompt: String(args.prompt || ''),
        user_prompt: String(args.request_snapshot?.user_prompt ?? args.prompt ?? ''),
        model_id: modelId,
        aspect_ratio: String(args.request_snapshot?.aspect_ratio || args.aspect_ratio || '3:4'),
        quality: krea ? null : (args.request_snapshot?.quality ?? args.quality ?? 'hd'),
        steps: kreaConfig ? kreaConfig.steps : (args.request_snapshot?.steps ?? args.steps ?? 20),
        count: Math.max(1, Math.min(8, Number(args.request_snapshot?.count ?? args.count) || 1)),
        seed,
        source_asset_id: null,
        reference_asset_ids: refs,
        style_snapshot: args.request_snapshot?.style_snapshot ?? null,
        preset_snapshot: args.request_snapshot?.preset_snapshot ?? null,
        loras
      };
      args = {
        ...args,
        model_id: modelId,
        loras,
        use_qwen21: !krea && (Boolean(args.use_qwen21) || String(modelId).startsWith('qwen21_')),
        request_snapshot
      };
    } else {
      if (!Array.isArray(requestedLoras)
        || (args.loras != null && !Array.isArray(args.loras))
        || (args.request_snapshot?.loras != null && !Array.isArray(args.request_snapshot.loras))) {
        throw new Error('INVALID_LORA_SELECTION');
      }
      if (requestedLoras.length || (Array.isArray(args.loras) && args.loras.length) || (Array.isArray(args.request_snapshot?.loras) && args.request_snapshot.loras.length)) {
        throw new Error('LORA_MODEL_UNSUPPORTED');
      }
    }
    const refs = args.reference_asset_ids || [];
    if (refs.length) {
      const index = new AssetIndex(this.dbFile, this.assetRoots);
      try {
        await validateImageReferences(refs, args.use_qwen21, id => index.get(id, { touch: false }));
      } finally { index.close(); }
    } else {
      await validateImageReferences(refs, args.use_qwen21, async () => null);
    }
    if (!this.live) throw new Error('LIVE_GENERATION_DISABLED');
    if (args.asset_id && !args.prompt) {
      const index = new AssetIndex(this.dbFile, this.assetRoots);
      try {
        const asset = await index.get(args.asset_id);
        if (asset?.prompt) args.prompt = asset.prompt;
      } finally {
        index.close();
      }
    }
    if (!args.prompt) throw new Error('PROMPT_OR_ASSET_PROMPT_REQUIRED');
    const modelName = isKreaModel(modelId)
      ? kreaModelById(modelId).display_name
      : (resolveModelForTool('generate_image', { ...args, model_id: modelId })?.display_name || 'Image Generation');
    return this.enqueueGpuJob('generate_image', args, ctx, modelName);
  }

  async stageMaskDocument(mask) {
    const width = Math.max(1, Math.min(4096, Number(mask?.width) || 0));
    const height = Math.max(1, Math.min(4096, Number(mask?.height) || 0));
    if (!Array.isArray(mask?.strokes) || mask.strokes.length === 0) throw new Error('MASK_STROKES_EMPTY');
    const dir = path.join(this.inputsDir, 'mobile-masks');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, randomUUID() + '.png');
    await fs.writeFile(file, rasterizeMaskPng({ width, height, strokes: mask.strokes }));
    return { relativePath: path.relative(this.inputsDir, file), width, height };
  }

  async edit(args, ctx = {}) {
    validate('edit_image', args);
    const modelId = args.model_id || args.request_snapshot?.model_id || (args.use_qwen21 === false ? 'flux_klein_4b' : 'qwen21_stock_edit');
    const useQwen21 = String(modelId).startsWith('qwen21_');
    const requestedLoras = args.request_snapshot?.loras ?? args.loras ?? [];
    if (args.loras != null && !Array.isArray(args.loras)) throw new Error('INVALID_LORA_SELECTION');
    if (args.request_snapshot?.loras != null && !Array.isArray(args.request_snapshot.loras)) throw new Error('INVALID_LORA_SELECTION');
    if (modelSupportsLora(modelId)) {
      const loras = await resolveKreaLoraSelections(requestedLoras, modelId);
      args = { ...args, model_id: modelId, use_qwen21: useQwen21, loras,
        request_snapshot: {
          ...args.request_snapshot, version: 2, mode: 'edit', model_id: modelId,
          prompt: String(args.prompt || ''), user_prompt: String(args.request_snapshot?.user_prompt ?? args.prompt ?? ''),
          source_asset_id: args.asset_id, reference_asset_ids: [], count: 1,
          aspect_ratio: args.request_snapshot?.aspect_ratio ?? args.aspect_ratio ?? '3:4',
          seed: args.seed ?? 42, width: args.width ?? 1024, height: args.height ?? 1024,
          steps: args.steps ?? 20, edit_mode: args.request_snapshot?.edit_mode ?? (args.mask ? 'local' : 'full'),
          mask: args.mask ?? null, loras
        } };
    } else if (requestedLoras.length || args.loras?.length) {
      throw new Error('LORA_MODEL_UNSUPPORTED');
    } else {
      args = { ...args, model_id: modelId, use_qwen21: useQwen21 };
    }
    if (!this.live) throw new Error('LIVE_GENERATION_DISABLED');
    const modelName = resolveModelForTool('edit_image', { ...args, model_id: modelId })?.display_name
      || (args.use_qwen21 ? 'Qwen Image 2.1 Edit' : 'FLUX.2 Klein 4B');
    return this.enqueueGpuJob(args.mask ? 'edit_image_mask' : 'edit_image', args, ctx, modelName);
  }

  async upscale(args, ctx = {}) {
    validate('upscale_image', args);
    if (!this.live) throw new Error('LIVE_GENERATION_DISABLED');
    const scale = Number(args.scale || (args.target_resolution === 2048 ? 4 : 2)) === 4 ? 4 : 2;
    const upscaler = args.upscaler || 'vosr2';
    const enrichedArgs = {
      ...args,
      scale,
      target_resolution: scale === 4 ? 2048 : 1024,
      upscaler
    };
    return this.enqueueGpuJob('upscale_image', enrichedArgs, ctx, upscaler === 'vosr2' ? 'VOSR 2.0' : 'SeedVR2 8GB');
  }

  async upscaleVideo(args, ctx = {}) {
    validate('upscale_video', args);
    if (!this.live) throw new Error('LIVE_GENERATION_DISABLED');
    const scale = Number(args.scale || 2) === 4 ? 4 : 2;
    const upscaler = args.upscaler === 'nomos2x' || args.upscaler === 'fast_2x' ? 'nomos2x' : (args.upscaler || 'seedvr2');
    const enrichedArgs = {
      ...args,
      scale,
      upscaler
    };
    return this.enqueueGpuJob('upscale_video', enrichedArgs, ctx, upscaler === 'nomos2x' ? 'Nomos 2× 极速视频超分' : 'SeedVR2 8GB');
  }

  async video(args, ctx = {}) {
    validate('generate_video', args);
    if (!this.live) throw new Error('LIVE_GENERATION_DISABLED');
    const model = resolveModelForTool('generate_video', args)
      ?? resolveModelForTool('generate_video');
    const request = { ...args, model_id: model.model_id };
    if (!args.asset_id && args.first_frame_asset_id) request.asset_id = args.first_frame_asset_id;
    if (model.model_id === 'wan22_s2v') {
      const frame = await this.requireMediaAsset(request.asset_id, 'image', 'FIRST_FRAME_REQUIRED', 'INVALID_FIRST_FRAME');
      const audio = await this.requireMediaAsset(request.audio_asset_id, 'audio', 'SPEECH_AUDIO_REQUIRED', 'INVALID_SPEECH_AUDIO');
      Object.assign(request, { asset_id: frame.asset_id, audio_asset_id: audio.asset_id,
        frames: wan22SpeechFrames(audio.duration), fps: 16, steps: request.fast ? 4 : 6 });
      request.request_snapshot = { ...args.request_snapshot, version: args.request_snapshot?.version ?? 1, mode: 'video',
        model_id: model.model_id, prompt: args.prompt, source_asset_id: frame.asset_id, audio_asset_id: audio.asset_id,
        frames: request.frames, fps: request.fps, steps: request.steps, duration_sec: request.frames / request.fps };
    }
    if (model.model_id === 'wan22_fun_camera') {
      request.asset_id = request.asset_id?.trim();
      if (!request.asset_id) throw Object.assign(new Error('Wan 2.2 3D 运镜需要首帧图片'), { status: 400, code: 'FIRST_FRAME_REQUIRED' });
      resolveWanCameraCondition(args.camera_spec, args.camera_preset);
      if (args.duration_sec !== undefined) {
        if (![3.5, 5, 7].includes(args.duration_sec)) {
          throw Object.assign(new Error('3D 运镜支持 3.5、5 或 7 秒单段'), { status: 400, code: 'CONTROL_VIDEO_DURATION_UNSUPPORTED' });
        }
        request.frames ??= args.duration_sec * 16 + 1;
      }
      const index = new AssetIndex(this.dbFile, this.assetRoots);
      try {
        const frame = await index.get(request.asset_id, { withPath: true, touch: false }).catch(() => null);
        if (frame?.type !== 'image' || !frame.path) {
          throw Object.assign(new Error('首帧资产不存在或不是图片'), { status: 400, code: 'INVALID_FIRST_FRAME' });
        }
      } finally { index.close(); }
    }
    if (model.model_id === 'wan22_fun_control') {
      request.control_video_asset_id = args.control_video_asset_id?.trim();
      if (!request.control_video_asset_id) throw Object.assign(new Error('Wan 2.2 运镜控制需要提供控制视频'), { status: 400, code: 'CONTROL_VIDEO_REQUIRED' });
      const index = new AssetIndex(this.dbFile, this.assetRoots);
      try {
        const control = await index.get(request.control_video_asset_id, { withPath: true, touch: false }).catch(() => null);
        if (control?.type !== 'video' || !control.path) {
          throw Object.assign(new Error('控制视频资产不存在或不是视频'), { status: 400, code: 'INVALID_CONTROL_VIDEO' });
        }
      } finally { index.close(); }
    }
    for (const [field, supported, code] of [
      ['end_frame_asset_id', model.capabilities?.end_frame, 'INVALID_END_FRAME'],
      ['ref_image_asset_id', model.capabilities?.reference_image, 'INVALID_REFERENCE_IMAGE']
    ]) {
      if (args[field] === undefined) continue;
      if (!supported) throw Object.assign(new Error(code), { status: 400, code });
      request[field] = (await this.requireMediaAsset(args[field], 'image', code)).asset_id;
      request.request_snapshot = { version: 1, mode: 'video', prompt: request.prompt, source_asset_id: request.asset_id,
        ...request.request_snapshot, [field]: request[field] };
    }
    if (request.request_snapshot && request.request_snapshot.model_id !== model.model_id) {
      request.request_snapshot = { ...request.request_snapshot, model_id: model.model_id };
    }
    return this.enqueueGpuJob('generate_video', request, ctx, model.display_name);
  }

  async addVideoAudio(args, ctx = {}) {
    validate('add_video_audio', args);
    if (!this.live) throw new Error('LIVE_GENERATION_DISABLED');
    const assetId = args.asset_id.trim();
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    let source;
    try {
      source = await index.get(assetId, { withPath: true, touch: false }).catch(() => null);
      if (source?.type !== 'video' || !source.path) {
        throw Object.assign(new Error('配音需要可读取的视频资产'), { status: 400, code: 'VIDEO_ASSET_REQUIRED' });
      }
    } finally { index.close(); }
    const duration = args.duration_sec ?? (source.duration > 0 ? source.duration : (await probeVideo(source.path).catch(() => null))?.duration) ?? 5;
    const request = { steps: 25, cfg: 4.5, seed: 42, ...args, asset_id: assetId, duration_sec: duration, model_id: 'mmaudio_v2a' };
    if (args.request_snapshot) request.request_snapshot = { ...args.request_snapshot, duration_sec: duration };
    return this.enqueueGpuJob('add_video_audio', request, ctx, VIDEO_AUDIO_WORKFLOW);
  }

  async requireMediaAsset(rawId, type, missingCode, invalidCode = missingCode) {
    const id = rawId?.trim();
    const invalid = code => Object.assign(new Error(code), { status: 400, code });
    if (!id) throw invalid(missingCode);
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    try {
      const asset = await index.get(id, { withPath: true, touch: false }).catch(() => null);
      if (asset?.type !== type || !asset.path || asset.missing) throw invalid(invalidCode);
      return asset;
    } finally { index.close(); }
  }

  async generateSpeech(args, ctx = {}) {
    validate('generate_speech', args);
    if (!this.live) throw new Error('LIVE_GENERATION_DISABLED');
    const anchor = args.ref_audio_asset_id && await this.requireMediaAsset(args.ref_audio_asset_id, 'audio', 'INVALID_SPEECH_AUDIO');
    const request = { ...args, text: args.text.trim(), language: args.language?.trim() || 'Chinese', model_id: 'qwen3_tts' };
    if (anchor) Object.assign(request, { ref_audio_asset_id: anchor.asset_id, ref_text: args.ref_text ?? (anchor.prompt || '') });
    const { request_snapshot, ...settings } = request;
    request.request_snapshot = { ...request_snapshot, ...settings, version: 1, mode: 'audio', operation: 'generate_speech',
      prompt: request.text, voice_mode: anchor ? 'voice_clone' : 'voice_design', source_asset_id: anchor?.asset_id ?? null };
    return this.enqueueGpuJob('generate_speech', request, ctx, 'Qwen3-TTS 台词配音');
  }

  async muxVideoAudio(args, ctx = {}) {
    validate('mux_video_audio', args);
    if (!this.live) throw new Error('LIVE_GENERATION_DISABLED');
    const video = await this.requireMediaAsset(args.video_asset_id, 'video', 'VIDEO_ASSET_REQUIRED');
    const audio = await this.requireMediaAsset(args.audio_asset_id, 'audio', 'SPEECH_AUDIO_REQUIRED', 'INVALID_SPEECH_AUDIO');
    const ambience = args.ambience_video_asset_id && await this.requireMediaAsset(args.ambience_video_asset_id, 'video', 'INVALID_AMBIENCE_VIDEO');
    const request = { ...args, video_asset_id: video.asset_id, audio_asset_id: audio.asset_id,
      ...(ambience ? { ambience_video_asset_id: ambience.asset_id } : {}),
      ambience_volume_db: args.ambience_volume_db ?? -14, model_id: 'video_audio_mux' };
    const { request_snapshot, ...settings } = request;
    request.request_snapshot = { ...request_snapshot, ...settings, version: 1, mode: 'audio', operation: 'mux_video_audio',
      source_asset_id: video.asset_id };
    return this.enqueueGpuJob('mux_video_audio', request, ctx, 'FFmpeg 台词音画合流');
  }

  async dispatchLocalMediaJob(job) {
    const id = job.job_id;
    const controller = new AbortController();
    const signal = controller.signal;
    this.localMediaJobs.set(id, controller);
    const speech = job.type === 'generate_speech';
    const request = job.request;
    const outDir = path.join(this.outputsDir, 'AgentGateway');
    const filename = id + (speech ? '.wav' : '.mp4');
    let tempDir;
    try {
      await fs.mkdir(outDir, { recursive: true });
      tempDir = await fs.mkdtemp(path.join(outDir, '.pending-'));
      const outputPath = path.join(tempDir, filename);
      job.status = 'running';
      await this.save(job);
      if (speech) {
        const anchor = request.ref_audio_asset_id && await this.requireMediaAsset(request.ref_audio_asset_id, 'audio', 'INVALID_SPEECH_AUDIO');
        const mode = anchor ? 'voice_clone' : 'voice_design';
        signal.throwIfAborted();
        if (this.gpuLease) {
          await this.gpuLease.acquireForTts({ signal });
          this.lastComfyJobType = null;
        } else {
          await this.api('/free', { unload_models: true, free_memory: true }, signal)
            .then(() => { this.lastComfyJobType = null; }).catch(() => {});
        }
        try {
          signal.throwIfAborted();
          await this.speechRunner({
            mode, model_dir: qwenTtsModelDir(mode), text: request.text, language: request.language,
            instruct: request.voice_instruct, ref_audio_path: anchor?.path, ref_text: request.ref_text, output_path: outputPath
          }, { signal });
        } finally {
          this.gpuLease?.release('tts');
        }
      } else {
        const video = await this.requireMediaAsset(request.video_asset_id, 'video', 'VIDEO_ASSET_REQUIRED');
        const audio = await this.requireMediaAsset(request.audio_asset_id, 'audio', 'INVALID_SPEECH_AUDIO');
        const ambience = request.ambience_video_asset_id && await this.requireMediaAsset(request.ambience_video_asset_id, 'video', 'INVALID_AMBIENCE_VIDEO');
        if (ambience && !videoHasAudio(ambience.path)) throw new Error('AMBIENCE_AUDIO_MISSING');
        const media = await probeVideo(video.path);
        await runVideoMux({ videoPath: video.path, audioPath: audio.path, ambiencePath: ambience?.path,
          sourceHasAudio: !ambience && media.audio, ambienceVolumeDb: request.ambience_volume_db, duration: media.duration, outputPath }, { signal });
      }
      signal.throwIfAborted();
      // From here on the worker has exited and persistence owns the payload.
      this.localMediaJobs.set(id, null);
      await fs.rename(outputPath, path.join(outDir, filename));
      job.outputs = { save: { [speech ? 'audio' : 'videos']: [{ filename, subfolder: 'AgentGateway', type: 'output' }] } };
      job.status = 'persisting';
      await this.save(job);
      await this.output(id);
    } catch (error) {
      Object.assign(job, { status: signal.aborted ? 'cancelled' : 'failed', error: signal.aborted ? null : error.message });
      await this.save(job).catch(cause => console.error('[LOCAL_MEDIA_STATE_ERROR]', id, cause.message));
    } finally {
      if (tempDir) {
        await fs.rm(path.join(tempDir, filename), { force: true }).catch(() => {});
        await fs.rmdir(tempDir).catch(() => {});
      }
      this.localMediaJobs.delete(id);
      if (this.activeGpuJobId === id) this.activeGpuJobId = null;
      this.wakeScheduler();
    }
  }

  async cancel(id) {
    validate('cancel_job', { job_id: id });
    const job = await this.load(id).catch(() => null);
    if (!job) {
      return formatError('JOB_NOT_FOUND', 'Job ' + id + ' not found', { context: { job_id: id } });
    }
    if (['completed', 'failed', 'cancelled', 'persistence_error'].includes(job.status)) {
      return formatSuccess({ job_id: id, status: job.status, message: 'Job already terminal' });
    }

    if (!job.prompt_id) {
      const local = this.localMediaJobs.get(id);
      if (local && ['submitting', 'running'].includes(job.status)) {
        local.abort();
        return formatSuccess({ job_id: id, status: 'cancelling', cancel_method: 'local_worker_abort' });
      }
      if (job.status !== 'queued') {
        return formatError('CANCEL_IN_FLIGHT', 'Job submission is in flight; provider outcome is not known', {
          retryable: true, context: { job_id: id, status: job.status }
        });
      }
      // Atomic with scheduler's queued -> submitting claim. A losing cancel
      // cannot report success or interrupt a different running prompt.
      const index = new AssetIndex(this.dbFile, this.assetRoots);
      let changed;
      try {
        changed = index.db.prepare([
          "UPDATE jobs SET status='cancelled',state='cancelled',finished_at=?,updated_at=?",
          "WHERE job_id=? AND COALESCE(status,state)='queued' AND (prompt_id IS NULL OR prompt_id='')"
        ].join(' ')).run(new Date().toISOString(), new Date().toISOString(), id).changes;
      } finally {
        index.close();
      }
      if (changed !== 1) {
        const latest = await this.load(id);
        return formatError('CANCEL_STATE_CHANGED', 'Job changed while cancelling', {
          retryable: true, context: { job_id: id, status: latest.status }
        });
      }
      job.status = 'cancelled';
      job.finished_at = new Date().toISOString();
      await this.save(job);
      this.emit('job.cancelled', { job_id: id, status: 'cancelled', tool: job.type,
        session_id: job.session_id, workspace_id: job.workspace_id });
      this.wakeScheduler();
      return formatSuccess({ job_id: id, status: 'cancelled', cancel_method: 'local_unsubmitted' });
    }

    const promptId = job.prompt_id;
    let method = 'targeted_cancel';
    try {
      const before = await this.api('/queue');
      if (!Array.isArray(before.queue_running) || !Array.isArray(before.queue_pending)) {
        throw new Error('COMFY_QUEUE_INVALID');
      }
      if (before.queue_running.some(item => item[1] === promptId)) method = 'targeted_running_interrupt';
      else if (before.queue_pending.some(item => item[1] === promptId)) method = 'targeted_pending_delete';

      // This local ComfyUI endpoint calls interrupt_if_running(prompt_id)
      // under its queue mutex, or deletes that exact pending prompt. It returns
      // cancelled:false when the target has already disappeared.
      const provider = await this.api('/api/jobs/' + encodeURIComponent(promptId) + '/cancel', {});
      if (provider.cancelled !== true) {
        await this.status(id).catch(() => {});
        return formatError('CANCEL_NOT_CONFIRMED', 'ComfyUI did not cancel the target prompt', {
          retryable: true, context: { job_id: id, prompt_id: promptId, status: (await this.load(id)).status }
        });
      }

      let absentChecks = 0;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const queue = await this.api('/queue');
        const history = await this.api('/history/' + encodeURIComponent(promptId));
        if (!Array.isArray(queue.queue_running) || !Array.isArray(queue.queue_pending)) {
          throw new Error('COMFY_QUEUE_INVALID');
        }
        const record = history[promptId];
        if (record?.status?.completed && record.status.status_str !== 'error') {
          await this.status(id).catch(() => {});
          return formatError('JOB_ALREADY_COMPLETED', 'Prompt completed before cancellation was confirmed', {
            context: { job_id: id, prompt_id: promptId, status: (await this.load(id)).status }
          });
        }
        const present = queue.queue_running.some(item => item[1] === promptId)
          || queue.queue_pending.some(item => item[1] === promptId);
        absentChecks = present ? 0 : absentChecks + 1;
        if (absentChecks >= 2) {
          // A concurrent monitor may have recorded Comfy's interrupt as a
          // generic failure. Provider confirmation is stronger evidence, but
          // a genuinely completed job must never be overwritten.
          const index = new AssetIndex(this.dbFile, this.assetRoots);
          let changed;
          try {
            const stamp = new Date().toISOString();
            changed = index.db.prepare([
              "UPDATE jobs SET status='cancelled',state='cancelled',error=NULL,finished_at=?,updated_at=?",
              'WHERE job_id=? AND prompt_id=?',
              "AND COALESCE(status,state) IN ('queued','running','submitting','failed')"
            ].join(' ')).run(stamp, stamp, id, promptId).changes;
          } finally {
            index.close();
          }
          if (changed !== 1) {
            return formatError('CANCEL_STATE_CHANGED', 'Job reached another terminal state during cancellation', {
              context: { job_id: id, prompt_id: promptId, status: (await this.load(id)).status }
            });
          }
          const latest = await this.load(id);
          latest.status = 'cancelled';
          latest.error = null;
          await this.save(latest);
          this.emit('job.cancelled', { job_id: id, status: 'cancelled', tool: latest.type,
            session_id: latest.session_id, workspace_id: latest.workspace_id });
          if (this.activeGpuJobId === id) this.activeGpuJobId = null;
          this.wakeScheduler();
          return formatSuccess({
            job_id: id, prompt_id: promptId, status: 'cancelled', cancel_method: method
          });
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      return formatError('CANCEL_NOT_CONFIRMED', 'Target prompt is still active after cancel request', {
        retryable: true, context: { job_id: id, prompt_id: promptId, status: (await this.load(id)).status }
      });
    } catch (error) {
      return formatError('CANCEL_PROVIDER_FAILED', error.message, {
        retryable: true, context: { job_id: id, prompt_id: promptId, status: (await this.load(id)).status }
      });
    }
  }

  async status(id) {
    const job = await this.load(id);
    if (['completed', 'failed', 'cancelled', 'persistence_error'].includes(job.status)) return formatSuccess(job);
    if (!job.prompt_id) return formatSuccess(job);
    try {
      const history = (await this.api('/history/' + encodeURIComponent(job.prompt_id)))[job.prompt_id];
      if (history) {
        job.provider_missing_since = null;
        if (history.status?.status_str === 'error') {
          job.status = 'failed';
          job.error = history.status.messages;
        } else if (history.status?.completed) {
          job.status = 'persisting';
          job.outputs = history.outputs;
        }
      } else {
        const queue = await this.api('/queue');
        if (!Array.isArray(queue.queue_running) || !Array.isArray(queue.queue_pending)) {
          throw new Error('COMFY_QUEUE_INVALID');
        }
        if (queue.queue_running.some(item => item[1] === job.prompt_id)) {
          job.status = 'running';
          job.provider_missing_since = null;
        } else if (queue.queue_pending.some(item => item[1] === job.prompt_id)) {
          job.status = 'queued';
          job.provider_missing_since = null;
        } else {
          // History can lag queue removal. Exact, non-empty job-prefixed output
          // is provider evidence when Comfy history was pruned on restart.
          const outputDir = path.join(this.outputsDir, 'AgentGateway');
          const names = await fs.readdir(outputDir).catch(() => []);
          const items = [];
          for (const filename of names.filter(name => name.startsWith(job.job_id + '_'))) {
            const ext = path.extname(filename).toLowerCase();
            const kind = ['.mp4', '.webm'].includes(ext) ? 'videos'
              : ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) ? 'images' : null;
            if (!kind) continue;
            const stat = await fs.stat(path.join(outputDir, filename)).catch(() => null);
            if (stat?.isFile() && stat.size > 0) items.push({ kind, filename });
          }
          if (items.length) {
          job.status = 'persisting';
            job.provider_missing_since = null;
            job.outputs = { save: {} };
            for (const item of items) {
              (job.outputs.save[item.kind] ||= []).push({
                filename: item.filename, subfolder: 'AgentGateway', type: 'output'
              });
            }
          } else {
            const since = Date.parse(job.provider_missing_since || '');
            if (Number.isFinite(since) && Date.now() - since >= this.providerMissingGraceMs) {
              job.status = 'failed';
              job.error = 'COMFY_JOB_DISAPPEARED: target absent from queue/history/output after recovery grace';
              job.provider_missing_since = null;
            } else {
              job.provider_missing_since ||= new Date().toISOString();
              job.status = ['queued', 'running', 'submitting'].includes(job.status)
                ? job.status : 'running';
            }
          }
        }
      }
    } catch (error) {
      return formatError('COMFY_STATUS_ERROR', error.message, {
        retryable: true, context: { job_id: id, status: job.status }
      });
    }
    try {
      await this.save(job);
      return formatSuccess(job);
    } catch (error) {
      if (error.message.startsWith('JOB_STATE_CONFLICT:')) {
        return formatSuccess(await this.load(id));
      }
      throw error;
    }
  }

  async output(id, ctx = {}) {
    const res = await this.status(id);
    const job = res.ok ? res : await this.load(id);
    if (job.status !== 'completed' && job.status !== 'persisting') {
      return formatSuccess({ job_id: id, status: job.status, outputs: [] });
    }
    if (!isLocalMediaJob(job.type)) return this.persistOutput(job, ctx);
    if (this.localMediaPersistence.has(id)) return this.localMediaPersistence.get(id);
    if (job.status === 'completed') {
      const index = new AssetIndex(this.dbFile, this.assetRoots);
      try {
        const assets = await Promise.all(job.output_asset_ids.map(assetId => index.get(assetId, { withPath: true, touch: false }).catch(() => null)));
        const outputs = assets.filter(asset => asset?.path && !asset.missing)
          .map(({ asset_id, path, type, name, bytes, duration }) => ({ asset_id, path, type, name, bytes, duration }));
        return formatSuccess({ job_id: id, status: job.status, outputs });
      } finally { index.close(); }
    }
    const persistence = this.persistOutput(job, ctx).finally(() => this.localMediaPersistence.delete(id));
    this.localMediaPersistence.set(id, persistence);
    return persistence;
  }

  async persistOutput(job, ctx) {
    const id = job.job_id;
    try {
    const root = await fs.realpath(this.outputsDir);
    const rawItems = [
      ...(job.outputs?.save?.images || []),
      ...(job.outputs?.save?.videos || []),
      ...(job.outputs?.save?.gifs || []),
      ...(job.outputs?.save?.audio || [])
    ];
    const outputs = [];
    // Assigned inside the try (verifyOutputs needs the live index handle) and
    // acted on after the finally closes it.
    let verificationError = null;
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    try {
      const isVideoUpscale = job.type === 'upscale_video';
      const isVideoAudio = job.type === 'add_video_audio' || job.type === 'mux_video_audio';
      const isSpeech = job.type === 'generate_speech';
      const parentId = job.request?.asset_id || job.request?.video_asset_id || job.request?.ref_audio_asset_id;
      const useSourceScale = isVideoUpscale && ['nomos2x', 'fast_2x'].includes(job.request?.upscaler);
      const sourceSize = (useSourceScale || isVideoAudio) && parentId
        ? index.db.prepare("SELECT width,height,duration FROM assets WHERE asset_id=? AND type='video'").get(parentId)
        : null;
      const scale = Number(job.request?.scale) === 4 ? 4 : 2;
      for (const item of rawItems) {
        const subfolder = item.subfolder ? item.subfolder.replace(/\\/g, '/') : '';
        if (item.type !== 'output' || subfolder !== 'AgentGateway') throw new Error('OUTPUT_PATH_REJECTED: ' + JSON.stringify(item));
        const file = await fs.realpath(path.join(root, subfolder, item.filename));
        if (!file.toLowerCase().startsWith((root + path.sep).toLowerCase())) throw new Error('OUTPUT_ESCAPES_ROOT');
        const stat = await fs.stat(file);
        const isVideo = /\.(mp4|webm)$/i.test(file);
        let width = job.request?.width ?? null;
        let height = job.request?.height ?? null;
        let durationMeta = {};
        if (isVideoUpscale && isVideo && (!width || !height)) {
          const size = sourceSize?.width > 0 && sourceSize?.height > 0
            ? { width: sourceSize.width * scale, height: sourceSize.height * scale }
            : await probeVideo(file).catch(() => null);
          width ||= size?.width ?? null;
          height ||= size?.height ?? null;
        }
        if (isVideoAudio && isVideo) {
          width = sourceSize?.width || null;
          height = sourceSize?.height || null;
          const sourceDuration = sourceSize?.duration > 0 ? sourceSize.duration : null;
          const output = !width || !height || !sourceDuration ? await probeVideo(file).catch(() => null) : null;
          width ||= output?.width ?? null;
          height ||= output?.height ?? null;
          const duration = sourceDuration ?? output?.duration;
          if (duration > 0) durationMeta = { duration, duration_source: sourceDuration ? 'source_asset' : 'ffmpeg' };
        }
        const asset_id = await index.indexFile(file, {
          prompt: job.request?.text || job.request?.prompt || '',
          width,
          height,
          ...durationMeta,
          workflow: job.type === 'add_video_audio' ? VIDEO_AUDIO_WORKFLOW : job.model_name || job.type || 'gateway_job',
          workflow_source: 'gateway_job',
          // Provenance from the submitting caller. Without this a completed
          // render had no owner, which is why Work output could look "lost"
          // behind acceptance fixtures in one global listing.
          //
          // Precedence matters: the job record survives a gateway restart,
          // while `ctx` only exists for the call that started the monitor. So
          // the persisted job wins when both are present.
          source_scope: job.source_scope || ctx.source_scope || 'work',
          source_workspace_id: job.workspace_id || ctx.workspace_id || null,
          created_by: (job.source_scope || ctx.source_scope) === 'system_test' ? 'test' : 'user',
        }, isSpeech ? 'qwen3_tts' : undefined);
        index.recordLineage({
          asset_id,
          parent_asset_id: parentId || job.request?.control_video_asset_id || null,
          operation: job.type || 'generate',
          model: job.model_name || 'unknown',
          prompt: job.request?.prompt || '',
          job_id: job.job_id,
          session_id: ctx.session_id || job.session_id || null
        });
        const coll = index.db.prepare('SELECT collection_id FROM collections WHERE name=?').get('AgentGateway-Production');
        if (coll) {
          try {
            index.db.prepare('INSERT OR IGNORE INTO collection_assets(collection_id, asset_id) VALUES(?,?)').run(coll.collection_id, asset_id);
          } catch (_) {}
        }
        outputs.push({
          asset_id,
          path: file,
          name: path.basename(file),
          type: isSpeech ? 'audio' : isVideo ? 'video' : 'image',
          bytes: stat.size,
          ...(isSpeech ? { duration: index.db.prepare('SELECT duration FROM assets WHERE asset_id=?').get(asset_id)?.duration ?? null }
            : isVideoAudio && durationMeta.duration > 0 ? { duration: durationMeta.duration } : {})
        });
        this.emit('asset.created', {
          asset_id,
          job_id: job.job_id,
          tool: job.type || 'unknown',
          session_id: ctx.session_id || job.session_id || null,
          // Carried on the event so subscribers can filter by surface instead
          // of assuming every new asset belongs to whatever view is mounted.
          //
          // Precedence mirrors the indexFile call above: the persisted job wins
          // over `ctx`, because a monitor resumed after a gateway restart has no
          // ctx and would otherwise announce a test asset as `work`.
          source_scope: job.source_scope || ctx.source_scope || 'work',
          workspace_id: job.workspace_id || ctx.workspace_id || null
        });
      }
      // -------------------------------------------------------------- verify
      // FROZEN CONTRACT: `completed` means the BACKEND persistence chain is
      // complete -- provider succeeded, the output file really exists,
      // indexFile() succeeded, an `assets` row exists, `GET /api/assets/:id`
      // would resolve it, and the scope is stamped. Frontend rendering is NOT
      // part of this state machine; that belongs to E2E acceptance.
      //
      // This MUST run inside the try: `verifyOutputs` queries the live index,
      // and the `finally` below closes that handle. Running it afterwards made
      // every real generation report `persistence_error` with the misleading
      // reason "database is not open", even when persistence had fully
      // succeeded.
      verificationError = verifyOutputs(index, outputs);
    } finally {
      index.close();
    }
    if (verificationError) {
      job.status = 'persistence_error';
      job.error = verificationError;
      job.output_asset_ids = null;
      await this.save(job);
      return formatError('ASSET_PERSISTENCE_FAILED', verificationError, {
        retryable: false,
        context: { job_id: id, expected_outputs: rawItems.length, persisted: outputs.length }
      });
    }

    job.output_asset_ids = outputs.map(o => o.asset_id);
    job.status = 'completed';
    job.error = null;
    await this.save(job);
    return formatSuccess({ job_id: id, status: job.status, outputs });
    } catch (error) {
      const latest = await this.load(id).catch(() => null);
      if (latest?.status === 'completed') {
        return formatSuccess({ job_id: id, status: 'completed', output_asset_ids: latest.output_asset_ids });
      }
      if (latest?.status === 'persistence_error') {
        return formatError('ASSET_PERSISTENCE_FAILED', String(latest.error || error.message), {
          retryable: false, context: { job_id: id }
        });
      }
      job.status = 'persistence_error';
      job.error = error instanceof Error ? error.message : String(error);
      await this.save(job);
      return formatError('ASSET_PERSISTENCE_FAILED', job.error, {
        retryable: false, context: { job_id: id }
      });
    }
  }

  /**
   * Phase B minimal job monitor.
   * Polls ComfyUI history through the existing status()/output() methods and
   * lets the existing save() emit job.queued/running/completed/failed events.
   * Asset indexing + asset.created are triggered by output() on completion.
   */
  async monitor(jobId, {
    workspace_id = null,
    conversation_id = null,
    session_id = null,
    source_scope = 'work',
    intervalMs = 2000,
    timeoutMs = 45 * 60 * 1000
  } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (!this.schedulerStopped && Date.now() < deadline) {
      const statusRes = await this.status(jobId)
        .catch(error => formatError('COMFY_STATUS_ERROR', error.message, { retryable: true }));
      const job = statusRes?.ok ? statusRes : await this.load(jobId).catch(() => null);
      if (!job) return formatError('JOB_NOT_FOUND', 'Job ' + jobId + ' not found');
      const state = job.status || job.state;
      if (state === 'persisting' || state === 'completed') {
        return this.output(jobId, { workspace_id, conversation_id, session_id, source_scope });
      }
      if (['failed', 'cancelled', 'persistence_error'].includes(state)) return formatSuccess(job);
      await this.waitForMonitor(intervalMs);
    }
    if (this.schedulerStopped) return formatError('JOB_MONITOR_STOPPED', 'Gateway stopped monitoring');
    // A timeout is not proof that Comfy stopped. Keep the DB slot occupied;
    // the periodic reconciler will continue checking this prompt.
    return formatError('JOB_MONITOR_TIMEOUT', 'Job ' + jobId + ' has not reached a terminal state', {
      retryable: true, context: { job_id: jobId }
    });
  }

  async lineage(asset_id) {
    validate('get_asset_lineage', { asset_id });
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    try {
      const data = index.getLineage(asset_id);
      return formatSuccess(data);
    } finally {
      index.close();
    }
  }

  async call(name, args, ctx = {}) {
    validate(name, args);
    const sessionId = ctx.session_id || 'global';
    const callHash = createHash('sha256').update(`${sessionId}:${name}:${JSON.stringify(args)}`).digest('hex');
    const index = new AssetIndex(this.dbFile, this.assetRoots);
    try {
      const prev = index.db.prepare('SELECT response_json FROM tool_executions WHERE call_hash=? AND status=?').get(callHash, 'completed');
      if (prev) {
        return JSON.parse(prev.response_json);
      }
    } finally {
      index.close();
    }

    try {
      let result;
      if (ASSET_TOOLS.some(t => t.name === name)) {
        const idx = new AssetIndex(this.dbFile, this.assetRoots);
        try {
          result = formatSuccess(await idx.call(name, args));
        } finally {
          idx.close();
        }
      } else if (name === 'generate_image') {
        result = await this.generate(args, ctx);
      } else if (name === 'edit_image') {
        result = await this.edit(args, ctx);
      } else if (name === 'upscale_image') {
        result = await this.upscale(args, ctx);
      } else if (name === 'upscale_video') {
        result = await this.upscaleVideo(args, ctx);
      } else if (name === 'add_video_audio') {
        result = await this.addVideoAudio(args, ctx);
      } else if (name === 'generate_speech') {
        result = await this.generateSpeech(args, ctx);
      } else if (name === 'mux_video_audio') {
        result = await this.muxVideoAudio(args, ctx);
      } else if (name === 'generate_video') {
        result = await this.video(args, ctx);
      } else if (name === 'cancel_job') {
        result = await this.cancel(args.job_id);
      } else if (name === 'get_asset_lineage') {
        result = await this.lineage(args.asset_id);
      } else if (name === 'list_available_models') {
        result = await this.models();
      } else if (name === 'get_output') {
        result = await this.output(args.job_id, ctx);
      } else if (name === 'get_job_status') {
        const deadline = Date.now() + 120000;
        let jobRes;
        do {
          jobRes = await this.status(args.job_id);
          const st = jobRes.status || jobRes.value?.status;
          if (!['running', 'queued'].includes(st)) break;
          await new Promise(r => setTimeout(r, 1500));
        } while (Date.now() < deadline);
        result = jobRes;
      } else {
        throw new Error('UNKNOWN_TOOL: ' + name);
      }

      result = sanitizeToolResult(name, result);
      this.emit('tool.completed', { tool: name, session_id: sessionId, workspace_id: ctx.workspace_id || null, conversation_id: ctx.conversation_id || null, tool_call_id: ctx.tool_call_id || null, result });

      const idx = new AssetIndex(this.dbFile, this.assetRoots);
      try {
        idx.db.prepare(
          'INSERT OR REPLACE INTO tool_executions (tool_call_id, session_id, tool_name, call_hash, idempotency_key, request_json, response_json, result, status, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
          randomUUID(),
          sessionId,
          name,
          callHash,
          callHash,
          JSON.stringify(args),
          JSON.stringify(result),
          JSON.stringify(result),
          'completed',
          new Date().toISOString(),
          new Date().toISOString()
        );
      } finally {
        idx.close();
      }
      return result;
    } catch (err) {
      const code = ['generate_video', 'add_video_audio'].includes(name) && err.status === 400 && err.code ? err.code : 'TOOL_ERROR';
      const structured = formatError(code, err.message, { retryable: false, context: { tool: name, args } });
      this.emit('tool.failed', { tool: name, session_id: sessionId, workspace_id: ctx.workspace_id || null, conversation_id: ctx.conversation_id || null, error: structured });
      const idx = new AssetIndex(this.dbFile, this.assetRoots);
      try {
        idx.db.prepare(
          'INSERT OR REPLACE INTO tool_executions (tool_call_id, session_id, tool_name, call_hash, idempotency_key, request_json, response_json, result, status, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
          randomUUID(),
          sessionId,
          name,
          callHash,
          callHash,
          JSON.stringify(args),
          JSON.stringify(structured),
          JSON.stringify(structured),
          'failed',
          new Date().toISOString(),
          new Date().toISOString()
        );
      } finally {
        idx.close();
      }
      return structured;
    }
  }
}
