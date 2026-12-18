import { randomUUID } from 'node:crypto';
import { contextToPrompt } from './context-builder.mjs';
import { evaluateToolGuard, recordToolExecution } from './tool-guard.mjs';
import { isManagedLocalLlm } from './gpu-lease.mjs';

export const PROVIDER_STATES = Object.freeze({
  READY: 'ready',
  MOCK: 'mock',
  OFFLINE: 'offline',
  NOT_READY: 'not_ready',
  UNAVAILABLE: 'unavailable',
  RECOVERING: 'recovering',
  ERROR: 'error'
});

export class AgentProvider {
  constructor({ id, label, description = '', state = PROVIDER_STATES.NOT_READY, capabilities = {} }) {
    this.id = id;
    this.label = label;
    this.description = description;
    this.defaultState = state;
    this.baseCapabilities = {
      chat: false,
      streaming: false,
      tools: false,
      media: false,
      batch_image: false,
      complex_reasoning: false,
      video_tasks: false,
      context_window: 8192,
      ...capabilities
    };
  }

  async health() {
    return {
      id: this.id,
      label: this.label,
      state: this.defaultState,
      ready: this.defaultState === PROVIDER_STATES.READY || this.defaultState === PROVIDER_STATES.MOCK,
      checked_at: new Date().toISOString(),
      detail: null
    };
  }

  capabilities() {
    return { ...this.baseCapabilities };
  }

  async chat(_request) {
    throw new Error('PROVIDER_CHAT_NOT_IMPLEMENTED: ' + this.id);
  }

  async *streamChat(request) {
    const result = await this.chat(request);
    if (result.content) yield { delta: result.content, done: true, result };
    else yield { delta: '', done: true, result };
  }
}

export class MockQwenProvider extends AgentProvider {
  constructor() {
    super({
      id: 'mock-qwen',
      label: 'Mock Qwen (offline)',
      description: 'Deterministic offline stand-in for the local Qwen3.6 provider. Always available.',
      state: PROVIDER_STATES.MOCK,
      capabilities: {
        chat: true,
        streaming: true,
        media: true,
        batch_image: true,
        context_window: 8192
      }
    });
  }

  async chat({ context, userMessage }) {
    const selected = context?.selected_assets?.map(a => a.asset_id).filter(Boolean) || [];
    const recentCount = context?.recent_messages?.length || 0;
    const content = [
      `[mock-qwen] 已收到：「${String(userMessage || '').slice(0, 500)}」`,
      `workspace=${context?.workspace?.workspace_id || '?'}`,
      `conversation=${context?.conversation?.conversation_id || '?'}`,
      `recent_messages=${recentCount}`,
      `selected_assets=${selected.join(',') || '(none)'}`,
      `handoff=${context?.handoff?.from_provider || 'none'}->${context?.handoff?.to_provider || 'none'}`
    ].join('\n');
    return {
      provider: this.id,
      message_type: 'text',
      content,
      status: 'completed',
      metadata: { mode: 'mock', schema_version: context?.schema_version || null }
    };
  }

  async *streamChat(request) {
    const result = await this.chat(request);
    const chunks = result.content.match(/[\s\S]{1,24}/g) || [result.content];
    for (const delta of chunks) {
      await new Promise(r => setTimeout(r, 5));
      yield { delta, done: false, result };
    }
    yield { delta: '', done: true, result };
  }
}

/** How long a successful readiness probe is trusted before re-checking. */
const READY_CACHE_MS = 10_000;
/** How long the server-reported model id is trusted before re-reading it. */
const SERVED_MODEL_TTL_MS = 15_000;

