import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentGatewayBackendAdapter } from '../src/adapters/AgentGatewayBackendAdapter';
import { AgentGatewayAdapter } from '../src/adapters/gateway/AgentGatewayAdapter';
import { MockBackendAdapter } from '../src/adapters';
import { jobToReEditDraft } from '../src/utils/reEditDraft';

const gatewayAssets = [
  { asset_id: 'gw_real_img', name: '真实图片.png', type: 'image', file_available: true },
  { asset_id: 'gw_real_vid', name: '真实视频.mp4', type: 'video', file_available: true },
];

let lastSubmittedJob = {
  job_id: 'gw_new_job',
  tool: 'generate_image',
  status: 'completed',
  prompt: '真实生图',
  input_asset_ids: [],
  output_asset_ids: ['gw_out_img'],
  error: null,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

const storedJobs = [
  {
    job_id: 'gw_job_1',
    tool: 'generate_image',
    status: 'completed',
    prompt: '真实生图',
    input_asset_ids: [],
    output_asset_ids: ['gw_out_img'],
    error: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  },
];

const baseFetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), 'http://127.0.0.1:3308');
  const path = `${url.pathname}${url.search}`;
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (path === '/api/providers') {
    return json({
      ok: true,
      providers: [
        { id: 'qwen', label: 'Qwen Local', health: { state: 'ready', ready: true } },
        { id: 'mock-qwen', label: 'Mock Qwen', health: { state: 'mock', ready: true } },
      ],
    });
  }
  // Scope-aware session resolution (replaces the old /api/workspaces + existing[0]).
  if (path.startsWith('/api/session?')) {
    const scope = url.searchParams.get('scope');
    return json({
      ok: true,
      scope,
      workspace: { workspace_id: 'ws_real', name: '真实工作区', active_provider: 'mock-qwen', scope },
      conversation: { conversation_id: 'conv_real', workspace_id: 'ws_real' },
    });
  }
  if (path === '/api/workspaces?limit=20&offset=0') return json({ ok: true, workspaces: [] });
  if (path === '/api/workspaces') {
    return json({ ok: true, workspace: { workspace_id: 'ws_real', name: '真实工作区', active_provider: 'mock-qwen' } });
  }
  if (path === '/api/workspaces/ws_real/conversations?limit=50&offset=0') {
    return json({ ok: true, conversations: [] });
  }
  if (path === '/api/conversations') {
    return json({ ok: true, conversation: { conversation_id: 'conv_real', workspace_id: 'ws_real' } });
  }
  if (path.startsWith('/api/assets?')) {
    return json({ ok: true, assets: gatewayAssets, limit: 60, next_offset: null });
  }
  if (path === '/api/assets/gw_real_img') return json({ ok: true, asset: gatewayAssets[0] });
  if (path.startsWith('/api/jobs?')) return json({ ok: true, jobs: storedJobs });
  if (path === '/api/jobs') {
    const body = JSON.parse(String(init?.body)) as { tool: string; input: Record<string, unknown>; workspace_id: string };
    lastSubmittedJob = { ...lastSubmittedJob, tool: body.tool, prompt: String(body.input.prompt ?? '') };
    return json({ ok: true, job_id: 'gw_new_job', status: 'queued', tool: body.tool, workspace_id: body.workspace_id });
  }
  if (path === '/api/jobs/gw_new_job') {
    return json({ ok: true, job: lastSubmittedJob });
  }
  if (path === '/api/jobs/gw_root_job') {
    return json({ ok: true, job_id: 'gw_root_job', type: 'generate_image', status: 'queued' });
  }
  return json({ ok: false, error_code: 'NOT_FOUND', message: `unhandled ${path}` }, 404);
};

const fetchMock = vi.fn(baseFetchMock);

class MockWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  private listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();
  constructor(public url: string) {
    setTimeout(() => {
      this.readyState = 1;
      this.listeners.get('open')?.forEach((fn) => fn({}));
    }, 0);
  }
  addEventListener(type: string, handler: (event: { data?: unknown }) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(handler);
  }
  removeEventListener() {}
  send() {}
  close() {
    this.readyState = 3;
  }
}

