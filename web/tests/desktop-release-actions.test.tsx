import { Lightbox } from '../src/components/common/Lightbox';
import App from '../src/App';
import { setSavedViewMode } from '../src/utils/viewMode';
import { it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DesktopTurnCard } from '../src/components/desktop/DesktopTurnCard';
import { renderWithBackend } from './utils';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import type { Asset, Job } from '../src/types/domain';

it.each([['/clip.mp4', null], ['/poster.jpg', '/poster.jpg']])('video preview treats %s truthfully and retains its native dimensions', (thumb, poster) => {
  const adapter = new MockBackendAdapter({seedJobs:false,enableStorage:false});
  const asset = {asset_id:'video-preview',kind:'video',url:'/clip.mp4',thumb_url:thumb,width:480,height:640,created_at:'2026-09-30T00:00:00Z'} as Asset;
  const job = {job_id:'video-preview-job',type:'generate_video',status:'completed',created_at:asset.created_at,
    updated_at:asset.created_at,input:{prompt:'视频预览',model_id:'minimax_h3_standard',aspect_ratio:'3:4'}} as Job;
  renderWithBackend(<DesktopTurnCard job={job} assetId={asset.asset_id} cachedAsset={asset}
    onReEdit={vi.fn()} onEditImage={vi.fn()} onUseAsReference={vi.fn()} onUpscale={vi.fn()}
    onExpandMedia={vi.fn()} onRegenerate={vi.fn()} onMakeVideo={vi.fn()} onSaveMedia={vi.fn()}
    onViewDetails={vi.fn()} onDeleteRecord={vi.fn()} />, {adapter});
  const video = screen.getByTestId('turn-card-video');
  expect(video).toHaveAttribute('controlsList', 'nofullscreen');
  expect(screen.queryByRole('button', { name: '放大', exact: true })).not.toBeInTheDocument();
  expect(video.getAttribute('poster')).toBe(poster);
  expect(video).toHaveAttribute('width','480');
  expect(video).toHaveAttribute('height','640');
  adapter.dispose();
});

