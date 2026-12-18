import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CreationFeed } from '../src/components/work/CreationFeed';
import { BackendProvider } from '../src/context/BackendContext';
import { CreationSessionProvider } from '../src/context/CreationSessionContext';
import { assetDownloadName, fallbackDownloadName } from '../src/utils/download';
import type {
  Asset,
  BackendAdapter,
  BackendEventPayload,
  BackendEventType,
  Job,
} from '../src/types/domain';

const ASSET_ID = '380dff4a-1111-2222-3333-444455556666';
/** The gateway keeps the produced file's own name; the adapter exposes it as title. */
const FILE_NAME = '46031eb2-aa28-43aa-ac3f-6df301bebb12_00001_.png';

const IPHONE_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const IPHONE_WECHAT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003128) NetType/WIFI Language/zh_CN';

/** Per-test navigator overrides (UA / maxTouchPoints / Web Share), always undone. */
const navigatorRestores: Array<() => void> = [];

function setNavigator(overrides: Record<string, unknown>) {
  const nav = window.navigator as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(overrides)) {
    const had = Object.prototype.hasOwnProperty.call(nav, key);
    const previous = nav[key];
    Object.defineProperty(nav, key, { value, configurable: true, writable: true });
    navigatorRestores.push(() => {
      if (had) Object.defineProperty(nav, key, { value: previous, configurable: true, writable: true });
      else delete nav[key];
    });
  }
}

/** iPhone Safari with a working Web Share API. */
function stubIosShare(share: (data: unknown) => Promise<void> = async () => {}) {
  Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true, writable: true });
  setNavigator({
    userAgent: IPHONE_SAFARI_UA,
    maxTouchPoints: 5,
    share,
    canShare: () => true,
  });
  return share as unknown as ReturnType<typeof vi.fn>;
}

function imageAsset(overrides: Partial<Asset> = {}): Asset {
  const assetId = overrides.asset_id ?? ASSET_ID;
  return {
    asset_id: assetId,
    kind: 'image',
    title: FILE_NAME,
    url: `/api/assets/${assetId}/file`,
    thumb_url: `/api/assets/${assetId}/file`,
    width: 576,
    height: 1024,
    created_at: '2026-09-19T15:19:27.886Z',
    source: 'gateway',
    ...overrides,
  };
}

function completedJob(overrides: Partial<Job> = {}): Job {
  return {
    job_id: 'job-hide-1',
    type: 'generate_image',
    status: 'completed',
    progress: 100,
    input: { prompt: '美女', quality: 'standard', aspect_ratio: '1:1', count: 1 },
    output_asset_ids: [ASSET_ID],
    created_at: '2026-09-19T15:18:21.533Z',
    updated_at: '2026-09-19T15:18:30.000Z',
    ...overrides,
  };
}

/**
 * Backend double that behaves like the real soft-delete: `hideJobRecord` marks
 * the record hidden and every later `listJobs` omits it, while the asset stays
 * readable — exactly what a page refresh must observe.
 *
 * `regenerateJob` behaves like the gateway's: a brand new job (new id, new
 * output asset) appended to the feed, with the original record and its asset
 * left untouched.
 */
