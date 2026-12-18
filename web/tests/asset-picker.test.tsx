import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AssetPicker } from '../src/components/work/AssetPicker';
import { BackendProvider } from '../src/context/BackendContext';
import { makeAdapter } from './utils';
import type { Asset } from '../src/types/domain';

describe('素材选择', () => {
  it('支持 最近/图片 筛选并按 asset_id 返回选中素材', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const onSelect = vi.fn<(asset: Asset) => void>();
    render(
      <BackendProvider adapter={adapter}>
        <AssetPicker open kind="image" onSelect={onSelect} onClose={() => undefined} />
      </BackendProvider>,
    );

    expect(screen.getByRole('button', { name: '最近' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '图片' })).toBeInTheDocument();

    const first = await screen.findByRole('button', { name: '选择素材 城市夜景' });
    await user.click(first);
    expect(onSelect).toHaveBeenCalledTimes(1);
    const selected = onSelect.mock.calls[0][0];
    expect(selected.asset_id).toBe('asset_demo_001');
    expect(selected.asset_id).toMatch(/^asset_/);
    expect(selected.url).toContain('data:image/svg+xml');
    adapter.dispose();
  });

  it('上传素材使用 asset_id 而不是文件路径', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const onSelect = vi.fn<(asset: Asset) => void>();
    render(
      <BackendProvider adapter={adapter}>
        <AssetPicker open kind="image" onSelect={onSelect} onClose={() => undefined} />
      </BackendProvider>,
    );
    const file = new File(['fake-image-bytes'], '我的照片.png', { type: 'image/png' });
    const input = screen.getByTestId('asset-upload-input') as HTMLInputElement;
    await user.upload(input, file);
    expect(onSelect).toHaveBeenCalledTimes(1);
    const uploaded = onSelect.mock.calls[0][0];
    expect(uploaded.asset_id).toMatch(/^asset_upload_/);
    expect(uploaded.url).toContain('blob:');
    expect(JSON.stringify(uploaded)).not.toContain('D:');
    adapter.dispose();
  });
});
