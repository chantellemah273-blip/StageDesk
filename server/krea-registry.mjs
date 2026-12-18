import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { CONFIG_DIR, PROJECT_ROOT, readLocalJsonConfig } from './runtime.mjs';

const DEFAULT_KREA_WEIGHTS = Object.freeze({
  unet: 'krea2_turbo_fp8_scaled.safetensors',
  encoder: 'qwen3vl_4b_fp8_scaled.safetensors',
  vae: 'qwen_image_vae.safetensors'
});

function loadKreaWeights() {
  const { exists, data } = readLocalJsonConfig(
    'STAGEDESK_MODEL_CONFIG',
    path.join(CONFIG_DIR, 'models.local.json')
  );
  if (!exists) return { ...DEFAULT_KREA_WEIGHTS };
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('INVALID_MODEL_CONFIG: root must be a JSON object');
  }
  if (data.krea2_turbo === undefined) return { ...DEFAULT_KREA_WEIGHTS };
  const override = data.krea2_turbo;
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    throw new Error('INVALID_MODEL_CONFIG: krea2_turbo must be an object');
  }
  const merged = { ...DEFAULT_KREA_WEIGHTS };
  for (const key of ['unet', 'encoder', 'clip', 'vae']) {
    if (override[key] === undefined) continue;
    if (typeof override[key] !== 'string' || !override[key].trim()) {
      throw new Error(`INVALID_MODEL_CONFIG: krea2_turbo.${key} must be a non-empty string`);
    }
    if (key === 'clip') merged.encoder = override[key].trim();
    else merged[key] = override[key].trim();
  }
  return merged;
}

const KREA_WEIGHTS = loadKreaWeights();

/** The Gateway owns all on-disk Krea model mappings. UI clients send model_id only. */
export const KREA_MODEL_REGISTRY = Object.freeze({
  krea2_turbo: Object.freeze({
    model_id: 'krea2_turbo',
    display_name: 'Krea 2 Turbo',
    workflow: 'Krea2-Turbo-FP8-8GB.json',
    unet: KREA_WEIGHTS.unet,
    encoder: KREA_WEIGHTS.encoder,
    clip_type: 'krea2',
    vae: KREA_WEIGHTS.vae,
    steps: 8,
    sampler: 'euler',
    scheduler: 'simple',
    cfg: 1,
    supports_reference_images: false,
  }),
});

/**
 * Built-in LoRA registry. Intentionally empty: StageDesk ships no bundled
 * third-party or adult weights. Users install their own LoRAs through
 * `npm run lora:install` (which writes `config/loras.local.json`) or by editing
 * the local config file directly.
 */
export const KREA_LORA_REGISTRY = Object.freeze([]);

export const DEFAULT_LORA_CONFIG_FILE = path.join(CONFIG_DIR, 'loras.local.json');

export function loraConfigPath() {
  return process.env.STAGEDESK_LORA_CONFIG
    ? path.resolve(process.env.STAGEDESK_LORA_CONFIG)
    : DEFAULT_LORA_CONFIG_FILE;
}

export function loraDirectory() {
  const root = process.env.COMFYUI_ROOT || path.join(PROJECT_ROOT, 'ComfyUI');
  return path.join(root, 'models', 'loras');
}

const LORA_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

