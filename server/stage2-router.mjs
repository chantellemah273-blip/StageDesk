import { projectAssetOrigins, retireProjectAssets, isCanvasRequest } from './project-assets.mjs';
import { INPUTS_DIR } from './runtime.mjs';
import { extractVideoLastFrame, concatVideos, exportTimelineVideo, planVideoChainPrompts, ensureVideoPoster, ensureImageThumbnail, ensureVideoProxy, cleanupVideoProxies, isVideoProxyAssetId } from './video-chain.mjs';
import { CanvasStore, routeCanvas } from './canvas-store.mjs';
import { createCanvasAgentRouter } from './canvas-agent/router.mjs';
import { CreationConversations } from './creation-conversations.mjs';
import { imageSampling, imageModelName } from './creation-sampling.mjs';
import { DEFAULT_VIDEO_MODEL_ID, resolveModelForTool } from './models/registry.mjs';
import { assetDeletionInfo, changeAssetLibrary, retireWorkAsset } from './asset-library.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AssetIndex, publicAsset, publicJobs, publicRequestSnapshot, publicLineage, ASSET_SCOPE_FILTERS, AUDIO_MIME } from './assets.mjs';
import { isKreaModel, kreaModelById, modelSupportsLora, listKreaLoraRegistry, normalizeKreaLoraSelections } from './krea-registry.mjs';
import { workspaceScope } from './workspace-store.mjs';
import { sanitizeToolResult } from './aigc.mjs';
import { buildProviderContext } from './context-builder.mjs';

const BODY_LIMIT = 1024 * 1024;

export class HttpError extends Error {
  constructor(status, code, message, retryable = false, context = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.context = context;
  }
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new HttpError(413, 'BODY_TOO_LARGE', `request body exceeds ${BODY_LIMIT} bytes`));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        const value = JSON.parse(body);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be a JSON object');
        resolve(value);
      } catch (e) {
        reject(new HttpError(400, 'INVALID_JSON_BODY', e.message));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
}

function queryInt(url, key, fallback) {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new HttpError(400, 'INVALID_QUERY', `${key} must be an integer`);
  return value;
}

function idParam(value, field = 'id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new HttpError(400, 'INVALID_ID', `${field} is malformed`);
  }
  return value;
}

function errorStatus(e) {
  const code = typeof e?.code === 'string' ? e.code : '';
  const message = e.message || '';
  if (['WORKSPACE_NOT_FOUND', 'CONVERSATION_NOT_FOUND', 'MESSAGE_NOT_FOUND', 'ASSET_NOT_FOUND', 'JOB_NOT_FOUND', 'PROMPT_PRESET_NOT_FOUND', 'PROVIDER_NOT_FOUND'].includes(code)) return 404;
  if (code === 'DUPLICATE_MESSAGE' || code === 'REVISION_CONFLICT' || code === 'CREATOR_CONFIRMATION_REQUIRED' || code === 'CONFLICT_FORCE_OVERRIDE_REQUIRED') return 409;
  if (code === 'QWEN_NOT_READY') return 503;
  if (code === 'COMFY_BUSY') return 409;
  // Request-level validation: a caller asking for the wrong surface must get a
  // clear 400, not an opaque 500.
  if (code === 'WORKSPACE_SCOPE_MISMATCH') return 400;
  // A paging/count argument outside the published range is a bad request, not a
  // server fault. `AssetIndex.search` throws a PLAIN Error whose message IS the
  // code (no `.code` property), so match the message as well -- otherwise this
  // surfaced as an opaque 500 `INTERNAL_ERROR`.
  const token = code || message;
  if (token === 'INVALID_LIMIT' || token === 'INVALID_OFFSET' || token === 'INVALID_SCOPE' || token === 'INVALID_SCOPE_FILTER') return 400;
  if (code?.startsWith('INVALID_') || code === 'ASSET_ID_REQUIRED' || code === 'EMPTY_MESSAGE' || code === 'CONVERSATION_REQUIRED') return 400;
  if (code === 'SCOPE_REQUIRED' || code === 'ASSET_SCOPE_MISMATCH') return 400;
  if (/NOT_FOUND/.test(code || message)) return 404;
  return 500;
}

function publicJobResult(result) {
  if (!result || result.ok === false) return result;
  const { outputs, value, ...safe } = result;
  delete safe.request;
  safe.model_name = imageModelName(safe.request_snapshot?.model_id) || safe.model_name;
  return safe;
}

function contentTypeFor(file, type) {
  if (type === 'audio') return AUDIO_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  if (type === 'video') {
    if (file.endsWith('.webm')) return 'video/webm';
    if (file.endsWith('.mov')) return 'video/quicktime';
    return 'video/mp4';
  }
  if (file.endsWith('.jpg') || file.endsWith('.jpeg')) return 'image/jpeg';
  if (file.endsWith('.webp')) return 'image/webp';
  if (file.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

const UPLOAD_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.mov', '.webm', '.mkv']);

function safeExt(name, type) {
  const fromName = path.extname(String(name || '')).toLowerCase();
  if (UPLOAD_EXT.has(fromName)) return fromName;
  const byType = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
    'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm'
  }[String(type || '')];
  return UPLOAD_EXT.has(byType) ? byType : null;
}

function readRawBodyToFile(req, file, maxBytes) {
  return new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(file, { flags: 'wx' });
    let size = 0;
    const fail = (err) => {
      stream.destroy();
      fs.promises.unlink(file).catch(() => {});
      reject(err);
    };
    stream.on('error', fail);
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new HttpError(413, 'UPLOAD_TOO_LARGE', `upload exceeds ${maxBytes} bytes`);
        req.destroy();
        fail(err);
        return;
      }
      stream.write(chunk);
    });
    stream.on('finish', () => resolve(size));
    req.on('end', () => stream.end());
    req.on('error', fail);
  });
}

function presetDims(aspectRatio) {
  const dims = {
    '1:1': [1280, 1280],
    '3:4': [960, 1280],
    '9:16': [896, 1600],
    '16:9': [1600, 896]
  };
  return dims[aspectRatio] || dims['1:1'];
}

export function videoResolutionDims(aspectRatio = '3:4', resolution = '360p') {
  const res = String(resolution || '').toLowerCase();
  if (res === '720p') {
    const dims720 = {
      '16:9': [1280, 720],
      '9:16': [720, 1280],
      '1:1': [960, 960],
      '3:4': [816, 1088]
    };
    return dims720[aspectRatio] || dims720['3:4'];
  }
  if (res === '480p' || res === 'hd') {
    const dims480 = {
      '16:9': [864, 480],
      '9:16': [480, 864],
      '1:1': [640, 640],
      '3:4': [576, 768]
    };
    return dims480[aspectRatio] || dims480['3:4'];
  }
  const dims360 = {
    '16:9': [608, 352],
    '9:16': [352, 608],
    '1:1': [464, 464],
    '3:4': [416, 544]
  };
  return dims360[aspectRatio] || dims360['3:4'];
}

function controlledVideoDims(ratio, resolution) {
  if (!['4:3', '2:3', '3:2', '21:9'].includes(ratio)) return videoResolutionDims(ratio, resolution);
  const [x, y] = ratio.split(':').map(Number);
  const shortEdge = { '360p': 352, '480p': 480, '720p': 720 }[resolution];
  const scale = Math.min(shortEdge / Math.min(x, y), 1344 / Math.max(x, y));
  return [x, y].map(axis => Math.round(axis * scale / 16) * 16);
}
export function videoDurationFrames(durationSec, explicitFrames) {
  if (Number.isInteger(explicitFrames) && explicitFrames >= 5) {
    return explicitFrames;
  }
  const sec = Number(durationSec);
  if (sec >= 9) return 243;
  if (sec >= 6.5) return 158;
  if (sec > 0 && sec <= 4) return 90;
  return 124;
}

function videoDims(aspectRatio) {
  return videoResolutionDims(aspectRatio, '360p');
}

function qualitySteps(quality, fallback) {
  if (quality === 'fast') return Math.max(3, Math.floor(fallback * 0.75));
  if (quality === 'hd') return Math.min(12, Math.ceil(fallback * 1.5));
  return fallback;
}

/**
 * A fresh sampler seed for every request.
 *
 * This used to be a constant derived from `quality` (fast 7 / hd 42 /
 * standard 23). That made the submitted graph byte-identical for the same
 * prompt, so a repeat generation was answered from a cache instead of being
 * re-rolled: `AigcService.call()` finds the previous `tool_executions` row by
 * `sha256(session:tool:args)` and returns its stored response, and even on a
 * cache miss ComfyUI answers an identical graph from its own execution cache.
 * A random seed is what makes a run a real run, and it is stored with the job
 * (request_payload) so any result stays reproducible afterwards.
 */
function randomSeed() {
  return Math.floor(Math.random() * 4294967295);
}

/**
 * Mobile App sends result-intent presets only; the gateway owns the real
 * workflow parameter mapping (steps/resolution/seed are backend concerns).
 */
export function mapCreationInput(tool, input = {}) {
  if (input.priority !== undefined && (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 200)) {
    throw new HttpError(400, 'INVALID_JOB_PRIORITY', '任务优先级须为 0 到 200 的整数。');
  }
  const mapped = mapCreationArgs(tool, input);
  if (input.priority !== undefined) mapped.priority = input.priority;
  return mapped;
}

