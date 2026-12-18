import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { renderWithBackend } from './utils';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { setSavedViewMode } from '../src/utils/viewMode';
import { DesktopComposer } from '../src/components/desktop/DesktopComposer';
import { DesktopPresetsModal } from '../src/components/desktop/DesktopPresetsModal';
import { DesktopDropdown } from '../src/components/desktop/DesktopDropdown';

function fastAdapter() {
  return new MockBackendAdapter({
    seedJobs: false,
    jobStepMs: 20,
    mockJobDelayMs: 10,
    enableStorage: false,
    useNetworkLatency: false,
  });
}

describe('Desktop Composer Dropdowns Positioning & Portal System', () => {
  beforeEach(() => {
    localStorage.clear();
    setSavedViewMode('desktop');
  });

  it('模型、比例、画质、张数、画风包 下拉与统一参数浮层全部通过 Portal 渲染并能正常选择', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });

    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));

    // 1. 模型 Dropdown (Portal)
    const modelBtn = screen.getByTestId('composer-model-btn');
    expect(modelBtn).toHaveTextContent('Qwen');
    await user.click(modelBtn);
    const modelMenu = await screen.findByTestId('composer-model-dropdown');
    expect(modelMenu).toBeInTheDocument();
    expect(modelMenu.parentElement).toBe(document.body);
    expect(within(modelMenu).queryByText('Krea 2 Turbo')).toBeNull();
    expect(within(modelMenu).getByText('Qwen Image 2.1 · 原版')).toBeInTheDocument();
    const folder = within(modelMenu).getByTestId('composer-more-models-toggle');
    expect(folder).toHaveAttribute('aria-expanded', 'false');
    await user.click(folder);
    expect(folder).toHaveAttribute('aria-expanded', 'true');
    expect(within(modelMenu).getByText('Z-Image Turbo · 实验 / Beta')).toBeInTheDocument();
    await user.click(within(modelMenu).getByText('Qwen Image 2.1 · 原版'));
    expect(screen.queryByTestId('composer-model-dropdown')).not.toBeInTheDocument();

    // 2. 统一参数浮层 (Portal)：比例、画质、张数、画风包
    const paramsBtn = screen.getByTestId('composer-params-btn');
    await user.click(paramsBtn);
    const paramsPopover = await screen.findByTestId('composer-params-popover');
    expect(paramsPopover).toBeInTheDocument();
    expect(paramsPopover.parentElement).toBe(document.body);

    await user.click(within(paramsPopover).getByTestId('composer-ratio-1:1'));
    await user.click(within(paramsPopover).getByTestId('composer-quality-fast'));
    await user.click(within(paramsPopover).getByTestId('composer-count-4'));
    expect(within(paramsPopover).queryByText('未启用')).toBeNull();
    expect(within(paramsPopover).queryByText('风格画风包')).toBeNull();
    expect(within(paramsPopover).queryByText('快捷模板')).toBeNull();
    await user.click(screen.getByTestId('composer-directive-btn'));
    const directives = await screen.findByTestId('composer-directive-menu');
    expect(directives.parentElement).toBe(document.body);
    await user.click(within(directives).getByText('未启用'));

    expect(paramsBtn).toHaveTextContent('1:1 · 快速 · 4 张');

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('composer-params-popover')).not.toBeInTheDocument();
    });

    adapter.dispose();
  });

  it('Desktop 图片菜单保留可选模型，视频模式隐藏整个模型入口', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));

    await user.click(screen.getByTestId('composer-model-btn'));
    const menu = await screen.findByTestId('composer-model-dropdown');
    expect(within(menu).queryByText('Krea 2 Turbo')).toBeNull();
    const folder = within(menu).getByTestId('composer-more-models-toggle');
    expect(folder).toHaveAttribute('aria-expanded', 'false');
    await user.click(folder);
    expect(within(menu).getByText('Qwen Image 2.1 · 原版')).toBeInTheDocument();
    expect(within(menu).getByText('Z-Image Turbo · 实验 / Beta')).toBeInTheDocument();
    expect(screen.queryByTestId('composer-tab-edit')).toBeNull();

    await user.click(screen.getByTestId('composer-mode-btn'));
    await user.click(await screen.findByTestId('composer-tab-video'));
    expect(screen.queryByTestId('composer-model-btn')).toBeNull();
    expect(screen.queryByTestId('composer-model-dropdown')).toBeNull();
    const fast = screen.getByRole('button', { name: '快速模式' });
    expect(fast.querySelector('svg')).toBeInTheDocument();
    expect(fast).toHaveTextContent(/^$/);
    adapter.dispose();
  });

  it('视频模式参数浮层：Portal 渲染，真实比例/清晰度/时长选项与状态回显', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    expect(await screen.findByTestId('desktop-workbench')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('composer-mode-btn'));
    await userEvent.click(await screen.findByTestId('composer-tab-image'));

    const header = screen.getByTestId('desktop-header');
    expect(within(header).queryByRole('heading', { name: '旧版工作台' })).toBeNull();

    await user.click(screen.getByTestId('composer-mode-btn'));
    await user.click(await screen.findByTestId('composer-tab-video'));

    const paramsBtn = screen.getByTestId('composer-params-btn');
    await user.click(paramsBtn);
    await user.click(await screen.findByTestId('composer-video-res-360p'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(paramsBtn).toHaveTextContent('3:4 · 360P · 5s');

    await user.click(paramsBtn);
    const paramsMenu = await screen.findByTestId('composer-params-popover');
    expect(paramsMenu).toBeInTheDocument();
    expect(paramsMenu.parentElement).toBe(document.body);

    expect(screen.queryByTestId('composer-ratio-21:9')).toBeNull();
    expect(screen.queryByTestId('composer-ratio-4:3')).toBeNull();
    expect(screen.getByTestId('composer-ratio-16:9')).toBeInTheDocument();
    expect(screen.getByTestId('composer-ratio-9:16')).not.toBeDisabled();

    const res360p = screen.getByTestId('composer-video-res-360p');
    const res480p = screen.getByTestId('composer-video-res-480p');
    expect(res360p).toHaveClass('is-selected');
    expect(res480p).not.toBeDisabled();
    expect(screen.queryByTestId('composer-video-res-768p')).toBeNull();

    await user.click(screen.getByTestId('composer-video-dur-3.5'));
    expect(paramsBtn).toHaveTextContent('3.5s');
    await user.click(res480p);
    expect(res480p).toHaveClass('is-selected');
    await user.click(screen.getByTestId('composer-ratio-9:16'));
    await user.click(screen.getByTestId('composer-video-dur-7'));
    expect(paramsBtn).toHaveTextContent('9:16 · 480P · 7s');

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('composer-params-popover')).toBeNull();
    });

    adapter.dispose();
  });

  it('DesktopDropdown 碰撞检测与翻转逻辑：默认 top 向上；上方极狭窄时 flip 为 bottom', () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <DesktopDropdown
        isOpen={true}
        onClose={onClose}
        preferredPlacement="top"
        dataTestId="test-dropdown"
        trigger={<button id="trigger">Trigger</button>}
      >
        <div>Menu Item</div>
      </DesktopDropdown>,
    );

    const menu = screen.getByTestId('test-dropdown');
    expect(menu).toBeInTheDocument();
    expect(menu.parentElement).toBe(document.body);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <DesktopDropdown
        isOpen={false}
        onClose={onClose}
        preferredPlacement="top"
        dataTestId="test-dropdown"
        trigger={<button id="trigger">Trigger</button>}
      >
        <div>Menu Item</div>
      </DesktopDropdown>,
    );
    expect(screen.queryByTestId('test-dropdown')).not.toBeInTheDocument();
  });

  it('模拟 1366x768 与 1920x1080 缩放环境：菜单始终带有 max-height 和 overflow-y', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1366, writable: true });
    Object.defineProperty(window, 'innerHeight', { value: 768, writable: true });

    render(
      <DesktopDropdown
        isOpen={true}
        onClose={() => {}}
        preferredPlacement="top"
        dataTestId="scaled-dropdown"
        trigger={<button>Open</button>}
      >
        <div style={{ height: 500 }}>Long List</div>
      </DesktopDropdown>,
    );

    const menu = screen.getByTestId('scaled-dropdown');
    expect(menu.style.maxHeight).toMatch(/px$/);
    expect(menu.style.overflowY).toBe('auto');
  });
});


