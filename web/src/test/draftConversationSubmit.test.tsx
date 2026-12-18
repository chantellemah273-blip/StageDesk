import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { MockBackendAdapter } from '../adapters/mock/MockBackendAdapter';
import { BackendProvider } from '../context/BackendContext';
import { ToastProvider } from '../context/ToastContext';
import { CreationSessionProvider } from '../context/CreationSessionContext';
import { DesktopWorkbench } from '../components/desktop/DesktopWorkbench';
import type { BackendAdapter, CreationConversation } from '../types/domain';

describe('Named project submit regression', () => {
  it('does not crash when named project creation omits job_ids before first submit', async () => {
    const user = userEvent.setup();
    const adapter: BackendAdapter = new MockBackendAdapter({ seedJobs: false });

    const conversations: CreationConversation[] = [
      {
        conversation_id: 'conv-default',
        title: '默认创作',
        is_default: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        job_ids: [],
      },
    ];

    const listCreationConversations = vi.fn(async () => conversations.map((c) => ({ ...c })));
    // Simulate legacy gateway response without job_ids
    const createCreationConversation = vi.fn(async () => {
      const created = {
        conversation_id: 'conv-new-1',
        title: '新对话',
        is_default: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      } as unknown as CreationConversation;
      conversations.unshift({ ...created, job_ids: [] });
      return created;
    });
    adapter.listCreationConversations = listCreationConversations;
    adapter.createCreationConversation = createCreationConversation;

    const originalSubmit = adapter.submitJob.bind(adapter);
    const submitJob = vi.fn(async (type: any, input: any) => {
      const job = await originalSubmit(type, input);
      const target = conversations.find((c) => c.conversation_id === input.conversation_id);
      if (target) target.job_ids.push(job.job_id);
      return job;
    });
    adapter.submitJob = submitJob as BackendAdapter['submitJob'];

    render(
      <MemoryRouter initialEntries={['/work']}>
        <ToastProvider>
          <BackendProvider adapter={adapter}>
            <CreationSessionProvider>
              <Routes>
                <Route
                  path="/work"
                  element={<DesktopWorkbench viewMode="desktop" onSwitchViewMode={() => {}} />}
                />
              </Routes>
            </CreationSessionProvider>
          </BackendProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    const newBtn = await screen.findByRole('button', { name: '新建创作' });
    await user.click(newBtn);

    await user.type(screen.getByLabelText('项目名称'), '海边项目');
    await user.click(screen.getByRole('button', { name: '创建项目' }));
    const promptInput = await screen.findByTestId('desktop-composer-input');
    await user.type(promptInput, '一位站在海边的少女');

    const submitBtn = screen.getByTestId('desktop-composer-submit');
    await user.click(submitBtn);

    await waitFor(() => {
      expect(createCreationConversation).toHaveBeenCalledTimes(1);
      expect(submitJob).toHaveBeenCalledTimes(1);
    });

    // Workbench must remain mounted (no blank screen crash)
    expect(screen.getByTestId('desktop-workbench')).toBeInTheDocument();
  });
});
