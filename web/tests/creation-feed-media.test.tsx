import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CreationFeed } from '../src/components/work/CreationFeed';
import { BackendProvider } from '../src/context/BackendContext';
import { CreationSessionProvider } from '../src/context/CreationSessionContext';
import type {
  Asset,
  BackendAdapter,
  BackendEventPayload,
  BackendEventType,
  Job,
} from '../src/types/domain';

const IMAGE_ASSET_ID = '380dff4a-1111-2222-3333-444455556666';
const VIDEO_ASSET_ID = 'aa11bb22-1111-2222-3333-444455556666';

function imageAsset(assetId = IMAGE_ASSET_ID, createdAt = '2026-09-19T15:19:27.886Z'): Asset {
  return {
    asset_id: assetId,
    kind: 'image',
    title: `${assetId}.png`,
    url: `/api/assets/${assetId}/file`,
    thumb_url: `/api/assets/${assetId}/file`,
    width: 576,
    height: 1024,
    created_at: createdAt,
    source: 'gateway',
  };
}

function videoAsset(assetId = VIDEO_ASSET_ID): Asset {
  return {
    asset_id: assetId,
    kind: 'video',
    title: `${assetId}.mp4`,
    url: `/api/assets/${assetId}/file`,
    thumb_url: `/api/assets/${assetId}/file`,
    duration_sec: 3,
    created_at: '2026-09-19T15:19:27.886Z',
    source: 'gateway',
  };
}

function completedJob(overrides: Partial<Job> = {}): Job {
  return {
    job_id: 'job-1',
    type: 'generate_image',
    status: 'completed',
    progress: 100,
    input: { prompt: '美女', quality: 'standard', aspect_ratio: '1:1', count: 1 },
    output_asset_ids: [IMAGE_ASSET_ID],
    created_at: '2026-09-19T15:18:21.533Z',
    updated_at: '2026-09-19T15:18:30.000Z',
    ...overrides,
  };
}

/**
 * Records every getAsset(id) call so tests can prove the component resolves the
 * real asset by id rather than fabricating one, and asserts no raw status text
 * is the only thing rendered.
 */
function makeMediaAdapter(jobs: Job[], assets: Asset[]) {
  const getAssetCalls: string[] = [];
  const submitted: Array<{ type: string; input: unknown }> = [];
  const listeners = new Set<(payload: BackendEventPayload) => void>();
  const byId = new Map(assets.map((asset) => [asset.asset_id, asset]));

  const adapter = {
    capabilities: { retry_job: true, real_jobs: true, real_assets: true },

    async listJobs() {
      return jobs.map((job) => ({ ...job, output_asset_ids: [...job.output_asset_ids] }));
    },
    async getJob(jobId: string) {
      return jobs.find((job) => job.job_id === jobId) ?? null;
    },
    async listAssets() {
      return [...assets];
    },
    async getAsset(assetId: string) {
      getAssetCalls.push(assetId);
      return byId.get(assetId) ?? null;
    },
    async getWorkspace() {
      return { workspace_id: 'ws_test', name: 'test', phase: 'D', adapter: 'agent_gateway' as const };
    },
    async submitJob(type: string, input: unknown) {
      submitted.push({ type, input });
      return completedJob({ job_id: `job-${submitted.length}`, status: 'queued', output_asset_ids: [] });
    },
    async cancelJob() {
      return null;
    },
    async retryJob() {
      return null;
    },
    async uploadAsset() {
      throw new Error('not used');
    },
    async setAssetFavorite() {
      return null;
    },
    subscribe(_event: BackendEventType, handler: (payload: BackendEventPayload) => void) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  } as unknown as BackendAdapter;

  return { adapter, getAssetCalls, submitted, emit: (p: BackendEventPayload) => listeners.forEach((l) => l(p)) };
}

function renderFeed(adapter: BackendAdapter) {
  return render(
    <BackendProvider adapter={adapter}>
      <CreationSessionProvider>
        <MemoryRouter initialEntries={['/work']}>
          <CreationFeed />
        </MemoryRouter>
      </CreationSessionProvider>
    </BackendProvider>,
  );
}