function mapCreationArgs(tool, input) {
  const q = String(input.quality || 'standard');
  if (tool === 'generate_image') {
    const spec = resolveModelForTool('generate_image', input);
    if (!spec) throw new HttpError(400, 'MODEL_UNSUPPORTED', '当前模型无法用于文生图，请重新选择模型。');
    const modelId = spec.model_id;
    const aspectRatio = typeof input.aspect_ratio === 'string' ? input.aspect_ratio : '3:4';
    const [width, height] = presetDims(aspectRatio);
    const krea = kreaModelById(modelId);
    const qwen21 = modelId.startsWith('qwen21_');
    const supportsLora = modelSupportsLora(modelId);
    if (!supportsLora && Array.isArray(input.loras) && input.loras.length) throw new HttpError(400, 'LORA_MODEL_UNSUPPORTED', `LoRA is not supported by model ${modelId}.`);
    if (input.loras != null && !Array.isArray(input.loras)) throw new HttpError(400, 'INVALID_LORA_SELECTION', 'LoRA selection must be a list.');
    const mapped = {
      prompt: String(input.prompt || ''),
      width,
      height,
      seed: randomSeed(),
      use_qwen21: qwen21,
      model_id: modelId,
      aspect_ratio: aspectRatio,
      reference_asset_ids: Array.isArray(input.reference_asset_ids) ? input.reference_asset_ids : [],
      ...(supportsLora ? { loras: normalizeKreaLoraSelections(input.loras ?? [], modelId) } : {}),
      steps: imageSampling(modelId, q).steps
    };
    mapped.request_snapshot = creationSnapshot('image', input, mapped);
    return mapped;
  }
  if (tool === 'edit_image') {
    const spec = resolveModelForTool('edit_image', input);
    if (!spec) throw new HttpError(400, 'MODEL_UNSUPPORTED', '当前模型无法用于改图，请重新选择模型。');
    const modelId = spec.model_id;
    const aspectRatio = typeof input.aspect_ratio === 'string' ? input.aspect_ratio : '3:4';
    const [width, height] = presetDims(aspectRatio);
    const qwen21 = modelId.startsWith('qwen21_');
    const supportsLora = modelSupportsLora(modelId);
    if (input.loras != null && !Array.isArray(input.loras)) throw new HttpError(400, 'INVALID_LORA_SELECTION', 'LoRA selection must be a list.');
    if (!supportsLora && input.loras?.length) throw new HttpError(400, 'LORA_MODEL_UNSUPPORTED', `LoRA is not supported by model ${modelId}.`);
    const mapped = {
      asset_id: String(input.source_asset_id || input.asset_id || ''),
      ...(supportsLora ? { loras: normalizeKreaLoraSelections(input.loras ?? [], modelId) } : {}),
      prompt: String(input.prompt || ''),
      use_qwen21: qwen21,
      width,
      height,
      steps: qwen21 ? imageSampling(modelId, q).steps : qualitySteps(q, 4),
      seed: randomSeed(),
      model_id: modelId,
      aspect_ratio: aspectRatio
    };
    if (input.edit_mode === 'local' && input.mask && typeof input.mask === 'object') {
      mapped.mask = input.mask;
    }
    mapped.request_snapshot = creationSnapshot('edit', input, mapped);
    return mapped;
  }
  if (tool === 'generate_video') {
    // Older clients can send a model ID that has been retired from the catalog.
    const modelId = resolveModelForTool(tool, input)?.model_id ?? DEFAULT_VIDEO_MODEL_ID;
    const isWan22 = modelId === 'wan22_i2v_lightning';
    const isWan22Cinema = modelId === 'wan22_cinema_i2v';
    const isWan22Control = modelId === 'wan22_fun_control';
    const isWan22Camera = modelId === 'wan22_fun_camera';
    const isS2V = modelId === 'wan22_s2v';
    const isControlled = isWan22Control || isWan22Camera;
    const isHybrid = isWan22Cinema || isControlled;
    const isWanFamily = isWan22 || isHybrid || isS2V;
    const controlVideoId = String(input.control_video_asset_id || '').trim();
    if (isWan22Control && !controlVideoId) {
      throw new HttpError(400, 'CONTROL_VIDEO_REQUIRED', 'Wan 2.2 Fun Control 需要提供一段 3D 舞台骨骼视频或参考控制视频。');
    }
    const firstFrameId = String(input.source_asset_id || input.asset_id || input.first_frame_asset_id || '').trim();
    if ((isWan22 || isWan22Cinema || isWan22Camera || isS2V) && !firstFrameId) {
      throw new HttpError(400, 'FIRST_FRAME_REQUIRED', '请先添加一张首帧图片再生成视频。');
    }
    const audioAssetId = typeof input.audio_asset_id === 'string' ? input.audio_asset_id.trim() : '';
    const videoReferences = {};
    for (const [key, supported, code] of [
      ['end_frame_asset_id', isControlled, 'INVALID_END_FRAME'],
      ['ref_image_asset_id', isWan22Control, 'INVALID_REFERENCE_IMAGE']
    ]) {
      if (input[key] === undefined) continue;
      if (!supported || typeof input[key] !== 'string' || !input[key].trim()) {
        throw new HttpError(400, code, `无效的 ${key}`);
      }
      videoReferences[key] = input[key].trim();
    }
    if (isS2V && !audioAssetId) throw new HttpError(400, 'SPEECH_AUDIO_REQUIRED', '请添加台词音频再生成对口型视频。');
    const requestedRes = input.resolution ? String(input.resolution).toLowerCase() : (isWanFamily || q === 'hd' ? '480p' : '360p');
    const resolution = requestedRes === '720p' ? (isWanFamily ? '720p' : '480p') : (requestedRes === '480p' ? '480p' : '360p');
    const [width, height] = (isControlled || isS2V ? controlledVideoDims : videoResolutionDims)(input.aspect_ratio, resolution);
    const durSec = Number(input.duration_sec ?? input.duration);
    if ((isWan22Control && durSec > 7) || (isWan22Camera && !Number.isNaN(durSec) && ![3.5, 5, 7].includes(durSec))) {
      throw new HttpError(400, 'CONTROL_VIDEO_DURATION_UNSUPPORTED', '运镜控制视频支持 3.5、5 或 7 秒单段。');
    }
    const fastVideo = q === 'fast' || Boolean(input.fast);
    const cinemaHd = isWan22Cinema && !fastVideo && q === 'hd';
    const motionAmplitude = input.motion_amplitude;
    const hasMotionAmplitude = (isWan22Cinema || isWan22) && motionAmplitude != null;
    if (hasMotionAmplitude && (!Number.isFinite(motionAmplitude) || motionAmplitude < 1 || motionAmplitude > 1.5)) {
      throw new HttpError(400, 'INVALID_MOTION_AMPLITUDE', '动态幅度必须在 1.0 到 1.5 之间。');
    }
    const reducedRate = fastVideo && !isControlled && !isS2V;
    const frames = isS2V ? 81 : isWanFamily ? (durSec >= 6.5 ? (reducedRate ? 73 : 113) : (durSec > 0 && durSec <= 4 ? (reducedRate ? 37 : 57) : (reducedRate ? 53 : 81))) : videoDurationFrames(input.duration_sec ?? input.duration, input.frames);
    const mapped = {
      prompt: String(input.prompt || ''),
      ...(typeof input.negative_prompt === 'string' && input.negative_prompt.trim() ? { negative_prompt: input.negative_prompt.trim() } : {}),
      asset_id: firstFrameId,
      ...((isControlled || input.first_frame_asset_id !== undefined) && firstFrameId ? { first_frame_asset_id: firstFrameId } : {}),
      ...videoReferences,
      ...(controlVideoId && !isWan22Camera && !isS2V ? { control_video_asset_id: controlVideoId } : {}),
      ...(isS2V ? { audio_asset_id: audioAssetId } : {}),
      ...(input.control_strength !== undefined ? { control_strength: input.control_strength } : {}),
      ...(isWan22Control && input.lock_start_frame !== undefined ? { lock_start_frame: input.lock_start_frame } : {}),
      ...(isWan22Camera && input.camera_spec != null ? { camera_spec: input.camera_spec } : {}),
      ...(isWan22Camera && input.camera_preset != null ? { camera_preset: input.camera_preset } : {}),
      ...(isWan22Camera && input.camera_speed !== undefined ? { camera_speed: input.camera_speed } : {}),
      ...(isWanFamily && input.style_snapshot && typeof input.style_snapshot === 'object' ? { style_snapshot: input.style_snapshot } : {}),
      width,
      height,
      frames,
      fps: isWanFamily ? (reducedRate ? 10.5 : 16) : (Number(input.fps) || 24),
      steps: isHybrid ? (fastVideo ? 6 : (isWan22Cinema ? (cinemaHd ? 16 : 12) : 8)) : (isS2V ? (fastVideo ? 4 : 6) : (isWan22 ? 4 : qualitySteps(q, 9))),
      ...(cinemaHd ? { high_steps: 6 } : {}),
      ...(hasMotionAmplitude ? { motion_amplitude: Math.round(motionAmplitude * 100) / 100 } : {}),
      ...(isHybrid || isS2V ? { fast: fastVideo } : {}),
      seed: randomSeed(),
      model_id: modelId,
      aspect_ratio: input.aspect_ratio || '3:4',
      resolution
    };
    mapped.request_snapshot = creationSnapshot('video', input, mapped);
    return mapped;
  }
  if (tool === 'generate_speech' || tool === 'mux_video_audio') {
    const string = (key, max, requiredCode) => {
      const value = input[key];
      if (value == null && !requiredCode) return undefined;
      if (typeof value !== 'string' || value.length > max || (requiredCode && !value.trim())) {
        throw new HttpError(400, requiredCode || 'INVALID_ARGUMENT', `无效的 ${key}`);
      }
      return value.trim();
    };
    const speech = tool === 'generate_speech';
    const mapped = speech ? {
      text: string('text', 1000, 'INVALID_SPEECH_TEXT'), voice_instruct: string('voice_instruct', 400),
      language: string('language', 32) || 'Chinese', ref_audio_asset_id: string('ref_audio_asset_id', 128) || undefined,
      ref_text: string('ref_text', 1000), speaker_name: string('speaker_name', 120), model_id: 'qwen3_tts'
    } : {
      video_asset_id: string('video_asset_id', 128, 'VIDEO_ASSET_REQUIRED'),
      audio_asset_id: string('audio_asset_id', 128, 'SPEECH_AUDIO_REQUIRED'),
      ambience_video_asset_id: string('ambience_video_asset_id', 128) || undefined,
      ambience_volume_db: input.ambience_volume_db ?? -14, model_id: 'video_audio_mux'
    };
    if (!speech && (!Number.isFinite(mapped.ambience_volume_db) || mapped.ambience_volume_db < -60 || mapped.ambience_volume_db > 0)) {
      throw new HttpError(400, 'INVALID_AMBIENCE_VOLUME', '环境音音量须在 -60 至 0 dB 之间。');
    }
    const settings = Object.fromEntries(Object.entries(mapped).filter(([, value]) => value !== undefined));
    return { ...settings, request_snapshot: { ...canvasOrigin(input), ...settings, version: 1, mode: 'audio', operation: tool,
      ...(speech ? { prompt: mapped.text, voice_mode: mapped.ref_audio_asset_id ? 'voice_clone' : 'voice_design' } : {}),
      source_asset_id: mapped.ref_audio_asset_id ?? mapped.video_asset_id ?? null } };
  }
  if (tool === 'add_video_audio') {
    const assetId = String(input.source_asset_id || input.asset_id || '').trim();
    if (!assetId) throw new HttpError(400, 'VIDEO_ASSET_REQUIRED', '请先选择一段源视频再配音。');
    const duration = Number(input.duration_sec);
    const mapped = {
      asset_id: assetId, prompt: String(input.prompt || ''), negative_prompt: String(input.negative_prompt || ''),
      ...(Number.isFinite(duration) && duration > 0 ? { duration_sec: duration } : {}),
      steps: 25, cfg: 4.5, seed: Number.isInteger(input.seed) ? input.seed : randomSeed(), model_id: 'mmaudio_v2a'
    };
    mapped.request_snapshot = creationSnapshot('add_video_audio', input, mapped);
    return mapped;
  }
  if (tool === 'upscale_video') {
    const scale = Number(input.scale) === 4 ? 4 : 2;
    const upscaler = input.upscaler === 'nomos2x' || input.upscaler === 'fast_2x' ? 'nomos2x' : (input.upscaler || 'seedvr2');
    const mapped = {
      asset_id: String(input.source_asset_id || input.asset_id || ''),
      scale,
      upscaler,
      target_resolution: input.target_resolution || (scale === 4 ? 1440 : 720),
      seed: Number.isInteger(input.seed) ? input.seed : randomSeed()
    };
    mapped.request_snapshot = creationSnapshot('upscale_video', input, mapped);
    return mapped;
  }
  if (tool === 'upscale_image' || tool === 'upscale') {
    if (input.kind === 'video') {
      return mapCreationArgs('upscale_video', input);
    }
    const scale = Number(input.scale) === 4 ? 4 : 2;
    const upscaler = input.upscaler || 'vosr2';
    const mapped = {
      asset_id: String(input.source_asset_id || input.asset_id || ''),
      scale,
      target_resolution: scale === 4 ? 2048 : 1024,
      upscaler,
      seed: Number.isInteger(input.seed) ? input.seed : randomSeed()
    };
    mapped.request_snapshot = creationSnapshot('upscale_image', input, mapped);
    return mapped;
  }
  throw new HttpError(400, 'UNKNOWN_TOOL', `Unsupported manual tool: ${tool}`);
}

