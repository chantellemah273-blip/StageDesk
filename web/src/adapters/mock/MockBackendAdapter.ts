import { fallbackVideoChainPlan } from '../../utils/videoChainPrompts';
import { getModelCapabilities, S2V_VIDEO_MODEL_ID } from '../../config/creationModels';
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
  JobEventType,
  JobInput,
  JobType,
  MuxVideoAudioInput,
  MaskDocument,
  PromptPreset,
  PromptPresetInput,
  UpscaleInput,
  Workspace,
} from '../../types/domain';
import { makeAssetId, makeId } from '../../utils/id';
import { MockEventBus } from './eventBus';
import {
  demoOutputAsset,
  mockAssets,
  mockWorkspace,
} from './mockData';

export interface MockBackendOptions {
  /** Preload demo jobs (including failed/cancelled samples). */
  seedJobs?: boolean;
  jobStepMs?: number;
  chatDelayMs?: number;
}

function cloneJob(job: Job): Job {
  return { ...job, input: { ...job.input }, output_asset_ids: [...job.output_asset_ids] };
}

function objectUrlFor(file: File): string {
  try {
    if (typeof URL !== 'undefined' && 'createObjectURL' in URL) {
      return URL.createObjectURL(file);
    }
  } catch {
    // fall through: mock adapter stays usable even without object URLs
  }
  return '';
}

/**
 * Phase A adapter. In-memory, deterministic, no network, no real AgentGateway.
 *
 * It simulates the exact event vocabulary Phase B will receive over
 * WebSocket: job.queued / running / progress / completed / failed,
 * asset.created, chat.started / chat.message / chat.completed.
 */
export class MockBackendAdapter implements BackendAdapter {
  private bus = new MockEventBus();
  private assets: Asset[] = [];
  private jobs: Job[] = [];
  private promptPresets: PromptPreset[] = [];
  private jobTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  private uploadCounter = 0;

  constructor(private readonly options: MockBackendOptions = {}) {
    this.assets = [...mockAssets];
    if (options.seedJobs !== false) this.seedDemoJobs();
  }

  // ---------------------------------------------------------- workspace
  private mockCreationPreferences = new Map<string, Record<string, unknown>>();

  async getWorkspace(): Promise<Workspace> {
    return { ...mockWorkspace };
  }

  async getCreationPreferences(workspaceId?: string): Promise<Record<string, unknown> | null> {
    const key = workspaceId || 'mock_ws';
    return this.mockCreationPreferences.get(key) || null;
  }

  async saveCreationPreferences(preferences: Record<string, unknown>, workspaceId?: string): Promise<Record<string, unknown> | null> {
    const key = workspaceId || 'mock_ws';
    this.mockCreationPreferences.set(key, preferences);
    return preferences;
  }

  // ------------------------------------------------------------ assets
  async listAssets(filter: AssetFilter = {}): Promise<Asset[]> {
    let result = [...this.assets];
    if (filter.origin_type) result = result.filter(a => (a.origin_type || 'upload') === filter.origin_type);
    if (filter.kind && filter.kind !== 'all') {
      result = result.filter((asset) => asset.kind === filter.kind);
    }
    if (filter.favorite) result = result.filter((asset) => asset.favorite === true);
    if (filter.recent) result = result.slice(0, 12);
    result.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    return result;
  }

  async getAsset(assetId: string): Promise<Asset | null> {
    return this.assets.find((asset) => asset.asset_id === assetId) ?? null;
  }

  async setAssetFavorite(assetId: string, favorite: boolean): Promise<Asset | null> {
    const asset = this.assets.find((item) => item.asset_id === assetId);
    if (!asset) return null;
    asset.favorite = favorite;
    return { ...asset };
  }

  async extractVideoLastFrame(assetId: string): Promise<Asset> {
    const video = await this.getAsset(assetId);
    if (!video || video.kind !== 'video') throw new Error('Mock: video asset required');
    const image = this.assets.find(a => a.kind === 'image');
    if (!image) throw new Error('Mock: no frame fixture available');
    const frame: Asset = { ...image, asset_id: `mock_frame_${Date.now()}_${++this.uploadCounter}`, title: 'Mock 尾帧', source: 'upload' };
    this.assets.unshift(frame);
    return frame;
  }

  async planVideoChainPrompts(input: import('../../types/domain').VideoChainPlanInput): Promise<import('../../types/domain').VideoChainPlan> {
    return fallbackVideoChainPlan(input);
  }

