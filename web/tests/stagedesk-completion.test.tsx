import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../src/App';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { renderWithBackend } from './utils';
import { saveModelPreferences } from '../src/utils/creationPrefs';
import { generationError } from '../src/utils/generationError';
import { setSavedViewMode } from '../src/utils/viewMode';
import type { Asset, BackendAdapter, CreationConversation } from '../src/types/domain';

beforeEach(() => localStorage.clear());
const adapter = () => new MockBackendAdapter({ seedJobs: false, enableStorage: false, useNetworkLatency: false });

it('Mobile brand logo links directly to the workbench without an intermediate Home page', async () => {
  const user = userEvent.setup(); const backend = adapter();
  renderWithBackend(<App />, { route: '/work', adapter: backend });
  await user.click(screen.getByRole('link', { name: 'StageDesk · 工作台' }));
  expect(screen.getByTestId('unified-composer')).toBeVisible();
  backend.dispose();
});

it('deleting an asset removes it from the library and leaves the generation record', async () => {
  const user = userEvent.setup(); const backend = adapter();
  const asset: Asset = { asset_id: 'test-image', kind: 'image', title: '验收图片', url: '/test.png', created_at: new Date().toISOString(), source: 'gateway' };
  let gone = false;
  const change = vi.fn(async (_id, action) => { gone = action === 'retire'; });
  Object.assign(backend, {
    listAssetPage: vi.fn(async () => ({ assets: gone ? [] : [asset], next_offset: null })),
    getAssetDeletionInfo: vi.fn(async () => ({ asset_id: asset.asset_id, removed: false, protected: false, references: [{ label: '生成记录', count: 1 }], can_permanently_delete: false, reason: '素材仍被创作记录引用' })),
    changeAssetLibrary: change,
  });
  renderWithBackend(<App />, { route: '/work/assets', adapter: backend });
  await user.click(await screen.findByRole('button', { name: '查看素材 验收图片' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '删除' })).toBeEnabled());
  await user.click(screen.getByRole('button', { name: '删除' }));
  expect(change).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole('dialog', { name: '删除这张图片？' })).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(change).toHaveBeenCalledWith(asset.asset_id, 'retire'));
  backend.dispose();
});

it('Mobile uses independent video resolution and duration in the actual submit', async () => {
  const user = userEvent.setup(); const backend = adapter(); const submit = vi.spyOn(backend, 'submitJob');
  renderWithBackend(<App />, { route: '/work', adapter: backend });
  await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '视频' }));
  await user.click(screen.getByTestId('video-resolution-chip'));
  await user.click(within(screen.getByRole('dialog', { name: '视频分辨率' })).getByRole('option', { name: '480p' }));
  await user.click(screen.getByTestId('video-duration-chip'));
  await user.click(within(screen.getByRole('dialog', { name: '视频时长' })).getByRole('option', { name: '7 秒' }));
  await user.type(screen.getByTestId('composer-input'), '云缓慢移动');
  await user.click(screen.getByTestId('composer-submit'));
  await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({ model_id: 'wan22_cinema_i2v', resolution: '480p', duration_sec: 7 })));
  backend.dispose();
});

it('whole preference snapshots reach Gateway in order after rapid parameter changes', async () => {
  let finish!: (value: Record<string, unknown> | null) => void;
  const save = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(null);
  const backend: Pick<BackendAdapter, 'saveCreationPreferences'> = { saveCreationPreferences: save };
  saveModelPreferences('ordering-test', 'image', 'qwen21_stock_t2i', { aspectRatio: '1:1' }, backend);
  saveModelPreferences('ordering-test', 'image', 'qwen21_stock_t2i', { aspectRatio: '16:9' }, backend);
  expect(save).toHaveBeenCalledTimes(1);
  finish(null);
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]![0].image.models.qwen21_stock_t2i.aspectRatio).toBe('16:9');
});

it('Comfy errors identify GPU and reference recovery instead of dumping JSON', () => {
  expect(generationError(JSON.stringify([['execution_error', { exception_message: 'CUDA out of memory' }]]))).toContain('GPU 显存不足');
  expect(generationError('ASSET_NOT_FOUND: old-image')).toContain('重新选择图片');
  expect(generationError('Error')).toContain('重新编辑');
});

it('New creation requires a project name before composer use, and IME Enter never triggers submit', async () => {
  const user = userEvent.setup();
  const backend = adapter();
  const existing: CreationConversation = {
    conversation_id: 'conv-existing',
    title: '默认创作',
    is_default: 1,
    job_ids: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const rows = [existing];
  const createConv = vi.fn(async () => {
    const next: CreationConversation = {
      conversation_id: 'conv-lazy-created',
      title: '新对话',
      is_default: 0,
      job_ids: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    rows.unshift(next);
    return next;
  });
  Object.assign(backend, {
    listCreationConversations: vi.fn(async () => [...rows]),
    createCreationConversation: createConv,
  } satisfies Pick<BackendAdapter, 'listCreationConversations' | 'createCreationConversation'>);
  const submitSpy = vi.spyOn(backend, 'submitJob');

  setSavedViewMode('desktop');
  renderWithBackend(<App />, { route: '/work', adapter: backend });
  await screen.findByTestId('desktop-workbench');

  // Clicking new creation opens a naming gate without creating an empty project
  await user.click(screen.getByRole('button', { name: '新建创作' }));
  expect(createConv).not.toHaveBeenCalled();

  await user.type(screen.getByLabelText('项目名称'), '雪山项目');
  await user.click(screen.getByRole('button', { name: '创建项目', exact: true }));
  await waitFor(() => expect(createConv).toHaveBeenCalledTimes(1));
  const input = await screen.findByTestId('desktop-composer-input');
  await user.type(input, '雪山日出');

  // IME composition Enter must NOT trigger submit or create a conversation
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
  expect(submitSpy).not.toHaveBeenCalled();
  expect(createConv).toHaveBeenCalledTimes(1);

  // Real submit binds the job to the explicitly named project
  await user.click(screen.getByTestId('desktop-composer-submit'));
  await waitFor(() => expect(createConv).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(submitSpy).toHaveBeenCalledWith('generate_video', expect.objectContaining({ conversation_id: 'conv-lazy-created' })));
  backend.dispose();
});
