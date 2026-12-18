import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import App from '../src/App';
import { MockBackendAdapter } from '../src/adapters';
import { renderWithBackend } from './utils';
import type { BackendEventPayload } from '../src/types/domain';

describe('Mock Job 进度', () => {
  it('事件模拟 queued → running → progress → completed，并产出 asset_id', async () => {
    const adapter = new MockBackendAdapter({ seedJobs: false, jobStepMs: 20 });
    const events: BackendEventPayload[] = [];
    adapter.subscribe('*', (payload) => events.push(payload));

    const job = await adapter.submitJob('generate_image', {
      prompt: '测试任务',
      quality: 'fast',
      aspect_ratio: '1:1',
      count: 1,
    });

    await waitFor(() => {
      expect(events.some((event) => event.type === 'job.completed')).toBe(true);
    });
    const types = events.filter((event) => event.type.startsWith('job.')).map((event) => event.type);
    expect(types).toContain('job.queued');
    expect(types).toContain('job.running');
    expect(types).toContain('job.progress');
    expect(types).toContain('job.completed');
    const completed = await adapter.getJob(job.job_id);
    expect(completed?.status).toBe('completed');
    expect(completed?.progress).toBe(100);
    expect(completed?.output_asset_ids).toHaveLength(1);
    expect(completed?.output_asset_ids[0]).toMatch(/^asset_/);
    adapter.dispose();
  });

  it('支持 Cancel 与 Retry', async () => {
    const adapter = new MockBackendAdapter({ seedJobs: false, jobStepMs: 30 });
    const events: BackendEventPayload[] = [];
    adapter.subscribe('*', (payload) => events.push(payload));

    const job = await adapter.submitJob('upscale', { source_asset_id: 'asset_demo_001', scale: 2 });
    await waitFor(() => {
      expect(events.some((event) => event.type === 'job.running' && 'job' in event && event.job.job_id === job.job_id)).toBe(true);
    });
    const cancelled = await adapter.cancelJob(job.job_id);
    expect(cancelled?.status).toBe('cancelled');
    expect(events.some((event) => event.type === 'job.cancelled')).toBe(true);

    const retried = await adapter.retryJob(job.job_id);
    expect(retried?.job_id).not.toBe(job.job_id);
    await waitFor(() => {
      expect(events.some((event) => event.type === 'job.completed' && 'job' in event && event.job.job_id === retried?.job_id)).toBe(true);
    });
    const done = await adapter.getJob(retried!.job_id);
    expect(done?.status).toBe('completed');
    adapter.dispose();
  });

  it('任务页显示状态、进度、Cancel 与 Retry 按钮', async () => {
    const user = userEvent.setup();
    const adapter = new MockBackendAdapter({ seedJobs: true, jobStepMs: 20 });
    renderWithBackend(<App />, { route: '/work/tasks', adapter });

    expect(await screen.findByTestId('task-list')).toBeInTheDocument();
    expect(screen.getAllByTestId('task-card').length).toBeGreaterThanOrEqual(5);
    expect(screen.getAllByText('已取消').length).toBeGreaterThan(0);
    expect(screen.getAllByText('失败').length).toBeGreaterThan(0);

    // Submit a fresh job through the adapter and watch it appear in the UI.
    await act(async () => {
      await adapter.submitJob('generate_image', {
        prompt: '页面进度测试',
        quality: 'standard',
        aspect_ratio: '3:4',
        count: 1,
      });
    });
    expect(await screen.findByText('页面进度测试')).toBeInTheDocument();
    const cancelButtons = screen.getAllByRole('button', { name: '停止生成' });
    expect(cancelButtons.length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: '再次生成' }).length).toBeGreaterThan(0);

    await waitFor(() => {
      expect(screen.getByText('任务已完成 · 输出已入素材库')).toBeInTheDocument();
    });
    adapter.dispose();
  });
});