  async concatVideos(input: { asset_ids: string[]; canvas_id?: string; canvas_title?: string; prompt?: string }): Promise<Asset> {
    if (input.asset_ids.length < 2) throw new Error('Mock: two videos required');
    const videos = await Promise.all(input.asset_ids.map(id => this.getAsset(id)));
    if (videos.some(v => !v || v.kind !== 'video')) throw new Error('Mock: video asset required');
    const result: Asset = { ...videos[0]!, asset_id: `mock_chain_${Date.now()}_${++this.uploadCounter}`, title: 'Mock 完整成片', source: 'mock', origin_type: 'canvas', origin_id: input.canvas_id, origin_title: input.canvas_title };
    this.assets.unshift(result);
    return result;
  }

  async cleanupTimelineProxies(_assetIds: string[]): Promise<void> {}

  async exportTimeline(input: import('../../types/domain').ExportTimelineInput): Promise<Asset> {
    if (!input.clips.length || input.clips.length > 64 || input.clips.some(clip =>
      !Number.isFinite(clip.trim_start) || !Number.isFinite(clip.trim_end) || clip.trim_start < 0 || clip.trim_end <= clip.trim_start)) {
      throw new Error('剪辑片段无效');
    }
    const videos = await Promise.all(input.clips.map(clip => this.getAsset(clip.asset_id)));
    if (videos.some(video => !video || video.kind !== 'video' || video.missing)) throw new Error('视频素材不可用');
    const result: Asset = {
      ...videos[0]!, asset_id: `mock_timeline_${Date.now()}_${++this.uploadCounter}`,
      title: 'Mock 剪辑导出.mp4', source: 'mock', origin_type: 'canvas', origin_id: input.canvas_id, origin_title: input.canvas_title,
      duration_sec: input.clips.reduce((duration, clip) => duration + clip.trim_end - clip.trim_start, 0),
      has_audio: videos.some(video => video?.has_audio === true), created_at: new Date().toISOString(),
    };
    this.assets.unshift(result);
    return result;
  }

  async uploadAsset(file: File, kind?: AssetKind): Promise<Asset> {
    const resolvedKind: AssetKind = kind ?? (file.type.startsWith('video/') ? 'video' : 'image');
    this.uploadCounter += 1;
    const asset: Asset = {
      asset_id: `asset_upload_${Date.now().toString(36)}_${this.uploadCounter}`,
      kind: resolvedKind,
      title: file.name.replace(/\.[^.]+$/, '') || `上传${resolvedKind === 'video' ? '视频' : '图片'}`,
      url: objectUrlFor(file),
      thumb_url: objectUrlFor(file),
      created_at: new Date().toISOString(),
      source: 'upload',
    };
    this.assets.unshift(asset);
    this.bus.emit({ type: 'asset.created', asset });
    return { ...asset };
  }

  // -------------------------------------------------------------- jobs
  async listJobs(): Promise<Job[]> {
    return [...this.jobs].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }

  async getJob(jobId: string): Promise<Job | null> {
    const job = this.jobs.find((item) => item.job_id === jobId);
    return job ? cloneJob(job) : null;
  }

  private currentRunningJobId: string | null = null;
  private isScheduling: boolean = false;

  private scheduleNextJob(): void {
    if (this.isScheduling) return;
    this.isScheduling = true;
    try {
      if (this.currentRunningJobId) {
        const active = this.jobs.find((j) => j.job_id === this.currentRunningJobId);
        if (active && active.status === 'running') {
          return;
        }
        this.currentRunningJobId = null;
      }
      // FIFO: Earliest queued job runs first
      const queuedJobs = this.jobs
        .filter((j) => j.status === 'queued')
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      const nextJob = queuedJobs[0];
      if (!nextJob) return;

      this.currentRunningJobId = nextJob.job_id;
      this.startJobSimulation(nextJob.job_id);
    } finally {
      this.isScheduling = false;
    }
  }