export class QwenProvider extends AgentProvider {
  constructor({
    baseUrl = process.env.QWEN_BASE_URL || 'http://127.0.0.1:8316/v1',
    mode = process.env.QWEN_PROVIDER_MODE || 'auto',
    model = process.env.QWEN_MODEL || 'qwen3.6',
    timeoutMs = 1500,
    healthTimeoutMs = Number(process.env.LOCAL_LLM_HEALTH_TIMEOUT_MS || 8000),
    toolExecutor = null,
    tools = [],
    recoveryProbe = null,
    ensureLocalLlm = null,
    canStartLocalLlm = null,
    onLocalLlmUsed = null,
    startTimeoutMs = 120_000
  } = {}) {
    super({
      id: 'qwen',
      label: 'Qwen Local',
      description: 'OpenAI-compatible local Qwen3.6 provider at 127.0.0.1:8316/v1.',
      state: PROVIDER_STATES.NOT_READY,
      capabilities: {
        chat: true,
        streaming: false,
        tools: false,
        media: false,
        batch_image: true,
        context_window: 8192
      }
    });
    this.toolExecutor = typeof toolExecutor === 'function' ? toolExecutor : null;
    this.tools = Array.isArray(tools) ? tools : [];
    this.recoveryProbe = typeof recoveryProbe === 'function' ? recoveryProbe : null;
    this.baseCapabilities.streaming = this.tools.length === 0;
    this.baseCapabilities.tools = this.tools.length > 0;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.mode = mode;
    this.ensureLocalLlm = mode === 'auto' && isManagedLocalLlm(this.baseUrl) ? ensureLocalLlm : null;
    this.canStartLocalLlm = this.ensureLocalLlm ? canStartLocalLlm : null;
    this.onLocalLlmUsed = onLocalLlmUsed;
    this.startTimeoutMs = startTimeoutMs;
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.healthTimeoutMs = healthTimeoutMs;
    this.readyCache = null;
    this.readyCacheAt = 0;
    this.readyInFlight = null;
    this.servedModel = null;
    this.servedModelAt = 0;
  }

  async health() {
    const base = {
      id: this.id,
      label: this.label,
      checked_at: new Date().toISOString(),
      mode: this.mode,
      base_url: this.baseUrl,
      ...(this.ensureLocalLlm ? { on_demand: true } : {})
    };
    if (this.mode === 'offline') {
      return { ...base, state: PROVIDER_STATES.OFFLINE, ready: false, detail: 'configured_offline' };
    }
    if (this.mode === 'mock') {
      return { ...base, state: PROVIDER_STATES.MOCK, ready: true, detail: 'configured_mock' };
    }
    if (this.mode === 'not_ready') {
      return { ...base, state: PROVIDER_STATES.NOT_READY, ready: false, detail: 'configured_not_ready' };
    }
    const availableOnDemand = async () => await this.canStartLocalLlm?.()
      ? { ...base, state: PROVIDER_STATES.READY, ready: true, detail: 'on_demand', served_model: null }
      : null;
    try {
      const res = await fetch(`${this.baseUrl}/models`, {
        signal: AbortSignal.timeout(this.healthTimeoutMs)
      });
      if (res.ok) {
        let served = '';
        try {
          const body = await res.json();
          served = Array.isArray(body?.data) ? body.data.map(d => d?.id).filter(Boolean).join(',') : '';
        } catch { /* non-JSON body is fine; the status is what matters */ }
        // Remember what this endpoint actually serves. The host swaps one local
        // model at a time on a shared port, so the served id -- not a hardcoded
        // string -- is what a chat request must name.
        if (served) { this.servedModel = served.split(',')[0]; this.servedModelAt = Date.now(); }
        return { ...base, state: PROVIDER_STATES.READY, ready: true, detail: served ? `served=${served}` : 'openai_compatible_endpoint_ok', served_model: served || null };
      }
      return await availableOnDemand() ?? { ...base, state: PROVIDER_STATES.NOT_READY, ready: false, detail: `http_${res.status}` };
    } catch (error) {
      const standby = await availableOnDemand();
      if (standby) return standby;
      if (this.recoveryProbe?.() === PROVIDER_STATES.RECOVERING) {
        return { ...base, state: PROVIDER_STATES.RECOVERING, ready: false, detail: 'watchdog_recovering' };
      }
      // Report the ACTUAL transport failure. The old detail string claimed the
      // model might still be downloading, which sent every diagnosis down the
      // wrong path; a cold 12B model on CPU can also simply exceed the timeout.
      const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? `probe_timeout_after_${this.healthTimeoutMs}ms`
        : `${error?.name || 'Error'}: ${error?.message || 'unreachable'}`;
      return { ...base, state: PROVIDER_STATES.OFFLINE, ready: false, detail: reason };
    }
  }

