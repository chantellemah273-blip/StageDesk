import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { renderWithBackend } from './utils';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { setSavedViewMode } from '../src/utils/viewMode';
import type { Asset, Job } from '../src/types/domain';

function makeVideoAdapter() {
  const adapter = new MockBackendAdapter({
    seedJobs: false,
    jobStepMs: 20,
    mockJobDelayMs: 10,
    enableStorage: false,
    useNetworkLatency: false,
  });

  const videoAsset: Asset = {
    asset_id: 'asset_test_video_1',
    kind: 'video',
    title: 'Test Video',
    url: 'http://127.0.0.1:3308/outputs/AgentGateway/test_video.mp4',
    created_at: new Date().toISOString(),
    width: 608,
    height: 352,
    duration_sec: 5,
    favorite: false,
  };

  const videoJob: Job = {
    job_id: 'job_gen_video_1',
    type: 'generate_video',
    status: 'completed',
    progress: 100,
    input: {
      prompt: 'A futuristic city timelapse at night',
      aspect_ratio: '16:9',
      quality: 'standard',
    },
    output_asset_ids: ['asset_test_video_1'],
    created_at: new Date(Date.now() - 60000).toISOString(),
    updated_at: new Date().toISOString(),
  };

  // Seed with our test video job and asset
  (adapter as any).jobs = [videoJob];
  (adapter as any).assets = [videoAsset];
  vi.spyOn(adapter, 'getAsset').mockImplementation(async (id) => (id === 'asset_test_video_1' ? videoAsset : null));
  vi.spyOn(adapter, 'listAssets').mockResolvedValue([videoAsset]);

  return { adapter, videoAsset, videoJob };
}

describe('Phase 3: SeedVR2 Video Upscaling Integration across Desktop & Mobile', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('Desktop DesktopTurnCard: Video results display 2x and 4x upscale actions and submit with kind: video', async () => {
    setSavedViewMode('desktop');
    const user = userEvent.setup();
    const { adapter } = makeVideoAdapter();
    const submitSpy = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work', adapter });

    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();

    // Find the more options button on the video turn card
    const moreBtn = await screen.findByTestId('turn-card-more-dropdown');
    await user.click(moreBtn);

    // Both 2x and 4x options must be visible for video assets
    const upscale2xBtn = await screen.findByTestId('turn-card-action-upscale');
    const upscale4xBtn = await screen.findByTestId('turn-card-action-upscale-4x');
    expect(upscale2xBtn).toHaveTextContent('高清增强 (2×)');
    expect(upscale4xBtn).toHaveTextContent('高清增强 (4×)');

    // Click 2x upscale
    await user.click(upscale2xBtn);

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        'upscale',
        expect.objectContaining({
          source_asset_id: 'asset_test_video_1',
          scale: 2,
          kind: 'video',
        }),
      );
    });

    // Open more menu again and click 4x upscale
    await user.click(moreBtn);
    const upscale4xBtnAgain = await screen.findByTestId('turn-card-action-upscale-4x');
    await user.click(upscale4xBtnAgain);

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        'upscale',
        expect.objectContaining({
          source_asset_id: 'asset_test_video_1',
          scale: 4,
          kind: 'video',
        }),
      );
    });

    adapter.dispose();
  });

  it('Mobile CreationFeed: Video cards display upscale action and submit with kind: video', async () => {
    setSavedViewMode('mobile');
    const user = userEvent.setup();
    const { adapter } = makeVideoAdapter();
    const submitSpy = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work', adapter });

    expect(await screen.findByTestId('creator-page')).toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: '作品更多操作' }));
    // Find the upscale button on the video card in feed
    const upscaleBtn = await screen.findByTestId('feed-upscale');
    expect(upscaleBtn).toBeInTheDocument();
    expect(upscaleBtn).toHaveTextContent('高清增强 2×');

    await user.click(upscaleBtn);

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        'upscale',
        expect.objectContaining({
          source_asset_id: 'asset_test_video_1',
          scale: 2,
          kind: 'video',
        }),
      );
    });

    await user.click(screen.getByRole('button', { name: '作品更多操作' }));
    await user.click(screen.getByTestId('feed-upscale-4'));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledWith('upscale', expect.objectContaining({ source_asset_id: 'asset_test_video_1', scale: 4, kind: 'video' })));
    adapter.dispose();
  });

  it('Mobile AssetGalleryPage: Viewing a video asset offers upscale action opening UpscaleSheet', async () => {
    setSavedViewMode('mobile');
    const user = userEvent.setup();
    const { adapter } = makeVideoAdapter();
    const submitSpy = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work/assets', adapter });

    // Click on the video asset card to open viewer
    const assetThumb = await screen.findByRole('button', { name: /查看素材/ });
    await user.click(assetThumb);

    // In the asset actions, find the upscale button
    const actions = await screen.findByTestId('asset-actions');
    const upscaleBtn = within(actions).getByText('超分');
    expect(upscaleBtn).toBeInTheDocument();

    // Open upscale sheet
    await user.click(upscaleBtn);
    const sheet = await screen.findByTestId('upscale-sheet');
    expect(sheet).toBeInTheDocument();

    // Click start upscale
    const submitUpscaleBtn = within(sheet).getByText('开始超分');
    await user.click(submitUpscaleBtn);

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        'upscale',
        expect.objectContaining({
          source_asset_id: 'asset_test_video_1',
          scale: 2,
          kind: 'video',
        }),
      );
    });

    adapter.dispose();
  });
});
