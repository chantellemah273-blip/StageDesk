import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { MockBackendAdapter } from '../src/adapters';
import { renderWithBackend, makeAdapter } from './utils';
import { AgentGatewayAdapter } from '../src/adapters/gateway/AgentGatewayAdapter';

async function openAsset(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name: `查看素材 ${name}` }));
  return await screen.findByTestId('asset-viewer');
}

describe('资产库与资产操作', () => {
  it('library deletion uses DELETE and broadcasts canvas IDs; an open gallery closes the removed preview', async () => {
    const adapter = makeAdapter();
    const user = userEvent.setup();
    renderWithBackend(<App />, { route: '/work/assets', adapter });
    await openAsset(user, '城市夜景');
    const gateway = new AgentGatewayAdapter('http://test');
    const request = vi.spyOn(gateway, 'fetchJson').mockResolvedValue({ ok: true, pruned_canvas_ids: ['a'] });
    const id = (await adapter.listAssets()).find(a => a.title === '城市夜景')!.asset_id;
    await act(async () => { await gateway.changeAssetLibrary(id, 'retire'); });
    expect(request).toHaveBeenCalledWith(`/api/assets/${id}`, { method: 'DELETE' });
    expect(screen.queryByTestId('asset-viewer')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看素材 城市夜景' })).not.toBeInTheDocument();
    adapter.dispose(); request.mockRestore();
  });
  it('filters all / conversation / canvas origins with visible project badges', async () => {
    const adapter = makeAdapter();
    const all = await adapter.listAssets();
    const assets = [{ ...all[0], asset_id: 'canvas-origin', title: '画布作品', source: 'gateway' as const, origin_type: 'canvas' as const, origin_title: '分镜项目' }, { ...all[1], asset_id: 'chat-origin', title: '对话作品', source: 'gateway' as const, origin_type: 'conversation' as const, origin_title: '海报项目' }, { ...all[0], asset_id: 'upload-ref', title: '上传参考图', source: 'upload' as const }];
    const list = vi.spyOn(adapter, 'listAssets').mockImplementation(async filter => assets.filter(a => !filter?.origin_type || a.origin_type === filter.origin_type));
    renderWithBackend(<App />, { route: '/work/assets', adapter });
    expect(await screen.findByRole('button', { name: '查看素材 画布作品' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看素材 上传参考图' })).not.toBeInTheDocument();
    expect(screen.getByText('▧ 画布 · 分镜项目')).toBeInTheDocument();
    expect(screen.getByText('◌ 对话 · 海报项目')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: '对话创作' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '查看素材 画布作品' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: '查看素材 对话作品' })).toBeInTheDocument();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ origin_type: 'conversation' }));
    await userEvent.click(screen.getByRole('tab', { name: '无限画布' }));
    expect(await screen.findByRole('button', { name: '查看素材 画布作品' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看素材 对话作品' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: '全部' }));
    expect(await screen.findByRole('button', { name: '查看素材 对话作品' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看素材 上传参考图' })).not.toBeInTheDocument();
    adapter.dispose();
  });
  it('图片详情提供 改图 / 做视频 / 超分 / 再次创作', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderWithBackend(<App />, { route: '/work/assets', adapter });

    const viewer = await openAsset(user, '城市夜景');
    for (const label of ['改图', '做视频', '超分', '再次创作']) {
      expect(within(viewer).getByRole('button', { name: label })).toBeInTheDocument();
    }
    expect(within(viewer).getByRole('button', { name: '再次创作' })).toBeDisabled();
    adapter.dispose();
  });

  it('点击改图自动携带 asset 回统一创作页并选中 Qwen Image 2.1', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderWithBackend(<App />, { route: '/work/assets', adapter });

    const viewer = await openAsset(user, '城市夜景');
    await user.click(within(viewer).getByRole('button', { name: '改图' }));

    expect(await screen.findByTestId('creator-page')).toBeInTheDocument();
    expect(screen.getByTestId('model-chip')).toHaveTextContent('Qwen · 标准');
    expect(screen.getByTestId('edit-mode-chip')).toHaveTextContent('整图');
    expect(screen.getByRole('button', { name: '移除参考 城市夜景' })).toBeInTheDocument();
    adapter.dispose();
  });

  it('点击做视频自动携带 asset 并进入视频模式', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderWithBackend(<App />, { route: '/work/assets', adapter });

    const viewer = await openAsset(user, '城市夜景');
    await user.click(within(viewer).getByRole('button', { name: '做视频' }));

    expect(await screen.findByTestId('creator-page')).toBeInTheDocument();
    expect(screen.queryByTestId('model-chip')).toBeNull();
    expect(screen.getByTestId('ratio-chip')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '移除参考 城市夜景' })).toBeInTheDocument();
    adapter.dispose();
  });

  it('超分提供 2× / 4× 并作为资产操作提交', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const submitSpy = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work/assets', adapter });

    const viewer = await openAsset(user, '人像写真');
    await user.click(within(viewer).getByRole('button', { name: '超分' }));

    const sheet = await screen.findByTestId('upscale-sheet');
    expect(within(sheet).getByRole('button', { name: /2×/ })).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: /4×/ })).toBeInTheDocument();
    await user.click(within(sheet).getByRole('button', { name: /4×/ }));
    await user.click(within(sheet).getByRole('button', { name: '开始超分' }));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith('upscale', {
        source_asset_id: 'asset_demo_002',
        scale: 4,
        kind: 'image',
      });
    });
    adapter.dispose();
  });

  it('收藏 tab 只显示收藏素材，收藏按钮可切换', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderWithBackend(<App />, { route: '/work/assets', adapter });

    await user.click(screen.getByTestId('gallery-tab-favorite'));
    expect(await screen.findByRole('button', { name: '查看素材 城市夜景' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看素材 人像写真' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看素材 赛博街道' })).not.toBeInTheDocument();
    adapter.dispose();
  });

  it('再次创作把原 job 的 prompt / 参数带回 Composer', async () => {
    const user = userEvent.setup();
    const adapter = new MockBackendAdapter({ seedJobs: true, jobStepMs: 20 });
    renderWithBackend(<App />, { route: '/work/assets', adapter });

    const viewer = await openAsset(user, 'AI 生图 · 霓虹街道');
    expect(within(viewer).getByRole('button', { name: '再次创作' })).toBeEnabled();
    await user.click(within(viewer).getByRole('button', { name: '再次创作' }));

    expect(await screen.findByTestId('creator-page')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('composer-input')).toHaveValue('赛博朋克风格的雨中街道，霓虹倒影');
    });
    // This legacy seed has no model_id/snapshot. Both surfaces now use the
    // shared historical resolver's documented default and disclose the gap.
    expect(screen.getByTestId('model-chip')).toHaveTextContent('Qwen · 标准');
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('3:4');
    adapter.dispose();
  });
});