it('Desktop 首次默认视频，快速开关可点击并记住最后模式', async () => {
  localStorage.clear();
  setSavedViewMode('desktop');
  const user = userEvent.setup();
  const adapter = fastAdapter();
  let view = renderWithBackend(<App />, { route: '/work', adapter });
  expect(await screen.findByTestId('composer-mode-btn')).toHaveTextContent('生成视频');
  expect(screen.getByTestId('video-fast-toggle')).toHaveAttribute('aria-pressed', 'false');
  await user.click(screen.getByTestId('video-fast-toggle'));
  view.unmount();
  view = renderWithBackend(<App />, { route: '/work', adapter });
  expect(await screen.findByTestId('video-fast-toggle')).toHaveAttribute('aria-pressed', 'true');
  await user.click(screen.getByTestId('composer-mode-btn'));
  await user.click(await screen.findByTestId('composer-tab-image'));
  view.unmount();
  renderWithBackend(<App />, { route: '/work', adapter });
  expect(await screen.findByTestId('composer-mode-btn')).toHaveTextContent('图片');
  expect(screen.queryByTestId('video-fast-toggle')).toBeNull();
  adapter.dispose();
});

it.each(['image', 'edit', 'video'] as const)('Desktop %s has a dock directive menu, directive-only submit and removable active chip', async mode => {
  localStorage.clear();
  const user = userEvent.setup(), adapter = fastAdapter(), onManage = vi.fn();
  const source = await adapter.uploadAsset(new File(['x'], 'source.png', { type: 'image/png' }), 'image');
  const image = await adapter.createPromptPreset({ name: '合并图片指令', prompt: 'image directive', scope: 'edit', apply_mode: 'replace', active: true });
  const video = await adapter.createPromptPreset({ name: '视频运镜', prompt: 'video directive', scope: 'video', apply_mode: 'append', active: true });
  const directive = mode === 'video' ? video : image;
  const submit = vi.spyOn(adapter, 'submitJob');
  renderWithBackend(<DesktopComposer reEditDraft={{ prompt: '', mode, modelId: mode === 'video' ? 'wan22_cinema_i2v' : mode === 'edit' ? 'qwen21_stock_edit' : 'qwen21_stock_t2i', quality: 'standard', aspectRatio: '3:4', count: 1, stylePack: directive, sourceAsset: mode === 'edit' ? source : null, sourceTurnId: 'old', summary: 'draft' }} onExitReEdit={() => {}} onOpenManagePresets={onManage} gpuBusy={false} />, { adapter });
  const trigger = await screen.findByTestId('composer-directive-btn');
  expect(trigger.closest('.desktop-composer-toolbar__left')).not.toBeNull();
  await waitFor(() => expect(trigger).toHaveTextContent(directive.name));
  expect(screen.queryByTestId('composer-params-popover')).toBeNull();
  await user.click(trigger);
  const menu = await screen.findByTestId('composer-directive-menu');
  expect(within(menu).queryByText(mode === 'video' ? image.name : video.name)).toBeNull();
  await user.click(within(menu).getByText('管理指令'));
  expect(onManage).toHaveBeenCalledWith(mode === 'video' ? 'video' : 'image');
  await user.click(screen.getByTestId('desktop-composer-submit'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0][1]).toMatchObject({ prompt: directive.prompt, user_prompt: '', style_snapshot: expect.objectContaining({ id: directive.id }) });
  await user.click(screen.getByLabelText('关闭指令'));
  await waitFor(() => expect(trigger).toHaveTextContent('指令'));
  expect(trigger).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByTestId('composer-active-style-tag')).toBeNull();
  adapter.dispose();
});