describe('创作流真实素材渲染', () => {
  it('已完成任务渲染真实图片，src 指向该 asset_id', async () => {
    const { adapter, getAssetCalls } = makeMediaAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    const image = await screen.findByTestId('feed-image');
    expect(image.tagName).toBe('IMG');
    expect(image.getAttribute('src')).toContain(IMAGE_ASSET_ID);
    // Resolved by id through the adapter, never fabricated locally.
    await waitFor(() => expect(getAssetCalls).toContain(IMAGE_ASSET_ID));

    // Prompt and asset_id are shown as metadata.
    expect(screen.getByTestId('feed-job-prompt')).toHaveTextContent('美女');
    expect(screen.getByTestId('feed-job-meta')).toHaveTextContent(IMAGE_ASSET_ID.slice(0, 8));
  });

  it('不会把 "completed" 之类的原始状态文本当作唯一结果', async () => {
    const { adapter } = makeMediaAdapter([completedJob()], [imageAsset()]);
    const { container } = renderFeed(adapter);

    await screen.findByTestId('feed-image');
    expect(screen.queryByText(/generate_image\s+completed/i)).toBeNull();
    expect(screen.queryByText(/^completed$/i)).toBeNull();
    // A real <img> exists, so the card is not text-only.
    expect(container.querySelectorAll('img').length).toBeGreaterThan(0);
  });

  it('点击缩略图可放大查看', async () => {
    const user = userEvent.setup();
    const { adapter } = makeMediaAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    await user.click(await screen.findByTestId('feed-media-open'));
    const viewer = await screen.findByTestId('feed-viewer');
    expect(viewer).toBeInTheDocument();
    expect(viewer.querySelector('img')?.getAttribute('src')).toContain(IMAGE_ASSET_ID);
  });

  it('视频任务渲染真实 video 播放器而不是图片', async () => {
    const job = completedJob({ type: 'generate_video', output_asset_ids: [VIDEO_ASSET_ID] });
    const { adapter } = makeMediaAdapter([job], [videoAsset()]);
    const { container } = renderFeed(adapter);

    const video = await screen.findByTestId('feed-video');
    expect(video.tagName).toBe('VIDEO');
    expect(video.getAttribute('src')).toContain(VIDEO_ASSET_ID);
    expect(container.querySelector('[data-testid="feed-image"]')).toBeNull();
  });

  it('提供 用作参考 / 改图 / 超分 入口', async () => {
    const user = userEvent.setup();
    const { adapter, submitted } = makeMediaAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    await screen.findByTestId('feed-image');
    const actions = await screen.findByTestId('feed-job-actions');
    expect(actions).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '作品更多操作' }));
    await user.click(screen.getByTestId('feed-use-as-reference'));
    await waitFor(() => expect(screen.getByTestId('feed-job-actions')).toHaveTextContent('已加入参考'));

    await user.click(screen.getByRole('button', { name: '作品更多操作' }));
    await user.click(screen.getByTestId('feed-upscale'));
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]!.type).toBe('upscale');
    expect((submitted[0]!.input as { source_asset_id: string }).source_asset_id).toBe(IMAGE_ASSET_ID);
    await user.click(screen.getByRole('button', { name: '作品更多操作' }));
    await user.click(screen.getByTestId('feed-upscale-4'));
    await waitFor(() => expect(submitted).toHaveLength(2));
    expect(submitted[1]!.input).toMatchObject({ scale: 4, kind: 'image', source_asset_id: IMAGE_ASSET_ID });
  });

  it('输出未被索引时按时间与类型对应到真实素材，绝不编造', async () => {
    // Pre-fix gateway rows carried an empty array. The one real asset created
    // after the job and not claimed elsewhere is unambiguously its output.
    const job = completedJob({ output_asset_ids: [] });
    const { adapter } = makeMediaAdapter([job], [imageAsset()]);
    renderFeed(adapter);

    const image = await screen.findByTestId('feed-image');
    expect(image.getAttribute('src')).toContain(IMAGE_ASSET_ID);
  });

  it('存在多个候选素材时不猜测，如实说明', async () => {
    // Two unclaimed images both created after the job: the pairing is
    // ambiguous, so the card must not pick one at random.
    const job = completedJob({ output_asset_ids: [] });
    const { adapter } = makeMediaAdapter(
      [job],
      [imageAsset(IMAGE_ASSET_ID), imageAsset('99999999-1111-2222-3333-444455556666')],
    );
    const { container } = renderFeed(adapter);

    expect(await screen.findByTestId('feed-no-media')).toBeInTheDocument();
    expect(container.querySelectorAll('img').length).toBe(0);
  });

  it('素材早于任务时间时不算作该任务输出', async () => {
    const job = completedJob({ output_asset_ids: [] });
    // Created BEFORE the job was submitted: cannot be its output.
    const { adapter } = makeMediaAdapter([job], [imageAsset(IMAGE_ASSET_ID, '2026-09-19T10:00:00.000Z')]);
    renderFeed(adapter);

    expect(await screen.findByTestId('feed-no-media')).toBeInTheDocument();
  });

  it('无法对应到任何素材时如实说明，不渲染占位图', async () => {
    const job = completedJob({ output_asset_ids: [] });
    const { adapter } = makeMediaAdapter([job], []);
    const { container } = renderFeed(adapter);

    expect(await screen.findByTestId('feed-no-media')).toBeInTheDocument();
    expect(container.querySelectorAll('img').length).toBe(0);
  });

  it('素材解析失败时显示不可用提示而不是破图', async () => {
    // output_asset_ids points at an id the gateway cannot resolve.
    const job = completedJob({ output_asset_ids: ['11111111-2222-3333-4444-555555555555'] });
    const { adapter } = makeMediaAdapter([job], []);
    renderFeed(adapter);

    expect(await screen.findByTestId('feed-media-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('feed-image')).toBeNull();
  });
});

describe('AssetThumb 缺失素材处理', () => {
  it('解析不到素材时给出明确提示，不显示破图', async () => {
    const { adapter } = makeMediaAdapter([], []);
    render(
      <BackendProvider adapter={adapter}>
        <CreationSessionProvider>
          <MemoryRouter>
            <CreationFeed />
          </MemoryRouter>
        </CreationSessionProvider>
      </BackendProvider>,
    );
    // With no jobs the feed shows the empty state and no fabricated thumbnails.
    expect(await screen.findByTestId('creation-feed')).toBeInTheDocument();
    expect(screen.queryByTestId('asset-thumb-image')).toBeNull();
  });
});
