
import { MODELS, modelSettings } from './config-store.mjs';
import { fail } from './memory-store.mjs';
import { isManagedLocalLlm } from '../gpu-lease.mjs';

export function sanitizeAssistantReply(value, { creative = false, limit = creative ? 800 : 100 } = {}) {
  const text = String(value ?? '').replace(/<(?:think|analysis|reasoning)\b[^>]*>[\s\S]*?<\/(?:think|analysis|reasoning)>/gi, '')
    .replace(/<(?:think|analysis|reasoning)\b[^>]*>[\s\S]*$/gi, '')
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/g, '')
    .replace(/(?:[\[{]\s*)?["']?(?:tool_calls|reasoning_content|emit_canvas_plan|view_nodes|inspect_nodes|search_canvas_nodes|get_queue_status)\b[\s\S]*$/i, '')
    .replace(/(^|[\n。！？])\s*[\[{]\s*["'][\s\S]*$/m, '$1')
    .replace(/<\/?(?:think|analysis|reasoning)[^>]*>/gi, '').trim();
  const reply = creative ? text : (text.replace(/\s+/g, ' ').match(/[^。！？!?]+[。！？!?]*/g) || []).slice(0, 3).join('');
  return Array.from(reply).slice(0, limit).join('');
}

function defaultTokenBudget(effort, local) {
  if (local) return 4096;
  return { none: 8192, low: 12288, high: 16384, max: 24576 }[effort] ?? 8192;
}

export function requestBody(config, messages, tools, maxTokens) {
  const settings = modelSettings(config);
  const local = config.model === 'local-qwen';
  const model = local ? config.qwen_model : settings.model;
  const effort = settings.reasoning_effort;
  const vision = MODELS.find(model => model.id === config.model)?.vision;
  if (messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url') && (message.role !== 'user' || !vision))) {
    throw fail(400, 'INVALID_VISION_MESSAGE', '当前模型无法处理这条视觉消息');
  }
  const budget = maxTokens ?? defaultTokenBudget(effort, local);
  const body = { model, messages, max_tokens: budget, stream: false, ...(tools?.length ? { tools } : {}) };
  if (local) return { ...body, temperature: 0.3, chat_template_kwargs: { enable_thinking: false } };
  return effort === 'none'
    ? { ...body, reasoning_effort: 'none', thinking: { type: 'disabled' }, temperature: 0.3 }
    : { ...body, reasoning_effort: effort, thinking: { type: 'enabled' } };
}

export async function complete(config, messages, { tools, fetchImpl = globalThis.fetch, signal, timeout, maxTokens,
  ensureLocalLlm, onLocalLlmUsed, startTimeoutMs = 120_000 } = {}) {
  const local = config.model === 'local-qwen';
  if (!local && !config.api_key) throw fail(400, 'NO_API_KEY', '请在连接设置中配置 DeepSeek API Key');
  const endpoint = (local ? config.qwen_base_url : config.base_url).replace(/\/+$/, '') + '/chat/completions';
  const effectiveTimeout = timeout ?? (config.reasoning_effort && config.reasoning_effort !== 'none' ? 180000 : 90000);
  const body = requestBody(config, messages, tools, maxTokens);
  let acquired = false;
  if (signal?.aborted) throw fail(499, 'DIRECTOR_ABORTED', '请求已中止');
  if (ensureLocalLlm && isManagedLocalLlm(endpoint)) {
    let lease;
    try { lease = await ensureLocalLlm({ timeoutMs: startTimeoutMs }); }
    catch { throw fail(503, 'QWEN_NOT_READY', '本地模型启动失败，请检查连接设置'); }
    if (lease?.acquired === false) throw fail(409, 'GPU_BUSY', 'GPU 正在生成图像、视频或语音，请在空闲后重试本地模型');
    acquired = true;
    if (lease?.served) body.model = lease.served;
  }
  const deadline = AbortSignal.timeout(effectiveTimeout);
  let response, output;
  try {
    signal?.throwIfAborted();
    response = await fetchImpl(endpoint, { method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { 'Content-Type': 'application/json', ...(!local ? { Authorization: 'Bearer ' + config.api_key } : {}) }, body: JSON.stringify(body) });
    if (response.ok) output = await response.json();
  } catch {
    if (signal?.aborted) throw fail(499, 'DIRECTOR_ABORTED', '请求已中止');
    if (deadline.aborted) throw fail(504, 'DIRECTOR_TIMEOUT', '模型响应超时，请重试');
    throw fail(502, 'DIRECTOR_NETWORK', '模型连接失败，请检查连接地址和网络');
  } finally {
    if (acquired) onLocalLlmUsed?.();
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if ([401, 403].includes(response.status)) throw fail(401, 'DIRECTOR_AUTH', '模型鉴权失败，请检查 API Key');
    if (response.status === 429) throw fail(429, 'DIRECTOR_RATE_LIMIT', '模型请求过多，请稍后重试');
    throw fail(502, 'DIRECTOR_PROVIDER', '模型接口返回错误（HTTP ' + response.status + '）');
  }
  const choice = output?.choices?.[0];
  const message = choice?.message;
  if (!message) throw fail(502, 'DIRECTOR_RESPONSE', '模型返回了无效结果');
  const meta = { finish_reason: choice.finish_reason ?? null, usage: output?.usage ?? null };
  Object.defineProperty(message, '__meta', { value: meta, enumerable: false });
  if (meta.finish_reason === 'length') {
    const usage = Object.fromEntries(Object.entries({
      prompt_tokens: meta.usage?.prompt_tokens,
      completion_tokens: meta.usage?.completion_tokens,
      reasoning_tokens: meta.usage?.completion_tokens_details?.reasoning_tokens,
      total_tokens: meta.usage?.total_tokens,
    }).filter(([, count]) => Number.isFinite(count)));
    console.warn('[CANVAS_DIRECTOR_LENGTH_LIMIT]', { finish_reason: meta.finish_reason, usage });
  }
  return message;
}
