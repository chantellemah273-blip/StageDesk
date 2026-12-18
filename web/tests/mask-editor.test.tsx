import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MaskEditor } from '../src/components/work/MaskEditor';
import { BackendProvider } from '../src/context/BackendContext';
import { makeAdapter } from './utils';
import type { MaskDocument } from '../src/types/domain';

class MockImage {
  private _src = '';
  decoding = 'auto';
  onload: (() => void) | null = null;
  naturalWidth = 640;
  naturalHeight = 400;
  width = 640;
  height = 400;
  get src() {
    return this._src;
  }
  set src(value: string) {
    this._src = value;
    setTimeout(() => this.onload?.(), 0);
  }
}

function mockCanvasContext() {
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    drawImage: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
  };
  return ctx;
}

describe('改图 Mask Editor', () => {
  beforeEach(() => {
    vi.stubGlobal('Image', MockImage);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      mockCanvasContext() as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 320,
      height: 200,
      right: 320,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
  });

  it('涂抹产生独立 Mask 数据结构，undo 与 clear 生效', async () => {
    const adapter = makeAdapter();
    const asset = await adapter.getAsset('asset_demo_001');
    expect(asset).not.toBeNull();
    const changes: MaskDocument[] = [];
    render(
      <BackendProvider adapter={adapter}>
        <MaskEditor asset={asset} onChange={(doc) => changes.push(doc)} />
      </BackendProvider>,
    );

    const canvas = await screen.findByTestId('mask-canvas');
    await waitFor(() => {
      expect(changes.length).toBeGreaterThanOrEqual(1);
    });
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 40, clientY: 50 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 110 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 90, clientY: 110 });

    await waitFor(() => {
      expect(changes.length).toBeGreaterThan(1);
    });
    const painted = changes[changes.length - 1];
    expect(painted.version).toBe(1);
    expect(painted.source_asset_id).toBe('asset_demo_001');
    expect(painted.width).toBe(640);
    expect(painted.height).toBe(400);
    expect(painted.strokes).toHaveLength(1);
    expect(painted.strokes[0].points.length).toBeGreaterThanOrEqual(2);
    // Independent document: no workflow/node/ComfyUI fields.
    expect(painted).not.toHaveProperty('workflow');
    expect(painted).not.toHaveProperty('node_id');
    expect(JSON.stringify(painted)).not.toContain('ComfyUI');

    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => {
      expect(changes[changes.length - 1].strokes).toHaveLength(0);
    });

    fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 60, clientY: 70 });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 100, clientY: 120 });
    fireEvent.pointerUp(canvas, { pointerId: 2, clientX: 100, clientY: 120 });
    await waitFor(() => {
      expect(changes[changes.length - 1].strokes).toHaveLength(1);
    });
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    await waitFor(() => {
      expect(changes[changes.length - 1].strokes).toHaveLength(0);
    });
    adapter.dispose();
  });

  it('重置恢复默认画笔并清空 Mask', async () => {
    const adapter = makeAdapter();
    const asset = await adapter.getAsset('asset_demo_002');
    const changes: MaskDocument[] = [];
    render(
      <BackendProvider adapter={adapter}>
        <MaskEditor asset={asset} onChange={(doc) => changes.push(doc)} />
      </BackendProvider>,
    );
    const canvas = await screen.findByTestId('mask-canvas');
    await waitFor(() => {
      expect(changes.length).toBeGreaterThanOrEqual(1);
    });
    fireEvent.pointerDown(canvas, { pointerId: 3, clientX: 30, clientY: 40 });
    fireEvent.pointerMove(canvas, { pointerId: 3, clientX: 60, clientY: 80 });
    fireEvent.pointerUp(canvas, { pointerId: 3, clientX: 60, clientY: 80 });
    await waitFor(() => expect(changes[changes.length - 1].strokes).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    await waitFor(() => {
      const last = changes[changes.length - 1];
      expect(last.strokes).toHaveLength(0);
      expect(last.brush_size).toBe(Math.max(6, Math.round(last.width * 0.05)));
    });
    adapter.dispose();
  });
});
