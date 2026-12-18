import type {
  AddVideoAudioInput,
  Asset,
  AssetFilter,
  AssetKind,
  BackendAdapter,
  BackendEventPayload,
  BackendEventType,
  EditImageInput,
  GenerateImageInput,
  GenerateSpeechInput,
  GenerateVideoInput,
  Job,
  JobInput,
  JobStatus,
  JobType,
  KreaLoraRegistryEntry,
  MuxVideoAudioInput,
  PromptPreset,
  PromptPresetInput,
  UpscaleInput,
  Workspace,
} from '../types/domain';
import { agentGatewayAdapter, AgentGatewayAdapter } from './gateway/AgentGatewayAdapter';
import type {
  GatewayAssetMeta,
  GatewayJob,
  GatewayPromptPreset,
  GatewaySessionScope,
} from './gateway/gatewayTypes';
import { MockBackendAdapter } from './mock/MockBackendAdapter';
import { mockWorkspace } from './mock/mockData';
import { AUDIO_VIDEO_MODEL_ID, MUX_VIDEO_MODEL_ID, SPEECH_MODEL_ID, S2V_VIDEO_MODEL_ID } from '../config/creationModels';

function gatewayAssetToAsset(meta: GatewayAssetMeta, gateway: AgentGatewayAdapter): Asset {
  const url = gateway.assetFileUrl(meta.asset_id);
  const kind = meta.type === 'video' || meta.type === 'audio' ? meta.type : 'image';
  return {
    asset_id: meta.asset_id,
    kind,
    title: meta.name ?? meta.asset_id,
    url,
    thumb_url: kind === 'image' ? url.replace(/\/file$/, '/thumbnail') : url,
    poster_url: kind === 'video' ? url.replace(/\/file$/, '/poster') : undefined,
    proxy_url: kind === 'video' ? url.replace(/\/file$/, '/proxy') : undefined,
    width: meta.width,
    height: meta.height,
    duration_sec: typeof meta.duration === 'number' ? meta.duration : undefined,
    has_audio: typeof meta.has_audio === 'boolean' ? meta.has_audio : typeof meta.audio === 'boolean' ? meta.audio : undefined,
    created_at: (meta as { created_at?: string }).created_at ?? new Date().toISOString(),
    source: meta.source === 'upload' ? 'upload' : 'gateway',
    missing: meta.missing === true,
    origin_type: meta.origin_type, origin_id: meta.origin_id, origin_title: meta.origin_title,
  };
}

/**
 * 画风包/提示词包 are stored by the gateway's preset table; an older gateway
 * (before migration v7) does not send `active` at all, which simply means
 * "nothing mounted".
 */
function gatewayPresetToPreset(preset: GatewayPromptPreset): PromptPreset {
  return { ...preset, active: preset.active === true };
}

function gatewayStatusToJobStatus(status: string): JobStatus {
  if (status === 'queued' || status === 'running' || status === 'completed' || status === 'failed' || status === 'cancelled') {
    return status;
  }
  if (status === 'submitting') return 'queued';
  return 'running';
}

function videoControlFields(input: Partial<Pick<GenerateVideoInput,
  'control_video_asset_id' | 'camera_spec' | 'camera_preset' | 'camera_speed' | 'end_frame_asset_id' | 'ref_image_asset_id' | 'lock_start_frame'>>) {
  return {
    ...(input.control_video_asset_id !== undefined && { control_video_asset_id: input.control_video_asset_id }),
    ...(input.camera_spec !== undefined && { camera_spec: input.camera_spec }),
    ...(input.camera_preset !== undefined && { camera_preset: input.camera_preset }),
    ...(input.camera_speed !== undefined && { camera_speed: input.camera_speed }),
    ...(input.end_frame_asset_id !== undefined && { end_frame_asset_id: input.end_frame_asset_id }),
    ...(input.ref_image_asset_id !== undefined && { ref_image_asset_id: input.ref_image_asset_id }),
    ...(input.lock_start_frame !== undefined && { lock_start_frame: input.lock_start_frame }),
  };
}

