import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AgentGatewayBackendAdapter } from '../src/adapters/AgentGatewayBackendAdapter';
import { DesktopRenderingCard } from '../src/components/desktop/DesktopRenderingCard';
import { DesktopTasksModal } from '../src/components/desktop/DesktopTasksModal';
import type { Job } from '../src/types/domain';

const failed: Job = {
  job_id: 'failed-1', type: 'generate_image', status: 'failed',
  created_at: '2026-09-23T00:00:00.000Z', updated_at: '2026-09-23T00:01:00.000Z',
  input: { prompt: 'test' }, error: 'injected failure',
};

describe('production retry capability', () => {
  it('declares retry unavailable and returns no fabricated job', async () => {
    const adapter = new AgentGatewayBackendAdapter();
    expect(adapter.capabilities.retry_job).toBe(false);
    await expect(adapter.retryJob()).resolves.toBeNull();
  });

  it('hides Desktop card and task-modal Retry actions when no supported handler is provided', () => {
    const card = render(<DesktopRenderingCard job={failed} onCancel={vi.fn()} />);
    expect(screen.getByText('生成失败')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '再次生成' })).not.toBeInTheDocument();
    card.unmount();

    render(<DesktopTasksModal isOpen onClose={vi.fn()} jobs={[failed]} onCancelJob={vi.fn()} />);
    expect(screen.getByText('✕ 失败')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
  });
});