  async _assertReady() {
    // The readiness probe is deliberately lenient. This host serves ONE local
    // model on a shared port, swapped by profile, so the endpoint is legitimately
    // busy or briefly slow while a larger model loads. A 1.5s probe used to
    // fail a healthy server and every chat turn collapsed to the deterministic
    // fallback with a misleading "provider is offline".
    if (this.readyCache && Date.now() - this.readyCacheAt < READY_CACHE_MS) {
      if (this.readyCache.ready) return;
      // A cached negative is retried rather than trusted, so a model that has
      // just finished loading recovers immediately instead of after the TTL.
    }
    if (this.readyInFlight) return await this.readyInFlight;
    this.readyInFlight = (async () => {
      const h = await this.health();
      this.readyCache = h;
      this.readyCacheAt = Date.now();
      if (!h.ready) {
        const e = new Error(`LOCAL_LLM_NOT_READY: ${h.state} (${h.detail || 'unknown'})`);
        e.code = 'QWEN_NOT_READY';
        throw e;
      }
    })().finally(() => { this.readyInFlight = null; });
    return await this.readyInFlight;
  }

  _messages(context, userMessage) {
    return [
      { role: 'system', content: contextToPrompt(context) },
      { role: 'user', content: String(userMessage || '') }
    ];
  }