function gatewayJobToJob(job: GatewayJob): Job {
  if (!job) {
    throw new Error('JOB_NOT_FOUND: gateway returned empty job');
  }
  const toolName = job.tool ?? (job as unknown as { type?: string }).type ?? 'generate_image';
  const type: JobType =
    toolName === 'generate_image'
      ? 'generate_image'
      : toolName === 'edit_image' || toolName === 'edit_image_mask'
        ? 'edit_image'
        : toolName === 'generate_video' || toolName === 'add_video_audio' || toolName === 'generate_speech' || toolName === 'mux_video_audio'
          ? toolName
          : 'upscale';
  const prompt = (job as { prompt?: string }).prompt ?? '';
  const snapshot = job.request_snapshot && [1, 2].includes(job.request_snapshot.version) ? job.request_snapshot : null;
  const inputAssetIds = Array.isArray(job.input_asset_ids) ? job.input_asset_ids : [];
  const outputIds = Array.isArray(job.output_asset_ids)
    ? job.output_asset_ids
    : typeof job.output_asset_ids === 'object' && job.output_asset_ids !== null
      ? []
      : [];
  let input: JobInput;
  if (type === 'generate_image') {
    input = { prompt: snapshot?.prompt ?? prompt, user_prompt: snapshot?.user_prompt, quality: snapshot?.quality ?? 'standard', aspect_ratio: snapshot?.aspect_ratio ?? '3:4', count: (snapshot?.count === 4 || snapshot?.count === 8 ? snapshot.count : 1), model_id: snapshot?.model_id ?? undefined, reference_asset_ids: snapshot?.reference_asset_ids ?? [], style_snapshot: snapshot?.style_snapshot ?? null, loras: snapshot?.loras?.map(({ id, strength }) => ({ id, strength })) ?? [] };
  } else if (type === 'generate_video') {
    const legacyInput = (job as { input?: Partial<GenerateVideoInput> }).input;
    const rawRes = snapshot?.resolution ?? (job as any).resolution ?? (job as any).input?.resolution;
    const resolution = (rawRes === '720p' || rawRes === '480p' || rawRes === '360p') ? rawRes : undefined;
    const duration_sec = typeof snapshot?.duration_sec === 'number'
      ? snapshot.duration_sec
      : typeof (job as any).duration_sec === 'number'
        ? (job as any).duration_sec
        : typeof (job as any).input?.duration_sec === 'number'
          ? (job as any).input.duration_sec
          : undefined;
    const frames = typeof snapshot?.frames === 'number'
      ? snapshot.frames
      : typeof (job as any).frames === 'number'
        ? (job as any).frames
        : typeof (job as any).input?.frames === 'number'
          ? (job as any).input.frames
          : undefined;
    input = {
      user_prompt: snapshot?.user_prompt,
      style_snapshot: snapshot?.style_snapshot ?? null,
      prompt: snapshot?.prompt ?? prompt,
      quality: snapshot?.fast || legacyInput?.fast ? 'fast' : snapshot?.quality ?? legacyInput?.quality ?? 'standard',
      motion_amplitude: snapshot?.motion_amplitude ?? legacyInput?.motion_amplitude,
      aspect_ratio: snapshot?.aspect_ratio ?? '16:9',
      source_asset_id: snapshot?.source_asset_id ?? inputAssetIds[0] ?? '',
      ...(snapshot?.audio_asset_id && { audio_asset_id: snapshot.audio_asset_id }),
      model_id: snapshot?.model_id ?? undefined,
      resolution,
      duration_sec,
      frames,
      ...videoControlFields(snapshot ?? {}),
    };
  } else if (type === 'add_video_audio') {
    input = {
      source_asset_id: snapshot?.source_asset_id ?? inputAssetIds[0] ?? '',
      prompt: snapshot?.prompt ?? prompt,
      negative_prompt: snapshot?.negative_prompt,
      duration_sec: snapshot?.duration_sec ?? undefined,
      model_id: snapshot?.model_id ?? AUDIO_VIDEO_MODEL_ID,
      source_surface: snapshot?.source_surface,
      canvas_id: snapshot?.canvas_id,
      canvas_title: snapshot?.canvas_title,
      conversation_id: job.conversation_id ?? undefined,
    };
  } else if (type === 'generate_speech' || type === 'mux_video_audio') {
    const origin = { source_surface: snapshot?.source_surface, canvas_id: snapshot?.canvas_id, canvas_title: snapshot?.canvas_title,
      conversation_id: job.conversation_id };
    input = type === 'generate_speech' ? {
      ...origin, text: snapshot?.text ?? snapshot?.prompt ?? prompt, model_id: SPEECH_MODEL_ID,
      speaker_name: snapshot?.speaker_name, voice_instruct: snapshot?.voice_instruct, language: snapshot?.language,
      ref_audio_asset_id: snapshot?.ref_audio_asset_id ?? snapshot?.source_asset_id ?? inputAssetIds[0],
      ref_text: snapshot?.ref_text,
    } : {
      ...origin, model_id: MUX_VIDEO_MODEL_ID, video_asset_id: snapshot?.video_asset_id ?? snapshot?.source_asset_id ?? inputAssetIds[0] ?? '',
      audio_asset_id: snapshot?.audio_asset_id ?? inputAssetIds[1] ?? '',
      ambience_video_asset_id: snapshot?.ambience_video_asset_id, ambience_volume_db: snapshot?.ambience_volume_db,
    };
  } else if (type === 'edit_image') {
    input = {
      prompt: snapshot?.prompt ?? prompt,
      quality: snapshot?.quality ?? 'standard',
      source_asset_id: snapshot?.source_asset_id ?? inputAssetIds[0] ?? '',
      mask: snapshot?.mask ?? {
        version: 1,
        source_asset_id: inputAssetIds[0] ?? null,
        width: 0,
        height: 0,
        brush_size: 32,
        strokes: [],
        updated_at: new Date().toISOString(),
      },
      edit_mode: snapshot?.edit_mode ?? 'full',
      aspect_ratio: snapshot?.aspect_ratio ?? undefined,
      model_id: snapshot?.model_id ?? undefined,
      preset_snapshot: snapshot?.preset_snapshot ?? null,
    };
  } else if (type === 'upscale') {
    const rawPayload = (job as any).request_payload ?? (job as any).request;
    const scale = Number(snapshot?.scale ?? rawPayload?.scale ?? (job as any).scale ?? 2) === 4 ? 4 : 2;
    input = {
      source_asset_id: inputAssetIds[0] ?? rawPayload?.source_asset_id ?? snapshot?.source_asset_id ?? '',
      scale,
      kind: toolName === 'upscale_video' || snapshot?.operation === 'upscale_video' ? 'video' : 'image'
    };
  } else {
    input = { source_asset_id: inputAssetIds[0] ?? '', scale: 2 };
  }
  return {
    conversation_id: job.conversation_id,
    job_id: job.job_id,
    type,
    status: gatewayStatusToJobStatus(job.status),
    ...(Number.isFinite(job.priority) && { priority: job.priority }),
    progress: job.status === 'completed' ? 100 : (job.progress ?? 0),
    input,
    request_snapshot: snapshot,
    output_asset_ids: outputIds.map(String),
    retired_output_asset_ids: Array.isArray(job.retired_output_asset_ids) ? job.retired_output_asset_ids : [],
    error: typeof job.error === 'string' ? job.error : undefined,
    created_at: job.created_at ?? new Date().toISOString(),
    updated_at: job.updated_at ?? job.finished_at ?? new Date().toISOString(),
    started_at: job.started_at,
    finished_at: job.finished_at,
  };
}