  async submitJob(type: 'generate_image', input: GenerateImageInput): Promise<Job>;
  async submitJob(type: 'add_video_audio', input: AddVideoAudioInput): Promise<Job>;
  async submitJob(type: 'generate_speech', input: GenerateSpeechInput): Promise<Job>;
  async submitJob(type: 'mux_video_audio', input: MuxVideoAudioInput): Promise<Job>;
  async submitJob(type: 'generate_video', input: GenerateVideoInput): Promise<Job>;
  async submitJob(type: 'edit_image', input: EditImageInput): Promise<Job>;
  async submitJob(type: 'upscale', input: UpscaleInput): Promise<Job>;
  async submitJob(type: JobType, input: JobInput): Promise<Job> {
    if (type === 'generate_speech' || type === 'mux_video_audio') throw new Error('台词和音画合流需要连接本地网关');
    if (type === 'generate_video' && (input as GenerateVideoInput).model_id === S2V_VIDEO_MODEL_ID) throw new Error('对口型需要连接本地网关');
    const now = new Date().toISOString();
    const video = type === 'generate_video' ? input as GenerateVideoInput : null;
    const fast = video?.fast || video?.quality === 'fast';
    const cinema = video?.model_id && getModelCapabilities(video.model_id).videoCinemaQuality;
    const job: Job = {
      job_id: makeId('job'),
      type,
      status: 'queued',
      priority: 0,
      progress: 0,
      input,
      ...(video && { request_snapshot: {
        ...video,
        version: 1,
        mode: 'video',
        user_prompt: video.user_prompt ?? video.prompt,
        model_id: video.model_id ?? null,
        quality: fast ? 'fast' : video.quality,
        count: 1,
        seed: 0,
        source_asset_id: video.source_asset_id || null,
        reference_asset_ids: [],
        style_snapshot: video.style_snapshot ?? null,
        preset_snapshot: null,
        ...(cinema && { fast, steps: fast ? 6 : video.quality === 'hd' ? 16 : 12 }),
        ...(cinema && !fast && video.quality === 'hd' && { high_steps: 6 }),
      } }),
      output_asset_ids: [],
      created_at: now,
      updated_at: now,
    };
    this.jobs.unshift(job);
    this.emitJob('job.queued', job);
    this.scheduleNextJob();
    return cloneJob(job);
  }

  async cancelJob(jobId: string): Promise<Job | null> {
    const job = this.jobs.find((item) => item.job_id === jobId);
    if (!job || (job.status !== 'queued' && job.status !== 'running')) return null;
    this.clearJobTimers(jobId);
    const wasRunning = job.status === 'running';
    job.status = 'cancelled';
    job.updated_at = new Date().toISOString();
    this.emitJob('job.cancelled', job);
    if (wasRunning && this.currentRunningJobId === jobId) {
      this.currentRunningJobId = null;
      this.scheduleNextJob();
    }
    return cloneJob(job);
  }