function makeAdapter(jobs: Job[], assets: Asset[]) {
  const hidden = new Set<string>();
  const hiddenCalls: string[] = [];
  const retireCalls: Array<[string, string, unknown]> = [];
  const regenerateCalls: string[] = [];
  const byId = new Map(assets.map((asset) => [asset.asset_id, asset]));

  const adapter = {
    capabilities: { retry_job: true, real_jobs: true, real_assets: true },
    async listJobs() {
      return jobs.filter((job) => !hidden.has(job.job_id)).map((job) => ({ ...job }));
    },
    async getJob(jobId: string) {
      return jobs.find((job) => job.job_id === jobId) ?? null;
    },
    async listAssets() {
      return [...assets];
    },
    async getAsset(assetId: string) {
      return byId.get(assetId) ?? null;
    },
    async changeAssetLibrary(id: string, action: string, context?: unknown) {
      retireCalls.push([id, action, context]);
    },
    async getWorkspace() {
      return { workspace_id: 'ws_test', name: 'test', phase: 'D', adapter: 'agent_gateway' as const };
    },
    async hideJobRecord(jobId: string) {
      hiddenCalls.push(jobId);
      hidden.add(jobId);
      return true;
    },
    async regenerateJob(jobId: string) {
      regenerateCalls.push(jobId);
      const original = jobs.find((job) => job.job_id === jobId);
      if (!original) return null;
      const newAssetId = `regen-${regenerateCalls.length}-${original.output_asset_ids[0] ?? 'none'}`;
      const created: Job = {
        ...original,
        job_id: `job-regen-${regenerateCalls.length}`,
        status: 'completed',
        output_asset_ids: [newAssetId],
        created_at: new Date().toISOString(),
      };
      const newAsset = imageAsset({ asset_id: newAssetId, title: `regen-${regenerateCalls.length}.png` });
      jobs.unshift(created);
      assets.unshift(newAsset);
      byId.set(newAssetId, newAsset);
      return created;
    },
    async submitJob() {
      throw new Error('not used');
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
    subscribe(_event: BackendEventType, _handler: (payload: BackendEventPayload) => void) {
      return () => {};
    },
  } as unknown as BackendAdapter;

  return { adapter, hidden, hiddenCalls, retireCalls, regenerateCalls };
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (navigatorRestores.length) navigatorRestores.pop()!();
});

/** A 1×1 PNG served by the asset file route, as the browser would see it. */
function stubOriginalFile() {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    blob: async () => new Blob(['original-bytes'], { type: 'image/png' }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** Records any attachment download (the path iOS must not take by default). */
function spyAttachmentDownload() {
  const anchors: HTMLAnchorElement[] = [];
  const spy = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(function (this: HTMLAnchorElement) {
      anchors.push(this);
    });
  return { spy, anchors };
}

/**
 * A feed with exactly one completed record for `assetId`.
 *
 * The original-bytes cache is keyed by asset id and lives for the page session
 * (that is what makes the iOS share sheet instant), so each platform test uses
 * its own asset and stays independent of test order.
 */
function feedFor(assetId: string) {
  return makeAdapter([completedJob({ output_asset_ids: [assetId] })], [imageAsset({ asset_id: assetId })]);
}

describe('保存图片', () => {
  it('有原文件名时保留原文件名，并读取 asset 文件接口', async () => {
    const user = userEvent.setup();
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      blob: async () => new Blob(['x'], { type: 'image/png' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });

    renderFeed(adapter);
    // 保存 只在本条记录的资产解析出来之后才可用。
    await waitFor(() => expect(screen.getByTestId('feed-save')).toBeEnabled());
    await user.click(screen.getByTestId('feed-save'));

    // The existing asset file route, unchanged: no job, no asset copy.
    expect(fetchMock).toHaveBeenCalledWith(`/api/assets/${ASSET_ID}/file`, { credentials: 'same-origin' });
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0]!.download).toBe(FILE_NAME);
    await waitFor(() => expect(screen.getByTestId('feed-job-actions')).toHaveTextContent('已保存到本地'));
  });

  it('拿不到原文件名时使用 YYYYMMDD-HHmm_<asset_id前8位>.png', () => {
    const asset = imageAsset({ title: ASSET_ID });
    const at = new Date(2026, 8, 19, 15, 19);
    expect(fallbackDownloadName(asset, at)).toBe(`20260919-1519_${ASSET_ID.slice(0, 8)}.png`);
    expect(assetDownloadName(asset, at)).toBe(`20260919-1519_${ASSET_ID.slice(0, 8)}.png`);
    // A real file name wins over the timestamp pattern.
    expect(assetDownloadName(imageAsset(), at)).toBe(FILE_NAME);
  });

  it('保存失败时如实提示，不改变任务状态', async () => {
    const user = userEvent.setup();
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));

    renderFeed(adapter);
    await waitFor(() => expect(screen.getByTestId('feed-save')).toBeEnabled());
    await user.click(screen.getByTestId('feed-save'));

    await waitFor(() => expect(screen.getByTestId('feed-job-actions')).toHaveTextContent('保存失败'));
    expect(screen.getByTestId('feed-job-card')).toBeInTheDocument();
  });
});