it('keeps parameter re-edit separate from asset transformations, and dismisses more with Escape', async () => {
  const user = userEvent.setup();
  const adapter = new MockBackendAdapter({ seedJobs: false, enableStorage: false });
  const asset = { asset_id: 'visual-asset', kind: 'image', url: '/example.png', width: 768, height: 1024, created_at: '2026-09-24T00:00:00Z' } as Asset;
  const job = { job_id: 'visual-job', type: 'generate_image', status: 'completed', created_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:10Z', input: { prompt: 'test', aspect_ratio: '3:4' } } as Job;
  const reEdit=vi.fn(), edit=vi.fn(), reference=vi.fn(), upscale=vi.fn().mockResolvedValue(undefined);
  renderWithBackend(<DesktopTurnCard job={job} assetId={asset.asset_id} cachedAsset={asset} onReEdit={reEdit} onEditImage={edit} onUseAsReference={reference} onUpscale={upscale} onExpandMedia={vi.fn()} onRegenerate={vi.fn()} onMakeVideo={vi.fn()} onSaveMedia={vi.fn()} onViewDetails={vi.fn()} onDeleteRecord={vi.fn()} />, { adapter });
  await user.click(screen.getByTestId('turn-card-reedit'));
  expect(reEdit).toHaveBeenCalledWith(job, asset);
  expect(edit).not.toHaveBeenCalled();
  expect(screen.queryByTestId('turn-card-action-edit')).not.toBeInTheDocument();
  const more=screen.getByTestId('turn-card-more-dropdown');
  await user.click(more);
  await user.click(screen.getByTestId('turn-card-action-edit'));
  expect(edit).toHaveBeenCalledWith(asset);
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  await user.click(more);
  await user.click(screen.getByTestId('turn-card-action-reference'));
  expect(reference).toHaveBeenCalledWith(asset);
  await user.click(more);
  await user.click(screen.getByTestId('turn-card-action-upscale'));
  expect(upscale).toHaveBeenCalledWith(asset.asset_id, 2, 'image');
  await user.click(more);
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  expect(more).toHaveFocus();
  adapter.dispose();
});

// Exercise both real presentation owners, rather than merely a mocked card callback.

beforeEach(() => localStorage.clear());
it.each(['desktop', 'mobile'] as const)('%s stream deletes a single generated output without a confirmation and invokes asset retirement', async mode => {
  setSavedViewMode(mode);
  const media = { asset_id: 'single-generated', title: '作品', source: 'gateway', kind: 'image', url: '/one.png', created_at: '2026-11-29T00:00:00Z' } as Asset;
  const job = { job_id: 'single-job', type: 'generate_image', status: 'completed', progress: 100, input: { prompt: '单张作品', model_id: 'qwen21_stock_t2i' }, output_asset_ids: [media.asset_id], created_at: media.created_at, updated_at: media.created_at, conversation_id: 'selected' } as Job;
  const adapter = new MockBackendAdapter({ seedJobs: false, enableStorage: false, useNetworkLatency: false });
  let visible = true;
  vi.spyOn(adapter, 'listJobs').mockImplementation(async () => visible ? [job] : []);
  vi.spyOn(adapter, 'listAssets').mockResolvedValue([media]);
  vi.spyOn(adapter, 'getAsset').mockResolvedValue(media);
  const purge = vi.fn(async () => {});
  const hide = vi.spyOn(adapter, 'hideJobRecord').mockImplementation(async () => { visible = false; return true; });
  Object.assign(adapter, {
    changeAssetLibrary: purge,
    listCreationConversations: vi.fn(async () => [{ conversation_id: 'selected', title: '测试项目', is_default: 1, job_ids: [job.job_id], created_at: media.created_at, updated_at: media.created_at }]),
  });
  renderWithBackend(<App />, { route: '/work?conversation=selected', adapter });
  if (mode === 'desktop') {
    await userEvent.click(await screen.findByTestId('turn-card-more-dropdown'));
    await userEvent.click(screen.getByTestId('turn-card-action-delete'));
  } else {
    await userEvent.click(await screen.findByRole('button', { name: '作品更多操作' }));
    await userEvent.click(screen.getByTestId('feed-delete'));
  }
  expect(screen.queryByTestId('feed-delete-confirm')).not.toBeInTheDocument();
  expect(screen.queryByTestId('desktop-delete-confirm')).not.toBeInTheDocument();
  await waitFor(() => expect(purge).toHaveBeenCalledWith(media.asset_id, 'retire', { jobId: job.job_id }));
  await waitFor(() => expect(hide).toHaveBeenCalledWith(job.job_id));
  await waitFor(() => expect(screen.queryByTestId(mode === 'desktop' ? 'desktop-turn-card' : 'feed-job-completed')).not.toBeInTheDocument());
  adapter.dispose();
});


it.each(['image', 'video'] as const)('Lightbox %s has no close control; media stays open, blank space and Escape dismiss', kind => {
  const close = vi.fn(), save = vi.fn();
  const media = { asset_id: 'lightbox', title: '预览', kind, url: '/media', created_at: '' } as Asset;
  render(<Lightbox asset={media} onClose={close} onSave={save} />);
  const dialog = screen.getByTestId('feed-viewer');
  expect(within(dialog).queryByRole('button', { name: /关闭|取消|×/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId(`lightbox-${kind}`));
  fireEvent.click(screen.getByTestId('lightbox-save'));
  expect(save).toHaveBeenCalledWith(media);
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(dialog.querySelector('.lightbox__figure')!);
  expect(close).toHaveBeenCalledTimes(1);
  fireEvent.click(dialog);
  expect(close).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(3);
});


it.each([['desktop', 'image'], ['desktop', 'video'], ['mobile', 'image'], ['mobile', 'video']] as const)('%s %s stream opens fullscreen with both double gestures', async (mode, kind) => {
  setSavedViewMode(mode);
  const media = { asset_id: 'gesture-media', title: '手势作品', source: 'gateway', kind, url: '/media', created_at: '2026-11-29T00:00:00Z' } as Asset;
  const job = { job_id: 'gesture-job', type: kind === 'video' ? 'generate_video' : 'generate_image', status: 'completed', progress: 100, input: { prompt: '手势作品', model_id: kind === 'video' ? 'wan22_cinema_i2v' : 'qwen21_stock_t2i' }, output_asset_ids: [media.asset_id], created_at: media.created_at, updated_at: media.created_at, conversation_id: 'selected' } as Job;
  const adapter = new MockBackendAdapter({ seedJobs: false, enableStorage: false, useNetworkLatency: false });
  vi.spyOn(adapter, 'listJobs').mockResolvedValue([job]);
  vi.spyOn(adapter, 'listAssets').mockResolvedValue([media]);
  vi.spyOn(adapter, 'getAsset').mockResolvedValue(media);
  Object.assign(adapter, { listCreationConversations: vi.fn(async () => [{ conversation_id: 'selected', title: '项目', is_default: 1, job_ids: [job.job_id], created_at: media.created_at, updated_at: media.created_at }]) });
  renderWithBackend(<App />, { route: '/work?conversation=selected', adapter });
  const element = await screen.findByTestId(`${mode === 'desktop' ? 'turn-card' : 'feed'}-${kind}`);
  fireEvent.doubleClick(element);
  expect(screen.getByTestId(`lightbox-${kind}`)).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('feed-viewer'));
  for (const pointerId of [1, 2]) {
    fireEvent.pointerDown(element, { pointerId, pointerType: 'touch', button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerUp(element, { pointerId, pointerType: 'touch', button: 0, clientX: 50, clientY: 50 });
  }
  expect(screen.getByTestId(`lightbox-${kind}`)).toBeInTheDocument();
  adapter.dispose();
});
