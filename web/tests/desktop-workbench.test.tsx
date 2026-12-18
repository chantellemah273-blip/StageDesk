import { mountPortalSilk } from '../src/components/work/portalSilk';
import { CanvasRepository } from '../src/modules/canvas/canvasRepository';
import { newCanvas } from '../src/modules/canvas/canvasModel';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { renderWithBackend } from './utils';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { resolveInitialViewMode, setSavedViewMode } from '../src/utils/viewMode';
import type { Job, BackendAdapter } from '../src/types/domain';
import { DesktopStream } from '../src/components/desktop/DesktopStream';
import { notifyAssetDeleted } from '../src/utils/assetChanges';

function fastAdapter(seedJobs = false) {
  return new MockBackendAdapter({
    seedJobs,
    jobStepMs: 20,
    mockJobDelayMs: 10,
    enableStorage: false,
    useNetworkLatency: false,
  });
}

describe('StageDesk Desktop Workbench V2', () => {
  it('hides library-deleted outputs immediately and keeps surviving outputs of a multi-output job', async () => {
    const adapter = fastAdapter();
    const at = '2026-11-29T00:00:00Z';
    const media = ['gone','keep'].map(asset_id => ({ asset_id, title: asset_id, kind: 'image' as const, url: `/${asset_id}.png`, created_at: at }));
    const job = { job_id: 'multi', type: 'generate_image', status: 'completed', created_at: at, updated_at: at, input: { prompt: 'multi-output' }, output_asset_ids: ['gone','keep'] } as Job;
    const props = { onExpandMedia: vi.fn(), onReEdit: vi.fn(), onRegenerate: vi.fn(), onMakeVideo: vi.fn(), onEditImage: vi.fn(), onUseAsReference: vi.fn(), onUpscale: vi.fn(), onSaveMedia: vi.fn(), onViewDetails: vi.fn(), onDeleteRecord: vi.fn(), onCancelJob: vi.fn() };
    renderWithBackend(<DesktopStream jobs={[job]} recentAssets={media} {...props} />, { adapter });
    expect(document.querySelector('img[src="/gone.png"]')).toBeInTheDocument();
    act(() => notifyAssetDeleted({ asset_id: 'gone' }));
    expect(document.querySelector('img[src="/gone.png"]')).not.toBeInTheDocument();
    expect(document.querySelector('img[src="/keep.png"]')).toBeInTheDocument();
    act(() => notifyAssetDeleted({ asset_id: 'keep' }));
    expect(screen.queryByTestId('desktop-turn-card')).not.toBeInTheDocument();
    expect(document.querySelector('img')).not.toBeInTheDocument();
    adapter.dispose();
  });
  beforeEach(() => {
    localStorage.clear();
    setSavedViewMode('desktop');
  });

  it('migrates v1 mobile caches once while preserving explicit URL overrides', () => {
    vi.stubEnv('MODE', 'development');
    const originalUrl = window.location.href;
    try {
      window.history.replaceState({}, '', '/work');
      localStorage.setItem('stagedesk_workbench_unified_studio_v1', '1');
      setSavedViewMode('mobile');
      expect(resolveInitialViewMode()).toBe('desktop');
      expect(localStorage.getItem('stagedesk_workbench_unified_studio_v2')).toBe('1');
      setSavedViewMode('mobile');
      expect(resolveInitialViewMode()).toBe('mobile');
      localStorage.removeItem('stagedesk_workbench_unified_studio_v2');
      window.history.replaceState({}, '', '/work?view=mobile');
      expect(resolveInitialViewMode()).toBe('mobile');
      expect(localStorage.getItem('stagedesk_workbench_unified_studio_v2')).toBeNull();
    } finally {
      window.history.replaceState({}, '', originalUrl);
      vi.unstubAllEnvs();
    }
  });

  it.each(['desktop', 'mobile'] as const)('%s portal gates creation by nonblank title, supports cancel, select and brand return', async mode => {
    setSavedViewMode(mode);
    const adapter: BackendAdapter & { dispose: () => void } = fastAdapter();
    let rows: import('../src/types/domain').CreationConversation[] = [];
    adapter.listCreationConversations = vi.fn(async () => rows);
    adapter.createCreationConversation = vi.fn(async title => {
      const c = { conversation_id: 'named-project', title: title!, is_default: 0, created_at: '2026-11-29', updated_at: '2026-11-29', job_ids: [] };
      rows = [c]; return c;
    });
    adapter.deleteCreationConversation = vi.fn(async id => { rows = rows.filter(c => c.conversation_id !== id); });
    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('workbench-portal')).toBeInTheDocument();
    expect(screen.queryByTestId('desktop-composer-dock')).not.toBeInTheDocument();
    expect(screen.queryByTestId('unified-composer')).not.toBeInTheDocument();
    const projects = screen.queryByTestId('canvas-projects');
    if (projects) {
      expect(within(projects).queryByRole('button', { name: '新建画布项目' })).not.toBeInTheDocument();
      expect(within(projects).queryByText('＋ 新建画布项目')).not.toBeInTheDocument();
    }
    const portal = screen.getByTestId('workbench-portal');
    expect(within(portal).getByTestId('portal-tendrils').tagName).toBe('CANVAS');
    expect(within(portal).queryByText('曜', { exact: true })).not.toBeInTheDocument();
    expect(portal.querySelector('.portal-reactor')).toBeNull();
    expect(within(portal).queryByText(/点击任意处触发光丝扩散/)).not.toBeInTheDocument();
    expect(within(portal).queryByRole('button', { name: /新建创作项目/ }) !== null).toBe(mode === 'mobile');
    expect(within(portal).queryByRole('button', { name: /新建无限画布/ }) !== null).toBe(mode === 'mobile');
    if (mode === 'desktop') {
      await userEvent.click(screen.getByTestId('nav-create'));
    } else await userEvent.click(within(portal).getByRole('button', { name: /新建创作项目/ }));
    let dialog = screen.getByRole('dialog', { name: '新建创作项目' });
    expect(within(dialog).getByLabelText('项目名称')).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: '创建项目' })).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('项目名称'), '   ');
    expect(within(dialog).getByRole('button', { name: '创建项目' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(adapter.createCreationConversation).not.toHaveBeenCalled();
    expect(screen.getByTestId('workbench-portal')).toBeInTheDocument();
    if (mode === 'desktop') await userEvent.click(screen.getByTestId('nav-create'));
    else await userEvent.click(screen.getByRole('button', { name: /新建创作项目/ }));
    dialog = screen.getByRole('dialog', { name: '新建创作项目' });
    await userEvent.type(within(dialog).getByLabelText('项目名称'), ' 星轨项目 ');
    await userEvent.click(within(dialog).getByRole('button', { name: '创建项目' }));
    await waitFor(() => expect(screen.queryByTestId('workbench-portal')).not.toBeInTheDocument());
    expect(adapter.createCreationConversation).toHaveBeenCalledWith('星轨项目');
    expect(screen.getByTestId(mode === 'desktop' ? 'desktop-composer-dock' : 'unified-composer')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: mode === 'desktop' ? 'StageDesk' : 'StageDesk · 工作台', exact: true }));
    expect(await screen.findByTestId('workbench-portal')).toBeInTheDocument();
    expect(within(screen.getByTestId('workbench-portal')).queryByText('继续探索')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('workbench-portal')).queryByRole('navigation', { name: '最近项目' })).not.toBeInTheDocument();
    if (mode === 'mobile') await userEvent.click(screen.getByRole('button', { name: '切换会话' }));
    await userEvent.click(screen.getByRole('button', { name: mode === 'desktop' ? '星轨项目' : /^星轨项目.*次创作/ }));
    await waitFor(() => expect(screen.queryByTestId('workbench-portal')).not.toBeInTheDocument());
    if (mode === 'desktop') {
      await userEvent.click(screen.getByRole('button', { name: '更多操作：星轨项目' }));
      await userEvent.click(screen.getByRole('button', { name: '删除对话', exact: true }));
      expect(screen.getByTestId('desktop-conversation-delete')).not.toHaveTextContent('共享资产会保留');
      expect(screen.getByRole('dialog', { name: '删除对话' })).toHaveTextContent('确定删除「星轨项目」吗？');
      expect(screen.getByTestId('desktop-conversation-delete-confirm')).toHaveTextContent('删除');
      await userEvent.click(screen.getByTestId('desktop-conversation-delete-confirm'));
    } else {
      await userEvent.click(screen.getByRole('button', { name: '切换会话' }));
      await userEvent.click(screen.getByRole('button', { name: '管理会话 星轨项目' }));
      await userEvent.click(screen.getByRole('button', { name: '删除会话', exact: true }));
      expect(screen.getByRole('dialog', { name: '删除对话' })).toHaveTextContent('确定删除「星轨项目」吗？');
      expect(screen.getByTestId('confirm-dialog-confirm')).toHaveTextContent('删除');
      await userEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    }
    expect(await screen.findByTestId('workbench-portal')).toBeInTheDocument();
    expect(screen.queryByTestId(mode === 'desktop' ? 'desktop-composer-dock' : 'unified-composer')).not.toBeInTheDocument();
    adapter.dispose();
  });

  it.each(['desktop', 'mobile'] as const)('%s hides tagged canvas jobs even if an old conversation explicitly contains their IDs', async mode => {
    setSavedViewMode(mode);
    const adapter: BackendAdapter & { dispose: () => void } = fastAdapter();
    const stamp = new Date().toISOString();
    const base = { type: 'generate_image' as const, status: 'failed' as const, progress: 0, output_asset_ids: [], created_at: stamp, updated_at: stamp, conversation_id: 'selected' };
    vi.spyOn(adapter, 'listJobs').mockResolvedValue([
      { ...base, job_id: 'chat-job', input: { prompt: '对话独立提示', quality: 'standard', count: 1, aspect_ratio: '3:4' } },
      { ...base, job_id: 'canvas-job', input: { prompt: '画布独立提示', quality: 'standard', count: 1, aspect_ratio: '3:4', source_surface: 'canvas', canvas_id: 'board' } },
    ]);
    adapter.listCreationConversations = vi.fn(async () => [{ conversation_id: 'selected', title: '项目', is_default: 1, job_ids: ['chat-job','canvas-job'], created_at: stamp, updated_at: stamp }]);
    renderWithBackend(<App />, { route: '/work?conversation=selected', adapter });
    expect(await screen.findByText('对话独立提示')).toBeInTheDocument();
    expect(screen.queryByText('画布独立提示')).not.toBeInTheDocument();
    adapter.dispose();
  });

  it('creates independent canvas projects, preserves chats, and reopens a specific saved project', async () => {
    const adapter: BackendAdapter & { dispose: () => void } = fastAdapter();
    const chats = [{ conversation_id: 'chat_existing', title: '已有聊天', is_default: 1, created_at: '2026-11-29T00:00:00Z', updated_at: '2026-11-29T00:00:00Z', job_ids: [] }];
    adapter.listCreationConversations = vi.fn(async () => chats);
    adapter.createCreationConversation = vi.fn();
    adapter.deleteCreationConversation = vi.fn();
    new CanvasRepository(false).cache({ ...newCanvas('saved_board'), title: '已存分镜' });
    renderWithBackend(<App />, { route: '/work', adapter });
    const sidebar = await screen.findByTestId('desktop-sidebar');
    const projects = within(sidebar).getByTestId('canvas-projects');
    expect(await within(projects).findByRole('button', { name: '已存分镜', exact: true })).toBeInTheDocument();
    await userEvent.click(within(sidebar).getByTestId('nav-canvas'));
    expect(screen.getByRole('dialog', { name: '新建画布项目' })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('项目名称'), '独立新项目');
    await userEvent.click(screen.getByRole('button', { name: '创建画布', exact: true }));
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toHaveValue('独立新项目'));
    const saved = (await new CanvasRepository(false).list()).find(p => p.title === '独立新项目');
    expect(saved?.id).toMatch(/^canvas_/);
    expect(await adapter.listCreationConversations!()).toEqual(chats);
    await userEvent.click(screen.getByRole('link', { name: '← 工作台' }));
    const independent = await screen.findByTestId('canvas-projects');
    expect(await within(independent).findByRole('button', { name: '独立新项目', exact: true })).toBeInTheDocument();
    const recent = screen.getByRole('region', { name: '对话与创作记录' });
    expect(await within(recent).findByText('已有聊天')).toBeInTheDocument();
    expect(adapter.createCreationConversation).not.toHaveBeenCalled();
    expect(adapter.deleteCreationConversation).not.toHaveBeenCalled();
    expect(within(recent).queryByText('独立新项目')).not.toBeInTheDocument();
    await userEvent.click(within(independent).getByRole('button', { name: '已存分镜', exact: true }));
    await waitFor(() => expect(screen.getByLabelText('画布标题')).toHaveValue('已存分镜'));
    adapter.dispose();
  });

  it('显式切换文生图后使用产品默认模型与 3:4', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter(false);
    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    expect(screen.getByTestId('composer-params-btn')).toHaveTextContent('3:4');
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));
    expect(screen.getByTestId('composer-model-btn')).toHaveTextContent('Qwen');
    expect(screen.getByTestId('composer-params-btn')).toHaveTextContent('3:4 · 高画质 · 1 张');
    expect(screen.getByTestId('composer-add-ref-btn')).toBeEnabled();
    expect(screen.getByTestId('composer-mode-btn')).toHaveTextContent('图片');
    await user.click(screen.getByTestId('composer-mode-btn'));
    expect(screen.queryByTestId('composer-tab-edit')).not.toBeInTheDocument();
    expect(await screen.findByTestId('composer-tab-image')).toHaveTextContent('图片');
    expect(screen.getByTestId('composer-tab-video')).toHaveTextContent('生成视频');
    adapter.dispose();
  });

  it('电脑版渲染完整桌面工作台架构：侧边栏、顶部栏、创作流与底部固定 Composer', async () => {
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });

    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));
    expect(screen.getByTestId('desktop-sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('desktop-header')).toBeInTheDocument();
    expect(screen.getByTestId('desktop-workbench-viewport')).toBeInTheDocument();
    expect(screen.getByTestId('desktop-composer-dock')).toBeInTheDocument();

    // 侧边栏包含 创作、资产库、任务、预设
    expect(screen.getByTestId('nav-create')).toBeInTheDocument();
    expect(screen.getByTestId('nav-assets')).toBeInTheDocument();
    expect(screen.getByTestId('nav-tasks')).toBeInTheDocument();
    expect(screen.getByTestId('nav-presets')).toBeInTheDocument();

    adapter.dispose();
  });

  it('工作台模式支持 手机版 / 电脑版 切换且记住选择', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });

    // 当前为电脑版
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));

    // 点击右上角更多菜单切换设备视图
    const moreBtn = screen.getByTestId('desktop-header-more-btn');
    await user.click(moreBtn);

    // 点击切换为手机版
    const switchMobileBtn = screen.getByTestId('switch-to-mobile');
    await user.click(switchMobileBtn);

    // 切换后渲染手机版页面
    expect(await screen.findByTestId('creator-page')).toBeInTheDocument();
    expect(localStorage.getItem('stagedesk_workbench_view_mode')).toBe('mobile');

    // 手机版将低频设备切换收在更多菜单中。
    await user.click(screen.getByTestId('mobile-header-more-btn'));
    const switchDesktopBtn = screen.getByTestId('switch-desktop-mode');
    await user.click(switchDesktopBtn);

    // 切换回电脑版
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));
    expect(localStorage.getItem('stagedesk_workbench_view_mode')).toBe('desktop');

    adapter.dispose();
  });

  it('生成流：Prompt 默认折叠，只展示一行摘要，点击展开完整参数', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();

    // 提交一个已完成的任务
    const completedJob = await adapter.submitJob('generate_image', {
      prompt: '修仙界，宗门天才，黑红古风，深邃星空，电影质感写实，白发少年手持长剑',
      quality: 'hd',
      aspect_ratio: '3:4',
      count: 1,
      model_id: 'qwen21_stock_t2i',
    });

    renderWithBackend(<App />, { route: '/work', adapter });

    expect(await screen.findByTestId('desktop-turn-card')).toBeInTheDocument();

    // 视觉主体是图片
    expect(screen.getByTestId('turn-card-hero')).toBeInTheDocument();

    // 默认折叠：一行摘要存在
    const promptLine = screen.getByTestId('turn-card-prompt-summary');
    expect(promptLine).toHaveTextContent(/修仙界/);

    // 参数展开面板默认不显示
    expect(screen.queryByTestId('turn-card-expanded-params')).not.toBeInTheDocument();

    // 点击展开 Prompt 与参数
    const toggleBtn = screen.getByTestId('turn-card-toggle-params');
    await user.click(toggleBtn);

    // 展开后显示完整 Prompt 和参数
    const expanded = await screen.findByTestId('turn-card-expanded-params');
    expect(promptLine).toHaveTextContent('白发少年手持长剑');
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(expanded).toHaveTextContent('3:4');
    expect(expanded).toHaveTextContent('高画质');

    adapter.dispose();
  });

  it('重新编辑：点击后将历史参数完整恢复到底部 Composer，显示正在编辑提示，新生成不覆盖旧记录', async () => {
    const user = userEvent.setup();
    const adapter = new MockBackendAdapter({
      seedJobs: false,
      jobStepMs: 80,
      mockJobDelayMs: 30,
      enableStorage: false,
      useNetworkLatency: false,
    });

    await adapter.submitJob('generate_image', {
      prompt: '修仙界宗门天才',
      quality: 'hd',
      aspect_ratio: '3:4',
      count: 1,
      model_id: 'qwen21_stock_t2i',
    });

    renderWithBackend(<App />, { route: '/work', adapter });

    const cards = await screen.findAllByTestId('desktop-turn-card');
    const targetCard = cards.find((c) => c.textContent?.includes('修仙界宗门天才')) ?? cards[0];

    // 点击重新编辑
    const reEditBtn = within(targetCard).getByTestId('turn-card-reedit');
    await user.click(reEditBtn);

    // Composer 顶部显示轻量编辑条
    const reEditBar = await screen.findByTestId('composer-reedit-bar');
    expect(reEditBar).toHaveTextContent('正在编辑历史生成');
    expect(reEditBar).toHaveTextContent('修仙界宗门天才');

    // Composer 输入框恢复原 Prompt
    const composerInput = screen.getByTestId('desktop-composer-input');
    expect(composerInput).toHaveValue('修仙界宗门天才');

    // 比例和画质恢复
    expect(screen.getByTestId('composer-params-btn')).toHaveTextContent('3:4');
    expect(screen.getByTestId('composer-params-btn')).toHaveTextContent('高画质');

    // 修改 Prompt 并生成
    await user.clear(composerInput);
    await user.type(composerInput, '宗门女疯子站在山门前');
    await user.click(screen.getByTestId('desktop-composer-submit'));

    // 生成后编辑栏退出
    expect(screen.queryByTestId('composer-reedit-bar')).not.toBeInTheDocument();

    // 立即出现新任务的渲染卡，证明生成了新 Generation Turn
    expect(await screen.findByTestId('desktop-rendering-card')).toBeInTheDocument();

    // 新任务完成后结果流中两张记录卡并存，旧记录保持不变
    await waitFor(
      () => {
        const allCards = screen.getAllByTestId('desktop-turn-card');
        expect(allCards.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 3000 },
    );

    adapter.dispose();
  });

  it('历史 Krea Turbo Re-edit 保留 Turbo 快照，但新模型菜单隐藏 Turbo', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter(false);
    await adapter.submitJob('generate_image', {
      prompt: '历史 Turbo 人像', quality: 'hd', aspect_ratio: '16:9', count: 1, model_id: 'krea2_turbo',
    });
    renderWithBackend(<App />, { route: '/work', adapter });

    const card = await screen.findByTestId('desktop-turn-card');
    await user.click(within(card).getByTestId('turn-card-reedit'));
    await screen.findByTestId('composer-reedit-bar');
    expect(screen.getByTestId('composer-model-btn')).toHaveTextContent('Krea 2 Turbo');
    expect(screen.getByTestId('composer-params-btn')).toHaveTextContent('16:9');

    await user.click(screen.getByTestId('composer-model-btn'));
    const modelMenu = await screen.findByTestId('composer-model-dropdown');
    expect(within(modelMenu).queryByText('Krea 2 Turbo')).toBeNull();
    await user.click(screen.getByTestId('composer-model-btn'));
    const input = screen.getByTestId('desktop-composer-input');
    await user.type(input, ' 重新生成');
    await user.click(screen.getByTestId('desktop-composer-submit'));
    await waitFor(async () => {
      const jobs = await adapter.listJobs();
      const reproduced = jobs.find((job) => job.type === 'generate_image' && 'prompt' in job.input && job.input.prompt.includes('历史 Turbo 人像'));
      expect(reproduced?.input).toMatchObject({ model_id: 'krea2_turbo', aspect_ratio: '16:9' });
    });
    adapter.dispose();
  });

  it('重新编辑历史视频：恢复视频模式、首帧、提示词、比例与模型参数', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter(false);

    // 上传首帧图片
    const frameAsset = await adapter.uploadAsset(
      new File(['dummy_video_first_frame'], 'frame.png', { type: 'image/png' }),
      'image',
    );

    // 提交历史视频任务
    await adapter.submitJob('generate_video', {
      prompt: '红衣少女在竹林中舞剑，微风拂动发丝',
      quality: 'hd',
      aspect_ratio: '9:16',
      source_asset_id: frameAsset.asset_id,
      model_id: 'minimax_h3_standard',
    });

    renderWithBackend(<App />, { route: '/work', adapter });

    const card = await screen.findByTestId('desktop-turn-card');
    expect(card).toBeInTheDocument();

    // 点击视频卡片上的“重新编辑”按钮
    const reEditBtn = within(card).getByTestId('turn-card-reedit');
    await user.click(reEditBtn);

    // 验证 Composer 完整恢复视频模式及参数
    await screen.findByTestId('composer-reedit-bar');
    expect(screen.getByTestId('composer-mode-btn')).toHaveTextContent('生成视频');
    expect(screen.getByTestId('desktop-composer-input')).toHaveValue('红衣少女在竹林中舞剑，微风拂动发丝');
    expect(screen.queryByTestId('composer-model-btn')).toBeNull();
    expect(screen.getByTestId('composer-params-btn')).toHaveTextContent('9:16 · 360P · 5s');

    // 验证首帧已恢复展示在参考图条
    expect(screen.getByTestId('composer-refs-strip')).toBeInTheDocument();
    expect(screen.getByText('首帧')).toBeInTheDocument();

    // 修改并提交新任务
    const input = screen.getByTestId('desktop-composer-input');
    await user.type(input, '，剑气化作白龙');
    await user.click(screen.getByTestId('desktop-composer-submit'));

    await waitFor(async () => {
      const jobs = await adapter.listJobs();
      const newVideoJob = jobs.find(
        (job) => job.type === 'generate_video' && 'prompt' in job.input && job.input.prompt.includes('白龙'),
      );
      expect(newVideoJob).toBeDefined();
      expect(newVideoJob?.input).toMatchObject({
        aspect_ratio: '9:16',
        source_asset_id: frameAsset.asset_id,
        model_id: 'wan22_cinema_i2v',
      });
    });

    adapter.dispose();
  });

  it('再次生成：不进入编辑状态，直接调用后端抽卡生成新任务', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();

    await adapter.submitJob('generate_image', {
      prompt: '修仙界神秘符文',
      quality: 'standard',
      aspect_ratio: '16:9',
      count: 1,
    });

    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-turn-card')).toBeInTheDocument();

    // 点击再次生成
    const regenBtn = screen.getAllByTestId('turn-card-regenerate')[0];
    await user.click(regenBtn);

    // 不进入编辑状态
    expect(screen.queryByTestId('composer-reedit-bar')).not.toBeInTheDocument();

    // 任务列表中产生新任务
    const jobs = await adapter.listJobs();
    expect(jobs.length).toBeGreaterThanOrEqual(2);

    adapter.dispose();
  });

  it('提交后排队态使用紧凑状态行，保留目标比例与取消操作', async () => {
    const user = userEvent.setup();
    const slowAdapter = new MockBackendAdapter({
      seedJobs: false,
      jobStepMs: 15000, // 慢速模拟生成中
      enableStorage: false,
      useNetworkLatency: false,
    });

    renderWithBackend(<App />, { route: '/work', adapter: slowAdapter });
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));

    // 在 Composer 中输入并提交
    const input = screen.getByTestId('desktop-composer-input');
    await user.type(input, '正在显影的玄幻画面');

    // 切换到 1:1，验证实际卡片跟随用户选定比例
    await user.click(screen.getByTestId('composer-params-btn'));
    const ratioOption = await screen.findByTestId('composer-ratio-1:1');
    await user.click(ratioOption);

    // 点击生成
    await user.click(screen.getByTestId('desktop-composer-submit'));

    // 立即出现渲染卡片
    const renderingCard = await screen.findByTestId('desktop-rendering-card');
    expect(renderingCard).toBeInTheDocument();

    // 排队保留目标比例信息，但不创建空白作品画布。
    expect(renderingCard.querySelector('.desktop-rendering-card__canvas')).toBeNull();
    expect(renderingCard.querySelector('.desktop-rendering-card__compact')).toHaveAttribute('data-ratio', '1:1');

    // 包含停止按钮
    const cancelBtn = within(renderingCard).getByTestId('rendering-card-cancel');
    expect(cancelBtn).toBeInTheDocument();

    // 点击停止
    await user.click(cancelBtn);
    expect(await screen.findByTestId('desktop-stream-empty')).toBeInTheDocument();
    expect(screen.getByTestId('desktop-workbench')).toHaveClass('is-empty');
    expect(renderingCard).not.toBeInTheDocument();

    slowAdapter.dispose();
  });

  it.each([false, true])('桌面取消后移除生成卡并保留失败与审计记录（独立隐藏能力 %s）', async canHideCreationRecord => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    Object.assign(adapter, { capabilities: { hide_creation_record_only: canHideCreationRecord } });
    const stamp = '2026-11-30T00:00:00Z';
    const queued: Job = { job_id: 'queued', type: 'generate_image', status: 'queued', progress: 0, input: { prompt: '待取消的画面' }, output_asset_ids: [], created_at: stamp, updated_at: stamp };
    const failed: Job = { ...queued, job_id: 'failed', status: 'failed', input: { prompt: '失败的画面' }, error: '采样失败' };
    vi.spyOn(adapter, 'listJobs').mockImplementation(async () => [{ ...queued }, failed]);
    vi.spyOn(adapter, 'cancelJob').mockImplementation(async () => {
      queued.status = 'cancelled';
      return { ...queued };
    });
    const hide = vi.spyOn(adapter, 'hideJobRecord').mockResolvedValue(true);

    renderWithBackend(<App />, { route: '/work', adapter });
    const cancelButton = await screen.findByTestId('rendering-card-cancel');
    expect(screen.getByTestId('desktop-stream')).toHaveAttribute('data-layout', 'grid');
    await user.click(cancelButton);

    await waitFor(() => expect(screen.getByTestId('desktop-stream')).toHaveAttribute('data-layout', 'spotlight'));
    expect(screen.getAllByTestId('desktop-rendering-card')).toHaveLength(1);
    expect(screen.queryByText('待取消的画面')).not.toBeInTheDocument();
    const failedState = screen.getByTestId('rendering-card-failed');
    expect(failedState).toHaveTextContent('采样失败');
    expect(within(failedState).getByRole('button', { name: '再次生成' })).toBeInTheDocument();
    if (canHideCreationRecord) await waitFor(() => expect(hide).toHaveBeenCalledWith(queued.job_id));
    else expect(hide).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('nav-tasks'));
    const modal = await screen.findByTestId('desktop-tasks-modal');
    expect(within(modal).getByText('待取消的画面')).toBeInTheDocument();
    expect(within(modal).getByText('已取消')).toBeInTheDocument();
    adapter.dispose();
  });

  it('图片到视频：结果卡菜单中点击做视频，无缝进入视频 Composer 并把原图设为首帧', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();

    await adapter.submitJob('generate_image', {
      prompt: '剑仙立于云端',
      quality: 'hd',
      aspect_ratio: '16:9',
      count: 1,
    });

    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-turn-card')).toBeInTheDocument();

    // 打开编辑下拉菜单
    const editDropdown = screen.getByTestId('turn-card-more-dropdown');
    await user.click(editDropdown);

    // 点击做视频
    const makeVideoBtn = screen.getByTestId('turn-card-action-video');
    await user.click(makeVideoBtn);

    // Composer 模式自动切换为视频
    expect(screen.getByTestId('composer-mode-btn')).toHaveTextContent('生成视频');

    // 首帧图片已挂载
    const refsStrip = await screen.findByTestId('composer-refs-strip');
    expect(refsStrip).toHaveTextContent('首帧');

    // 提交按钮变为“生成视频”
    expect(screen.getByTestId('desktop-composer-submit')).toHaveAttribute('aria-label', '生成视频');

    adapter.dispose();
  });

  it('查看详情：从操作菜单打开详情弹窗，展示技术信息而不污染主界面', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();

    await adapter.submitJob('generate_image', {
      prompt: '灵气复苏的古树',
      quality: 'hd',
      aspect_ratio: '1:1',
      count: 1,
      model_id: 'qwen21_stock_t2i',
    });

    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-turn-card')).toBeInTheDocument();

    // 打开更多菜单
    const moreDropdown = screen.getByTestId('turn-card-more-dropdown');
    await user.click(moreDropdown);

    // 点击查看详情
    const detailsBtn = screen.getByTestId('turn-card-action-details');
    await user.click(detailsBtn);

    // 详情弹窗出现
    const modal = await screen.findByTestId('desktop-details-modal');
    expect(modal).toBeInTheDocument();
    expect(modal).toHaveTextContent('任务 ID');
    expect(modal).toHaveTextContent('qwen21_stock_t2i');

    adapter.dispose();
  });

  it('统一任务队列：连续提交任务不锁 Composer，FIFO 排队显示队列位次与 GPU 状态', async () => {
    const user = userEvent.setup();
    const adapter = new MockBackendAdapter({
      seedJobs: false,
      jobStepMs: 600,
      mockJobDelayMs: 10,
      enableStorage: false,
      useNetworkLatency: false,
    });

    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));

    const input = screen.getByTestId('desktop-composer-input');
    const submitBtn = screen.getByTestId('desktop-composer-submit');

    // 提交任务 1：修仙女剑客
    await user.clear(input);
    await user.type(input, '修仙女剑客');
    await user.click(submitBtn);

    // 任务 1 进入 running
    expect(await within(screen.getByTestId('desktop-workbench-viewport')).findByText('修仙女剑客')).toBeInTheDocument();
    expect(await screen.findByTestId('rendering-card-stop')).toBeInTheDocument();

    // 关键：Composer 不会被 gpuBusy 锁定，提交按钮变为“加入队列”
    expect(input).not.toBeDisabled();
    expect(submitBtn).toHaveAttribute('aria-label', '加入队列');

    // 提交任务 2：魔教圣女
    await user.clear(input);
    await user.type(input, '魔教圣女');
    await user.click(submitBtn);

    // 任务 2 出现，进入 queued，显示排队中 · 第 1 位
    expect(await within(screen.getByTestId('desktop-workbench-viewport')).findByText('魔教圣女')).toBeInTheDocument();
    expect(await screen.findByText('排队中 · 第 1 位')).toBeInTheDocument();

    // 提交任务 3：宗门大殿
    await user.clear(input);
    await user.type(input, '宗门大殿');
    await user.click(submitBtn);

    // 任务 3 出现，进入 queued，显示排队中 · 前面还有 1 个任务
    expect(await within(screen.getByTestId('desktop-workbench-viewport')).findByText('宗门大殿')).toBeInTheDocument();
    expect(await screen.findByText('排队中 · 前面还有 1 个任务')).toBeInTheDocument();

    // 顶部任务按钮显示排队与生成任务数量徽标 (1 running + 2 queued = 3)
    const tasksBtn = screen.getByTestId('header-nav-tasks');
    expect(tasksBtn).toBeInTheDocument();
    const tasksBadge = screen.getByTestId('header-tasks-badge');
    expect(tasksBadge).toHaveTextContent('3');

    adapter.dispose();
  });

  it('统一任务队列：定向取消排队中任务不影响运行任务；停止运行任务自动激活下一条', async () => {
    const user = userEvent.setup();
    const adapter = new MockBackendAdapter({
      seedJobs: false,
      jobStepMs: 600,
      mockJobDelayMs: 10,
      enableStorage: false,
      useNetworkLatency: false,
    });

    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));

    const input = screen.getByTestId('desktop-composer-input');
    const submitBtn = screen.getByTestId('desktop-composer-submit');

    // 提交 A (running)
    await user.clear(input);
    await user.type(input, '任务A');
    await user.click(submitBtn);
    expect(await within(screen.getByTestId('desktop-workbench-viewport')).findByText('任务A')).toBeInTheDocument();

    // 提交 B (queued 1)
    await user.clear(input);
    await user.type(input, '任务B');
    await user.click(submitBtn);
    expect(await within(screen.getByTestId('desktop-workbench-viewport')).findByText('任务B')).toBeInTheDocument();

    // 提交 C (queued 2)
    await user.clear(input);
    await user.type(input, '任务C');
    await user.click(submitBtn);
    expect(await within(screen.getByTestId('desktop-workbench-viewport')).findByText('任务C')).toBeInTheDocument();

    // 等待 A 进入 running 态后再定向取消 C
    await screen.findByTestId('rendering-card-stop');
    const cancelButtons = screen.getAllByTestId('rendering-card-cancel');
    expect(cancelButtons.length).toBe(2); // B 和 C 都有取消按钮
    await user.click(cancelButtons[1]); // 取消 C

    // 检查 C 被取消，但 A 仍然在 running，B 依然在 queued
    await waitFor(() => {
      const remainingCancels = screen.getAllByTestId('rendering-card-cancel');
      expect(remainingCancels.length).toBe(1); // 仅剩 B
    });

    // 停止运行中的 A
    const stopBtn = screen.getByTestId('rendering-card-stop');
    await user.click(stopBtn);

    // A 被停止后，B 自动从 queued 晋升为 running（具有 stop 按钮）
    await waitFor(() => {
      expect(screen.getByTestId('rendering-card-stop')).toBeInTheDocument();
      // B 现在正在运行
      expect(screen.queryByText('排队中 · 第 1 位')).not.toBeInTheDocument();
    });

    adapter.dispose();
  });

  it('空闲时隐藏顶部重复任务入口，侧边栏仍可打开任务弹窗', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();

    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));

    // 空闲时不重复导航，仍保留侧栏入口。
    expect(screen.queryByTestId('header-nav-tasks')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('nav-tasks'));

    // 任务弹窗打开
    expect(await screen.findByTestId('desktop-tasks-modal')).toBeInTheDocument();
    expect(screen.getByText('统一生成任务队列')).toBeInTheDocument();

    // 关闭弹窗
    const closeBtn = screen.getByTestId('desktop-tasks-modal-close');
    await user.click(closeBtn);
    expect(screen.queryByTestId('desktop-tasks-modal')).not.toBeInTheDocument();

    // 点击侧边栏任务按钮也能打开
    const navTasks = screen.getByTestId('nav-tasks');
    await user.click(navTasks);
    expect(await screen.findByTestId('desktop-tasks-modal')).toBeInTheDocument();

    adapter.dispose();
  });

  it('竖图单图使用作品流，Prompt 先于作品且不再左右分栏', async () => {
    const adapter = fastAdapter();

    // 竖图单图也沿统一内容轴展示。
    await adapter.submitJob('generate_image', {
      prompt: '古风女剑仙孤傲立于崖顶',
      quality: 'hd',
      aspect_ratio: '3:4',
      count: 1,
    });

    renderWithBackend(<App />, { route: '/work', adapter });
    const turnCard = await screen.findByTestId('desktop-turn-card');
    expect(turnCard).not.toHaveClass('is-split');
    expect(screen.getByTestId('turn-card-prompt-summary').compareDocumentPosition(screen.getByTestId('turn-card-hero')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    adapter.dispose();
  });
});

