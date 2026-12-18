import { notifyAssetDeleted } from '../../utils/assetChanges';
import type { AssetKind, CreationConversation } from '../../types/domain';
import type {
  GatewayAssetMeta,
  GatewayAssetScope,
  GatewayConversation,
  GatewayJob,
  GatewayPromptPreset,
  GatewaySessionScope,
  GatewayWsEvent,
  GatewayWorkspace,
} from './gatewayTypes';
import type { KreaLoraRegistryEntry } from '../../types/domain';

export interface GatewaySession {
  workspace: GatewayWorkspace;
  conversation: GatewayConversation;
}

export interface GatewaySearchResult {
  query: string;
  assets: GatewayAssetMeta[];
}

export interface GatewayManualSubmitInput {
  conversationId?: string | null;
  tool: 'generate_image' | 'edit_image' | 'generate_video' | 'upscale_image' | 'upscale_video' | 'add_video_audio' | 'generate_speech' | 'mux_video_audio';
  input: Record<string, unknown>;
  workspaceId?: string;
}

export interface GatewayUploadContext {
  scope?: GatewaySessionScope;
  workspaceId?: string;
}

export interface GatewayManualSubmitResult {
  job_id?: string;
  batch_id?: string;
  status: string;
  tool: string;
  workspace_id: string | null;
  count?: number;
  jobs?: Array<{ job_id: string; status: string; tool: string; batch_id?: string; batch_index?: number }>;
}

/** Maximum page the gateway accepts for asset queries. Keep in step with `ASSET_TOOLS`. */
const ASSET_PAGE_LIMIT = 50;

function normalizeBaseUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  // Relative bases must not duplicate the absolute /api prefix used by all routes.
  return trimmed === '/api' ? '' : trimmed;
}

function wsUrlFrom(baseUrl: string): string {
  if (!baseUrl) {
    // Same-origin WebSocket: follows whichever host the browser loaded the app from
    // (127.0.0.1:3310 on the PC, 192.168.x.x:3310 on a phone).
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    return `${scheme}://${window.location.host}/api/ws`;
  }
  return `${baseUrl.replace(/^http/, 'ws')}/api/ws`;
}

/**
 * Real AgentGateway client (Stage 2 Mobile API + WebSocket contract).
 * This file is the Phase B transport; it never constructs filesystem paths
 * and only exposes asset_id-based media URLs.
 */
export class AgentGatewayAdapter {
  readonly baseUrl: string;
  /**
   * Logical surface this adapter instance speaks for. It is sent to the gateway
   * on session resolution so different surfaces never resolve the same
   * workspace/conversation.
   */
  readonly scope: GatewaySessionScope;
  private listeners = new Set<(event: GatewayWsEvent) => void>();
  private socket: WebSocket | null = null;
  private socketIntent: { workspaceId?: string; conversationId?: string } = {};
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private disposed = false;
  private sessionCache: GatewaySession | null = null;
  private sessionInFlight: Promise<GatewaySession> | null = null;