function presetSnapshot(value) {
  if (!value || typeof value !== 'object') return null;
  const { id, name, prompt, scope, apply_mode } = value;
  if (typeof prompt !== 'string') return null;
  return { id: String(id || ''), name: String(name || ''), prompt, scope: String(scope || ''), apply_mode: String(apply_mode || '') };
}

function canvasOrigin(input) {
  if (input.source_surface !== 'canvas' && input.origin !== 'canvas') return {};
  return { source_surface: 'canvas', canvas_id: idParam(input.canvas_id, 'canvas_id'), canvas_title: String(input.canvas_title || '无限画布').slice(0, 160) };
}

function creationSnapshot(mode, input, mapped) {
  if (mode === 'add_video_audio') {
    const { asset_id, ...settings } = mapped;
    return { ...canvasOrigin(input), version: 1, mode: 'audio', operation: mode, source_asset_id: asset_id, ...settings };
  }
  if (mode === 'upscale_video') {
    const scale = Number(mapped.scale || input.scale) === 4 ? 4 : 2;
    const engine = mapped.upscaler === 'nomos2x' || input.upscaler === 'nomos2x' || input.upscaler === 'fast_2x' ? 'nomos2x' : 'seedvr2';
    return {
      ...canvasOrigin(input),
      version: 1,
      mode: 'upscale',
      operation: 'upscale_video',
      source_asset_id: mapped.asset_id || input.source_asset_id || null,
      scale,
      target_resolution: mapped.target_resolution || (scale === 4 ? 1440 : 720),
      engine,
      model_id: engine
    };
  }
  if (mode === 'upscale_image' || mode === 'upscale') {
    const scale = Number(mapped.scale || input.scale) === 4 ? 4 : 2;
    return {
      ...canvasOrigin(input),
      version: 1,
      mode: 'upscale',
      operation: 'upscale_image',
      source_asset_id: mapped.asset_id || input.source_asset_id || null,
      scale,
      target_resolution: mapped.target_resolution || (scale === 4 ? 2048 : 1024),
      engine: mapped.upscaler || 'vosr2',
      model_id: mapped.upscaler === 'vosr2' ? 'vosr2' : 'seedvr2'
    };
  }
  const modelId = mode === 'image' ? (mapped.model_id || (mapped.use_qwen21 ? 'qwen21_stock_t2i' : 'krea2_turbo'))
    : mode === 'edit' ? (mapped.model_id || (mapped.use_qwen21 ? 'qwen21_stock_edit' : 'flux_klein_4b'))
    : (mapped.model_id || DEFAULT_VIDEO_MODEL_ID);
  const krea = mode === 'image' && isKreaModel(modelId);
  const defaultRatio = '3:4';
  return {
    ...canvasOrigin(input),
    version: mode === 'video' ? 1 : 2, mode, prompt: mapped.prompt,
    user_prompt: typeof input.user_prompt === 'string' ? input.user_prompt : mapped.prompt,
    model_id: modelId,
    aspect_ratio: typeof input.aspect_ratio === 'string' ? input.aspect_ratio : (mapped.aspect_ratio || defaultRatio),
    quality: krea ? null : (typeof input.quality === 'string' ? input.quality : 'standard'),
    count: mode === 'image' ? Math.max(1, Math.min(8, Number(input.count) || 1)) : 1,
    seed: mapped.seed,
    source_asset_id: mode === 'image' ? null : (mapped.asset_id || null),
    reference_asset_ids: mode === 'image' ? mapped.reference_asset_ids : [],
    style_snapshot: presetSnapshot(input.style_snapshot),
    preset_snapshot: presetSnapshot(input.preset_snapshot),
    ...(['image', 'edit'].includes(mode) ? { ...imageSampling(modelId, input.quality || 'standard'), width: mapped.width, height: mapped.height, steps: mapped.steps } : {}),
    ...(['image', 'edit'].includes(mode) ? { loras: Array.isArray(mapped.loras) ? mapped.loras : [] } : {}),
    ...(mode === 'edit' ? { edit_mode: input.edit_mode || 'full', mask: mapped.mask || null } : {}),
    ...(mode === 'video' ? {
      quality: mapped.fast || input.quality === 'fast' || input.fast ? 'fast' : input.quality === 'hd' ? 'hd' : 'standard',
      width: mapped.width,
      height: mapped.height,
      steps: mapped.steps,
      ...(mapped.high_steps !== undefined ? { high_steps: mapped.high_steps } : {}),
      ...(mapped.motion_amplitude !== undefined ? { motion_amplitude: mapped.motion_amplitude } : {}),
      frames: mapped.frames || 124,
      fps: mapped.fps || 24,
      resolution: mapped.resolution || '360p',
      ...(mapped.control_video_asset_id ? { control_video_asset_id: mapped.control_video_asset_id } : {}),
      ...(mapped.audio_asset_id ? { audio_asset_id: mapped.audio_asset_id } : {}),
      ...(mapped.control_strength !== undefined ? { control_strength: mapped.control_strength } : {}),
      ...(mapped.ref_image_asset_id ? { ref_image_asset_id: mapped.ref_image_asset_id } : {}),
      ...(mapped.end_frame_asset_id ? { end_frame_asset_id: mapped.end_frame_asset_id } : {}),
      ...(mapped.lock_start_frame !== undefined ? { lock_start_frame: mapped.lock_start_frame } : {}),
      ...(mapped.camera_spec ? { camera_spec: mapped.camera_spec } : {}),
      ...(mapped.camera_preset ? { camera_preset: mapped.camera_preset } : {}),
      ...(mapped.camera_speed !== undefined ? { camera_speed: mapped.camera_speed } : {}),
      ...(mapped.fast !== undefined ? { fast: mapped.fast } : {}),
      duration_sec: ['wan22_i2v_lightning', 'wan22_cinema_i2v', 'wan22_fun_control', 'wan22_fun_camera'].includes(modelId) ? ([37, 57].includes(mapped.frames) ? 3.5 : [53, 81].includes(mapped.frames) ? 5 : 7) : (mapped.frames === 158 ? 7 : mapped.frames === 90 ? 4 : mapped.frames === 243 ? 10 : 5)
    } : {})
  };
}

