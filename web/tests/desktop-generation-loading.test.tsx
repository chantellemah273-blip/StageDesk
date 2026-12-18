import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { DesktopRenderingCard } from '../src/components/desktop/DesktopRenderingCard';
import type { Job } from '../src/types/domain';

describe('Desktop Generation Loading Experience (成熟显影式生成体验)', () => {
  const baseJob: Job = {
    job_id: 'job-test-1',
    type: 'generate_image',
    status: 'running',
    created_at: new Date(Date.now() - 5000).toISOString(),
    updated_at: new Date(Date.now() - 2000).toISOString(),
    progress: 0,
    input: {
      prompt: '青云门通天峰，白云缭绕，仙鹤高飞',
      aspect_ratio: '3:4',
      quality: 'hd',
      count: 1,
      model_id: 'qwen21_stock_t2i',
    },
  };

  it('运行态统一显示「造梦中」，带有 shimmer 类，并显示运行秒数与轻量停止按钮，杜绝说明书文案', () => {
    const cancelFn = vi.fn();
    render(
      <DesktopRenderingCard
        job={baseJob}
        onCancel={cancelFn}
      />
    );

    // 运行态标题为「造梦中」
    const title = screen.getByText('造梦中');
    expect(title).toBeInTheDocument();
    expect(title).toHaveClass('desktop-rendering-card__state-title--shimmer');

    // 运行态按钮为轻量「停止」
    const stopBtn = screen.getByTestId('rendering-card-stop');
    expect(stopBtn).toHaveTextContent('停止');

    // 杜绝冗余的说明书文案，大预览框本身即生成动画
    expect(screen.queryByText('正在生成画面')).not.toBeInTheDocument();
    expect(screen.queryByText('正在处理你的作品，结果生成后会显示在这里')).not.toBeInTheDocument();

    // 无真实进度时，显示底边 hairline indeterminate 进度条
    expect(document.querySelector('.desktop-rendering-card__indeterminate-track')).toBeInTheDocument();

    // 角落药丸胶囊存在已用时计时器，从 running 真正开始时间起算（约 2s，而不是创建时间 5s）
    const elapsed = document.querySelector('.desktop-rendering-card__elapsed');
    expect(elapsed).toBeInTheDocument();
    expect(elapsed?.textContent).toMatch(/\d+s/);
  });

  it('真实进度存在时，展示极简百分比「68%」与 hairline determinate 进度条，绝无伪造进度', () => {
    const realProgressJob: Job = {
      ...baseJob,
      progress: 68,
    };
    render(
      <DesktopRenderingCard
        job={realProgressJob}
        onCancel={vi.fn()}
      />
    );

    expect(screen.getByText('造梦中')).toBeInTheDocument();
    expect(screen.getByText('68%')).toBeInTheDocument();
    expect(screen.queryByText('正在生成画面')).not.toBeInTheDocument();
    const progressFill = document.querySelector('.desktop-rendering-card__progress-fill') as HTMLElement;
    expect(progressFill).toBeInTheDocument();
    expect(progressFill.style.width).toBe('68%');
    expect(document.querySelector('.desktop-rendering-card__indeterminate-track')).not.toBeInTheDocument();
  });

  it('排队态显示「排队中 · 第 N 位」或「前面还有 N 个任务」，并显示「已等待 Xs」和「取消」按钮', () => {
    const queuedJob: Job = {
      ...baseJob,
      status: 'queued',
      progress: 0,
      created_at: new Date(Date.now() - 4000).toISOString(),
    };

    render(
      <DesktopRenderingCard
        job={queuedJob}
        queuePosition={2}
        totalQueued={3}
        onCancel={vi.fn()}
      />
    );

    expect(screen.getByText('排队中 · 前面还有 1 个任务')).toBeInTheDocument();
    expect(screen.getByTestId('rendering-card-cancel')).toHaveTextContent('取消');
    expect(document.querySelector('.desktop-rendering-card__canvas')).not.toBeInTheDocument();
    const elapsed = document.querySelector('.desktop-rendering-card__elapsed');
    expect(elapsed?.textContent).toMatch(/已等待/);
  });

  it('严格保持输出比例（1:1、3:4、9:16、16:9），避免完成时 layout shift', () => {
    const ratios: Array<'1:1' | '3:4' | '9:16' | '16:9'> = ['1:1', '3:4', '9:16', '16:9'];
    for (const r of ratios) {
      const { unmount } = render(
        <DesktopRenderingCard
          job={{ ...baseJob, input: { ...baseJob.input, aspect_ratio: r } }}
          onCancel={vi.fn()}
        />
      );
      const canvas = document.querySelector('.desktop-rendering-card__canvas');
      expect(canvas).toHaveAttribute('data-ratio', r);
      unmount();
    }
  });

  it('页面隐藏时添加 is-page-hidden 类以暂停视觉动画，节约 GPU/CPU 消耗', () => {
    render(
      <DesktopRenderingCard
        job={baseJob}
        onCancel={vi.fn()}
      />
    );

    const card = screen.getByTestId('desktop-rendering-card');
    expect(card).not.toHaveClass('is-page-hidden');

    // 模拟切换标签页 (visibilityState = hidden)
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(card).toHaveClass('is-page-hidden');

    // 切换回可见 (visibilityState = visible)
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(card).not.toHaveClass('is-page-hidden');
  });

  it('失败与取消收起比例画布，仍保留错误原因与再次生成', () => {
    const failedJob: Job = {
      ...baseJob,
      status: 'failed',
      error: 'CUDA out of memory in unet_step_24',
    };
    const onViewError = vi.fn();
    const onRetry = vi.fn();

    const { unmount } = render(
      <DesktopRenderingCard
        job={failedJob}
        onCancel={vi.fn()}
        onViewError={onViewError}
        onRetry={onRetry}
      />
    );

    expect(screen.getByText('生成失败')).toBeInTheDocument();
    expect(document.querySelector('.desktop-rendering-card__canvas')).not.toBeInTheDocument();
    expect(screen.getByText(/GPU 显存不足/)).toBeInTheDocument();
    expect(screen.getByText('查看原因')).toBeInTheDocument();
    expect(screen.getByText('再次生成')).toBeInTheDocument();

    fireEvent.click(screen.getByText('查看原因'));
    expect(onViewError).toHaveBeenCalledWith('CUDA out of memory in unet_step_24');

    unmount();

    // 取消态
    const cancelledJob: Job = {
      ...baseJob,
      status: 'cancelled',
    };
    render(
      <DesktopRenderingCard
        job={cancelledJob}
        onCancel={vi.fn()}
        onRetry={onRetry}
      />
    );

    expect(screen.getByText('已停止')).toBeInTheDocument();
    expect(document.querySelector('.desktop-rendering-card__canvas')).not.toBeInTheDocument();
    expect(screen.getByText('再次生成')).toBeInTheDocument();
  });

  it('刷新页面后严格基于 started_at 计算已用时，不被轮询刷新的 updated_at 重置归零', () => {
    const refreshedJob: Job = {
      ...baseJob,
      type: 'generate_video',
      started_at: new Date(Date.now() - 125_000).toISOString(),
      created_at: new Date(Date.now() - 130_000).toISOString(),
      updated_at: new Date(Date.now() - 1_000).toISOString(),
    };

    render(<DesktopRenderingCard job={refreshedJob} onCancel={vi.fn()} />);

    const elapsed = document.querySelector('.desktop-rendering-card__elapsed');
    expect(elapsed).toBeInTheDocument();
    expect(elapsed?.textContent).toMatch(/^2m \d+s$/);
  });
});