describe('点击图片放大', () => {
  it('点击图片打开大图，保留原比例', async () => {
    const user = userEvent.setup();
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    await user.click(await screen.findByTestId('feed-media-open'));
    const viewer = await screen.findByTestId('feed-viewer');
    const image = screen.getByTestId('lightbox-image');
    expect(viewer).toContainElement(image);
    expect(image.getAttribute('src')).toContain(ASSET_ID);
  });

  it('ESC 可以关闭', async () => {
    const user = userEvent.setup();
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    await user.click(await screen.findByTestId('feed-media-open'));
    await screen.findByTestId('feed-viewer');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('feed-viewer')).toBeNull());
  });

  it('点击遮罩空白区域可以关闭，点击图片本身不关闭', async () => {
    const user = userEvent.setup();
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    await user.click(await screen.findByTestId('feed-media-open'));
    const viewer = await screen.findByTestId('feed-viewer');

    await user.click(screen.getByTestId('lightbox-image'));
    expect(screen.getByTestId('feed-viewer')).toBeInTheDocument();

    // The viewer element itself is the backdrop around the centred figure.
    await user.click(viewer);
    await waitFor(() => expect(screen.queryByTestId('feed-viewer')).toBeNull());
  });

  it('右上角可以保存和关闭', async () => {
    const user = userEvent.setup();
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      blob: async () => new Blob(['x'], { type: 'image/png' }),
    })));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderFeed(adapter);
    await user.click(await screen.findByTestId('feed-media-open'));
    await user.click(await screen.findByTestId('lightbox-save'));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('feed-viewer')).toBeNull());
  });
});

it('移动端停止排队后移除生成卡，失败任务保留错误与重试入口', async () => {
  const user = userEvent.setup();
  const queued = completedJob({ job_id: 'queued', status: 'queued', progress: 0, output_asset_ids: [], input: { prompt: '待取消的画面' } });
  const failed = completedJob({ job_id: 'failed', status: 'failed', progress: 0, output_asset_ids: [], error: '采样失败' });
  const cancelled = completedJob({ job_id: 'cancelled', status: 'cancelled', progress: 0, output_asset_ids: [], input: { prompt: '早已取消的画面' } });
  const { adapter } = makeAdapter([queued, failed, cancelled], []);
  const cancel = vi.spyOn(adapter, 'cancelJob').mockImplementation(async () => {
    queued.status = 'cancelled';
    return { ...queued };
  });

  renderFeed(adapter);
  const button = await screen.findByTestId('feed-job-cancel');
  expect(screen.getAllByTestId('feed-job-card')).toHaveLength(2);
  expect(screen.queryByText('早已取消的画面')).not.toBeInTheDocument();
  await user.click(button);

  await waitFor(() => expect(screen.getAllByTestId('feed-job-card')).toHaveLength(1));
  expect(cancel).toHaveBeenCalledWith(queued.job_id);
  expect(screen.queryByText('待取消的画面')).not.toBeInTheDocument();
  const failedCard = screen.getByTestId('feed-job-failed');
  expect(failedCard).toHaveTextContent('采样失败');
  expect(within(failedCard).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
});

describe('删除生成记录', () => {
  it('删除直接退休资产并隐藏记录，不弹确认框', async () => {
    const user = userEvent.setup();
    const asset = imageAsset();
    const { adapter, hiddenCalls, retireCalls } = makeAdapter([completedJob()], [asset]);
    const first = renderFeed(adapter);

    await user.click(await screen.findByRole('button', { name: '作品更多操作' }));
    await user.click(await screen.findByTestId('feed-delete'));
    expect(screen.queryByTestId('feed-delete-confirm')).toBeNull();

    await waitFor(() => expect(screen.queryByTestId('feed-job-card')).toBeNull());
    expect(retireCalls).toEqual([[ASSET_ID, 'retire', { jobId: completedJob().job_id }]]);
    expect(hiddenCalls).toEqual([completedJob().job_id]);

    // A fresh mount is what a page refresh looks like: still hidden.
    first.unmount();
    renderFeed(adapter);
    expect(await screen.findByTestId('creation-feed')).toBeInTheDocument();
    expect(screen.queryByTestId('feed-job-card')).toBeNull();
    expect(screen.queryByTestId('feed-image')).toBeNull();

    // The asset record itself stays readable for audit/recovery.
    expect(await adapter.getAsset(ASSET_ID)).toMatchObject({ asset_id: ASSET_ID, title: FILE_NAME });
  });

  it('隐藏失败时保持记录并说明原因', async () => {
    const user = userEvent.setup();
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    vi.spyOn(adapter, 'hideJobRecord').mockRejectedValue(new Error('gateway offline'));

    renderFeed(adapter);
    await user.click(await screen.findByRole('button', { name: '作品更多操作' }));
    await user.click(await screen.findByTestId('feed-delete'));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('gateway offline'),
    );
    expect(screen.getByTestId('feed-job-card')).toBeInTheDocument();
  });
});