  async retryJob(jobId: string): Promise<Job | null> {
    const original = this.jobs.find((item) => item.job_id === jobId);
    if (!original) return null;
    const retry: Job = {
      job_id: makeId('job'),
      type: original.type,
      status: 'queued',
      progress: 0,
      input: { ...original.input },
      output_asset_ids: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.jobs.unshift(retry);
    this.emitJob('job.queued', retry);
    this.scheduleNextJob();
    return cloneJob(retry);
  }

  async hideJobRecord(jobId: string): Promise<boolean> {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((job) => job.job_id !== jobId);
    return this.jobs.length !== before;
  }

  /**
   * 重新生成: a new job built from the original record's own input, never the
   * original job or its assets. The mock has no sampler seed, so the new job id
   * plus a freshly simulated run is what stands in for the real re-roll.
   */
  async regenerateJob(jobId: string): Promise<Job | null> {
    const original = this.jobs.find((job) => job.job_id === jobId);
    if (!original) return null;
    if (original.type === 'generate_image') {
      return this.submitJob('generate_image', { ...(original.input as GenerateImageInput) });
    }
    if (original.type === 'edit_image') {
      return this.submitJob('edit_image', { ...(original.input as EditImageInput) });
    }
    if (original.type === 'generate_video') {
      return this.submitJob('generate_video', { ...(original.input as GenerateVideoInput) });
    }
    return null;
  }

  async listPromptPresets(): Promise<PromptPreset[]> {
    return this.promptPresets.map((preset) => ({ ...preset }));
  }

  async listKreaLoras(): Promise<import('../../types/domain').KreaLoraRegistryEntry[]> {
    return [];
  }

  async createPromptPreset(input: PromptPresetInput): Promise<PromptPreset> {
    const stamp = new Date().toISOString();
    const preset: PromptPreset = { id: makeId('preset'), ...input, created_at: stamp, updated_at: stamp };
    // Same rule as the gateway: one active directive per image/video group.
    if (preset.active) this.promptPresets = this.promptPresets.map((item) => ((item.scope === 'video') === (preset.scope === 'video') ? { ...item, active: false } : item));
    this.promptPresets.unshift(preset);
    return { ...preset };
  }

  async updatePromptPreset(id: string, input: PromptPresetInput): Promise<PromptPreset> {
    const preset = this.promptPresets.find((item) => item.id === id);
    if (!preset) throw new Error('PROMPT_PRESET_NOT_FOUND');
    Object.assign(preset, input, { updated_at: new Date().toISOString() });
    if (preset.active) {
      this.promptPresets = this.promptPresets.map((item) =>
        item.id === id || (item.scope === 'video') !== (preset.scope === 'video') ? item : { ...item, active: false },
      );
    }
    return { ...preset };
  }

  async deletePromptPreset(id: string): Promise<boolean> {
    const before = this.promptPresets.length;
    this.promptPresets = this.promptPresets.filter((preset) => preset.id !== id);
    return this.promptPresets.length !== before;
  }

  // ----------------------------------------------------------- stories
  // ------------------------------------------------------------ events
  subscribe(
    event: BackendEventType,
    handler: (payload: BackendEventPayload) => void,
  ): () => void {
    return this.bus.subscribe(event, handler);
  }

  /** Test helper: cancels all pending mock timers. */
  dispose(): void {
    for (const timers of this.jobTimers.values()) timers.forEach(clearTimeout);
    this.jobTimers.clear();
    this.bus.clear();
  }

  // ---------------------------------------------------------- internals
  private emitJob(type: JobEventType, job: Job, progress?: number): void {
    this.bus.emit({ type, job: cloneJob(job), progress });
  }

  private clearJobTimers(jobId: string): void {
    const timers = this.jobTimers.get(jobId);
    if (timers) {
      timers.forEach(clearTimeout);
      this.jobTimers.delete(jobId);
    }
  }

  private startJobSimulation(jobId: string): void {
    const stepMs = this.options.jobStepMs ?? 260;
    const timers: ReturnType<typeof setTimeout>[] = [];
    this.jobTimers.set(jobId, timers);

    const schedule = (fn: () => void, delay: number): void => {
      timers.push(setTimeout(fn, delay));
    };

    schedule(() => {
      const job = this.jobs.find((item) => item.job_id === jobId);
      if (!job || job.status !== 'queued') return;
      job.status = 'running';
      job.progress = 4;
      job.updated_at = new Date().toISOString();
      this.emitJob('job.running', job, job.progress);
    }, stepMs);

    const totalSteps = 5;
    for (let step = 1; step <= totalSteps; step += 1) {
      schedule(() => {
        const job = this.jobs.find((item) => item.job_id === jobId);
        if (!job || job.status !== 'running') return;
        job.progress = Math.min(96, Math.round((step / totalSteps) * 96));
        job.updated_at = new Date().toISOString();
        this.emitJob('job.progress', job, job.progress);
      }, stepMs * (step + 1));
    }

    schedule(() => {
      const job = this.jobs.find((item) => item.job_id === jobId);
      if (!job || job.status !== 'running') return;
      const outputs = this.buildOutputAssets(job.type, job.input, job.job_id);
      for (const output of outputs) {
        this.assets.unshift(output);
        this.bus.emit({ type: 'asset.created', asset: output });
      }
      job.status = 'completed';
      job.progress = 100;
      job.output_asset_ids = outputs.map((asset) => asset.asset_id);
      job.updated_at = new Date().toISOString();
      this.emitJob('job.completed', job, 100);
      this.clearJobTimers(jobId);
      if (this.currentRunningJobId === jobId) {
        this.currentRunningJobId = null;
      }
      this.scheduleNextJob();
    }, stepMs * (totalSteps + 3));
  }

  private buildOutputAssets(type: JobType, input: JobInput, jobId: string): Asset[] {
    const nowIso = new Date().toISOString();
    if (type === 'generate_image' && 'count' in input) {
      return Array.from({ length: input.count }, (_, index) => ({
        ...demoOutputAsset(`${makeAssetId()}_${jobId}_${index + 1}`, `AI 生图 ${index + 1}`),
        created_at: nowIso,
      }));
    }
    if (type === 'edit_image' && 'mask' in input) {
      return [{ ...demoOutputAsset(makeAssetId(), 'AI 改图结果'), created_at: nowIso }];
    }
    if (type === 'generate_video' && 'aspect_ratio' in input) {
      return [{ ...demoOutputAsset(makeAssetId(), 'AI 视频结果', 'video'), created_at: nowIso }];
    }
    if (type === 'add_video_audio') {
      return [{ ...demoOutputAsset(makeAssetId(), '视频配音结果', 'video'), created_at: nowIso }];
    }
    if (type === 'upscale' && 'scale' in input) {
      return [{ ...demoOutputAsset(makeAssetId(), `AI 超分 ${input.scale}×`, input.kind === 'video' ? 'video' : 'image'), created_at: nowIso }];
    }
    return [demoOutputAsset(makeAssetId(), 'AI 结果')];
  }

  private seedDemoJobs(): void {
    const out1 = demoOutputAsset('asset_out_seed_001', 'AI 生图 · 霓虹街道');
    const out2 = demoOutputAsset('asset_out_seed_002', 'AI 视频 · 街头', 'video');
    this.assets.unshift(out2, out1);
    this.jobs = [
      {
        job_id: 'job_seed_queued',
        type: 'generate_image',
        status: 'queued',
        progress: 0,
        input: { prompt: '一只戴宇航头盔的橘猫', quality: 'standard', aspect_ratio: '1:1', count: 4 },
        output_asset_ids: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      {
        job_id: 'job_seed_running',
        type: 'upscale',
        status: 'running',
        progress: 38,
        input: { source_asset_id: 'asset_demo_002', scale: 2 },
        output_asset_ids: [],
        created_at: new Date(Date.now() - 8_000).toISOString(),
        updated_at: new Date().toISOString(),
      },
      {
        job_id: 'job_seed_completed',
        type: 'generate_image',
        status: 'completed',
        progress: 100,
        input: {
          prompt: '赛博朋克风格的雨中街道，霓虹倒影',
          quality: 'hd',
          aspect_ratio: '3:4',
          count: 1,
        },
        output_asset_ids: ['asset_out_seed_001'],
        created_at: new Date(Date.now() - 3 * 60_000).toISOString(),
        updated_at: new Date(Date.now() - 2.5 * 60_000).toISOString(),
      },
      {
        job_id: 'job_seed_failed',
        type: 'generate_video',
        status: 'failed',
        progress: 62,
        input: {
          prompt: '镜头缓慢推进，风吹动窗帘',
          quality: 'standard',
          aspect_ratio: '16:9',
          source_asset_id: 'asset_demo_003',
        },
        output_asset_ids: [],
        error: 'Mock 演示错误：预设工作流执行超时',
        created_at: new Date(Date.now() - 12 * 60_000).toISOString(),
        updated_at: new Date(Date.now() - 11 * 60_000).toISOString(),
      },
      {
        job_id: 'job_seed_cancelled',
        type: 'edit_image',
        status: 'cancelled',
        progress: 0,
        input: {
          prompt: '把背景换成海边日落',
          quality: 'hd',
          source_asset_id: 'asset_demo_004',
          mask: emptyMask('asset_demo_004'),
          edit_mode: 'local',
        },
        output_asset_ids: [],
        created_at: new Date(Date.now() - 26 * 60_000).toISOString(),
        updated_at: new Date(Date.now() - 25 * 60_000).toISOString(),
      },
    ];
    this.currentRunningJobId = 'job_seed_running';
    this.continueRunningSeed();
  }

  private continueRunningSeed(): void {
    const running = this.jobs.find((job) => job.job_id === 'job_seed_running');
    if (!running) return;
    const timers = this.jobTimers.get(running.job_id) ?? [];
    this.jobTimers.set(running.job_id, timers);
    timers.push(
      setTimeout(() => {
        const job = this.jobs.find((item) => item.job_id === 'job_seed_running');
        if (!job || job.status !== 'running') return;
        job.progress = 52;
        job.updated_at = new Date().toISOString();
        this.emitJob('job.progress', job, job.progress);
      }, 1_800),
    );
    timers.push(
      setTimeout(() => {
        const job = this.jobs.find((item) => item.job_id === 'job_seed_running');
        if (!job || job.status !== 'running') return;
        const output = demoOutputAsset('asset_out_seed_003', 'AI 超分 2×');
        this.assets.unshift(output);
        this.bus.emit({ type: 'asset.created', asset: output });
        job.status = 'completed';
        job.progress = 100;
        job.output_asset_ids = [output.asset_id];
        job.updated_at = new Date().toISOString();
        this.emitJob('job.completed', job, 100);
        this.clearJobTimers(job.job_id);
        if (this.currentRunningJobId === job.job_id) {
          this.currentRunningJobId = null;
        }
        this.scheduleNextJob();
      }, 3_600),
    );
  }
}

function emptyMask(sourceAssetId: string): MaskDocument {
  return {
    version: 1,
    source_asset_id: sourceAssetId,
    width: 640,
    height: 400,
    brush_size: 32,
    strokes: [],
    updated_at: new Date().toISOString(),
  };
}
