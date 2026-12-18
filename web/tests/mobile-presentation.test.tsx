import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../src/App';
import { resolveInitialViewMode } from '../src/utils/viewMode';
import { renderWithBackend } from './utils';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import type { BackendAdapter, CreationConversation } from '../src/types/domain';

function fastAdapter(seedJobs = false) {
  return new MockBackendAdapter({ seedJobs, jobStepMs: 20, mockJobDelayMs: 10, enableStorage: false, useNetworkLatency: false });
}
beforeEach(() => localStorage.clear());

describe('StageDesk Mobile presentation', () => {
  it('Vitest keeps the mobile default without running the browser migration', () => {
    localStorage.setItem('stagedesk_workbench_unified_studio_v1', '1');
    expect(resolveInitialViewMode()).toBe('mobile');
    localStorage.setItem('stagedesk_workbench_view_mode', 'mobile');
    expect(resolveInitialViewMode()).toBe('mobile');
    expect(localStorage.getItem('stagedesk_workbench_unified_studio_v2')).toBeNull();
  });
  it('品牌与导航分层，服务入口仍可访问', async () => {
    const user = userEvent.setup(); const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('StageDesk');
    expect(screen.queryByTestId('switch-desktop-mode')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('mobile-header-more-btn'));
    const nav = screen.getByTestId('mobile-more-menu');
    expect(within(nav).getByTestId('assets-entry')).toHaveAttribute('href', '/work/assets');
    expect(within(nav).getByTestId('tasks-entry')).toHaveAttribute('href', '/work/tasks');
    expect(within(nav).queryByRole('button', { name: /Agent/ })).toBeNull();
    expect(within(nav).queryByTestId('mobile-restart-entry')).toBeNull();
    adapter.dispose();
  });

  it('参数按需展开；关闭再打开保留当前参数，三种模式仍可切换', async () => {
    const user = userEvent.setup(); const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    expect(screen.getByTestId('ratio-chip')).not.toBeVisible();
    await user.click(screen.getByTestId('mobile-settings'));
    expect(screen.getByTestId('ratio-chip')).toBeVisible();
    await user.click(screen.getByTestId('ratio-chip'));
    await user.click(within(screen.getByRole('dialog', { name: '比例' })).getByRole('option', { name: /16:9/ }));
    await user.click(screen.getByRole('button', { name: '完成设置' }));
    expect(screen.getByTestId('mobile-settings')).toHaveTextContent('16:9');
    await user.click(screen.getByTestId('mobile-settings'));
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9');
    await user.click(screen.getByRole('button', { name: '完成设置' }));
    await user.click(within(screen.getByTestId('qwen-controls')).getByText('改图'));
    expect(screen.getByTestId('edit-mode-chip')).toBeInTheDocument();
    await user.click(within(screen.getByTestId('qwen-controls')).getByText('视频'));
    expect(screen.queryByTestId('edit-mode-chip')).toBeNull();
    adapter.dispose();
  });

  it('手机 Enter 是换行，不会误提交；扩展输入不丢草稿', async () => {
    const user = userEvent.setup(); const adapter = fastAdapter(); const submit = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work', adapter });
    await user.type(screen.getByTestId('composer-input'), '山间薄雾{Enter}清晨光线');
    expect(screen.getByTestId('composer-input')).toHaveValue('山间薄雾\n清晨光线');
    expect(submit).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '展开输入' }));
    expect(screen.getByTestId('unified-composer')).toHaveClass('is-expanded');
    await user.click(screen.getByRole('button', { name: '收起输入' }));
    expect(screen.getByTestId('composer-input')).toHaveValue('山间薄雾\n清晨光线');
    adapter.dispose();
  });

  it('作品正面只有编辑、保存、更多；次级动作仍存在，删除直接退休作品', async () => {
    const user = userEvent.setup(); const adapter = fastAdapter(true);
    const retire = vi.fn(async () => {});
    Object.assign(adapter, { changeAssetLibrary: retire });
    renderWithBackend(<App />, { route: '/work', adapter });
    const actions = await screen.findByTestId('feed-job-actions');
    expect(within(actions).getAllByRole('button')).toHaveLength(3);
    expect(screen.queryByTestId('feed-delete')).toBeNull();
    await user.click(within(actions).getByRole('button', { name: '作品更多操作' }));
    for (const id of ['feed-regenerate', 'feed-use-as-reference', 'feed-edit', 'feed-upscale', 'feed-upscale-4', 'feed-make-video', 'feed-delete']) expect(screen.getByTestId(id)).toBeVisible();
    await user.click(screen.getByTestId('feed-delete'));
    expect(screen.queryByTestId('feed-delete-confirm')).toBeNull();
    await waitFor(() => expect(retire).toHaveBeenCalledWith(expect.any(String), 'retire', expect.any(Object)));
    adapter.dispose();
  });

  it('历史重新编辑恢复原提示；用作参考仍提交正确 Asset ID', async () => {
    const user = userEvent.setup(); const adapter = fastAdapter(true); const submit = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work', adapter });
    const cards = await screen.findAllByTestId('feed-job-card');
    const editableCard = cards.find(card => within(card).queryByTestId('feed-reedit'))!;
    const prompt = within(editableCard).getByTestId('feed-job-prompt');
    await user.click(within(editableCard).getByTestId('feed-reedit'));
    await waitFor(() => expect(screen.getByTestId('composer-input')).toHaveValue(prompt.textContent));
    expect(submit).not.toHaveBeenCalled();
    await user.click(within(editableCard).getByRole('button', { name: '作品更多操作' }));
    await user.click(screen.getByTestId('feed-use-as-reference'));
    await user.clear(screen.getByTestId('composer-input'));
    await user.type(screen.getByTestId('composer-input'), '山间光影');
    await user.click(screen.getByTestId('composer-submit'));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_image', expect.objectContaining({ reference_asset_ids: [expect.any(String)] })));
    adapter.dispose();
  });

  it('会话筛选与创建复用已有接口，生成提交当前 conversation_id', async () => {
    const user = userEvent.setup(); const adapter = fastAdapter(true);
    const job = (await adapter.listJobs())[0]!;
    const rows: CreationConversation[] = [{ conversation_id:'original',title:'已有会话',is_default:1,job_ids:[job.job_id],created_at:job.created_at,updated_at:job.updated_at }];
    const backend = adapter as MockBackendAdapter & Pick<BackendAdapter, 'listCreationConversations' | 'createCreationConversation'>;
    backend.listCreationConversations = vi.fn(async () => [...rows]);
    backend.createCreationConversation = vi.fn(async () => { const row = {...rows[0]!, conversation_id:'new-session',title:'新的创作',is_default:0,job_ids:[]}; rows.push(row); return row; });
    const submit = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route:'/work?conversation=original',adapter });
    expect(await screen.findByTestId('feed-job-card')).toBeVisible();
    await user.click(screen.getByRole('button', { name:'切换会话' }));
    await user.click(screen.getByRole('button', { name:'＋ 开始新的创作' }));
    await user.type(screen.getByLabelText('项目名称'), '新的项目');
    await user.click(screen.getByRole('button', { name: '创建项目', exact: true }));
    await waitFor(() => expect(screen.queryByTestId('feed-job-card')).toBeNull());
    expect(screen.getByText('今天想创作什么？')).toBeVisible();
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    await user.type(screen.getByTestId('composer-input'), '山间薄雾');
    await user.click(screen.getByTestId('composer-submit'));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_image', expect.objectContaining({ conversation_id:'new-session' })));
    adapter.dispose();
  });
});