export function createStage2Router({ store, providers, events, aigcSvc, dbFile, canvasStore = new CanvasStore(), projectAssetOptions = {}, videoChainOptions = {}, canvasAgentOptions = {}, gpuLease = null, inputsDir = INPUTS_DIR, assetRoots = undefined }) {
  const openIndex = () => new AssetIndex(dbFile, assetRoots);
  const canvasAgent = createCanvasAgentRouter({ canvasStore, aigcSvc, events, openIndex, readBody: parseJsonBody,
    mapInput: mapCreationInput, getLoras: listKreaLoraRegistry, getPresets: id => id ? store.listPromptPresets(id) : [],
    registerJob: (workspace, job) => store.addActiveJob(workspace, job),
    projectAssetOptions, videoOptions: videoChainOptions, ...canvasAgentOptions });
  const publishDeletedAssets = result => {
    for (const id of result.deleted_asset_ids || (result.asset_id ? [result.asset_id] : [])) events?.publish('asset.deleted', {
      asset_id: id, data: { asset_id: id, pruned_canvas_ids: result.pruned_canvas_ids || [] }
    });
  };
  const deleteLibraryAsset = async (id) => {
    const result = await canvasStore.pruneAsset(id, () => {
      const index = openIndex();
      try { return retireWorkAsset(index, id, projectAssetOptions); } finally { index.close(); }
    });
    publishDeletedAssets(result);
    return result;
  };
  return Object.assign(async function stage2Route(req, res, url) {
    const pathname = url.pathname;
    let m;

    if (await canvasAgent(req, res, url)) return;
    if (await routeCanvas(req, res, url, canvasStore, async id => {
      const documents = await canvasStore.documents();
      if (!documents.some(d => d.id === id)) throw new HttpError(404, 'CANVAS_NOT_FOUND', '画布不存在');
      const index = openIndex();
      try {
        const result = retireProjectAssets(index, documents, { ...projectAssetOptions, canvasId: id });
        return result;
      } finally { index.close(); }
    }, canvas => {
      const index = openIndex();
      try {
        const retired = new Set(index.db.prepare('SELECT asset_id FROM assets WHERE missing=1').all().map(a => a.asset_id));
        const removed = new Set(canvas.nodes.filter(n => retired.has(n.assetId)).map(n => n.id));
        return { ...canvas, nodes: canvas.nodes.filter(n => !removed.has(n.id)).map(n => ({ ...n,
          sourceAssetId: retired.has(n.sourceAssetId) ? undefined : n.sourceAssetId,
          ...(retired.has(n.controlVideoAssetId) ? { controlVideoAssetId: undefined,
            ...(n.type === 'stage3d' ? { stage3dBakeHash: undefined, status: 'idle', pipelineState: undefined } : {}) } : {}),
          ...(Array.isArray(n.batchAssetIds) ? { batchAssetIds: n.pipelineId && n.status === 'waiting_upstream'
            ? n.batchAssetIds.map(id => retired.has(id) ? '' : id) : n.batchAssetIds.filter(id => !retired.has(id)) } : {})
        })), edges: canvas.edges.filter(e => !removed.has(e.sourceId) && !removed.has(e.targetId))
          .map(e => e.role === 'control_video' && retired.has(e.referenceAssetId) ? { ...e, referenceAssetId: null } : e) };
      } finally { index.close(); }
    }, (id, result) => {
      if (typeof result === 'object') publishDeletedAssets(result);
      events?.publish('canvas.deleted', { data: { canvas_id: id } });
    })) return;

    if (pathname === '/api/generation-status' && req.method === 'GET') {
      const runtime = await aigcSvc.observer.status();
      const activeRows = aigcSvc.activeGpuRows();
      const activeIds = new Set(activeRows.map(row => row.job_id));
      runtime.active = runtime.active.filter(run => activeIds.has(run.job_id));
      const observedIds = new Set(runtime.active.map(run => run.job_id));
      for (const row of activeRows) {
        if ((row.status === 'running' || row.status === 'persisting') && !observedIds.has(row.job_id)) {
          const loaded = await aigcSvc.load(row.job_id).catch(() => null);
          runtime.active.push({
            job_id: row.job_id,
            model_id: loaded?.request?.model_id || undefined,
            model_name: loaded?.model_name || undefined,
            phase: row.status === 'persisting' ? 'saving' : 'running',
            started_at: row.started_at || row.created_at || undefined,
            step: 0,
            total: null
          });
        }
      }
      return sendJson(res, 200, { ok: true, ...runtime });
    }

    if (pathname === '/api/krea/loras' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, loras: await listKreaLoraRegistry() });
    }

    // ---------------------------------------------------------------- workspaces
    /**
     * Scoped session bootstrap.
     *
     * `GET /api/session?scope=work|system_test` resolves (or creates) the
     * workspace for exactly one product surface.
     */
    if (pathname === '/api/session' && req.method === 'GET') {
      const raw = url.searchParams.get('scope');
      if (!raw) throw new HttpError(400, 'SCOPE_REQUIRED', 'scope is required (work or system_test)');
      let scope;
      try { scope = workspaceScope(raw); } catch (e) { throw new HttpError(400, 'INVALID_SCOPE', e.message); }
      const existing = store.listWorkspaces({ scope, limit: 100 });
      let workspace = existing.workspaces[0] || null;
      if (!workspace) {
        workspace = store.createWorkspace({
          name: scope === 'work' ? 'StageDesk 创作台' : '系统测试',
          scope,
          metadata: { mode: scope },
        });
      }
      const conversations = store.listConversations(workspace.workspace_id, { limit: 1, offset: 0 });
      const conversation = conversations.conversations[0]
        || store.createConversation({
          workspace_id: workspace.workspace_id,
          title: scope === 'work' ? '创作会话' : '系统测试会话',
        });
      return sendJson(res, 200, { ok: true, scope, workspace: store.getWorkspace(workspace.workspace_id), conversation });
    }

    if (pathname === '/api/workspaces' && req.method === 'GET') {
      const limit = queryInt(url, 'limit', 20);
      const offset = queryInt(url, 'offset', 0);
      let scope = null;
      if (url.searchParams.has('scope')) {
        try { scope = workspaceScope(url.searchParams.get('scope')); } catch (e) { throw new HttpError(400, 'INVALID_SCOPE', e.message); }
      }
      return sendJson(res, 200, { ok: true, ...store.listWorkspaces({ limit, offset, scope }) });
    }

    if (pathname === '/api/workspaces' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      let scope = 'work';
      if (body.scope !== undefined) {
        try { scope = workspaceScope(body.scope); } catch (e) { throw new HttpError(400, 'INVALID_SCOPE', e.message); }
      }
      const workspace = store.createWorkspace({
        name: body.name || '未命名工作区',
        active_provider: body.active_provider || 'mock-qwen',
        metadata: body.metadata || {},
        scope,
      });
      return sendJson(res, 201, { ok: true, workspace });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)$/)) && req.method === 'GET') {
      const workspace = store.getWorkspace(idParam(decodeURIComponent(m[1]), 'workspace_id'));
      return sendJson(res, 200, { ok: true, workspace });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)$/)) && req.method === 'PATCH') {
      const workspaceId = idParam(decodeURIComponent(m[1]), 'workspace_id');
      const body = await parseJsonBody(req);
      const workspace = store.updateWorkspace(workspaceId, {
        name: body.name,
        metadata: body.metadata
      });
      return sendJson(res, 200, { ok: true, workspace });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)\/preferences$/)) && req.method === 'GET') {
      const workspaceId = idParam(decodeURIComponent(m[1]), 'workspace_id');
      const preferences = store.getCreationPreferences(workspaceId);
      return sendJson(res, 200, { ok: true, preferences });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)\/preferences$/)) && (req.method === 'PUT' || req.method === 'POST')) {
      const workspaceId = idParam(decodeURIComponent(m[1]), 'workspace_id');
      const body = await parseJsonBody(req);
      const preferences = body && body.preferences !== undefined ? body.preferences : body;
      const saved = store.saveCreationPreferences(workspaceId, preferences);
      return sendJson(res, 200, { ok: true, preferences: saved });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)\/provider$/)) && req.method === 'POST') {
      const workspaceId = idParam(decodeURIComponent(m[1]), 'workspace_id');
      const body = await parseJsonBody(req);
      const toProvider = idParam(body.provider || body.provider_id, 'provider');
      if (!providers.has(toProvider)) throw new HttpError(400, 'PROVIDER_NOT_FOUND', `Unknown provider: ${toProvider}`);
      const before = store.getWorkspace(workspaceId);
      const context = await buildProviderContext({
        store,
        workspaceId,
        conversationId: null,
        providerId: toProvider,
        userIntent: 'provider_switch'
      });
      const switched = store.setActiveProvider(workspaceId, toProvider, {
        fromProvider: before.active_provider,
        reason: body.reason || 'user_switch',
        context
      });
      events.publish('provider.changed', {
        workspace_id: workspaceId,
        provider: toProvider,
        data: {
          from_provider: before.active_provider,
          to_provider: toProvider,
          reason: body.reason || 'user_switch'
        }
      });
      return sendJson(res, 200, { ok: true, ...switched, context });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)\/selected-assets$/)) && req.method === 'GET') {
      const workspaceId = idParam(decodeURIComponent(m[1]), 'workspace_id');
      return sendJson(res, 200, { ok: true, assets: store.getSelectedAssets(workspaceId) });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)\/selected-assets$/)) && req.method === 'PUT') {
      const workspaceId = idParam(decodeURIComponent(m[1]), 'workspace_id');
      const body = await parseJsonBody(req);
      const assetIds = body.asset_ids || body.assetId || body.assetIds;
      if (!Array.isArray(assetIds)) throw new HttpError(400, 'INVALID_ARGUMENT', 'asset_ids must be an array');
      for (const assetId of assetIds) store.assertAssetExists(idParam(assetId, 'asset_id'));
      const assets = store.selectAssets(workspaceId, assetIds);
      return sendJson(res, 200, { ok: true, assets });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)\/recent-assets$/)) && req.method === 'GET') {
      const workspaceId = idParam(decodeURIComponent(m[1]), 'workspace_id');
      const limit = queryInt(url, 'limit', 20);
      return sendJson(res, 200, { ok: true, assets: store.getRecentAssets(workspaceId, limit) });
    }

    if ((m = pathname.match(/^\/api\/workspaces\/([^/]+)\/conversations$/)) && req.method === 'GET') {
      const workspaceId = idParam(decodeURIComponent(m[1]), 'workspace_id');
      const limit = queryInt(url, 'limit', 50);
      const offset = queryInt(url, 'offset', 0);
      return sendJson(res, 200, { ok: true, ...store.listConversations(workspaceId, { limit, offset }) });
    }

    // ---------------------------------------------------------------- conversations
    if (pathname === '/api/conversations' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      if (!body.workspace_id) throw new HttpError(400, 'WORKSPACE_REQUIRED', 'workspace_id is required');
      const conversation = store.createConversation({
        workspace_id: idParam(body.workspace_id, 'workspace_id'),
        title: body.title || null,
        summary: body.summary || null
      });
      return sendJson(res, 201, { ok: true, conversation });
    }

    if ((m = pathname.match(/^\/api\/conversations\/([^/]+)$/)) && req.method === 'GET') {
      const conversation = store.getConversation(idParam(decodeURIComponent(m[1]), 'conversation_id'));
      return sendJson(res, 200, { ok: true, conversation });
    }

    if ((m = pathname.match(/^\/api\/conversations\/([^/]+)$/)) && req.method === 'PATCH') {
      const conversationId = idParam(decodeURIComponent(m[1]), 'conversation_id');
      const body = await parseJsonBody(req);
      const conversation = store.updateConversation(conversationId, {
        title: body.title,
        summary: body.summary
      });
      return sendJson(res, 200, { ok: true, conversation });
    }

    // ---------------------------------------------------------------- messages
    if (pathname === '/api/messages' && req.method === 'GET') {
      const conversationId = url.searchParams.get('conversation_id');
      if (!conversationId) throw new HttpError(400, 'CONVERSATION_REQUIRED', 'conversation_id query parameter is required');
      const limit = queryInt(url, 'limit', 50);
      const before = url.searchParams.get('before');
      return sendJson(res, 200, {
        ok: true,
        ...store.listMessages({ conversation_id: idParam(conversationId, 'conversation_id'), limit, before })
      });
    }

    if ((m = pathname.match(/^\/api\/messages\/([^/]+)$/)) && req.method === 'GET') {
      const message = store.getMessage(idParam(decodeURIComponent(m[1]), 'message_id'));
      return sendJson(res, 200, { ok: true, message });
    }

    // ---------------------------------------------------------------- assets
    if ((m = pathname.match(/^\/api\/assets\/lineage\/([^/]+)$/)) && req.method === 'GET') {
      const index = openIndex();
      try {
        const lineage = publicLineage(index.getLineage(idParam(decodeURIComponent(m[1]), 'asset_id')));
        return sendJson(res, 200, { ok: true, lineage });
      } finally {
        index.close();
      }
    }

    if ((m = pathname.match(/^\/api\/assets\/([^/]+)\/lineage$/)) && req.method === 'GET') {
      const index = openIndex();
      try {
        const lineage = publicLineage(index.getLineage(idParam(decodeURIComponent(m[1]), 'asset_id')));
        return sendJson(res, 200, { ok: true, lineage });
      } finally {
        index.close();
      }
    }

    if ((m = pathname.match(/^\/api\/assets\/([^/]+)\/(poster|thumbnail)$/)) && (req.method === 'GET' || req.method === 'HEAD')) {
      let file;
      try {
        const index = openIndex();
        let asset;
        try {
          asset = await index.get(idParam(decodeURIComponent(m[1]), 'asset_id'), { withPath: true, touch: false });
        } finally { index.close(); }
        file = m[2] === 'thumbnail'
          ? await ensureImageThumbnail(asset, videoChainOptions)
          : await ensureVideoPoster(asset, videoChainOptions);
      } catch (error) {
        throw new HttpError(error.status || errorStatus(error), error.code || error.message, error.message);
      }
      const stat = await fs.promises.stat(file);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': stat.size, 'Cache-Control': 'public, max-age=3600' });
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(file);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return undefined;
    }

    if (pathname === '/api/assets/timeline-proxy-cleanup' && req.method === 'POST') {
      // The body reader also accepts sendBeacon's text/plain JSON payload.
      res.setHeader('Cache-Control', 'no-store');
      const { asset_ids: ids } = await parseJsonBody(req);
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > 200 || !ids.every(isVideoProxyAssetId))) {
        throw new HttpError(400, 'INVALID_PROXY_ASSET_IDS', 'Invalid timeline proxy asset IDs');
      }
      try {
        return sendJson(res, 200, { ok: true, ...await cleanupVideoProxies(ids, videoChainOptions) });
      } catch {
        throw new HttpError(500, 'VIDEO_PROXY_CLEANUP_FAILED', 'Timeline proxy cleanup failed');
      }
    }

    if ((m = pathname.match(/^\/api\/assets\/([^/]+)\/(file|proxy)$/)) && (req.method === 'GET' || req.method === 'HEAD')) {
      const isProxy = m[2] === 'proxy';
      let decodedId;
      try { decodedId = decodeURIComponent(m[1]); }
      catch { throw new HttpError(400, 'INVALID_ASSET_ID', 'asset_id is malformed'); }
      const assetId = isProxy ? decodedId : idParam(decodedId, 'asset_id');
      if (isProxy && !isVideoProxyAssetId(assetId)) throw new HttpError(400, 'INVALID_ASSET_ID', 'asset_id is malformed');
      let index, asset;
      try {
        index = openIndex();
        // The route serves the actual bytes, so it needs the host path. Every
        // other consumer gets the sanitised asset without it.
        asset = await index.get(assetId, { withPath: true, ...(isProxy && { touch: false }) });
      } catch (error) {
        if (!isProxy) throw error;
        const status = errorStatus(error);
        throw new HttpError(status, status === 404 ? 'ASSET_NOT_FOUND' : 'VIDEO_PROXY_FAILED', 'Video proxy is unavailable');
      } finally {
        index?.close();
      }
      let file = asset.path, handle, stat;
      if (isProxy) {
        try {
          if (res.destroyed) return;
          file = await ensureVideoProxy(asset, videoChainOptions);
          if (res.destroyed) return;
          // Hold the file open across headers and streaming, even during cleanup.
          handle = await fs.promises.open(file, 'r');
          stat = await handle.stat();
        } catch (error) {
          await handle?.close();
          if (res.destroyed) return;
          const status = error.status || (error.code === 'ENOENT' ? 404 : 502);
          throw new HttpError(status, error.status ? error.code : 'VIDEO_PROXY_FAILED', 'Video proxy is unavailable');
        }
      } else {
        stat = await fs.promises.stat(file);
      }
      if (!stat.isFile()) {
        await handle?.close();
        throw new HttpError(404, 'ASSET_FILE_MISSING', 'Asset file is not available');
      }
      if (res.destroyed) { await handle?.close(); return; }
      const headers = {
        'Content-Type': isProxy ? 'video/mp4' : contentTypeFor(file, asset.type),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600',
        'Access-Control-Allow-Origin': '*'
      };
      if (!isProxy && url.searchParams.get('download') === '1') {
        const name = (url.searchParams.get('filename') || path.basename(file)).split(/[\\/]/).pop()
          .replace(/[<>:"|?*\u0000-\u001f\u007f-\u009f]/g, '_').trim().slice(0, 180) || 'asset';
        const safeName = name === '.' || name === '..' ? 'asset' : name;
        const ascii = safeName.replace(/[^\x20-\x7e]/g, '_');
        const encoded = encodeURIComponent(safeName).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
        headers['Content-Disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
        headers['Cache-Control'] = 'no-store';
      }
      if (req.method === 'HEAD') {
        await handle?.close();
        res.writeHead(200, { ...headers, 'Content-Length': stat.size });
        res.end();
        return undefined;
      }
      const streamFile = options => {
        const stream = handle ? handle.createReadStream(options) : fs.createReadStream(file, options);
        stream.on('error', () => res.destroy());
        res.once('close', () => stream.destroy());
        stream.pipe(res);
      };
      const invalidRange = async () => {
        await handle?.close();
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      };
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match || (isProxy && !match[1] && !match[2])) return invalidRange();
        let from;
        let to;
        if (match[1] === '' && match[2] !== '') {
          // suffix range: bytes=-N
          const suffix = parseInt(match[2], 10);
          if (!Number.isInteger(suffix) || suffix <= 0) return invalidRange();
          from = Math.max(0, stat.size - suffix);
          to = stat.size - 1;
        } else {
          from = match[1] === '' ? 0 : parseInt(match[1], 10);
          to = match[2] === '' ? stat.size - 1 : parseInt(match[2], 10);
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= stat.size || from > to) return invalidRange();
          if (to >= stat.size) to = stat.size - 1;
        }
        res.writeHead(206, {
          ...headers,
          'Content-Length': to - from + 1,
          'Content-Range': `bytes ${from}-${to}/${stat.size}`
        });
        streamFile({ start: from, end: to });
        return undefined;
      }
      res.writeHead(200, { ...headers, 'Content-Length': stat.size });
      streamFile();
      return undefined;
    }

    if (pathname === '/api/assets' && req.method === 'POST') {
      const type = url.searchParams.get('type') || 'image';
      if (type !== 'image' && type !== 'video') throw new HttpError(400, 'INVALID_ARGUMENT', 'type must be image or video');
      const originalName = url.searchParams.get('name') || 'upload';
      const ext = safeExt(originalName, req.headers['content-type']);
      if (!ext) throw new HttpError(400, 'INVALID_UPLOAD_TYPE', 'unsupported upload file extension or content type');
      const uploadsDir = path.join(inputsDir, 'mobile-uploads');
      await fs.promises.mkdir(uploadsDir, { recursive: true });
      const file = path.join(uploadsDir, `${randomUUID()}${ext}`);
      await readRawBodyToFile(req, file, 512 * 1024 * 1024);
      // Provenance: which surface uploaded this.
      const uploadScope = url.searchParams.get('scope') || 'work';
      if (!ASSET_SCOPE_FILTERS.includes(uploadScope) || uploadScope === 'archive') {
        throw new HttpError(400, 'INVALID_SCOPE', 'scope must be one of work, system_test');
      }
      const uploadWorkspaceId = url.searchParams.get('workspace_id') || null;
      if (uploadWorkspaceId) store.getWorkspace(idParam(uploadWorkspaceId, 'workspace_id'));
      const index = openIndex();
      try {
        const assetId = await index.indexFile(file, {
          prompt: url.searchParams.get('prompt') || '',
          workflow: 'mobile-upload',
          workflow_source: 'mobile_upload',
          source_scope: uploadScope,
          source_workspace_id: uploadWorkspaceId,
          created_by: 'user',
        }, 'mobile_upload');
        const asset = publicAsset(await index.get(assetId));
        index.audit('upload_asset', { asset_id: assetId, type, name: originalName, scope: uploadScope });
        events.publish('asset.created', {
          workspace_id: uploadWorkspaceId,
          conversation_id: null,
          job_id: null,
          asset_id: assetId,
          provider: null,
          data: { asset_id: assetId, tool: 'upload', status: 'completed', source_scope: uploadScope }
        });
        return sendJson(res, 201, { ok: true, asset });
      } finally {
        index.close();
      }
    }

    if (req.method === 'POST' && pathname === '/api/video-chain/plan-prompts') {
      return sendJson(res, 200, await planVideoChainPrompts(await parseJsonBody(req), videoChainOptions));
    }

    if (req.method === 'POST' && (pathname === '/api/assets/concat-videos' || pathname === '/api/assets/export-timeline'
      || /^\/api\/assets\/[^/]+\/extract-last-frame$/.test(pathname))) {
      const index = openIndex();
      try {
        const asset = pathname === '/api/assets/concat-videos'
          ? await concatVideos(index, await parseJsonBody(req), videoChainOptions)
          : pathname === '/api/assets/export-timeline'
            ? await exportTimelineVideo(index, await parseJsonBody(req), videoChainOptions)
            : await extractVideoLastFrame(index, idParam(decodeURIComponent(pathname.split('/')[3]), 'asset_id'), videoChainOptions);
        return sendJson(res, 200, { ok: true, asset });
      } catch (error) {
        // Keep ffmpeg command lines and local media paths off the public API.
        throw new HttpError(error.status || 502, error.status ? error.code : 'VIDEO_MEDIA_FAILED', error.status ? error.code : '视频媒体处理失败，请检查视频文件后重试');
      } finally { index.close(); }
    }

    if (pathname === '/api/assets' && req.method === 'GET') {
      const index = openIndex();
      try {
        const args = {};
        for (const key of ['query', 'type', 'tag', 'created_after', 'created_before', 'workflow']) {
          if (url.searchParams.has(key)) args[key] = url.searchParams.get(key);
        }
        // Scope isolation. Absent means the user's own library (test fixtures
        // hidden, unproven provenance still visible); `archive` returns all.
        if (url.searchParams.has('scope')) {
          const scope = url.searchParams.get('scope');
          if (!ASSET_SCOPE_FILTERS.includes(scope)) throw new HttpError(400, 'INVALID_SCOPE', `scope must be one of ${ASSET_SCOPE_FILTERS.join(', ')}`);
          args.scope = scope;
        }
        for (const key of ['min_width', 'min_height', 'offset']) {
          if (url.searchParams.has(key)) args[key] = queryInt(url, key, 0);
        }
        for (const key of ['min_duration', 'max_duration']) {
          if (url.searchParams.has(key)) args[key] = Number(url.searchParams.get(key));
        }
        if (url.searchParams.has('limit')) args.limit = queryInt(url, 'limit', 20);
        if (url.searchParams.has('include_duplicates')) args.include_duplicates = url.searchParams.get('include_duplicates') === 'true';
        args.include_uploads = url.searchParams.get('include_uploads') === '1';
        args.removed = url.searchParams.get('removed') === 'true';
        const origins = projectAssetOrigins(index.db, await canvasStore.documents());
        const originType = url.searchParams.get('origin_type');
        if (originType && !['canvas', 'conversation', 'upload'].includes(originType)) throw new HttpError(400, 'INVALID_ORIGIN', '无效的来源筛选');
        if (originType) args.originIds = index.db.prepare('SELECT asset_id FROM assets').all().filter(a => (origins.get(a.asset_id)?.origin_type || 'upload') === originType).map(a => a.asset_id);
        const result = index.search(args);
        result.assets = result.assets.map(a => ({ ...publicAsset(a), ...(origins.get(a.asset_id) || { origin_type: 'upload', origin_id: null, origin_title: '上传素材' }) }));
        return sendJson(res, 200, { ok: true, ...result });
      } finally {
        index.close();
      }
    }

    if ((m = pathname.match(/^\/api\/assets\/([^/]+)\/library$/)) && ['GET', 'POST'].includes(req.method)) {
      const id = idParam(decodeURIComponent(m[1]), 'asset_id');
      const body = req.method === 'POST' ? await parseJsonBody(req) : {};
      if (body.action === 'permanent' || body.action === 'retire') {
        if (body.confirm !== true) throw new HttpError(400, 'DELETE_CONFIRMATION_REQUIRED', '删除图片需要明确确认。');
        return sendJson(res, 200, { ok: true, ...await deleteLibraryAsset(id) });
      }
      const index = openIndex();
      try {
        const result = req.method === 'GET'
          ? assetDeletionInfo(index, id)
          : changeAssetLibrary(index, id, body.action);
        return sendJson(res, 200, { ok: true, ...result });
      } finally { index.close(); }
    }

    if ((m = pathname.match(/^\/api\/assets\/([^/]+)$/)) && req.method === 'DELETE') {
      return sendJson(res, 200, { ok: true, ...await deleteLibraryAsset(idParam(decodeURIComponent(m[1]), 'asset_id'), ['canvasId', 'jobId'].some(key => url.searchParams.has(key)) ? Object.fromEntries(['canvasId', 'nodeId', 'jobId'].map(key => [key, url.searchParams.get(key) || undefined])) : undefined) });
    }

    if ((m = pathname.match(/^\/api\/assets\/([^/]+)$/)) && req.method === 'GET') {
      const index = openIndex();
      try {
        const asset = await index.get(idParam(decodeURIComponent(m[1]), 'asset_id'));
        return sendJson(res, 200, { ok: true, asset: publicAsset(asset) });
      } finally {
        index.close();
      }
    }

    // Desktop creation conversations are managed independently of workspace messages.
    if (['/api/creation-conversations', '/api/creation/conversations'].includes(pathname) && ['GET', 'POST'].includes(req.method)) {
      const body = req.method === 'POST' ? await parseJsonBody(req) : {};
      const workspaceId = idParam(body.workspace_id || url.searchParams.get('workspace_id'), 'workspace_id');
      const conversations = new CreationConversations(store);
      if (req.method === 'POST') return sendJson(res, 201, { ok: true, conversation: body.title === undefined ? conversations.create(workspaceId) : conversations.createNamed(workspaceId, body.title) });
      return sendJson(res, 200, { ok: true, conversations: conversations.list(workspaceId) });
    }
    if ((m = pathname.match(/^\/api\/(?:creation-conversations|creation\/conversations)\/([^/]+)$/)) && ['PATCH', 'DELETE'].includes(req.method)) {
      const body = await parseJsonBody(req);
      const workspaceId = idParam(body.workspace_id, 'workspace_id');
      const id = idParam(decodeURIComponent(m[1]), 'conversation_id');
      const conversations = new CreationConversations(store);
      if (req.method === 'PATCH') return sendJson(res, 200, {ok:true, conversation:conversations.rename(workspaceId,id,body.title)});
      conversations.get(workspaceId, id);
      return canvasStore.serialize(id, async () => {
        const documents = await canvasStore.documents();
        const index = openIndex();
        try {
          const assets = url.searchParams.get('delete_assets') === '1' || body.delete_assets === true
            ? retireProjectAssets(index, documents, { ...projectAssetOptions, conversationId: id, workspaceId })
            : { deleted_asset_ids: [], skipped_shared_asset_ids: [] };
          const removed = conversations.remove(workspaceId, id);
          publishDeletedAssets(assets);
          return sendJson(res, 200, { ok: true, conversations: removed, ...assets });
        } finally { index.close(); }
      });
    }

    // ---------------------------------------------------------------- jobs
    if ((m = pathname.match(/^\/api\/jobs\/([^/]+)\/record$/)) && req.method === 'DELETE') {
      const jobId = idParam(decodeURIComponent(m[1]), 'job_id');
      const body = await parseJsonBody(req);
      const workspaceId = idParam(body.workspace_id, 'workspace_id');
      store.hideCreationJob(workspaceId, jobId);
      return sendJson(res, 200, { ok: true, job_id: jobId, hidden: true });
    }

    /**
     * 重新生成: a genuine re-roll of an existing record.
     *
     * Rebuilds the request from the job's own stored `request_payload` — the
     * exact arguments that were submitted at the time, prompt included as it was
     * composed then (so a 画风包 the user has since changed is NOT re-applied) —
     * and re-submits it with a new seed.
     *
     * It deliberately calls `aigcSvc.generate/edit` directly instead of going
     * through `aigcSvc.call()`: `call()` looks the request up in
     * `tool_executions` by `sha256(session:tool:args)` and returns the previous
     * response verbatim, which is what made a repeated prompt hand back the old
     * job and asset without running anything.
     */
    if ((m = pathname.match(/^\/api\/jobs\/([^/]+)\/regenerate$/)) && req.method === 'POST') {
      const jobId = idParam(decodeURIComponent(m[1]), 'job_id');
      const body = await parseJsonBody(req).catch(() => ({}));
      const requestedWorkspace = body.workspace_id ? idParam(body.workspace_id, 'workspace_id') : null;

      const index = openIndex();
      let row;
      try {
        row = index.db.prepare('SELECT * FROM jobs WHERE job_id=?').get(jobId);
      } finally {
        index.close();
      }
      if (!row) throw new HttpError(404, 'JOB_NOT_FOUND', `Job ${jobId} not found`);

      const tool = row.tool || row.type;
      if (!['generate_image', 'edit_image', 'generate_video'].includes(tool)) {
        throw new HttpError(400, 'REGENERATE_UNSUPPORTED', `Regenerate supports 文生图/改图/视频 only, got ${tool}`);
      }

      let original = row.request_payload;
      if (typeof original === 'string') {
        try {
          original = JSON.parse(original);
        } catch {
          original = null;
        }
      }
      if (!original || typeof original !== 'object') {
        throw new HttpError(409, 'REGENERATE_NO_REQUEST', `Job ${jobId} has no stored request to rebuild`);
      }
      if (tool === 'edit_image' && !original.asset_id) {
        throw new HttpError(409, 'REGENERATE_NO_SOURCE', `Job ${jobId} has no source image to edit again`);
      }

      const workspaceId = row.workspace_id || requestedWorkspace || null;
      const conversations = new CreationConversations(store);
      const conversationId = workspaceId ? (body.conversation_id || conversations.forJob(workspaceId, jobId) || conversations.ensureDefault(workspaceId).conversation_id) : null;
      if (conversationId) conversations.get(workspaceId, conversationId);
      const ctx = {
        workspace_id: workspaceId,
        session_id: 'mobile-manual',
        // Provenance of the original record, so the new asset lands in the same
        // library surface as the picture it re-rolls.
        source_scope: row.source_scope || 'work'
      };
      const seed = randomSeed();
      const args = { ...original, seed, ...(original.request_snapshot ? { request_snapshot: { ...original.request_snapshot, seed } } : {}) };

      const result = tool === 'generate_image'
        ? await aigcSvc.generate(args, ctx)
        : tool === 'generate_video'
          ? await aigcSvc.video(args, ctx)
          : await aigcSvc.edit(args, ctx);
      const newJobId = result?.job_id;
      if (!newJobId) throw new HttpError(500, 'JOB_SUBMIT_FAILED', 'regenerate produced no job_id');

      if (workspaceId) { store.addActiveJob(workspaceId, newJobId); conversations.attach(workspaceId, conversationId, newJobId, original.request_snapshot?.user_prompt || original.prompt); }
      return sendJson(res, 202, {
        ok: true,
        job_id: newJobId,
        source_job_id: jobId,
        tool,
        status: 'queued',
        workspace_id: workspaceId
      });
    }

    // -------------------------------------------------------- prompt presets
    if (pathname === '/api/prompt-presets' && req.method === 'GET') {
      const workspaceId = idParam(url.searchParams.get('workspace_id'), 'workspace_id');
      return sendJson(res, 200, { ok: true, presets: store.listPromptPresets(workspaceId) });
    }

    if (pathname === '/api/prompt-presets' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const workspaceId = idParam(body.workspace_id, 'workspace_id');
      return sendJson(res, 201, { ok: true, preset: store.createPromptPreset(workspaceId, body) });
    }

    if ((m = pathname.match(/^\/api\/prompt-presets\/([^/]+)$/)) && req.method === 'PUT') {
      const presetId = idParam(decodeURIComponent(m[1]), 'preset_id');
      const body = await parseJsonBody(req);
      const workspaceId = idParam(body.workspace_id, 'workspace_id');
      return sendJson(res, 200, { ok: true, preset: store.updatePromptPreset(workspaceId, presetId, body) });
    }

    if ((m = pathname.match(/^\/api\/prompt-presets\/([^/]+)$/)) && req.method === 'DELETE') {
      const presetId = idParam(decodeURIComponent(m[1]), 'preset_id');
      const body = await parseJsonBody(req);
      const workspaceId = idParam(body.workspace_id, 'workspace_id');
      store.deletePromptPreset(workspaceId, presetId);
      return sendJson(res, 200, { ok: true, id: presetId, deleted: true });
    }

    if (pathname === '/api/jobs' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const rawTool = body.tool || body.type;
      const input = body.input && typeof body.input === 'object' ? body.input : (body.arguments && typeof body.arguments === 'object' ? body.arguments : body);
      const tool = (rawTool === 'upscale' && input.kind === 'video') ? 'upscale_video'
        : (rawTool === 'upscale' ? 'upscale_image' : rawTool);
      const workspaceId = body.workspace_id ? idParam(body.workspace_id, 'workspace_id') : null;
      // The producing workspace carries the product surface. Recording it on
      // the job is what lets a completed render be indexed into the right
      // scope instead of landing in whichever library asked first.
      const conversations = store?.db ? new CreationConversations(store) : null;
      const conversationId = workspaceId && !isCanvasRequest(input) ? (body.conversation_id ? idParam(body.conversation_id, 'conversation_id') : (conversations ? conversations.ensureDefault(workspaceId)?.conversation_id : null)) : null;
      if (conversationId && conversations) conversations.get(workspaceId, conversationId);
      const jobScope = workspaceId
        ? store.getWorkspace(workspaceId).scope
        : (body.scope ? workspaceScope(body.scope) : 'work');
      const args = mapCreationInput(tool, input);
      const toolCallId = randomUUID();
      events.publish('tool.started', {
        workspace_id: workspaceId,
        conversation_id: null,
        job_id: null,
        asset_id: null,
        provider: 'gateway',
        data: { tool, tool_call_id: toolCallId, arguments: input }
      });
      let result;
      let batch = null;
      const count = tool === 'generate_image' ? Math.max(1, Math.min(8, Number(input.count) || 1)) : 1;
      try {
        if (count > 1) {
          batch = { batch_id: randomUUID(), jobs: [], tool, status: 'queued' };
          for (let index = 0; index < count; index += 1) {
            const seed = (Number(args.seed) || 42) + index * 17;
            const childArgs = { ...args, seed, request_snapshot: { ...args.request_snapshot, seed } };
            // Bypass idempotency for batch children: every child must be a new job.
            const child = await aigcSvc.generate(childArgs, {
              workspace_id: workspaceId,
              session_id: 'mobile-manual',
              source_scope: jobScope,
              allow_queue: true
            });
            const childJobId = child?.job_id;
            if (!childJobId) throw new Error('JOB_SUBMIT_FAILED: child job_id missing');
            if (workspaceId) { store.addActiveJob(workspaceId, childJobId); if (conversationId) conversations?.attach(workspaceId, conversationId, childJobId, input.user_prompt || input.prompt); }
            batch.jobs.push({ job_id: childJobId, status: child.status || 'queued', priority: child.priority ?? 0, tool, batch_id: batch.batch_id, batch_index: index });
          }
          return sendJson(res, 202, {
            ok: true,
            batch_id: batch.batch_id,
            jobs: batch.jobs,
            status: 'queued',
            tool,
            workspace_id: workspaceId,
            count
          });
        }
        const ctx = { workspace_id: workspaceId, session_id: conversationId ? `creation-${conversationId}` : 'mobile-manual', source_scope: jobScope };
        const direct = { add_video_audio: 'addVideoAudio', generate_speech: 'generateSpeech', mux_video_audio: 'muxVideoAudio' }[tool];
        result = direct ? await aigcSvc[direct](args, ctx) : await aigcSvc.call(tool, args, ctx);
      } catch (e) {
        events.publish('tool.failed', {
          workspace_id: workspaceId,
          conversation_id: null,
          job_id: null,
          asset_id: null,
          provider: 'gateway',
          data: { tool, tool_call_id: toolCallId, result: { error: e.message } }
        });
        if (tool === 'add_video_audio' && e.code === 'VIDEO_ASSET_REQUIRED') throw new HttpError(400, e.code, e.message);
        throw e;
      }
      if (tool === 'generate_video' && ['CONTROL_VIDEO_REQUIRED', 'INVALID_CONTROL_VIDEO', 'FIRST_FRAME_REQUIRED', 'INVALID_FIRST_FRAME',
        'INVALID_END_FRAME', 'INVALID_REFERENCE_IMAGE',
        'CAMERA_SPEC_REQUIRED', 'INVALID_CAMERA_PRESET', 'INVALID_STAGE3D_SPEC', 'CONTROL_VIDEO_DURATION_UNSUPPORTED',
        'SPEECH_AUDIO_REQUIRED', 'INVALID_SPEECH_AUDIO'].includes(result?.error_code)) {
        throw new HttpError(400, result.error_code, result.message);
      }
      const jobId = result?.job_id;
      if (!jobId) throw new HttpError(500, 'JOB_SUBMIT_FAILED', result?.error || result?.message || 'job_id missing');
      if (workspaceId) { store.addActiveJob(workspaceId, jobId); if (conversationId) conversations?.attach(workspaceId, conversationId, jobId, input.user_prompt || input.prompt); }
      // Fire-and-forget monitor keeps REST job state and asset.created fresh.
      // Keep completed/failed jobs in workspace_active_jobs so mobile
      // `GET /api/jobs?workspace_id=` retains the creation history.
      return sendJson(res, 202, { ok: true, job_id: jobId, status: result.status || 'queued', priority: result.priority ?? 0, tool, workspace_id: workspaceId });
    }

    // ---------------------------------------------------------------- jobs
    if (pathname === '/api/jobs' && req.method === 'GET') {
      const index = openIndex();
      try {
        const status = url.searchParams.get('status');
        const workspaceId = url.searchParams.get('workspace_id');
        const limit = queryInt(url, 'limit', 20);
        const offset = queryInt(url, 'offset', 0);
        const conversations = new CreationConversations(store);
        const links = workspaceId ? conversations.visibleJobs(idParam(workspaceId), url.searchParams.get('conversation_id')) : null;
        const canvasJobs = workspaceId && !url.searchParams.get('conversation_id') ? index.db.prepare('SELECT j.job_id,j.request_payload FROM jobs j JOIN workspace_active_jobs a ON a.job_id=j.job_id WHERE a.workspace_id=?').all(workspaceId).filter(j => isCanvasRequest(j.request_payload)).map(j => j.job_id) : [];
        const jobIds = links ? [...links.map(j => j.job_id), ...canvasJobs] : null;
        let listed = index.listJobs({ status, limit, offset, jobIds });
        if (workspaceId) {
          const active = new Set(store.getActiveJobs(idParam(workspaceId, 'workspace_id')).map(j => j.job_id));
          const hidden = new Set(store.getHiddenCreationJobIds(workspaceId));
          listed.jobs = listed.jobs.filter(job => active.has(job.job_id) && !hidden.has(job.job_id));
        }
        // The list endpoint is the frontend's polling source. Refresh only
        // non-terminal rows so a lost WebSocket event or a gateway restart
        // cannot leave the creation feed permanently stale.
        const refreshable = listed.jobs.filter(job => {
          const current = job.status || job.state;
          return !['completed', 'failed', 'cancelled'].includes(current)
            || (current === 'completed' && (!Array.isArray(job.output_asset_ids) || job.output_asset_ids.length === 0));
        });
        if (refreshable.length) {
          await Promise.all(refreshable.map(job => aigcSvc.output(job.job_id).catch(() => null)));
          listed = index.listJobs({ status, limit, offset, jobIds });
          if (workspaceId) {
            const active = new Set(store.getActiveJobs(idParam(workspaceId, 'workspace_id')).map(j => j.job_id));
            const hidden = new Set(store.getHiddenCreationJobIds(workspaceId));
            listed.jobs = listed.jobs.filter(job => active.has(job.job_id) && !hidden.has(job.job_id));
          }
        }
        listed.jobs = withRetiredOutputs(index, publicJobs(listed.jobs)).map(job => ({...job, conversation_id: links?.find(link => link.job_id === job.job_id)?.conversation_id ?? null}));
        return sendJson(res, 200, { ok: true, ...listed });
      } finally {
        index.close();
      }
    }

    if ((m = pathname.match(/^\/api\/jobs\/([^/]+)\/output$/)) && req.method === 'GET') {
      const jobId = idParam(decodeURIComponent(m[1]), 'job_id');
      const result = await aigcSvc.output(jobId);
      return sendJson(res, result.ok ? 200 : 400, sanitizeToolResult('get_output', result));
    }

    if ((m = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/)) && req.method === 'POST') {
      const jobId = idParam(decodeURIComponent(m[1]), 'job_id');
      console.log(`[INTERRUPT_AUDIT] Stage2 cancel endpoint called | job_id: ${jobId} | client: ${req.socket?.remoteAddress || 'unknown'}`);
      const result = await aigcSvc.cancel(jobId);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if ((m = pathname.match(/^\/api\/jobs\/([^/]+)$/)) && req.method === 'GET') {
      const jobId = idParam(decodeURIComponent(m[1]), 'job_id');
      const result = await aigcSvc.status(jobId);
      const safe = publicJobResult(result);
      if (safe && safe.ok) {
        const index = openIndex();
        try {
          safe.request_snapshot = publicRequestSnapshot(index.getJob(jobId)?.request_payload);
          safe.model_name = imageModelName(safe.request_snapshot?.model_id) || safe.model_name;
        } finally { index.close(); }
        safe.tool = safe.tool || safe.type;
        return sendJson(res, 200, { ok: true, job: safe, ...safe });
      }
      return sendJson(res, result.ok ? 200 : 400, safe);
    }

    // ---------------------------------------------------------------- providers
    if (pathname === '/api/providers' && req.method === 'GET') {
      const items = await providers.listWithHealth();
      return sendJson(res, 200, { ok: true, providers: items });
    }

    if ((m = pathname.match(/^\/api\/providers\/([^/]+)\/health$/)) && req.method === 'GET') {
      const providerId = idParam(decodeURIComponent(m[1]), 'provider');
      const health = await providers.health(providerId);
      return sendJson(res, 200, { ok: true, provider: providerId, health });
    }

    if ((m = pathname.match(/^\/api\/providers\/([^/]+)$/)) && req.method === 'GET') {
      const provider = providers.get(idParam(decodeURIComponent(m[1]), 'provider'));
      return sendJson(res, 200, { ok: true, provider: { id: provider.id, label: provider.label, description: provider.description, capabilities: provider.capabilities() } });
    }

    return false;
  }, { canvasPipeline: canvasAgent.runner });
}

