import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { MockBackendAdapter } from '../adapters/mock/MockBackendAdapter';
import { BackendProvider } from '../context/BackendContext';
import { ToastProvider } from '../context/ToastContext';
import { AssetGalleryPage } from '../pages/AssetGalleryPage';
import type { BackendAdapter } from '../types/domain';

describe('AssetGalleryPage batch multi-select & delete', () => {
  it('supports multi-select, select-all, and batch remove with confirmation', async () => {
    const user = userEvent.setup();
    const adapter: BackendAdapter = new MockBackendAdapter({ seedJobs: false });
    const removed = new Set<string>();
    const origList = adapter.listAssets.bind(adapter);
    adapter.listAssets = vi.fn(async (filter) => {
      const items = await origList(filter);
      return items.filter((item) => (filter?.removed ? removed.has(item.asset_id) : !removed.has(item.asset_id)));
    });
    const changeAssetLibrary = vi.fn(async (id: string, action: 'remove' | 'restore' | 'permanent' | 'retire') => {
      if (action === 'remove' || action === 'permanent' || action === 'retire') removed.add(id);
      if (action === 'restore') removed.delete(id);
    });
    adapter.changeAssetLibrary = changeAssetLibrary;

    render(
      <MemoryRouter initialEntries={['/work/assets']}>
        <ToastProvider>
          <BackendProvider adapter={adapter}>
            <Routes>
              <Route path="/work/assets" element={<AssetGalleryPage />} />
            </Routes>
          </BackendProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    const selectModeBtn = await screen.findByTestId('gallery-select-mode-btn');
    await user.click(selectModeBtn);

    expect(screen.getByTestId('gallery-batch-bar')).toBeInTheDocument();
    expect(screen.getByTestId('gallery-selected-count')).toHaveTextContent(/^已选 0 \/ \d+$/);

    // Click Select All
    await user.click(screen.getByTestId('gallery-select-all-btn'));
    const countText = screen.getByTestId('gallery-selected-count').textContent || '';
    const match = countText.match(/已选 (\d+) \/ (\d+)/);
    expect(match).not.toBeNull();
    const total = Number(match![2]);
    expect(Number(match![1])).toBe(total);
    expect(total).toBeGreaterThan(0);

    // Click Batch Remove -> Confirm
    await user.click(screen.getByTestId('gallery-batch-delete-btn'));
    const dialog = await screen.findByTestId('gallery-batch-confirm');
    await user.click(within(dialog).getByRole('button', { name: `删除 (${total})` }));

    await waitFor(() => {
      expect(changeAssetLibrary).toHaveBeenCalledTimes(total);
    });
    expect(screen.queryByTestId('gallery-batch-bar')).not.toBeInTheDocument();
  });
});
