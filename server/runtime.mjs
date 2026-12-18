import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

/** Directory containing the gateway source (`server/`). */
export const ROOT = path.dirname(fileURLToPath(import.meta.url));
/** Repository root (contains `web/`, `server/`, `config/`, `scripts/`). */
export const PROJECT_ROOT = path.resolve(ROOT, '..');

/** Runtime data directory. All mutable state defaults under this directory. */
export const DATA_DIR = process.env.STAGEDESK_DATA_DIR
  ? path.resolve(process.env.STAGEDESK_DATA_DIR)
  : path.join(PROJECT_ROOT, 'data');
export const STATE_DIR = path.join(DATA_DIR, 'state');
export const OUTPUTS_DIR = path.join(DATA_DIR, 'outputs');
export const INPUTS_DIR = path.join(DATA_DIR, 'inputs');
export const CACHE_DIR = path.join(DATA_DIR, 'cache');

/** Configuration directory for user-maintained extension files. */
export const CONFIG_DIR = path.join(PROJECT_ROOT, 'config');

/** ComfyUI API endpoint. */
export const COMFYUI_URL = process.env.COMFYUI_URL || 'http://127.0.0.1:8188';
/** ComfyUI install root (contains models/, custom_nodes/, ...). Optional. */
export const COMFYUI_ROOT = process.env.COMFYUI_ROOT || '';
/** Default ComfyUI root when COMFYUI_ROOT is not configured. */
export const defaultComfyRoot = () => COMFYUI_ROOT || path.join(PROJECT_ROOT, 'ComfyUI');

/** FFmpeg executable used for media probing/muxing/posters. */
export const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
/** Python executable used for optional media metadata probing. */
export const PYTHON_BIN = process.env.STAGEDESK_PYTHON || 'python';

export const GATEWAY_PORT = Number(process.env.STAGEDESK_PORT || process.env.GATEWAY_PORT || 3308);
export const GATEWAY_HOST = process.env.STAGEDESK_HOST || '127.0.0.1';

/**
 * Read a local JSON configuration file. Missing files return null; malformed
 * files throw an explicit error so typos never silently disable a feature.
 */
export function readLocalJsonConfig(envKey, defaultFile) {
  const configured = envKey ? process.env[envKey] : '';
  const file = configured ? path.resolve(configured) : defaultFile;
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { file, exists: false, data: null };
    throw error;
  }
  try {
    return { file, exists: true, data: JSON.parse(raw.replace(/^\uFEFF/, '')) };
  } catch (error) {
    throw new Error(`INVALID_CONFIG_JSON: ${file} (${error.message})`);
  }
}

function canonicalPath(p) {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    real = resolved;
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Junction/symlink-safe check for whether an ESM module is the CLI entry point.
 * Plain path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) silently
 * returns false on Windows NTFS junctions because Node resolves import.meta.url
 * through realpath while leaving process.argv[1] as the junction path.
 */
export function isDirectRun(metaUrl) {
  if (!process.argv[1]) return false;
  return canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(metaUrl));
}
