import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Lightbox } from '../components/common/Lightbox';
import type { Asset } from '../types/domain';

describe('Lightbox backdrop dismiss UX', () => {
  const sampleAsset: Asset = {
    asset_id: 'asset-1',
    title: '测试成图',
    kind: 'image',
    url: '/api/assets/asset-1/file',
    thumb_url: '/api/assets/asset-1/file',
    created_at: new Date().toISOString(),
    source: 'gateway',
  };

  it('closes when clicking empty space inside .lightbox__figure but stays open when clicking the image', () => {
    const onClose = vi.fn();
    render(<Lightbox asset={sampleAsset} onClose={onClose} onSave={vi.fn()} />);

    // Clicking the image itself should NOT close the lightbox
    fireEvent.click(screen.getByTestId('lightbox-image'));
    expect(onClose).not.toHaveBeenCalled();

    // Clicking the empty space around the image (.lightbox__figure) MUST close it
    const figure = document.querySelector('.lightbox__figure') as HTMLElement;
    expect(figure).toBeTruthy();
    fireEvent.click(figure);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