/**
 * Phase B work-mode backend.
 *
 * - Assets / uploads / manual jobs / real job list are served by AgentGateway.
 * - Mock fallback exists only in dev/test (`allowMockFallback`); production build
 *   surfaces real gateway errors instead of silently faking success.
 */
const MOCK_BACKEND_ENABLED = import.meta.env.VITE_ALLOW_MOCK_BACKEND === '1';

/**
 * Real AgentGateway backend for one product surface.
 *
 * MOCK POLICY
 * -----------
 * The mock transport is opt-in ONLY (`VITE_ALLOW_MOCK_BACKEND=1`). It used to be
 * constructed unconditionally and gate on `import.meta.env.DEV`, which is always
 * true on the Vite dev server — so any gateway failure silently substituted
 * fabricated content (placeholder records, asset names like
 * `艾娃参考图` / `校园日常封面` / `AI 生图 1`). The user saw exactly that while
 * their own generated images were invisible. A real failure must now surface.
 */
export class AgentGatewayBackendAdapter implements BackendAdapter {
  readonly capabilities = {
    retry_job: false,
    favorites: false,
    real_jobs: true,
    real_assets: true,
  };
  /** Surface this adapter speaks for; forwarded to session/asset resolution. */
  private readonly scope: GatewaySessionScope;
  private workspaceId: string | null = null;
  /** Opt-in mock transport. Null unless explicitly provided or mock mode is on. */
  private mockTransport: BackendAdapter | null = null;