  async _requestCompletion(payload) {
    let acquired = false;
    try {
      if (this.ensureLocalLlm) {
        const lease = await this.ensureLocalLlm({ timeoutMs: this.startTimeoutMs });
        if (lease?.acquired === false) {
          throw Object.assign(new Error('GPU 正在生成图像、视频或语音，请在任务空闲后重试本地模型。'),
            { code: lease.reason || 'GPU_BUSY', status: 409 });
        }
        acquired = true;
        if (lease?.served) {
          this.servedModel = lease.served;
          this.servedModelAt = Date.now();
        }
      }
      await this._assertReady();
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, model: await this._resolveModel(payload) }),
        signal: AbortSignal.timeout(300000)
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`QWEN_HTTP_${res.status}: ${body.slice(0, 500)}`);
      }
      return await res.json();
    } finally {
      if (acquired) this.onLocalLlmUsed?.();
    }
  }

  /**
   * The model id to send, resolved from what the server is ACTUALLY serving.
   *
   * This host swaps one local model at a time on a shared port, so a hardcoded
   * id goes stale the moment the profile changes. `health()` already reads
   * `/v1/models`, so its result is reused here rather than issuing a second
   * request; a caller may still override explicitly.
   */
  async _resolveModel(request) {
    if (request?.model) return String(request.model);
    if (this.servedModel && Date.now() - this.servedModelAt < SERVED_MODEL_TTL_MS) return this.servedModel;
    // Force a fresh probe only when the cached id is stale.
    try { await this.health(); } catch { /* keep the configured default */ }
    return this.servedModel || this.model;
  }


  _openAiTools() {
    return this.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.inputSchema || { type: 'object', properties: {} }
      }
    }));
  }

  async _runToolLoop({ messages, context, conversation, workspace, events, model = null }) {
    const workspaceId = workspace?.workspace_id || context?.workspace?.workspace_id || null;
    const conversationId = conversation?.conversation_id || context?.conversation?.conversation_id || null;
    const toolStats = new Map();
    const turnKey = `${workspaceId || 'ws'}:${conversationId || 'conv'}`;
    // Asset ids produced by this turn's tool calls. Without collecting these, an
    // agent-generated image only ever existed as a live websocket event, so it
    // vanished from the conversation on reload: the assistant message was
    // persisted as plain text with no reference to the file.
    const producedAssetIds = [];
    for (let step = 0; step < 30; step += 1) {
      const json = await this._requestCompletion({
        model, messages, tools: this._openAiTools(), tool_choice: 'auto', stream: false, max_tokens: 2048
      });
      const choice = json.choices?.[0]?.message;
      if (!choice) throw new Error('QWEN_EMPTY_CHOICE');
      const toolCalls = Array.isArray(choice.tool_calls) ? choice.tool_calls : [];
      if (toolCalls.length === 0) return { content: choice.content || '', json, produced_asset_ids: producedAssetIds };

      messages.push(choice);
      for (const call of toolCalls) {
        const fn = call.function || {};
        let args = {};
        try { args = JSON.parse(fn.arguments || '{}'); } catch (_) {}
        const toolName = String(fn.name || '');
        const guard = evaluateToolGuard({ tool: toolName, args, stats: toolStats, turnKey });
        if (!guard.allowed) {
          events?.publish?.('tool.failed', {
            workspace_id: workspaceId,
            conversation_id: conversationId,
            provider: this.id,
            data: { tool: toolName, tool_call_id: call.id || null, result: guard.result }
          });
          messages.push({
            role: 'tool',
            tool_call_id: call.id || toolName,
            content: JSON.stringify(guard.result)
          });
          continue;
        }
        events?.publish?.('tool.started', {
          workspace_id: workspaceId,
          conversation_id: conversationId,
          provider: this.id,
          data: { tool: toolName, tool_call_id: call.id || null, arguments: args }
        });
        let toolResult;
        try {
          toolResult = await this.toolExecutor(toolName, args, {
            workspace_id: workspaceId,
            conversation_id: conversationId,
            provider: this.id,
            session_id: 'qwen-tool-loop',
            tool_call_id: call.id || null
          });
        } catch (error) {
          toolResult = { ok: false, error_code: 'TOOL_EXECUTION_ERROR', message: error.message };
          events?.publish?.('tool.failed', {
            workspace_id: workspaceId,
            conversation_id: conversationId,
            provider: this.id,
            data: { tool: toolName, tool_call_id: call.id || null, result: { error: error.message } }
          });
        }
        recordToolExecution({
          stats: toolStats,
          turnKey,
          tool: toolName,
          args,
          hash: guard.hash
        });
        // Collect every asset this tool actually produced, so the turn can be
        // persisted with a real asset reference instead of text alone.
        const produced = toolResult?.asset_id
          || toolResult?.outputs?.[0]?.asset_id
          || toolResult?.data?.asset_id
          || null;
        if (typeof produced === 'string' && produced) {
          if (!producedAssetIds.includes(produced)) producedAssetIds.push(produced);
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id || toolName,
          content: compactToolResult(toolName, toolResult)
        });
      }
    }
    throw new Error('QWEN_TOOL_LOOP_LIMIT');
  }
  async chat(request) {
    const { context, userMessage } = request;
    const forceNoTools = request.noTools === true;
    if (this.toolExecutor && !forceNoTools) {
      const messages = this._messages(context, userMessage);
      const result = await this._runToolLoop({ messages, model: request.model ?? null, ...request });
      return {
        provider: this.id,
        message_type: 'text',
        content: result.content,
        status: 'completed',
        // Surfaced so the gateway can persist a durable reference to whatever
        // this turn produced. Persisting the images inline is what makes an
        // agent-generated picture survive a page reload and a gateway restart.
        asset_ids: result.produced_asset_ids || [],
        metadata: {
          model: result.json?.model || this.model,
          usage: result.json?.usage || null,
          tool_loop: true,
          produced_asset_ids: result.produced_asset_ids || []
        }
      };
    }
    const json = await this._requestCompletion({
      model: request.model,
      messages: this._messages(context, userMessage),
      stream: false,
      max_tokens: request.maxTokens || 2048
    });
    const choice = json.choices?.[0];
    const content = choice?.message?.content || '';
    // An empty completion that ran out of budget is a hard failure, not an
    // empty answer: surface it so the caller reports a real provider error
    // instead of pretending the character said nothing.
    if (!content && choice?.finish_reason === 'length') {
      const reasoning = (choice?.message?.reasoning_content || '').length;
      throw new Error(`QWEN_TRUNCATED_REASONING: finish_reason=length with empty content (reasoning chars=${reasoning}, max_tokens=${request.maxTokens || 2048})`);
    }
    return {
      provider: this.id,
      message_type: 'text',
      content,
      status: 'completed',
      metadata: { model: json.model || this.model, usage: json.usage || null, finish_reason: choice?.finish_reason ?? null }
    };
  }

  async *streamChat(request) {
    const result = await this.chat(request);
    if (result.content) yield { delta: result.content, done: true, result };
    else yield { delta: '', done: true, result };
  }
}