describe('手机端保存：iPhone / 微信', () => {
  it('PC 上只有原来的「保存」，没有相册入口', async () => {
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    await screen.findByTestId('feed-image');
    expect(screen.getByTestId('feed-save')).toHaveTextContent('保存');
    expect(screen.queryByTestId('feed-save-album')).toBeNull();
    expect(screen.queryByTestId('feed-download')).toBeNull();
  });

  it('iPhone Safari：主按钮是「保存到相册」，用 Web Share 分享原始文件', async () => {
    const user = userEvent.setup();
    const assetId = 'aaaa1111-1111-2222-3333-444455556666';
    const share = vi.fn(async () => {});
    stubIosShare(share);
    const fetchMock = stubOriginalFile();
    const { anchors } = spyAttachmentDownload();

    const { adapter } = feedFor(assetId);
    renderFeed(adapter);

    const album = await screen.findByTestId('feed-save-album');
    expect(album).toHaveTextContent('保存到相册');
    // 下载文件 退居二级操作，仍然存在。
    await user.click(screen.getByRole('button', { name: '作品更多操作' }));
    expect(screen.getByTestId('feed-download')).toHaveTextContent('下载文件');
    await user.keyboard('{Escape}');

    await waitFor(() => expect(album).toBeEnabled());
    await user.click(album);

    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    const shared = (share.mock.calls[0]![0] as { files: File[] }).files;
    expect(shared).toHaveLength(1);
    // The ORIGINAL file: real name, real image type.
    expect(shared[0]!.name).toBe(FILE_NAME);
    expect(shared[0]!.type).toBe('image/png');
    expect(await shared[0]!.text()).toBe('original-bytes');
    expect(fetchMock).toHaveBeenCalledWith(`/api/assets/${assetId}/file`, { credentials: 'same-origin' });

    // Crucially: no attachment download, so nothing lands in 微信/文件 cache.
    expect(anchors).toHaveLength(0);
    await waitFor(() =>
      expect(screen.getByTestId('feed-job-actions')).toHaveTextContent('已打开分享面板'),
    );
  });

  it('iPhone Safari：分享被取消不算失败，也不弹长按提示', async () => {
    const user = userEvent.setup();
    const assetId = 'bbbb1111-1111-2222-3333-444455556666';
    const abort = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    stubIosShare(vi.fn(async () => Promise.reject(abort)));
    stubOriginalFile();
    const { anchors } = spyAttachmentDownload();

    const { adapter } = feedFor(assetId);
    renderFeed(adapter);

    const album = await screen.findByTestId('feed-save-album');
    await waitFor(() => expect(album).toBeEnabled());
    await user.click(album);

    await waitFor(() => expect(screen.queryByTestId('feed-viewer')).toBeNull());
    expect(screen.getByTestId('feed-job-actions')).not.toHaveTextContent('保存失败');
    expect(anchors).toHaveLength(0);
  });

  it('iPhone 无 Web Share：降级为高清原图 + 长按提示，绝不走附件下载', async () => {
    const user = userEvent.setup();
    const assetId = 'cccc1111-1111-2222-3333-444455556666';
    // iOS, but no share/canShare on the navigator.
    setNavigator({ userAgent: IPHONE_SAFARI_UA, maxTouchPoints: 5 });
    const fetchMock = stubOriginalFile();
    const { anchors } = spyAttachmentDownload();

    const { adapter } = feedFor(assetId);
    renderFeed(adapter);

    const album = await screen.findByTestId('feed-save-album');
    await waitFor(() => expect(album).toBeEnabled());
    await user.click(album);

    const viewer = await screen.findByTestId('feed-viewer');
    expect(screen.getByTestId('lightbox-hint')).toHaveTextContent('长按图片 → 保存图片');
    // The preview shows the original file, not a thumbnail or a screenshot.
    expect(screen.getByTestId('lightbox-image').getAttribute('src')).toContain(assetId);
    expect(viewer).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`/api/assets/${assetId}/file`, { credentials: 'same-origin' });
    expect(anchors).toHaveLength(0);
  });

  it('iPhone 微信：不调用 Web Share、不产生附件下载，打开原图并提示长按保存', async () => {
    const user = userEvent.setup();
    const assetId = 'dddd1111-1111-2222-3333-444455556666';
    const share = vi.fn(async () => {});
    setNavigator({
      userAgent: IPHONE_WECHAT_UA,
      maxTouchPoints: 5,
      share,
      canShare: () => true,
    });
    stubOriginalFile();
    const { anchors } = spyAttachmentDownload();

    const { adapter } = feedFor(assetId);
    renderFeed(adapter);

    const album = await screen.findByTestId('feed-save-album');
    await waitFor(() => expect(album).toBeEnabled());
    await user.click(album);

    await screen.findByTestId('feed-viewer');
    expect(screen.getByTestId('lightbox-hint')).toHaveTextContent('长按图片 → 保存图片');
    expect(screen.getByTestId('lightbox-image').getAttribute('src')).toContain(assetId);
    // 微信's share sheet cannot store to 相册, and an attachment would land in
    // its file cache — neither may happen.
    expect(share).not.toHaveBeenCalled();
    expect(anchors).toHaveLength(0);
  });

  it('iPhone：预览里的按钮也是「保存到相册」+「下载文件」，且点击图片打开的是原图', async () => {
    const user = userEvent.setup();
    const assetId = 'eeee1111-1111-2222-3333-444455556666';
    stubIosShare(vi.fn(async () => {}));
    stubOriginalFile();
    const { anchors } = spyAttachmentDownload();

    const { adapter } = feedFor(assetId);
    renderFeed(adapter);

    await user.click(await screen.findByTestId('feed-media-open'));
    expect(await screen.findByTestId('lightbox-save')).toHaveTextContent('保存到相册');
    expect(screen.getByTestId('lightbox-download')).toHaveTextContent('下载文件');
    // Merely previewing must never download anything.
    expect(anchors).toHaveLength(0);

    // The explicit secondary action is the only thing that downloads a file.
    await user.click(screen.getByTestId('lightbox-download'));
    await waitFor(() => expect(anchors).toHaveLength(1));
    expect(anchors[0]!.download).toBe(FILE_NAME);
  });
});