  constructor(
    private readonly gateway: AgentGatewayAdapter = agentGatewayAdapter,
    mockTransport: BackendAdapter | null = null,
    private readonly options: {
      allowMockFallback?: boolean;
      skipGateway?: boolean;
      scope?: GatewaySessionScope;
    } = {},
  ) {
    this.scope = options.scope ?? gateway.scope ?? 'work';
    this.mockTransport = mockTransport;
  }

  /** The scope this adapter resolves sessions and asset reads against. */
  getScope(): GatewaySessionScope {
    return this.scope;
  }

  /**
   * Provenance scope of a gateway event. Reads the real adapter when it can and
   * falls back to a mock's `getScope()`/plain field, so test doubles keep
   * working without implementing the whole gateway surface.
   */
  private eventScope(event: { source_scope?: string | null; data?: Record<string, unknown> }): string | null {
    const direct = AgentGatewayAdapter.eventScope(event);
    if (direct) return direct;
    // Only consult a mock transport if one actually exists and is enabled.
    const mockScope = this.allowFallback
      ? (this.mockBackend as { getScope?: () => string }).getScope?.()
      : undefined;
    return typeof mockScope === 'string' && mockScope ? mockScope : this.scope;
  }

  private get allowFallback(): boolean {
    // FAIL CLOSED. This used to default to `import.meta.env.DEV`, which is
    // ALWAYS true on the Vite dev server, so a gateway failure silently served
    // fabricated content. The mock now requires an explicit opt-in, and an omitted
    // option means NO mock -- a real error must surface instead.
    return this.options.allowMockFallback ?? MOCK_BACKEND_ENABLED;
  }

  private get skipGateway(): boolean {
    return this.options.skipGateway ?? import.meta.env.MODE === 'test';
  }

  /** The opt-in mock transport, constructed only when it can actually be used. */
  private get mockBackend(): BackendAdapter {
    this.mockTransport ??= new MockBackendAdapter({ seedJobs: false });
    return this.mockTransport;
  }

  private async ensureWorkspaceId(): Promise<string> {
    if (this.workspaceId) return this.workspaceId;
    const session = await this.gateway.ensureSession();
    this.workspaceId = session.workspace.workspace_id;
    this.gateway.connect({
      workspaceId: session.workspace.workspace_id,
      conversationId: session.conversation.conversation_id,
    });
    return this.workspaceId;
  }