function compactToolResult(toolName, raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return raw.slice(0, 1200); }
  }
  if (!value || typeof value !== 'object') return String(raw || '').slice(0, 1200);
  if (value.ok === false) {
    return JSON.stringify({ ok: false, error_code: value.error_code, message: value.message });
  }
  const compact = { ok: true };
  for (const key of ['job_id', 'status', 'state', 'tool', 'type', 'error']) {
    if (value[key] !== undefined) compact[key] = value[key];
  }
  const outputs = Array.isArray(value.outputs) ? value.outputs : Array.isArray(value.value?.outputs) ? value.value.outputs : [];
  if (outputs.length) {
    compact.outputs = outputs.slice(0, 12).map(o => ({
      asset_id: o.asset_id,
      name: o.name,
      type: o.type,
      bytes: o.bytes
    }));
  }
  if (Array.isArray(value.assets)) {
    compact.assets = value.assets.slice(0, 12).map(a => ({
      asset_id: a.asset_id, name: a.name, type: a.type, prompt: (a.prompt || '').slice(0, 160)
    }));
  }
  const text = JSON.stringify(compact);
  return text.length > 2400 ? text.slice(0, 2400) : text;
}

export class ProviderRegistry {
  constructor() {
    this.providers = new Map();
  }

  register(provider) {
    if (!(provider instanceof AgentProvider)) throw new Error('INVALID_PROVIDER');
    this.providers.set(provider.id, provider);
    return this;
  }

  get(id) {
    const provider = this.providers.get(id);
    if (!provider) {
      const e = new Error(`PROVIDER_NOT_FOUND: ${id}`);
      e.code = 'PROVIDER_NOT_FOUND';
      throw e;
    }
    return provider;
  }

  has(id) {
    return this.providers.has(id);
  }

  list() {
    return [...this.providers.values()].map(provider => ({
      id: provider.id,
      label: provider.label,
      description: provider.description,
      state: provider.defaultState,
      capabilities: provider.capabilities()
    }));
  }

  async listWithHealth() {
    return Promise.all(
      [...this.providers.values()].map(async provider => ({
        id: provider.id,
        label: provider.label,
        description: provider.description,
        capabilities: provider.capabilities(),
        health: await provider.health()
      }))
    );
  }

  async health(id) {
    return this.get(id).health();
  }
}

export function createDefaultProviderRegistry({ qwen = {} } = {}) {
  const registry = new ProviderRegistry();
  registry.register(new MockQwenProvider());
  registry.register(new QwenProvider(qwen));
  return registry;
}