it.each([false, true])('portal silk renderer bounds concurrent diffusion, responds to telemetry and cleans up (reduced motion: %s)', reduced => {
  const canvas = document.createElement('canvas'), host = document.createElement('section');
  const button = document.createElement('button'); host.append(canvas, button); document.body.append(host);
  Object.defineProperties(host, { clientWidth: { value: 900 }, clientHeight: { value: 700 } });
  const strokeStyles: (string | CanvasGradient)[] = [];
  const gradient = () => ({ addColorStop: vi.fn() });
  const context = {
    setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
    stroke: vi.fn(() => { strokeStyles.push(context.strokeStyle); }), arc: vi.fn(), fill: vi.fn(), fillRect: vi.fn(),
    createRadialGradient: vi.fn(gradient), createLinearGradient: vi.fn(gradient), strokeStyle: '' as string | CanvasGradient,
  };
  const getContext = vi.spyOn(canvas, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  let next: FrameRequestCallback | undefined, now = 0, generating = false;
  const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { next = callback; return 1; });
  const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  const time = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const media = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: reduced, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaQueryList);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let dispose: (() => void) | undefined;
  try {
    dispose = mountPortalSilk(canvas, host, () => generating);
    const idleStrokes = context.stroke.mock.calls.length;
    expect(idleStrokes).toBeGreaterThan(100);
    expect(context.createLinearGradient).toHaveBeenCalledTimes(13);
    expect(context.arc.mock.calls.length).toBeGreaterThan(23); // Motes, sculpture tips and shuttle heads.
    expect(raf.mock.calls.length > 0).toBe(!reduced);
    const pulseAlpha = () => Number(strokeStyles.find(style => typeof style === 'string' && style.startsWith('hsla(202,32%,'))?.toString().split(',').at(-1)?.slice(0, -1));
    const idleAlpha = pulseAlpha();
    context.stroke.mockClear();
    button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    expect(context.stroke).not.toHaveBeenCalled();
    generating = true;
    strokeStyles.length = 0;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(context.stroke).toHaveBeenCalledTimes(idleStrokes);
    expect(pulseAlpha()).toBeCloseTo(idleAlpha * 1.2);
    context.stroke.mockClear();
    for (let i = 0; i < 12; i++) host.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 450, clientY: 350, bubbles: true }));
    if (!reduced) { context.stroke.mockClear(); now = 1500; next!(now); }
    expect(context.stroke.mock.calls.length).toBeGreaterThan(idleStrokes);
    if (!reduced) expect(context.stroke.mock.calls.length).toBeLessThanOrEqual(idleStrokes + 8 * 5 * 15 * 2);
    dispose(); dispose = undefined;
    context.stroke.mockClear();
    host.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    expect(context.stroke).not.toHaveBeenCalled();
  } finally {
    dispose?.(); host.remove(); getContext.mockRestore(); raf.mockRestore(); cancel.mockRestore(); time.mockRestore(); media.mockRestore(); hidden.mockRestore(); vi.unstubAllGlobals();
  }
});