  private async gatewayOrFallback<T>(
    operation: () => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> {
    // Fail closed BEFORE the fallback can run. Every `() => this.mockBackend.x()`
    // closure in this file is unreachable when the mock is not opted in, so an
    // unreachable gateway surfaces a real error instead of fabricated content.
    if (this.skipGateway) {
      if (!this.allowFallback) {
        throw new Error('AgentGateway 不可用：已禁用 Mock 回退（需要显式设置 VITE_ALLOW_MOCK_BACKEND=1）。');
      }
      return fallback();
    }
    try {
      return await operation();
    } catch (error) {
      if (!this.allowFallback) throw error;
      console.warn('[gateway-backend] AgentGateway unavailable, using mock fallback:', error);
      return fallback();
    }
  }

  async getWorkspace(): Promise<Workspace> {
    return this.gatewayOrFallback(
      async () => {
        const session = await this.gateway.ensureSession();
        const workspace: Workspace = {
          workspace_id: session.workspace.workspace_id,
          name: session.workspace.name,
          phase: 'B',
          adapter: 'agent_gateway',
        };
        return workspace;
      },
      async () => {
        const workspace: Workspace = { ...mockWorkspace, phase: 'B', adapter: 'mock' };
        return workspace;
      },
    );
  }

  async getCreationPreferences(workspaceId?: string): Promise<Record<string, unknown> | null> {
    return this.gatewayOrFallback(
      async () => {
        const wsId = workspaceId || await this.ensureWorkspaceId();
        return this.gateway.getCreationPreferences(wsId);
      },
      async () => null,
    );
  }

  async saveCreationPreferences(preferences: Record<string, unknown>, workspaceId?: string): Promise<Record<string, unknown> | null> {
    return this.gatewayOrFallback(
      async () => {
        const wsId = workspaceId || await this.ensureWorkspaceId();
        await this.gateway.saveCreationPreferences(wsId, preferences);
        return preferences;
      },
      async () => preferences,
    );
  }

  // ------------------------------------------------------------- assets
  async listAssets(filter: AssetFilter = {}): Promise<Asset[]> {
    return this.gatewayOrFallback(
      async () => {
        const metas = await this.gateway.listAssets({
          kind: filter.kind ?? 'all',
          recent: filter.recent,
          // Read paths stay scope-correct. Only a caller that explicitly asks
          // for another view (e.g. the gallery's "归档/测试" toggle) sends a
          // scope; the default read sends none so the gateway applies its own
          // safe library definition (work + unscoped, fixtures hidden).
          ...(filter.scope ? { scope: filter.scope } : {}),
          removed: filter.removed,
        });
        return metas
          .filter((meta) => meta.file_available !== false)
          .map((meta) => gatewayAssetToAsset(meta, this.gateway));
      },
      () => this.mockBackend.listAssets(filter),
    );
  }

  async getAsset(assetId: string): Promise<Asset | null> {
    return this.gatewayOrFallback(
      async () => {
        const meta = await this.gateway.getAsset(assetId);
        return gatewayAssetToAsset(meta, this.gateway);
      },
      () => this.mockBackend.getAsset(assetId),
    );
  }

  async listAssetPage(filter: AssetFilter = {}, offset = 0): Promise<{ assets: Asset[]; next_offset: number | null }> {
    const page = await this.gateway.listAssetPage({ kind: filter.kind, scope: filter.scope, removed: filter.removed, origin_type: filter.origin_type }, offset);
    return { assets: page.assets.filter(meta => meta.file_available !== false).map(meta => gatewayAssetToAsset(meta, this.gateway)), next_offset: page.next_offset };
  }

  async getAssetDeletionInfo(id: string) { return this.gateway.getAssetDeletionInfo(id); }
  async changeAssetLibrary(id: string, action: 'remove' | 'restore' | 'permanent' | 'retire', context?: { canvasId?: string; nodeId?: string; jobId?: string }) { await this.gateway.changeAssetLibrary(id, action, context); }

  async extractVideoLastFrame(assetId: string): Promise<Asset> {
    return gatewayAssetToAsset(await this.gateway.extractVideoLastFrame(assetId), this.gateway);
  }

  async planVideoChainPrompts(input: import('../types/domain').VideoChainPlanInput): Promise<import('../types/domain').VideoChainPlan> {
    return this.gateway.planVideoChainPrompts(input);
  }

  async concatVideos(input: { asset_ids: string[]; canvas_id?: string; canvas_title?: string; prompt?: string }): Promise<Asset> {
    return gatewayAssetToAsset(await this.gateway.concatVideos(input), this.gateway);
  }

  async exportTimeline(input: import('../types/domain').ExportTimelineInput): Promise<Asset> {
    return gatewayAssetToAsset(await this.gateway.exportTimeline(input), this.gateway);
  }

  async cleanupTimelineProxies(assetIds: string[]): Promise<void> {
    const requests = [];
    for (let start = 0; start < assetIds.length; start += 200) {
      requests.push(this.gateway.fetchJson('/api/assets/timeline-proxy-cleanup', {
        method: 'POST', keepalive: true, headers: { 'content-type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ asset_ids: assetIds.slice(start, start + 200) }),
      }));
    }
    await Promise.allSettled(requests);
  }

  async uploadAsset(file: File, kind?: AssetKind): Promise<Asset> {
    if (kind === 'audio' || file.type.startsWith('audio/')) throw new Error('资产上传支持图片和视频');
    return this.gatewayOrFallback(
      async () => {
        // Stamp provenance at upload time so the asset lands in this surface's
        // bucket instead of becoming globally visible to every other mode.
        const session = await this.gateway.ensureSession();
        const meta = await this.gateway.uploadAsset(
          file,
          kind ?? (file.type.startsWith('video/') ? 'video' : 'image'),
          {
            scope: this.scope,
            workspaceId: session.workspace.workspace_id,
          },
        );
        return gatewayAssetToAsset(meta, this.gateway);
      },
      () => this.mockBackend.uploadAsset(file, kind),
    );
  }

  async setAssetFavorite(): Promise<Asset | null> {
    // No real favorites API in the current AgentGateway contract.
    return null;
  }

  // ---------------------------------------------------------------- jobs
  async listJobs(): Promise<Job[]> {
    return this.gatewayOrFallback(
      async () => {
        const workspaceId = await this.ensureWorkspaceId();
        const jobs = await this.gateway.listJobs(workspaceId);
        return jobs.map(gatewayJobToJob);
      },
      () => this.mockBackend.listJobs(),
    );
  }

  async getJob(jobId: string): Promise<Job | null> {
    return this.gatewayOrFallback(
      async () => {
        const job = await this.gateway.getJob(jobId);
        return gatewayJobToJob(job);
      },
      () => this.mockBackend.getJob(jobId),
    );
  }

  async submitJob(type: 'generate_image', input: GenerateImageInput): Promise<Job>;
  async submitJob(type: 'add_video_audio', input: AddVideoAudioInput): Promise<Job>;
  async submitJob(type: 'generate_speech', input: GenerateSpeechInput): Promise<Job>;
  async submitJob(type: 'mux_video_audio', input: MuxVideoAudioInput): Promise<Job>;
  async submitJob(type: 'generate_video', input: GenerateVideoInput): Promise<Job>;
  async submitJob(type: 'edit_image', input: EditImageInput): Promise<Job>;
  async submitJob(type: 'upscale', input: UpscaleInput): Promise<Job>;
  async submitJob(type: JobType, input: JobInput): Promise<Job> {
    const operation = async (): Promise<Job> => {
      const workspaceId = await this.ensureWorkspaceId();
      let tool: Parameters<AgentGatewayAdapter['submitManualJob']>[0]['tool'];
      let gatewayInput: Record<string, unknown>;
      if (type === 'generate_image') {
        const i = input as GenerateImageInput;
        tool = 'generate_image';
        gatewayInput = {
          prompt: i.prompt,
          quality: i.quality,
          aspect_ratio: i.aspect_ratio,
          count: i.count,
          model_id: i.model_id,
          reference_asset_ids: i.reference_asset_ids ?? [],
          user_prompt: i.user_prompt ?? i.prompt,
          style_snapshot: i.style_snapshot ?? null,
          loras: i.loras ?? [],
        };
      } else if (type === 'generate_video') {
        const i = input as GenerateVideoInput;
        tool = 'generate_video';
        gatewayInput = {
          user_prompt: i.user_prompt ?? i.prompt,
          style_snapshot: i.style_snapshot ?? null,
          prompt: i.prompt,
          quality: i.quality,
          aspect_ratio: i.aspect_ratio,
          source_asset_id: i.source_asset_id,
          audio_asset_id: i.audio_asset_id,
          model_id: i.model_id,
          resolution: i.resolution,
          duration_sec: i.duration_sec,
          frames: i.frames,
          ...videoControlFields(i),
          motion_amplitude: i.motion_amplitude,
          fast: i.fast,
        };
      } else if (type === 'add_video_audio') {
        const i = input as AddVideoAudioInput;
        tool = 'add_video_audio';
        gatewayInput = {
          source_asset_id: i.source_asset_id,
          prompt: i.prompt,
          negative_prompt: i.negative_prompt,
          duration_sec: i.duration_sec,
          model_id: i.model_id ?? AUDIO_VIDEO_MODEL_ID,
        };
      } else if (type === 'generate_speech') {
        const i = input as GenerateSpeechInput;
        tool = type;
        gatewayInput = { text: i.text, voice_instruct: i.voice_instruct, speaker_name: i.speaker_name,
          language: i.language, ref_audio_asset_id: i.ref_audio_asset_id, ref_text: i.ref_text };
      } else if (type === 'mux_video_audio') {
        const i = input as MuxVideoAudioInput;
        tool = type;
        gatewayInput = { video_asset_id: i.video_asset_id, audio_asset_id: i.audio_asset_id,
          ambience_video_asset_id: i.ambience_video_asset_id, ambience_volume_db: i.ambience_volume_db };
      } else if (type === 'edit_image') {
        const i = input as EditImageInput;
        if (i.edit_mode === 'local' && (!i.mask || i.mask.strokes.length === 0)) {
          throw new Error('MASK_STROKES_EMPTY: local edit requires a painted mask');
        }
        tool = 'edit_image';
        gatewayInput = {
          prompt: i.prompt,
          quality: i.quality,
          source_asset_id: i.source_asset_id,
          model_id: i.model_id,
          aspect_ratio: i.aspect_ratio,
          edit_mode: i.edit_mode,
          mask: i.edit_mode === 'local' ? i.mask : undefined,
          preset_snapshot: i.preset_snapshot ?? null,
          style_snapshot: i.style_snapshot ?? null, user_prompt: i.user_prompt, loras: i.loras ?? [],
        };
      } else if (type === 'upscale') {
        const i = input as UpscaleInput;
        let kind = i.kind;
        if (!kind) {
          const a = await this.getAsset(i.source_asset_id).catch(() => null);
          if (a?.kind === 'video') kind = 'video';
        }
        tool = kind === 'video' ? 'upscale_video' : 'upscale_image';
        gatewayInput = { source_asset_id: i.source_asset_id, scale: i.scale, kind, ...(kind === 'video' ? { upscaler: 'nomos2x' } : {}) };
      } else {
        throw new Error('UNSUPPORTED_JOB_INPUT');
      }
      Object.assign(gatewayInput, { source_surface: input.source_surface, canvas_id: input.canvas_id, canvas_title: input.canvas_title });
      const result = await this.gateway.submitManualJob({ tool, input: gatewayInput, workspaceId, conversationId: input.conversation_id });
      const firstJobId = result.job_id ?? result.jobs?.[0]?.job_id;
      if (!firstJobId) throw new Error('JOB_SUBMIT_FAILED: gateway returned no job_id');
      const job = await this.gateway.getJob(firstJobId);
      return gatewayJobToJob(job);
    };
    if (type === 'generate_speech' || type === 'mux_video_audio' ||
      (type === 'generate_video' && (input as GenerateVideoInput).model_id === S2V_VIDEO_MODEL_ID) ||
      input.conversation_id || !this.allowFallback) return operation();
    if (this.skipGateway) {
      if (type === 'add_video_audio') return this.mockBackend.submitJob('add_video_audio', input as AddVideoAudioInput);
      if (type === 'generate_image') return this.mockBackend.submitJob('generate_image', input as GenerateImageInput);
      if (type === 'generate_video') return this.mockBackend.submitJob('generate_video', input as GenerateVideoInput);
      if (type === 'edit_image') return this.mockBackend.submitJob('edit_image', input as EditImageInput);
      if (type === 'upscale') return this.mockBackend.submitJob('upscale', input as UpscaleInput);
      throw new Error('UNSUPPORTED_JOB_INPUT');
    }
    try {
      return await operation();
    } catch (error) {
      console.warn('[work-backend] manual job fell back to mock:', error);
      if (type === 'add_video_audio') return this.mockBackend.submitJob('add_video_audio', input as AddVideoAudioInput);
      if (type === 'generate_image') {
        return this.mockBackend.submitJob('generate_image', input as GenerateImageInput);
      }
      if (type === 'generate_video') {
        return this.mockBackend.submitJob('generate_video', input as GenerateVideoInput);
      }
      if (type === 'edit_image') {
        return this.mockBackend.submitJob('edit_image', input as EditImageInput);
      }
      if (type === 'upscale') {
        return this.mockBackend.submitJob('upscale', input as UpscaleInput);
      }
      throw error;
    }
  }

  async cancelJob(jobId: string): Promise<Job | null> {
    return this.gatewayOrFallback(
      async () => {
        await this.gateway.cancelJob(jobId);
        return this.getJob(jobId);
      },
      () => this.mockBackend.cancelJob(jobId),
    );
  }

  async retryJob(): Promise<Job | null> {
    // AgentGateway has no retry API in the mobile contract.
    return null;
  }

  async hideJobRecord(jobId: string): Promise<boolean> {
    const workspaceId = await this.ensureWorkspaceId();
    await this.gateway.hideJobRecord(jobId, workspaceId);
    return true;
  }

  async regenerateJob(jobId: string, conversationId?: string): Promise<Job | null> {
    // No mock fallback here: a fake "re-roll" would be indistinguishable from
    // the cached original, which is exactly what this action must not do.
    const workspaceId = await this.ensureWorkspaceId();
    const newJobId = await this.gateway.regenerateJob(jobId, workspaceId, conversationId);
    return this.getJob(newJobId);
  }

  async listCreationConversations() {
    return (await this.gateway.creationConversations(await this.ensureWorkspaceId())).conversations;
  }
  async createCreationConversation(title?: string) {
    return (await this.gateway.creationConversations(await this.ensureWorkspaceId(), 'POST', undefined, title)).conversation;
  }
  async renameCreationConversation(id: string, title: string) {
    await this.gateway.creationConversations(await this.ensureWorkspaceId(), 'PATCH', id, title);
  }
  async deleteCreationConversation(id: string) {
    await this.gateway.creationConversations(await this.ensureWorkspaceId(), 'DELETE', id);
  }

  async listPromptPresets(): Promise<PromptPreset[]> {
    const workspaceId = await this.ensureWorkspaceId();
    const presets = await this.gateway.listPromptPresets(workspaceId);
    return presets.map(gatewayPresetToPreset);
  }

  async listKreaLoras(): Promise<KreaLoraRegistryEntry[]> {
    return this.gatewayOrFallback(
      () => this.gateway.listKreaLoras(),
      () => this.mockBackend.listKreaLoras(),
    );
  }

  async createPromptPreset(input: PromptPresetInput): Promise<PromptPreset> {
    const workspaceId = await this.ensureWorkspaceId();
    return gatewayPresetToPreset(await this.gateway.createPromptPreset(workspaceId, input));
  }

  async updatePromptPreset(id: string, input: PromptPresetInput): Promise<PromptPreset> {
    const workspaceId = await this.ensureWorkspaceId();
    return gatewayPresetToPreset(await this.gateway.updatePromptPreset(workspaceId, id, input));
  }

  async deletePromptPreset(id: string): Promise<boolean> {
    const workspaceId = await this.ensureWorkspaceId();
    await this.gateway.deletePromptPreset(workspaceId, id);
    return true;
  }

  subscribe(
    event: BackendEventType,
    handler: (payload: BackendEventPayload) => void,
  ): () => void {
    const offGateway = this.gateway.subscribe((gatewayEvent) => {
      // useJobs/useAsset only need the event signal; the hook re-reads REST
      // after every relevant gateway event.
      if (
        gatewayEvent.type.startsWith('job.') ||
        gatewayEvent.type === 'asset.created' ||
        gatewayEvent.type === 'tool.completed'
      ) {
        const sourceScope = this.eventScope(gatewayEvent);
        handler({
          type: gatewayEvent.type,
          ...(sourceScope ? { source_scope: sourceScope } : {}),
        } as BackendEventPayload);
      }
    });
    const offMock = this.mockBackend.subscribe(event, handler);
    return () => {
      offGateway();
      offMock();
    };
  }
}
