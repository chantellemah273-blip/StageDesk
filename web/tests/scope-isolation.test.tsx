import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AgentGatewayBackendAdapter } from '../src/adapters/AgentGatewayBackendAdapter';
import { AgentGatewayAdapter } from '../src/adapters/gateway/AgentGatewayAdapter';
import { MockBackendAdapter } from '../src/adapters';
import { CreationSessionProvider } from '../src/context/CreationSessionContext';
import { CreationFeed } from '../src/components/work/CreationFeed';
import { renderWithBackend } from './utils';

const GATEWAY = 'http://127.0.0.1:3308';

interface CapturedRequest {
  path: string;
  params: URLSearchParams;
  method: string;
}

let captured: CapturedRequest[] = [];

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function assetListPayload() {
  return {
    ok: true,
    assets: [
      {
        asset_id: 'asset_work_1',
        name: '工作区图片',
        type: 'image',
        file_available: true,
        source_scope: 'work',
      },
    ],
    limit: 60,
    next_offset: null,
  };
}

const baseFetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), GATEWAY);
  const path = url.pathname;
  const method = init?.method ?? 'GET';
  captured.push({ path, params: url.searchParams, method });

  if (path === '/api/session') {
    const scope = url.searchParams.get('scope') ?? '';
    return json({
      ok: true,
      scope,
      workspace: {
        workspace_id: `ws_${scope}`,
        name: `scope ${scope}`,
        active_provider: 'mock-qwen',
        scope,
      },
      conversation: { conversation_id: `conv_${scope}`, workspace_id: `ws_${scope}` },
    });
  }
  if (path === '/api/assets' && method === 'GET') return json(assetListPayload());
  if (path.startsWith('/api/assets/')) {
    return json({ ok: true, asset: assetListPayload().assets[0] });
  }
  if (path.startsWith('/api/jobs')) return json({ ok: true, jobs: [] });
  if (path === '/api/krea/loras') return json({ ok: true, loras: [] });
  if (path === '/api/prompt-presets') return json({ ok: true, presets: [] });
  if (path === '/api/creation-conversations') return json({ ok: true, conversations: [] });
  return json({ ok: false, error_code: 'NOT_FOUND', message: `unhandled ${path}` }, 404);
};

const fetchMock = vi.fn(baseFetchMock);

function assetRequests(): CapturedRequest[] {
  return captured.filter((item) => item.path === '/api/assets' && item.method === 'GET');
}

function lastAssetRequest(): CapturedRequest {
  const requests = assetRequests();
  expect(requests.length).toBeGreaterThan(0);
  return requests[requests.length - 1];
}

function sessionRequests(): CapturedRequest[] {
  return captured.filter((item) => item.path === '/api/session');
}

function makeRealBackend(scope: 'work' | 'system_test') {
  return new AgentGatewayBackendAdapter(
    new AgentGatewayAdapter(GATEWAY, scope),
    new MockBackendAdapter({ seedJobs: false }),
    { allowMockFallback: false, skipGateway: false, scope },
  );
}

describe('P0-2 scope 隔离', () => {
  beforeEach(() => {
    captured = [];
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(baseFetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('work 与 system_test 解析到不同的 workspace / scope，且默认资产请求不带 scope', async () => {
    const work = makeRealBackend('work');
    const testSurface = makeRealBackend('system_test');

    expect(work.getScope()).toBe('work');
    expect(testSurface.getScope()).toBe('system_test');

    const [workWorkspace, testWorkspace] = await Promise.all([work.getWorkspace(), testSurface.getWorkspace()]);

    expect(workWorkspace.workspace_id).toBe('ws_work');
    expect(testWorkspace.workspace_id).toBe('ws_system_test');
    expect(workWorkspace.workspace_id).not.toBe(testWorkspace.workspace_id);

    const scopes = sessionRequests().map((item) => item.params.get('scope'));
    expect(scopes).toContain('work');
    expect(scopes).toContain('system_test');
    expect(scopes.filter((scope) => scope === 'work')).toHaveLength(1);
    expect(scopes.filter((scope) => scope === 'system_test')).toHaveLength(1);

    captured = [];
    await work.listAssets({ kind: 'all' });
    expect(lastAssetRequest().params.has('scope')).toBe(false);
  });

  it('ensureSession 每个实例只解析一次（缓存生效）', async () => {
    const work = makeRealBackend('work');
    await work.getWorkspace();
    await work.getWorkspace();
    await work.listJobs();

    const scoped = sessionRequests().filter((item) => item.params.get('scope') === 'work');
    expect(scoped).toHaveLength(1);
  });

  it('资产库默认请求不带 scope，归档开关才发 scope=archive', async () => {
    const user = userEvent.setup();
    const backend = makeRealBackend('work');
    renderWithBackend(<App />, { route: '/work/assets', adapter: backend });

    await waitFor(() => expect(assetRequests().length).toBeGreaterThan(0));
    expect(lastAssetRequest().params.has('scope')).toBe(false);

    await user.click(await screen.findByTestId('gallery-archive-toggle'));

    await waitFor(() => {
      expect(lastAssetRequest().params.get('scope')).toBe('archive');
    });
    expect(screen.getByTestId('gallery-grid')).toBeInTheDocument();
  });

  it('CreationFeed 收到本 scope 的 asset.created 会重新拉取，外部 scope 被忽略', async () => {
    const listeners = new Set<(payload: { type: string; source_scope?: string }) => void>();
    let listCalls = 0;

    const fakeBackend = {
      capabilities: { real_assets: true, real_jobs: true },
      getScope: () => 'work',
      listAssets: async () => {
        listCalls += 1;
        return [];
      },
      listJobs: async () => [],
      subscribe: (_event: string, handler: (payload: { type: string; source_scope?: string }) => void) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      cancelJob: async () => null,
      retryJob: async () => null,
      getAsset: async () => null,
      setAssetFavorite: async () => null,
    };

    function emit(payload: { type: string; source_scope?: string }) {
      for (const listener of [...listeners]) listener(payload);
    }

    renderWithBackend(
      <CreationSessionProvider>
        <CreationFeed />
      </CreationSessionProvider>,
      { adapter: fakeBackend as never },
    );

    await waitFor(() => expect(listCalls).toBe(1));

    await act(async () => {
      emit({ type: 'asset.created', source_scope: 'system_test' });
    });
    expect(listCalls).toBe(1);

    await act(async () => {
      emit({ type: 'asset.created', source_scope: 'work' });
    });
    await waitFor(() => expect(listCalls).toBe(2));
  });

  it('AgentGatewayAdapter.eventScope 优先读取信封，再回退 data', () => {
    expect(AgentGatewayAdapter.eventScope({ source_scope: 'system_test', data: {} })).toBe('system_test');
    expect(AgentGatewayAdapter.eventScope({ source_scope: null, data: { source_scope: 'work' } })).toBe('work');
    expect(AgentGatewayAdapter.eventScope({ source_scope: null, data: {} })).toBeNull();
  });
});