describe('Phase B AgentGatewayBackendAdapter（真实接线路径）', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', MockWebSocket);
    // Restore the shared router: mockClear() only clears calls, so a
    // mockImplementation installed by one test would otherwise leak.
    fetchMock.mockReset();
    fetchMock.mockImplementation(baseFetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('listAssets 从真实 /api/assets 读取并生成 gateway 媒体 URL', async () => {
    const backend = new AgentGatewayBackendAdapter(
      new AgentGatewayAdapter('http://127.0.0.1:3308'),
      new MockBackendAdapter({ seedJobs: false }),
      { allowMockFallback: false, skipGateway: false },
    );
    const assets = await backend.listAssets({ kind: 'image' });
    expect(assets[0].asset_id).toBe('gw_real_img');
    expect(assets[0].url).toBe('http://127.0.0.1:3308/api/assets/gw_real_img/file');
    expect(assets[0].thumb_url).toBe('http://127.0.0.1:3308/api/assets/gw_real_img/thumbnail');
    expect(assets[0].source).toBe('gateway');
    const video = assets.find(asset => asset.kind === 'video')!;
    expect(video.thumb_url).toBe(video.url);
    expect(video.poster_url).toBe('http://127.0.0.1:3308/api/assets/gw_real_vid/poster');
  });

  it('uploadAsset 使用 POST /api/assets 上传真实文件', async () => {
    const backend = new AgentGatewayBackendAdapter(
      new AgentGatewayAdapter('http://127.0.0.1:3308'),
      new MockBackendAdapter({ seedJobs: false }),
      { allowMockFallback: false, skipGateway: false },
    );
    // The POST upload path is handled by the same gateway route as GET assets.
    // Implementation (not -Once): uploadAsset first resolves its session via
    // GET /api/session, so the POST is no longer the first fetch to happen.
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://127.0.0.1:3308');
      if (url.pathname === '/api/assets' && init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true, asset: gatewayAssets[0] }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      return baseFetchMock(input, init);
    });
    const asset = await backend.uploadAsset(new File(['x'], 'photo.png', { type: 'image/png' }), 'image');
    expect(asset.asset_id).toBe('gw_real_img');
    expect(fetchMock).toHaveBeenCalled();
  });

  it('submitJob 映射 Manual 参数到 POST /api/jobs', async () => {
    const backend = new AgentGatewayBackendAdapter(
      new AgentGatewayAdapter('http://127.0.0.1:3308'),
      new MockBackendAdapter({ seedJobs: false }),
      { allowMockFallback: false, skipGateway: false },
    );
    const job = await backend.submitJob('generate_image', {
      prompt: '真实生图',
      quality: 'fast',
      aspect_ratio: '9:16',
      count: 1,
      model_id: 'z_image_turbo',
    });
    expect(job.job_id).toBe('gw_new_job');
    const submitCall = fetchMock.mock.calls.find(([, init]) => {
      const body = init?.body ? String(init.body) : '';
      return body.includes('"tool":"generate_image"');
    });
    expect(submitCall).toBeTruthy();
    expect(String(submitCall?.[1]?.body)).toContain('"aspect_ratio":"9:16"');
  });

  it('参考 Asset ID、用户 Prompt 与画风快照真实进入 Gateway 请求', async () => {
    const backend = new AgentGatewayBackendAdapter(
      new AgentGatewayAdapter('http://127.0.0.1:3308'),
      new MockBackendAdapter({ seedJobs: false }),
      { allowMockFallback: false, skipGateway: false },
    );
    await backend.submitJob('generate_image', {
      prompt: '旧画风\n一只猫', user_prompt: '一只猫', quality: 'hd', aspect_ratio: '16:9', count: 4,
      model_id: 'qwen21_stock_t2i', reference_asset_ids: ['gw_real_img'],
      style_snapshot: { id: 'old', name: '旧画风', prompt: '旧画风', scope: 'image', apply_mode: 'append' },
    });
    const call = fetchMock.mock.calls.find(([, init]) => String(init?.body ?? '').includes('"tool":"generate_image"'));
    const body = JSON.parse(String(call?.[1]?.body));
    expect(body.input.reference_asset_ids).toEqual(['gw_real_img']);
    expect(body.input.user_prompt).toBe('一只猫');
    expect(body.input.style_snapshot.id).toBe('old');
  });

  it('API → Adapter → Re-edit 使用原 Job 快照，不被当前画风或默认参数覆盖', async () => {
    const backend = new AgentGatewayBackendAdapter(
      new AgentGatewayAdapter('http://127.0.0.1:3308'),
      new MockBackendAdapter({ seedJobs: false }),
      { allowMockFallback: false, skipGateway: false },
    );
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://127.0.0.1:3308').pathname;
      if (path === '/api/jobs/gw_old_job') return new Response(JSON.stringify({ ok: true, job: {
        job_id: 'gw_old_job', tool: 'generate_image', status: 'completed', prompt: '旧风格\n一只猫', output_asset_ids: [],
        request_snapshot: { version: 1, mode: 'image', prompt: '旧风格\n一只猫', user_prompt: '一只猫', model_id: 'qwen21_stock_t2i', aspect_ratio: '16:9', quality: 'hd', count: 4, seed: 123, source_asset_id: null, reference_asset_ids: ['gw_real_img'], style_snapshot: { id: 'old', name: '旧风格', prompt: '旧风格', scope: 'image', apply_mode: 'append' }, preset_snapshot: null },
      } }), { headers: { 'content-type': 'application/json' } });
      return baseFetchMock(input, init);
    });
    const job = await backend.getJob('gw_old_job');
    expect(job?.request_snapshot?.style_snapshot?.id).toBe('old');
    const draft = await jobToReEditDraft(job!, id => backend.getAsset(id));
    expect(draft).toMatchObject({ prompt: '一只猫', modelId: 'qwen21_stock_t2i', aspectRatio: '16:9', quality: 'hd', count: 4 });
    expect(draft.stylePack?.id).toBe('old');
    expect(draft.references?.[0]?.asset_id).toBe('gw_real_img');
  });

  it('局部 Mask 编辑现在携带 Provider-neutral mask payload 走 Gateway', async () => {
    const backend = new AgentGatewayBackendAdapter(
      new AgentGatewayAdapter('http://127.0.0.1:3308'),
      new MockBackendAdapter({ seedJobs: false }),
      { allowMockFallback: false, skipGateway: false },
    );
    const mask = {
      version: 1 as const,
      source_asset_id: 'gw_real_img',
      width: 1024,
      height: 1024,
      brush_size: 32,
      strokes: [{ id: 's1', brush_size: 32, points: [{ x: 10, y: 10 }, { x: 20, y: 20 }] }],
      updated_at: new Date().toISOString(),
    };
    const job = await backend.submitJob('edit_image', {
      prompt: '只改局部',
      quality: 'hd',
      source_asset_id: 'gw_real_img',
      edit_mode: 'local',
      mask,
    });
    expect(job.job_id).toBe('gw_new_job');
    const submitCall = fetchMock.mock.calls.find(([, init]) => {
      const body = init?.body ? String(init.body) : '';
      return body.includes('"tool":"edit_image"');
    });
    expect(String(submitCall?.[1]?.body)).toContain('"edit_mode":"local"');
    expect(String(submitCall?.[1]?.body)).toContain('"strokes"');
  });

  it('空 Mask 仍明确报错，不提交无效局部编辑', async () => {
    const backend = new AgentGatewayBackendAdapter(
      new AgentGatewayAdapter('http://127.0.0.1:3308'),
      new MockBackendAdapter({ seedJobs: false }),
      { allowMockFallback: false, skipGateway: false },
    );
    await expect(
      backend.submitJob('edit_image', {
        prompt: '只改局部',
        quality: 'hd',
        source_asset_id: 'gw_real_img',
        edit_mode: 'local',
        mask: {
          version: 1,
          source_asset_id: 'gw_real_img',
          width: 1024,
          height: 1024,
          brush_size: 32,
          strokes: [],
          updated_at: new Date().toISOString(),
        },
      }),
    ).rejects.toThrow(/MASK_STROKES_EMPTY/);
  });

  it('支持 Gateway 直接返回根级 Job 结构（无 .job 包装且以 type 为工具名）', async () => {
    const gateway = new AgentGatewayAdapter('http://127.0.0.1:3308');
    const backend = new AgentGatewayBackendAdapter(
      gateway,
      new MockBackendAdapter({ seedJobs: false }),
      { allowMockFallback: false, skipGateway: false },
    );
    const job = await backend.getJob('gw_root_job');
    expect(job).toBeDefined();
    expect(job?.job_id).toBe('gw_root_job');
    expect(job?.type).toBe('generate_image');
    expect(job?.status).toBe('queued');
  });
});