  constructor(
    baseUrl = import.meta.env?.VITE_AGENT_GATEWAY_URL || (import.meta.env?.MODE === 'test' ? 'http://127.0.0.1:3308' : ''),
    scope: GatewaySessionScope = 'work',
  ) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.scope = scope;
  }

  // ------------------------------------------------------------- REST
  async fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      ...init,
    });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      let code: string | undefined;
      try {
        const body = (await response.json()) as { message?: string; error_code?: string };
        if (body.message) message = body.message;
        if (body.error_code) code = body.error_code;
      } catch {
        // keep HTTP status message
      }
      // The status and the gateway error code are attached so a caller can tell
      // "this really failed" apart from "someone else is already doing it".
      throw Object.assign(new Error(message), { status: response.status, code });
    }
    return (await response.json()) as T;
  }

  /** Lists workspaces, optionally narrowed to one surface's scope. */
  async listWorkspaces(scope?: GatewaySessionScope): Promise<GatewayWorkspace[]> {
    const params = new URLSearchParams({ limit: '20', offset: '0' });
    if (scope) params.set('scope', scope);
    const payload = await this.fetchJson<{ ok: boolean; workspaces: GatewayWorkspace[] }>(
      `/api/workspaces?${params.toString()}`,
    );
    return payload.workspaces ?? [];
  }

  async createWorkspace(
    name: string,
    activeProvider: string,
    scope: GatewaySessionScope = this.scope,
  ): Promise<GatewayWorkspace> {
    const payload = await this.fetchJson<{ ok: boolean; workspace: GatewayWorkspace }>(
      '/api/workspaces',
      {
        method: 'POST',
        body: JSON.stringify({ name, active_provider: activeProvider, scope }),
      },
    );
    return payload.workspace;
  }

  async getWorkspace(workspaceId: string): Promise<GatewayWorkspace> {
    const payload = await this.fetchJson<{ ok: boolean; workspace: GatewayWorkspace }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}`,
    );
    return payload.workspace;
  }

  async listConversations(workspaceId: string): Promise<GatewayConversation[]> {
    const payload = await this.fetchJson<{ ok: boolean; conversations: GatewayConversation[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/conversations?limit=50&offset=0`,
    );
    return payload.conversations ?? [];
  }

  /**
   * Idempotent session bootstrap for exactly one surface.
   *
   * The gateway resolves-or-creates the workspace for `scope`, so different
   * surfaces never land in the same workspace/conversation the way
   * `GET /api/workspaces` + `existing[0]` used to allow. Cached per instance:
   * a second caller (the backend adapter and the React context both need a
   * session) reuses the same promise instead of creating a duplicate.
   */
  ensureSession(): Promise<GatewaySession> {
    if (this.sessionCache) return Promise.resolve(this.sessionCache);
    if (this.sessionInFlight) return this.sessionInFlight;

    const request = (async (): Promise<GatewaySession> => {
      const params = new URLSearchParams({ scope: this.scope });
      const payload = await this.fetchJson<{
        ok: boolean;
        scope: GatewaySessionScope;
        workspace: GatewayWorkspace;
        conversation: GatewayConversation;
      }>(`/api/session?${params.toString()}`);
      const session: GatewaySession = {
        workspace: payload.workspace,
        conversation: payload.conversation,
      };
      this.sessionCache = session;
      return session;
    })();

    this.sessionInFlight = request;
    return request.finally(() => {
      this.sessionInFlight = null;
    });
  }

  /** Drops the cached session so the next `ensureSession()` re-resolves. */
  resetSession(): void {
    this.sessionCache = null;
    this.sessionInFlight = null;
  }

  /**
   * Asset library read.
   *
   * When no explicit `scope` is passed, NO `scope` parameter is sent, so the
   * gateway applies its own safe default (the user's own library: work +
   * unscoped, with acceptance fixtures hidden). Never invent a client-side
   * default here — the gateway owns that policy.
   */
  async listAssets(filter: {
    kind?: AssetKind | 'all';
    recent?: boolean;
    scope?: GatewayAssetScope;
    removed?: boolean;
  } = {}): Promise<GatewayAssetMeta[]> {
    return (await this.listAssetPage(filter)).assets;
  }

  async listAssetPage(filter: { origin_type?: 'canvas' | 'conversation' | 'upload'; kind?: AssetKind | 'all'; recent?: boolean; scope?: GatewayAssetScope; removed?: boolean } = {}, offset = 0): Promise<{ assets: GatewayAssetMeta[]; next_offset: number | null }> {
    // The gateway publishes a maximum page of 50 (`ASSET_TOOLS` paging schema and
    // AssetIndex.search share that number) and rejects anything larger with
    // INVALID_LIMIT. Asking for 60 made every asset listing throw, which is why
    // the gallery and the recent strip could come up empty.
    const params = new URLSearchParams({ limit: String(ASSET_PAGE_LIMIT) });
    if (filter.kind && filter.kind !== 'all') params.set('type', filter.kind);
    if (filter.recent) params.set('include_duplicates', 'false');
    if (filter.scope) params.set('scope', filter.scope);
    if (filter.removed) params.set('removed', 'true');
    if (filter.origin_type) params.set('origin_type', filter.origin_type);
    params.set('offset', String(offset));
    const payload = await this.fetchJson<{ ok: boolean; assets: GatewayAssetMeta[]; next_offset?: number | null }>(
      `/api/assets?${params.toString()}`,
    );
    return { assets: payload.assets ?? [], next_offset: payload.next_offset ?? null };
  }

  async getAssetDeletionInfo(id: string): Promise<import('../../types/domain').AssetDeletionInfo> {
    return this.fetchJson(`/api/assets/${encodeURIComponent(id)}/library`);
  }

  async changeAssetLibrary(id: string, action: 'remove' | 'restore' | 'permanent' | 'retire', context?: { canvasId?: string; nodeId?: string; jobId?: string }): Promise<void> {
    const query = context ? '?' + new URLSearchParams(Object.entries(context).filter(([, v]) => !!v) as [string, string][]).toString() : '';
    const result = action === 'retire' || action === 'permanent'
      ? await this.fetchJson<{ pruned_canvas_ids?: string[]; preserved?: boolean }>(`/api/assets/${encodeURIComponent(id)}${query}`, { method: 'DELETE' })
      : await this.fetchJson<{ pruned_canvas_ids?: string[]; preserved?: boolean }>(`/api/assets/${encodeURIComponent(id)}/library`, { method: 'POST', body: JSON.stringify({ action }) });
    if ((action === 'retire' || action === 'permanent') && !result.preserved) notifyAssetDeleted({ asset_id: id, ...result });
  }

  async uploadAsset(
    file: File,
    kind: 'image' | 'video' = 'image',
    context: GatewayUploadContext = {},
  ): Promise<GatewayAssetMeta> {
    const params = new URLSearchParams({
      name: file.name || `upload.${kind === 'video' ? 'mp4' : 'png'}`,
      type: kind,
    });
    if (context.scope) params.set('scope', context.scope);
    if (context.workspaceId) params.set('workspace_id', context.workspaceId);
    const payload = await this.fetchJson<{ ok: boolean; asset: GatewayAssetMeta }>(
      `/api/assets?${params.toString()}`,
      {
        method: 'POST',
        headers: { 'content-type': file.type || (kind === 'video' ? 'video/mp4' : 'image/png') },
        body: await file.arrayBuffer(),
      },
    );
    return payload.asset;
  }

  async submitManualJob(input: GatewayManualSubmitInput): Promise<GatewayManualSubmitResult> {
    const payload = await this.fetchJson<{
      ok: boolean;
      job_id?: string;
      batch_id?: string;
      status: string;
      tool: string;
      workspace_id: string | null;
      count?: number;
      jobs?: Array<{ job_id: string; status: string; tool: string; batch_id?: string; batch_index?: number }>;
    }>('/api/jobs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: input.conversationId,
        tool: input.tool,
        input: input.input,
        workspace_id: input.workspaceId || null,
      }),
    });
    return payload;
  }

  async searchAssets(
    query: string,
    type?: AssetKind,
    scope?: GatewayAssetScope,
  ): Promise<GatewayAssetMeta[]> {
    const params = new URLSearchParams({ query, limit: '12' });
    if (type) params.set('type', type);
    if (scope) params.set('scope', scope);
    const payload = await this.fetchJson<{ ok: boolean; assets: GatewayAssetMeta[] }>(
      `/api/assets?${params.toString()}`,
    );
    return payload.assets ?? [];
  }

  async getAsset(assetId: string): Promise<GatewayAssetMeta> {
    const payload = await this.fetchJson<{ ok: boolean; asset: GatewayAssetMeta }>(
      `/api/assets/${encodeURIComponent(assetId)}`,
    );
    return payload.asset;
  }

  async extractVideoLastFrame(assetId: string): Promise<GatewayAssetMeta> {
    const payload = await this.fetchJson<{ asset: GatewayAssetMeta }>(`/api/assets/${encodeURIComponent(assetId)}/extract-last-frame`, { method: 'POST' });
    return payload.asset;
  }

  async planVideoChainPrompts(input: import('../../types/domain').VideoChainPlanInput): Promise<import('../../types/domain').VideoChainPlan> {
    return this.fetchJson('/api/video-chain/plan-prompts', { method: 'POST', body: JSON.stringify(input), signal: AbortSignal.timeout(5500) });
  }

  async concatVideos(input: { asset_ids: string[]; canvas_id?: string; canvas_title?: string; prompt?: string }): Promise<GatewayAssetMeta> {
    const payload = await this.fetchJson<{ asset: GatewayAssetMeta }>('/api/assets/concat-videos', { method: 'POST', body: JSON.stringify(input) });
    return payload.asset;
  }

  async exportTimeline(input: import('../../types/domain').ExportTimelineInput): Promise<GatewayAssetMeta> {
    const { asset } = await this.fetchJson<{ asset: GatewayAssetMeta }>('/api/assets/export-timeline', {
      method: 'POST', body: JSON.stringify(input),
    });
    return asset;
  }

  assetFileUrl(assetId: string): string {
    return `${this.baseUrl}/api/assets/${encodeURIComponent(assetId)}/file`;
  }

  async getCreationPreferences(workspaceId: string): Promise<Record<string, unknown> | null> {
    const payload = await this.fetchJson<{ ok: boolean; preferences: Record<string, unknown> | null }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/preferences`,
    );
    return payload.preferences ?? null;
  }

  async saveCreationPreferences(workspaceId: string, preferences: Record<string, unknown>): Promise<void> {
    await this.fetchJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/preferences`, {
      method: 'PUT',
      body: JSON.stringify({ preferences }),
    });
  }

  async getJob(jobId: string): Promise<GatewayJob> {
    const payload = await this.fetchJson<{ ok: boolean; job?: GatewayJob } & Partial<GatewayJob>>(
      `/api/jobs/${encodeURIComponent(jobId)}`,
    );
    const raw = (payload.job ?? (payload.job_id ? payload : null)) as GatewayJob | null;
    if (!raw) {
      throw new Error(`JOB_NOT_FOUND: job ${jobId} not found`);
    }
    return {
      ...raw,
      tool: raw.tool ?? (raw as unknown as { type?: string }).type ?? 'generate_image',
    };
  }

  async listJobs(workspaceId: string): Promise<GatewayJob[]> {
    const jobs: GatewayJob[] = [];
    let offset = 0;
    while (true) {
      const page = await this.fetchJson<{jobs: GatewayJob[]; has_more: boolean}>(`/api/jobs?workspace_id=${encodeURIComponent(workspaceId)}&limit=100&offset=${offset}`);
      jobs.push(...page.jobs);
      if (!page.has_more) return jobs;
      offset += 100;
    }
  }

  async creationConversations(workspaceId: string, method = 'GET', id?: string, title?: string) {
    const result = await this.fetchJson<{conversations: CreationConversation[]; conversation: CreationConversation; deleted_asset_ids?: string[]}>(
      `/api/creation-conversations${id ? `/${encodeURIComponent(id)}` : ''}${method === 'GET' ? `?workspace_id=${encodeURIComponent(workspaceId)}` : method === 'DELETE' ? '?delete_assets=1' : ''}`,
      {method, ...(method !== 'GET' ? {body: JSON.stringify({workspace_id: workspaceId, title})} : {})},
    );
    result.deleted_asset_ids?.forEach(asset_id => notifyAssetDeleted({ asset_id }));
    return result;
  }

  async cancelJob(jobId: string): Promise<void> {
    await this.fetchJson(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
  }

  async hideJobRecord(jobId: string, workspaceId: string): Promise<void> {
    await this.fetchJson(`/api/jobs/${encodeURIComponent(jobId)}/record`, {
      method: 'DELETE',
      body: JSON.stringify({ workspace_id: workspaceId }),
    });
  }

  /**
   * 重新生成: the gateway rebuilds the original record's stored request with a
   * new seed and returns the id of the brand new job it submitted.
   */
  async regenerateJob(jobId: string, workspaceId: string, conversationId?: string): Promise<string> {
    const payload = await this.fetchJson<{ ok: boolean; job_id: string }>(
      `/api/jobs/${encodeURIComponent(jobId)}/regenerate`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace_id: workspaceId, conversation_id: conversationId }),
      },
    );
    if (!payload.job_id) throw new Error('JOB_SUBMIT_FAILED: gateway returned no job_id');
    return payload.job_id;
  }

  async listPromptPresets(workspaceId: string): Promise<GatewayPromptPreset[]> {
    const payload = await this.fetchJson<{ ok: boolean; presets: GatewayPromptPreset[] }>(
      `/api/prompt-presets?workspace_id=${encodeURIComponent(workspaceId)}`,
    );
    return payload.presets ?? [];
  }

  async listKreaLoras(): Promise<KreaLoraRegistryEntry[]> {
    const payload = await this.fetchJson<{ ok: boolean; loras: KreaLoraRegistryEntry[] }>('/api/krea/loras');
    return payload.loras ?? [];
  }

  async createPromptPreset(workspaceId: string, input: Omit<GatewayPromptPreset, 'id' | 'created_at' | 'updated_at'>): Promise<GatewayPromptPreset> {
    const payload = await this.fetchJson<{ ok: boolean; preset: GatewayPromptPreset }>('/api/prompt-presets', {
      method: 'POST',
      body: JSON.stringify({ workspace_id: workspaceId, ...input }),
    });
    return payload.preset;
  }

  async updatePromptPreset(workspaceId: string, id: string, input: Omit<GatewayPromptPreset, 'id' | 'created_at' | 'updated_at'>): Promise<GatewayPromptPreset> {
    const payload = await this.fetchJson<{ ok: boolean; preset: GatewayPromptPreset }>(`/api/prompt-presets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ workspace_id: workspaceId, ...input }),
    });
    return payload.preset;
  }

  async deletePromptPreset(workspaceId: string, id: string): Promise<void> {
    await this.fetchJson(`/api/prompt-presets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ workspace_id: workspaceId }),
    });
  }

  // -------------------------------------------------------- WebSocket
  subscribe(handler: (event: GatewayWsEvent) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  /**
   * Provenance scope carried by an event, if any. The gateway may put it at the
   * envelope level or inside `data`; absent means "unknown", which callers must
   * treat as compatible rather than dropping the event.
   */
  static eventScope(event: Pick<GatewayWsEvent, 'source_scope'> & { data?: Record<string, unknown> }): string | null {
    const fromEnvelope = typeof event.source_scope === 'string' ? event.source_scope : '';
    const fromData = typeof event.data?.source_scope === 'string' ? event.data.source_scope : '';
    const scope = fromEnvelope || fromData;
    return scope ? scope : null;
  }

  eventScope(event: Pick<GatewayWsEvent, 'source_scope'> & { data?: Record<string, unknown> }): string | null {
    return AgentGatewayAdapter.eventScope(event);
  }

  connect(scope: { workspaceId?: string; conversationId?: string }): void {
    this.socketIntent = scope;
    this.reconnectAttempt = 0;
    this.disposed = false;
    this.openSocket();
  }

  disconnect(): void {
    this.disposed = true;
    this.clearReconnect();
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.socket?.close();
    this.socket = null;
  }

 
  /** Test helper: no-op in production, used to observe gateway state. */
  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private openSocket(): void {
    if (this.disposed) return;
    const socket = new WebSocket(wsUrlFrom(this.baseUrl));
    this.socket = socket;

    socket.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          workspace_id: this.socketIntent.workspaceId ?? null,
          conversation_id: this.socketIntent.conversationId ?? null,
        }),
      );
      this.pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'ping', data: { at: new Date().toISOString() } }));
        }
      }, 25_000);
    });

    socket.addEventListener('message', (raw) => {
      try {
        const event = JSON.parse(String(raw.data)) as GatewayWsEvent;
        if (event && typeof event.type === 'string') {
          if (event.type === 'asset.deleted' && event.asset_id) notifyAssetDeleted({ asset_id: event.asset_id, pruned_canvas_ids: event.data?.pruned_canvas_ids as string[] | undefined });
          if (event.type === 'canvas.deleted') window.dispatchEvent(new CustomEvent('stagedesk:canvas-deleted', { detail: event.data?.canvas_id }));
          for (const handler of this.listeners) handler(event);
        }
      } catch {
        // ignore malformed frame; REST reconciliation covers missed state
      }
    });

    socket.addEventListener('close', () => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (!this.disposed) this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      // close event follows and drives reconnect
    });
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    if (this.disposed) return;
    const delay = Math.min(15_000, 500 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => this.openSocket(), delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}

export const agentGatewayAdapter = new AgentGatewayAdapter();