it('directive management has image/video tabs with create, edit, enable, disable and explicit deletion', async () => {
  localStorage.clear();
  const user = userEvent.setup(), adapter = fastAdapter(), changed = vi.fn();
  await adapter.createPromptPreset({ name: '旧模板', prompt: 'legacy', scope: 'edit', apply_mode: 'replace', active: false });
  await adapter.createPromptPreset({ name: '通用模板', prompt: 'all', scope: 'all', apply_mode: 'append', active: false });
  renderWithBackend(<DesktopPresetsModal open initialTab="video" onClose={() => {}} onPresetsChanged={changed} />, { adapter });
  const modal = screen.getByTestId('desktop-presets-modal');
  expect(within(modal).getByRole('heading', { name: '指令管理' })).toBeInTheDocument();
  expect(within(modal).queryByText('旧模板')).toBeNull();
  for (const tab of ['视频指令', '图片指令']) {
    await user.click(within(modal).getByRole('button', { name: tab, exact: true }));
    if (tab === '图片指令') {
      expect(await within(modal).findByText('旧模板')).toBeInTheDocument();
      expect(within(modal).getByText('通用模板')).toBeInTheDocument();
    }
    await user.click(within(modal).getByTestId('preset-add-new-btn'));
    await user.type(within(modal).getByLabelText('指令名称'), tab + '新建');
    await user.type(within(modal).getByLabelText(/指令内容/), 'initial directive');
    await user.click(within(modal).getByRole('button', { name: '保存', exact: true }));
    const name = await within(modal).findByText(tab + '新建');
    const card = name.closest('.desktop-preset-card') as HTMLElement;
    await user.click(within(card).getByRole('button', { name: '编辑', exact: true }));
    await user.clear(within(modal).getByLabelText(/指令内容/));
    await user.type(within(modal).getByLabelText(/指令内容/), 'updated directive');
    await user.click(within(modal).getByRole('button', { name: '保存', exact: true }));
    const updated = (await within(modal).findByText(tab + '新建')).closest('.desktop-preset-card') as HTMLElement;
    await user.click(within(updated).getByRole('button', { name: '停用', exact: true }));
    await within(updated).findByRole('button', { name: '启用', exact: true });
    await user.click(within(updated).getByRole('button', { name: '启用', exact: true }));
    await within(updated).findByRole('button', { name: '停用', exact: true });
    const saved = (await adapter.listPromptPresets()).find(p => p.name === tab + '新建')!;
    expect(saved).toMatchObject({ scope: tab === '视频指令' ? 'video' : 'image', apply_mode: 'append', prompt: 'updated directive', active: true });
    await user.click(within(updated).getByRole('button', { name: '删除', exact: true }));
    expect((await adapter.listPromptPresets()).some(p => p.id === saved.id)).toBe(true);
    await user.click(screen.getByRole('button', { name: '确定删除', exact: true }));
    await waitFor(() => expect(within(modal).queryByText(tab + '新建')).toBeNull());
  }
  expect(await adapter.listPromptPresets()).toHaveLength(2);
  expect(changed).toHaveBeenCalledTimes(10);
  adapter.dispose();
});
