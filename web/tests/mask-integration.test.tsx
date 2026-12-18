import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { renderWithBackend, makeAdapter } from './utils';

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
  return {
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
}

describe('统一创作页中的 MaskEditor（局部修改辅助编辑器）', () => {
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

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('选择 Klein → 添加原图 → 局部模式进入 MaskEditor → 涂抹后返回 Composer', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });

    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    // Existing FLUX edit entry remains selectable and is clearly marked Beta.
    await user.click(screen.getByTestId('model-chip'));
    let modelSheet = await screen.findByRole('dialog', { name: '选择模型' });
    await user.click(within(modelSheet).getByRole('option', { name: /FLUX\.2 Klein 4B · 实验 \/ Beta/ }));
    expect(screen.getByTestId('model-chip')).toHaveTextContent('FLUX Klein · Beta');

    // Add source image from library.
    await user.click(screen.getByTestId('add-reference'));
    let sheet = await screen.findByRole('dialog', { name: '添加原图' });
    await user.click(within(sheet).getByTestId('reference-library'));
    await user.click(await screen.findByRole('button', { name: '选择素材 城市夜景' }));
    expect(screen.getByRole('button', { name: '移除参考 城市夜景' })).toBeInTheDocument();

    // Switch to local edit -> MaskEditor opens automatically.
    await user.click(screen.getByTestId('edit-mode-chip'));
    sheet = await screen.findByRole('dialog', { name: '编辑范围' });
    await user.click(within(sheet).getByRole('option', { name: /局部/ }));
    expect(await screen.findByTestId('mask-overlay')).toBeInTheDocument();

    // Paint one stroke.
    const canvas = await screen.findByTestId('mask-canvas');
    await waitFor(() => expect(canvas).toBeInTheDocument());
    fireEvent.pointerDown(canvas, { pointerId: 7, clientX: 40, clientY: 50 });
    fireEvent.pointerMove(canvas, { pointerId: 7, clientX: 90, clientY: 110 });
    fireEvent.pointerUp(canvas, { pointerId: 7, clientX: 90, clientY: 110 });

    // Return to Composer.
    await user.click(screen.getByRole('button', { name: '完成' }));
    await waitFor(() => expect(screen.queryByTestId('mask-overlay')).not.toBeInTheDocument());
    expect(screen.getByTestId('mask-edit-button')).toHaveTextContent(/已选区域 · 1 笔/);

    // Can re-enter and go back.
    await user.click(screen.getByTestId('mask-edit-button'));
    expect(await screen.findByTestId('mask-overlay')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '返回创作' }));
    await waitFor(() => expect(screen.queryByTestId('mask-overlay')).not.toBeInTheDocument());
    adapter.dispose();
  });
});