function withRetiredOutputs(index, jobs) {
  const ids = [...new Set(jobs.flatMap((job) => job.output_asset_ids || []))];
  if (!ids.length) return jobs.map((job) => ({ ...job, retired_output_asset_ids: [] }));
  const rows = index.db.prepare('SELECT asset_id, missing FROM assets WHERE asset_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids));
  const available = new Set(rows.filter(row => !row.missing).map(row => row.asset_id));
  const retired = new Set(ids.filter(id => !available.has(id)));
  return jobs.map((job) => ({
    ...job,
    retired_output_asset_ids: (job.output_asset_ids || []).filter((id) => retired.has(id)),
  }));
}

export function createStage2ErrorHandler() {
  return function handleStage2Error(e, req, res) {
    console.error('[gateway:error]', e?.stack || e?.message || e);
    if (e instanceof HttpError) {
      return sendJson(res, e.status, {
        ok: false,
        error_code: e.code,
        message: e.message,
        retryable: e.retryable,
        context: e.context,
        request_id: randomUUID(),
        timestamp: new Date().toISOString()
      });
    }
    const status = errorStatus(e);
    return sendJson(res, status, {
      ok: false,
      error_code: e.code || (status === 404 ? 'NOT_FOUND' : status === 400 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
      message: e.message || 'Internal error',
      retryable: status >= 500,
      context: { pathname: req.url?.split('?')[0] },
      request_id: randomUUID(),
      timestamp: new Date().toISOString()
    });
  };
}