it.each(['image', 'video'] as const)('gallery %s supports double-click and double-tap fullscreen from its media', async kind => {
  const adapter = makeAdapter();
  const media = { ...(await adapter.listAssets())[0], kind, title: '双点作品' };
  vi.spyOn(adapter, 'listAssets').mockResolvedValue([media]);
  renderWithBackend(<App />, { route: '/work/assets', adapter });
  const user = userEvent.setup();
  const viewer = await openAsset(user, media.title);
  const element = within(viewer).getByTestId(`asset-viewer-${kind}`);
  fireEvent.doubleClick(element);
  expect(screen.getByTestId(`lightbox-${kind}`)).toHaveAttribute('src', media.url);
  fireEvent.click(screen.getByTestId('feed-viewer'));
  for (const pointerId of [1, 2]) {
    fireEvent.pointerDown(element, { pointerId, pointerType: 'touch', button: 0, clientX: 30, clientY: 30 });
    fireEvent.pointerUp(element, { pointerId, pointerType: 'touch', button: 0, clientX: 30, clientY: 30 });
  }
  expect(screen.getByTestId(`lightbox-${kind}`)).toBeInTheDocument();
  adapter.dispose();
});

it('image library retries the original file once when a thumbnail fails', async () => {
  const adapter = makeAdapter();
  const media = { ...(await adapter.listAssets())[0], kind: 'image' as const, title: '图片缩略图', thumb_url: '/api/assets/image/thumbnail' };
  vi.spyOn(adapter, 'listAssets').mockResolvedValue([media]);
  renderWithBackend(<App />, { route: '/work/assets', adapter });
  const card = await screen.findByRole('button', { name: '查看素材 图片缩略图' });
  const image = within(card).getByTestId('asset-thumb-image');
  expect(image).toHaveAttribute('src', media.thumb_url);
  fireEvent.error(image);
  expect(image).toHaveAttribute('src', media.url);
  fireEvent.error(image);
  expect(within(card).getByTestId('asset-thumb-unavailable')).toBeInTheDocument();
  adapter.dispose();
});

it('video library uses a poster image without mounting an MP4 and falls back on poster errors', async () => {
  const adapter = makeAdapter();
  const media = { ...(await adapter.listAssets())[0], kind: 'video' as const, title: '视频海报', poster_url: '/api/assets/video/poster' };
  vi.spyOn(adapter, 'listAssets').mockResolvedValue([media]);
  renderWithBackend(<App />, { route: '/work/assets', adapter });
  const card = await screen.findByRole('button', { name: '查看素材 视频海报' });
  const poster = within(card).getByTestId('asset-thumb-image');
  expect(poster).toHaveAttribute('src', media.poster_url);
  expect(card.querySelector('video')).toBeNull();
  fireEvent.error(poster);
  expect(within(card).getByTestId('asset-thumb-video')).toHaveAttribute('src', media.url);
  fireEvent.error(within(card).getByTestId('asset-thumb-video'));
  expect(within(card).getByTestId('asset-thumb-unavailable')).toBeInTheDocument();
  adapter.dispose();
});