function nonEmptyString(value, field, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`INVALID_LORA_CONFIG: ${label} ${field} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

function normalizeComfyName(raw, filename, label) {
  const name = raw === undefined || raw === null || raw === '' ? filename : String(raw).trim();
  const unified = name.replace(/\\/g, '/');
  if (!unified || unified.startsWith('/') || /^[a-z]:/i.test(name) || unified.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`INVALID_LORA_CONFIG: ${label} comfy_name is not a safe relative path`);
  }
  return name.replace(/[\\/]+/g, '/');
}

function finiteNumber(value, fallback, field, label) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`INVALID_LORA_CONFIG: ${label} ${field} must be a finite number`);
  return number;
}

/** Validate and normalize one user-provided LoRA registry entry. */
export function validateLoraEntry(raw, index = 0, filePath = 'loras config') {
  const label = `entry[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`INVALID_LORA_CONFIG: ${label} must be an object`);
  }
  const id = nonEmptyString(raw.id, 'id', label);
  if (!LORA_ID_PATTERN.test(id)) {
    throw new Error(`INVALID_LORA_CONFIG: ${label} id "${id}" must be 2-64 lowercase letters, digits, "_" or "-"`);
  }
  const displayName = nonEmptyString(raw.display_name ?? raw.name, 'display_name', label);
  const filename = nonEmptyString(raw.filename, 'filename', `entry "${id}"`);
  if (!filename.toLowerCase().endsWith('.safetensors') || /[\\/]/.test(filename)) {
    throw new Error(`INVALID_LORA_CONFIG: entry "${id}" filename must be a plain .safetensors file name`);
  }
  const comfyName = normalizeComfyName(raw.comfy_name, filename, `entry "${id}"`);
  if (!Array.isArray(raw.compatible_models) || raw.compatible_models.length === 0 ||
      !raw.compatible_models.every(model => typeof model === 'string' && model.trim())) {
    throw new Error(`INVALID_LORA_CONFIG: entry "${id}" compatible_models must be a non-empty array of model ids`);
  }
  const compatibleModels = [...new Set(raw.compatible_models.map(model => model.trim()))];
  const compatibilityStatus = {};
  for (const model of compatibleModels) {
    const value = raw.compatibility_status && typeof raw.compatibility_status === 'object'
      ? raw.compatibility_status[model] : undefined;
    compatibilityStatus[model] = typeof value === 'string' && value.trim()
      ? value.trim()
      : 'LOAD PASS / EFFECT NOT VERIFIED';
  }
  const minStrength = finiteNumber(raw.min_strength, 0.4, 'min_strength', `entry "${id}"`);
  const maxStrength = finiteNumber(raw.max_strength, 1.2, 'max_strength', `entry "${id}"`);
  const defaultStrength = finiteNumber(raw.default_strength, 0.8, 'default_strength', `entry "${id}"`);
  const strengthStep = finiteNumber(raw.strength_step, 0.05, 'strength_step', `entry "${id}"`);
  if (minStrength > defaultStrength || defaultStrength > maxStrength) {
    throw new Error(`INVALID_LORA_CONFIG: entry "${id}" requires min_strength <= default_strength <= max_strength`);
  }
  if (strengthStep <= 0) throw new Error(`INVALID_LORA_CONFIG: entry "${id}" strength_step must be > 0`);

  let bytes = null;
  if (raw.bytes !== undefined && raw.bytes !== null) {
    if (!Number.isInteger(raw.bytes) || raw.bytes < 0) {
      throw new Error(`INVALID_LORA_CONFIG: entry "${id}" bytes must be a non-negative integer`);
    }
    bytes = raw.bytes;
  }
  let sha256 = null;
  if (raw.sha256 !== undefined && raw.sha256 !== null && raw.sha256 !== '') {
    if (typeof raw.sha256 !== 'string' || !SHA256_PATTERN.test(raw.sha256)) {
      throw new Error(`INVALID_LORA_CONFIG: entry "${id}" sha256 must be a 64-character hex string`);
    }
    sha256 = raw.sha256.toUpperCase();
  }
  if (raw.clip_skip !== undefined && raw.clip_skip !== null && (!Number.isFinite(Number(raw.clip_skip)) || Number(raw.clip_skip) < 0)) {
    throw new Error(`INVALID_LORA_CONFIG: entry "${id}" clip_skip must be a non-negative number`);
  }

  const source = optionalString(raw.source, 'local');
  const license = raw.license && typeof raw.license === 'object' && !Array.isArray(raw.license)
    ? {
        name: optionalString(raw.license.name, 'UNKNOWN'),
        allow_no_credit: raw.license.allow_no_credit === true,
        allow_commercial_use: Array.isArray(raw.license.allow_commercial_use)
          ? raw.license.allow_commercial_use.filter(item => typeof item === 'string')
          : ['UNKNOWN'],
        allow_derivatives: raw.license.allow_derivatives === true,
        allow_different_license: raw.license.allow_different_license === true,
      }
    : {
        name: 'UNKNOWN',
        allow_no_credit: true,
        allow_commercial_use: ['UNKNOWN'],
        allow_derivatives: true,
        allow_different_license: true,
      };

  return Object.freeze({
    id,
    display_name: displayName,
    category: optionalString(raw.category, '自定义').trim() || '自定义',
    filename,
    comfy_name: comfyName,
    base_model: optionalString(raw.base_model, 'Custom').trim() || 'Custom',
    compatible_models: Object.freeze(compatibleModels),
    compatibility_status: Object.freeze(compatibilityStatus),
    creator: optionalString(raw.creator, 'local'),
    source,
    download_source: optionalString(raw.download_source, source),
    source_type: optionalString(raw.source_type, 'LOCAL / INSTALLED'),
    civitai_model_id: raw.civitai_model_id ?? null,
    version: optionalString(raw.version, '1.0'),
    version_id: Number.isFinite(Number(raw.version_id)) ? Number(raw.version_id) : 1,
    released_at: optionalString(raw.released_at, new Date().toISOString()),
    bytes,
    sha256,
    license: Object.freeze(license),
    default_strength: defaultStrength,
    min_strength: minStrength,
    max_strength: maxStrength,
    strength_step: strengthStep,
    strength_source: optionalString(raw.strength_source, 'Configured in local LoRA registry; verify visual output after first generation.'),
    trigger: typeof raw.trigger === 'string' && raw.trigger.trim() ? raw.trigger.trim() : null,
    _config_file: filePath,
  });
}

/** Parse a loras config document (array or `{ loras: [...] }`). */
export function parseLoraConfig(data, filePath = 'loras config') {
  const list = Array.isArray(data) ? data : (data && typeof data === 'object' && Array.isArray(data.loras) ? data.loras : null);
  if (!list) {
    throw new Error(`INVALID_LORA_CONFIG: ${filePath} must be a JSON array or an object with a "loras" array`);
  }
  const seen = new Set();
  return list.map((raw, index) => {
    const entry = validateLoraEntry(raw, index, filePath);
    if (seen.has(entry.id)) {
      throw new Error(`INVALID_LORA_CONFIG: duplicate LoRA id "${entry.id}" in ${filePath}`);
    }
    seen.add(entry.id);
    return entry;
  });
}

