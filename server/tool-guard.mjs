import { createHash } from 'node:crypto';

const READ_ONLY_TOOLS = new Set([
  'search_assets', 'get_asset', 'get_asset_lineage', 'list_recent_assets',
  'list_assets_by_tag', 'tag_asset', 'create_collection', 'add_to_collection',
  'get_job_status', 'get_output', 'list_available_models', 'cancel_job'
]);

const COSTLY_TOOL_LIMITS = {
  generate_image: 4,
  edit_image: 3,
  edit_image_mask: 3,
  generate_video: 2,
  upscale_image: 3
};

const PROBE_RE = /^(test|测试|debug|demo|hello|hi|ping|pong|示例|测试一下|测试图片|测试视频|test image|test video|test prompt|测试提示词)[\s!！。.~～]*$/i;

function normalizeText(value) {
  return String(value || '').normalize('NFKC').trim().toLowerCase().replace(/[\s!！。.~～]+/g, '');
}

function argsHash(tool, args) {
  const normalized = {
    prompt: normalizeText(args?.prompt),
    asset_id: args?.asset_id || args?.source_asset_id || args?.first_frame_asset_id || '',
    width: args?.width || null,
    height: args?.height || null,
    scale: args?.scale || null,
    target_resolution: args?.target_resolution || null
  };
  return createHash('sha256').update(`${tool}:${JSON.stringify(normalized)}`).digest('hex');
}

/**
 * Provider-neutral guard for costly generation tools.
 *
 * Read-only asset/job tools are always allowed. Costly tools are rejected
 * when the model is clearly probing ("test"), when the prompt is effectively
 * empty, when an asset-required tool has no asset, or when the model repeats
 * the same generation call / exceeds a per-turn tool budget. A blocked call
 * is returned as a structured tool error so the model can replan.
 */
export function evaluateToolGuard({ tool, args = {}, stats = new Map(), turnKey = 'default' }) {
  if (READ_ONLY_TOOLS.has(tool)) return { allowed: true };

  const limit = COSTLY_TOOL_LIMITS[tool];
  if (!limit) return { allowed: true };

  const turn = stats.get(turnKey) || { byTool: new Map(), hashes: new Map() };
  const used = turn.byTool.get(tool) || 0;
  if (used >= limit) {
    return blocked(`tool_budget_exceeded: ${tool} limit=${limit}`);
  }

  const prompt = String(args?.prompt || '');
  const compactPrompt = normalizeText(prompt);
  if (PROBE_RE.test(prompt.trim()) || ['test', '测试', 'debug', 'demo', 'hello', 'hi'].includes(compactPrompt)) {
    return blocked('probe_like_prompt_rejected');
  }
  if (prompt.trim().length <= 3 && prompt.trim().length > 0) {
    return blocked('prompt_too_short');
  }
  if ((tool === 'edit_image' || tool === 'edit_image_mask' || tool === 'generate_video' || tool === 'upscale_image') && !args.asset_id) {
    return blocked('asset_id_required_for_costly_tool');
  }

  const hash = argsHash(tool, args);
  const hashCount = turn.hashes.get(hash) || 0;
  if (hashCount >= 1) {
    return blocked('duplicate_generation_call_rejected');
  }

  return { allowed: true, hash };
}

export function recordToolExecution({ stats = new Map(), turnKey = 'default', tool, args = {}, hash = null }) {
  const turn = stats.get(turnKey) || { byTool: new Map(), hashes: new Map() };
  turn.byTool.set(tool, (turn.byTool.get(tool) || 0) + 1);
  if (hash) turn.hashes.set(hash, (turn.hashes.get(hash) || 0) + 1);
  stats.set(turnKey, turn);
  return stats;
}

function blocked(reason) {
  return {
    allowed: false,
    reason,
    result: {
      ok: false,
      error_code: 'TOOL_GUARD_BLOCKED',
      message: `Tool call blocked by execution guard: ${reason}`,
      retryable: true
    }
  };
}