describe('重新生成', () => {
  it('按原记录提交新任务，新增一条记录且不覆盖原记录与原图', async () => {
    const user = userEvent.setup();
    const { adapter, regenerateCalls } = makeAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    await screen.findByTestId('feed-image');
    expect(screen.getAllByTestId('feed-job-card')).toHaveLength(1);

    await user.click(await screen.findByRole('button', { name: '作品更多操作' }));
    await user.click(screen.getByTestId('feed-regenerate'));

    // 用的是原记录自己的 job_id，且新记录出现、原记录仍在
    await waitFor(() => expect(regenerateCalls).toEqual([completedJob().job_id]));
    await waitFor(() => expect(screen.getAllByTestId('feed-job-card')).toHaveLength(2));
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId('feed-job-actions')
          .some((actions) => actions.textContent?.includes('已重新生成')),
      ).toBe(true),
    );

    // 原 asset 与它的记录都没被替换
    const jobs = await adapter.listJobs();
    const originals = jobs.filter((job) => job.job_id === completedJob().job_id);
    expect(originals).toHaveLength(1);
    expect(originals[0]!.output_asset_ids).toEqual([ASSET_ID]);
    expect(await adapter.getAsset(ASSET_ID)).toMatchObject({ asset_id: ASSET_ID, title: FILE_NAME });
    // 新记录拿到的是新的 asset_id
    const regenerated = jobs.find((job) => job.job_id !== completedJob().job_id);
    expect(regenerated?.output_asset_ids[0]).not.toBe(ASSET_ID);
  });

  it('可以连续重新生成，每次都产生新的记录', async () => {
    const user = userEvent.setup();
    const { adapter, regenerateCalls } = makeAdapter([completedJob()], [imageAsset()]);
    renderFeed(adapter);

    await screen.findByTestId('feed-image');
    await user.click(await screen.findByRole('button', { name: '作品更多操作' }));
    await user.click(screen.getByTestId('feed-regenerate'));
    await waitFor(() => expect(screen.getAllByTestId('feed-job-card')).toHaveLength(2));

    // 最新一条记录（列表最上面）同样可以再抽一次
    await user.click(screen.getAllByRole('button', { name: '作品更多操作' })[0]!);
    const buttons = await screen.findAllByTestId('feed-regenerate');
    await user.click(buttons[0]!);
    await waitFor(() => expect(regenerateCalls).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByTestId('feed-job-card')).toHaveLength(3));
  });

  it('视频记录没有「重新生成」（只支持文生图 / 改图）', async () => {
    const videoId = 'video1111-1111-2222-3333-444455556666';
    const { adapter } = makeAdapter(
      [completedJob({ type: 'generate_video', output_asset_ids: [videoId] })],
      [imageAsset({ asset_id: videoId, kind: 'video', title: 'clip.mp4' })],
    );
    renderFeed(adapter);

    await screen.findByTestId('feed-video');
    expect(screen.queryByTestId('feed-regenerate')).toBeNull();
  });

  it('重新生成失败时如实提示，原记录不变', async () => {
    const user = userEvent.setup();
    const { adapter } = makeAdapter([completedJob()], [imageAsset()]);
    vi.spyOn(adapter, 'regenerateJob').mockRejectedValue(new Error('COMFY_BUSY'));

    renderFeed(adapter);
    await screen.findByTestId('feed-image');
    await user.click(await screen.findByRole('button', { name: '作品更多操作' }));
    await user.click(screen.getByTestId('feed-regenerate'));

    await waitFor(() => expect(screen.getByTestId('feed-job-actions')).toHaveTextContent('COMFY_BUSY'));
    expect(screen.getAllByTestId('feed-job-card')).toHaveLength(1);
  });
});