/** Load the user's local LoRA registry. Missing file returns an empty list. */
export function loadConfiguredLoras() {
  const file = loraConfigPath();
  let raw;
  try {
    raw = fsSync.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`INVALID_LORA_CONFIG: ${file} is not valid JSON (${error.message})`);
  }
  return parseLoraConfig(data, file);
}

function entriesForLookup() {
  return [...KREA_LORA_REGISTRY, ...loadConfiguredLoras()];
}

export function kreaModelById(modelId) {
  return KREA_MODEL_REGISTRY[modelId] || null;
}

export function isKreaModel(modelId) {
  return Boolean(kreaModelById(modelId));
}

const LORA_CAPABLE_MODELS = Object.freeze(['krea2_turbo', 'qwen21_stock_t2i', 'qwen21_stock_edit']);

export function modelSupportsLora(modelId) {
  return LORA_CAPABLE_MODELS.includes(modelId);
}

/** Validate user selections and turn them into immutable, canonical snapshots. */
export function normalizeKreaLoraSelections(value, modelId) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('INVALID_LORA_SELECTION');
  if (value.length > 1) throw new Error('LORA_STACK_NOT_SUPPORTED');
  const entries = entriesForLookup();
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  if (value.length && !entries.some(entry => entry.compatible_models.includes(modelId))) {
    throw new Error('LORA_MODEL_UNSUPPORTED');
  }

  return value.map(selection => {
    if (!selection || typeof selection !== 'object' || typeof selection.id !== 'string') {
      throw new Error('INVALID_LORA_SELECTION');
    }
    const entry = byId.get(selection.id);
    if (!entry || !entry.compatible_models.includes(modelId)) throw new Error('LORA_MODEL_UNSUPPORTED');
    const strength = Number(selection.strength);
    if (!Number.isFinite(strength) || strength < entry.min_strength || strength > entry.max_strength) {
      throw new Error(`LORA_STRENGTH_OUT_OF_RANGE: ${entry.display_name}`);
    }
    const hasFingerprint = selection.filename != null || selection.sha256 != null || selection.version_id != null;
    if ((selection.filename && selection.filename !== entry.filename)
      || (selection.sha256 && entry.sha256 && String(selection.sha256).toUpperCase() !== entry.sha256)
      || (selection.version_id != null && Number(selection.version_id) !== entry.version_id)) {
      throw new Error(`HISTORICAL_LORA_UNAVAILABLE: ${entry.display_name}`);
    }
    return Object.freeze({
      id: entry.id,
      display_name: entry.display_name,
      filename: entry.filename,
      comfy_name: entry.comfy_name,
      strength,
      sha256: entry.sha256,
      version: entry.version,
      version_id: entry.version_id,
      source_type: entry.source_type,
      _historical_fingerprint: hasFingerprint,
    });
  });
}

async function hashFile(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex').toUpperCase();
}

export function resolveLoraFilePath(entry, directory = loraDirectory()) {
  const relative = String(entry.comfy_name || entry.filename).replace(/\\/g, '/');
  const parts = relative.split('/');
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error(`INVALID_LORA_PATH: ${entry.id}`);
  }
  return path.join(directory, ...parts);
}

async function verifyInstalledFile(entry) {
  let filePath;
  try {
    filePath = resolveLoraFilePath(entry);
  } catch {
    return { available: false, actual_sha256: null };
  }
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return { available: false, actual_sha256: null };
  }
  if (!stat.isFile()) return { available: false, actual_sha256: null };
  if (entry.bytes !== null && stat.size !== entry.bytes) return { available: false, actual_sha256: null };
  if (!entry.sha256) return { available: true, actual_sha256: null };
  const actual = await hashFile(filePath);
  return { available: actual === entry.sha256, actual_sha256: actual };
}

/** Strict file check used by submit and regenerate before a Job enters Queue. */
export async function resolveKreaLoraSelections(value, modelId) {
  const normalized = normalizeKreaLoraSelections(value, modelId);
  const entries = entriesForLookup();
  for (const selection of normalized) {
    const entry = entries.find(item => item.id === selection.id);
    const file = await verifyInstalledFile(entry);
    if (!file.available) {
      const error = selection._historical_fingerprint
        ? `HISTORICAL_LORA_UNAVAILABLE: ${entry.display_name}`
        : `LORA_FILE_UNAVAILABLE: ${entry.display_name}`;
      throw new Error(error);
    }
  }
  return normalized.map(({ _historical_fingerprint, ...snapshot }) => snapshot);
}

/** Product-facing registry. Availability includes byte size and SHA256 checks. */
export async function listKreaLoraRegistry() {
  const entries = entriesForLookup();
  return Promise.all(entries.map(async entry => {
    const { available } = await verifyInstalledFile(entry);
    const { comfy_name, _config_file, ...publicEntry } = entry;
    return { ...publicEntry, available };
  }));
}
