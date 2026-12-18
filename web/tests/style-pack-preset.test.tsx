import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { composeDirectivePrompt } from '../src/utils/directives';
import { UnifiedComposer } from '../src/components/work/UnifiedComposer';
import type { ReEditDraft } from '../src/components/desktop/DesktopComposer';
import { BackendProvider } from '../src/context/BackendContext';
import { ToastProvider } from '../src/context/ToastContext';
import { MockBackendAdapter } from '../src/adapters';

const STYLE_PROMPT = '国风玄幻修仙，黑红冷色调，写实电影质感';
const EDIT_PROMPT = '生成人物三视图：正视、侧视、背视，纯白背景，全身完整';

function makeAdapter() {
  return new MockBackendAdapter({ seedJobs: false, jobStepMs: 20, chatDelayMs: 20 });
}

function renderComposer(
  adapter: MockBackendAdapter,
  { initialMode, initialAssetId }: { initialMode?: 'image' | 'edit' | 'video'; initialAssetId?: string } = {},
) {
  return render(
    <BackendProvider adapter={adapter}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/work']}>
          <UnifiedComposer initialMode={initialMode} initialAssetId={initialAssetId} />
        </MemoryRouter>
      </ToastProvider>
    </BackendProvider>,
  );
}

function promptOf(input: unknown): string {
  return (input as { prompt: string }).prompt;
}

/** Everything the composer actually sent, newest first. */
async function sentPrompts(adapter: MockBackendAdapter) {
  const jobs = await adapter.listJobs();
  return jobs.map((job) => ({ type: job.type, prompt: promptOf(job.input) }));
}

async function openPresetMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('preset-trigger'));
  return screen.findByTestId('preset-menu');
}

/** Fills 新建 / 编辑 form and saves. */
async function fillPresetForm(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  prompt: string,
) {
  const form = await screen.findByTestId('preset-form');
  const nameBox = within(form).getByTestId('preset-form-name');
  const promptBox = within(form).getByTestId('preset-form-prompt');
  await user.clear(nameBox);
  await user.type(nameBox, name);
  await user.clear(promptBox);
  await user.type(promptBox, prompt);
  await user.click(within(form).getByTestId('preset-form-save'));
}

async function createStylePack(user: ReturnType<typeof userEvent.setup>, name: string, prompt: string) {
  await user.click(screen.getByTestId('preset-new'));
  await fillPresetForm(user, name, prompt);
  await waitFor(() => expect(screen.getByTestId('preset-trigger')).toHaveTextContent(name));
}

describe('文生图画风包（长期挂载的隐藏 Prompt）', () => {
  it('重新编辑使用历史画风 A，当前激活 B 不污染或重复拼 Prompt', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    await adapter.createPromptPreset({ name: '当前 B', prompt: '当前画风 B', scope: 'image', apply_mode: 'append', active: true });
    const historical: ReEditDraft = {
      prompt: '用户原文', mode: 'image', modelId: 'qwen21_stock_t2i', aspectRatio: '16:9', quality: 'hd', count: 1,
      stylePack: { id: 'style-a', name: '历史 A', prompt: '历史画风 A', scope: 'image', apply_mode: 'append', active: false, created_at: '2026-09-01', updated_at: '2026-09-01' },
      sourceTurnId: 'old-job', summary: '用户原文', hasSnapshot: true,
    };
    render(
      <BackendProvider adapter={adapter}>
        <ToastProvider><MemoryRouter initialEntries={['/work']}><UnifiedComposer reEditDraft={historical} /></MemoryRouter></ToastProvider>
      </BackendProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('composer-input')).toHaveValue('用户原文'));
    expect(screen.getByTestId('preset-trigger')).toHaveTextContent('历史 A');
    expect(await adapter.listJobs()).toHaveLength(0);
    await user.click(screen.getByTestId('composer-submit'));
    await waitFor(async () => expect((await adapter.listJobs()).length).toBeGreaterThan(0));
    const input = (await adapter.listJobs())[0]!.input;
    expect(input).toMatchObject({ prompt: '历史画风 A\n用户原文', user_prompt: '用户原文', style_snapshot: { id: 'style-a' } });
    adapter.dispose();
  });
  it.each(['image', 'edit', 'video'] as const)('%s 显示常驻指令入口', async initialMode => {
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode });
    expect(await screen.findByTestId('preset-row')).toHaveTextContent('指令');
    expect(screen.getByTestId('preset-row')).toHaveAttribute('data-preset-kind', initialMode === 'video' ? 'video' : 'style');
    adapter.dispose();
  });

  it('新建指令时预填当前 Prompt，保存后自动激活且不清空输入框', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode: 'image' });

    await user.type(await screen.findByTestId('composer-input'), '宗门天才');
    await user.click(screen.getByTestId('preset-new'));
    const form = await screen.findByTestId('preset-form');
    expect(within(form).getByText('新建指令')).toBeInTheDocument();
    // 当前 Prompt 预填进「画风提示词」
    expect(within(form).getByTestId('preset-form-prompt')).toHaveValue('宗门天才');

    await fillPresetForm(user, '修仙暗黑', STYLE_PROMPT);

    await waitFor(() => expect(screen.getByTestId('preset-trigger')).toHaveTextContent('指令 · 修仙暗黑'));
    // 保存画风包不动当前 Prompt
    expect(screen.getByTestId('composer-input')).toHaveValue('宗门天才');

    const presets = await adapter.listPromptPresets();
    expect(presets).toHaveLength(1);
    expect(presets[0]).toMatchObject({ name: '修仙暗黑', prompt: STYLE_PROMPT, scope: 'image', apply_mode: 'append', active: true });
    // 保存预设不能顺带提交生成（弹窗嵌在 composer 的 form 里，必须不冒泡）
    expect(await sentPrompts(adapter)).toHaveLength(0);
    adapter.dispose();
  });

  it('生成时自动附加画风包，而输入框始终只有用户输入', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode: 'image' });
    await createStylePack(user, '修仙暗黑', STYLE_PROMPT);

    const input = screen.getByTestId('composer-input');
    await user.type(input, '宗门天才');
    // 输入框里只有用户输入，画风包文字绝不写回来
    expect(input).toHaveValue('宗门天才');

    await user.click(screen.getByTestId('composer-submit'));

    await waitFor(async () => expect(await sentPrompts(adapter)).toHaveLength(1));
    const [sent] = await sentPrompts(adapter);
    expect(sent!.type).toBe('generate_image');
    expect(sent!.prompt).toBe(`${STYLE_PROMPT}\n宗门天才`);
    adapter.dispose();
  });

  it('连续生成不会重复附加画风包', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode: 'image' });
    await createStylePack(user, '修仙暗黑', STYLE_PROMPT);

    const texts = ['宗门天才', '魔道圣女'];
    for (const [index, text] of texts.entries()) {
      await user.type(screen.getByTestId('composer-input'), text);
      // 生成成功会清空输入框（既有行为），所以先输入再等按钮可用：
      // 第二次还额外要等上一条 Job 结束（gpuBusy 轮询 1s）。
      await waitFor(() => expect(screen.getByTestId('composer-submit')).toBeEnabled(), { timeout: 4000 });
      await user.click(screen.getByTestId('composer-submit'));
      await waitFor(async () => expect(await sentPrompts(adapter)).toHaveLength(index + 1));
    }

    const sent = await sentPrompts(adapter);
    expect(sent.map((item) => item.prompt)).toEqual([
      `${STYLE_PROMPT}\n魔道圣女`,
      `${STYLE_PROMPT}\n宗门天才`,
    ]);
    // 每一条只有一次画风包前缀
    for (const item of sent) {
      expect(item.prompt.split(STYLE_PROMPT)).toHaveLength(2);
    }
    adapter.dispose();
  });

  it('刷新页面（重新挂载）后画风包仍然激活', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const first = renderComposer(adapter, { initialMode: 'image' });
    await createStylePack(user, '修仙暗黑', STYLE_PROMPT);
    await waitFor(() => expect(screen.getByTestId('preset-trigger')).toHaveTextContent('指令 · 修仙暗黑'));
    first.unmount();

    renderComposer(adapter, { initialMode: 'image' });
    await waitFor(() => expect(screen.getByTestId('preset-trigger')).toHaveTextContent('指令 · 修仙暗黑'));
    adapter.dispose();
  });

  it('切换到「未启用」后不再附加任何隐藏 Prompt', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode: 'image' });
    await createStylePack(user, '修仙暗黑', STYLE_PROMPT);

    await openPresetMenu(user);
    await user.click(screen.getByTestId('preset-option-off'));
    await waitFor(() => expect(screen.getByTestId('preset-trigger')).toHaveTextContent('指令'));
    expect((await adapter.listPromptPresets()).every((preset) => !preset.active)).toBe(true);

    await user.type(screen.getByTestId('composer-input'), '宗门天才');
    await user.click(screen.getByTestId('composer-submit'));

    await waitFor(async () => expect(await sentPrompts(adapter)).toHaveLength(1));
    const [sent] = await sentPrompts(adapter);
    expect(sent!.prompt).toBe('宗门天才');
    adapter.dispose();
  });
});

describe('图片与视频指令统一提交', () => {
  it.each(['image', 'edit', 'video'] as const)('%s 可以只用指令提交并保留快照，继续填写描述按前缀拼接', async initialMode => {
    const user = userEvent.setup(), adapter = makeAdapter();
    const source = await adapter.uploadAsset(new File(['x'], 'source.png', { type: 'image/png' }), 'image');
    const directive = await adapter.createPromptPreset({ name: '当前指令', prompt: EDIT_PROMPT, scope: initialMode === 'video' ? 'video' : 'edit', apply_mode: 'replace', active: true });
    await adapter.createPromptPreset({ name: '其他分组', prompt: '不要串台', scope: initialMode === 'video' ? 'image' : 'video', apply_mode: 'append', active: true });
    renderComposer(adapter, { initialMode, initialAssetId: initialMode === 'edit' ? source.asset_id : undefined });
    expect(screen.getByTestId('preset-trigger')).not.toHaveTextContent('当前指令');
    expect(screen.getByTestId('composer-input')).toHaveValue('');
    const menu = await openPresetMenu(user);
    expect(within(menu).getByText('未启用')).toBeInTheDocument();
    expect(within(menu).queryByText('其他分组')).toBeNull();
    await user.click(within(menu).getByText('当前指令'));
    await waitFor(() => expect(screen.getByTestId('preset-trigger')).toHaveTextContent('当前指令'));
    for (const text of ['', '卡通渲染']) {
      if (text) await user.type(screen.getByTestId('composer-input'), text);
      await waitFor(() => expect(screen.getByTestId('composer-submit')).toBeEnabled());
      await user.click(screen.getByTestId('composer-submit'));
      await waitFor(async () => expect(await adapter.listJobs()).toHaveLength(text ? 2 : 1));
      const job = (await adapter.listJobs())[0];
      expect(job.type).toBe(initialMode === 'edit' ? 'edit_image' : initialMode === 'video' ? 'generate_video' : 'generate_image');
      expect(job.input).toMatchObject({ prompt: text ? EDIT_PROMPT + '\n' + text : EDIT_PROMPT, user_prompt: text, [initialMode === 'edit' ? 'preset_snapshot' : 'style_snapshot']: { id: directive.id } });
    }
    adapter.dispose();
  });
});

describe('预设管理', () => {
  it('可以编辑名称与 Prompt', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode: 'image' });
    await createStylePack(user, '修仙暗黑', STYLE_PROMPT);

    await openPresetMenu(user);
    await user.click(screen.getByTestId('preset-manage'));
    const modal = await screen.findByTestId('preset-manage-modal');
    await user.click(within(modal).getByTestId('preset-edit'));

    const form = await screen.findByTestId('preset-form');
    expect(within(form).getByText('编辑指令')).toBeInTheDocument();
    expect(within(form).getByTestId('preset-form-prompt')).toHaveValue(STYLE_PROMPT);
    await fillPresetForm(user, '修仙暗黑2', `${STYLE_PROMPT}，更冷`);

    await waitFor(() => expect(screen.getByTestId('preset-trigger')).toHaveTextContent('修仙暗黑2'));
    const presets = await adapter.listPromptPresets();
    expect(presets[0]).toMatchObject({ name: '修仙暗黑2', prompt: `${STYLE_PROMPT}，更冷`, active: true });
    adapter.dispose();
  });

  it('删除需要二次确认；删除正在启用的画风包后回到「未启用」', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode: 'image' });
    await createStylePack(user, '修仙暗黑', STYLE_PROMPT);

    await openPresetMenu(user);
    await user.click(screen.getByTestId('preset-manage'));
    const modal = await screen.findByTestId('preset-manage-modal');
    await user.click(within(modal).getByTestId('preset-delete'));

    // 二次确认后才删除
    const confirm = await screen.findByTestId('preset-delete-confirm');
    expect(confirm).toHaveTextContent('删除「修仙暗黑」？');
    await user.click(within(confirm).getByTestId('preset-delete-confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('preset-delete-confirm')).toBeNull());
    expect(await adapter.listPromptPresets()).toHaveLength(1);

    await user.click(within(modal).getByTestId('preset-delete'));
    await user.click(within(await screen.findByTestId('preset-delete-confirm')).getByTestId('preset-delete-confirm-confirm'));

    await waitFor(async () => expect(await adapter.listPromptPresets()).toHaveLength(0));
    await waitFor(() => expect(screen.getByTestId('preset-trigger')).toHaveTextContent('指令'));
    adapter.dispose();
  });
});

describe('Mobile 浮层 Portal 层级', () => {
  it('未启用菜单与 +新建对话框挂在 body，不留在 Composer 子树', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode: 'image' });

    await openPresetMenu(user);
    expect(screen.getByTestId('preset-menu').parentElement).toBe(document.body);
    expect(screen.getByTestId('preset-menu-backdrop').parentElement).toBe(document.body);

    await user.click(screen.getByTestId('preset-new'));
    const form = await screen.findByTestId('preset-form');
    expect(form.parentElement).toBe(document.body);
    adapter.dispose();
  });
});

/**
 * 手机端弹窗必须能在可视区域内滚动，否则底部的 取消 / 保存 会被挤出屏幕。
 * jsdom 不做布局，所以这里按仓库既有做法直接断言 CSS 规则。
 */
describe('手机端预设弹窗可滚动', () => {
  const css = readFileSync(resolve(__dirname, '../src/styles/global.css'), 'utf-8');
  const panel = /\.confirm__panel\s*\{([^}]*)\}/s.exec(css)?.[1] ?? '';
  const overlay = /\.confirm\s*\{([^}]*)\}/s.exec(css)?.[1] ?? '';

  it('弹窗高度不超过可视区域，并且自身可以纵向滚动', () => {
    // 有兜底，同时优先使用 dvh（不能只依赖 100vh）
    expect(panel).toMatch(/max-height:\s*100%/);
    expect(panel).toMatch(/max-height:\s*min\(\s*100%\s*,\s*calc\(\s*100dvh/);
    expect(panel).toMatch(/overflow-y:\s*auto/);
    // 不允许横向滚动
    expect(panel).toMatch(/overflow-x:\s*hidden/);
    // 滚动不穿透到后面的页面
    expect(panel).toMatch(/overscroll-behavior:\s*contain/);
    expect(panel).toMatch(/-webkit-overflow-scrolling:\s*touch/);
  });

  it('兼容 iPhone 安全区（顶部刘海 / 底部 home indicator）', () => {
    expect(overlay).toMatch(/padding-top:\s*calc\(\s*20px\s*\+\s*env\(safe-area-inset-top\)\s*\)/);
    expect(overlay).toMatch(/padding-bottom:\s*calc\(\s*20px\s*\+\s*env\(safe-area-inset-bottom\)\s*\)/);
  });

  it('取消 / 保存 位于可滚动的弹窗内部，滚动即可到达', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter, { initialMode: 'image' });

    await user.click(await screen.findByTestId('preset-new'));
    const form = await screen.findByTestId('preset-form');
    const panelEl = form.querySelector('.confirm__panel');
    expect(panelEl).not.toBeNull();
    // 「保存」在滚动容器里 → 内容再长也能滑到
    expect(panelEl).toContainElement(within(form).getByTestId('preset-form-save'));
    expect(panelEl).toContainElement(within(form).getByText('取消'));
    // textarea 仍可正常输入
    const promptBox = within(form).getByTestId('preset-form-prompt');
    await user.type(promptBox, '长画风提示词');
    expect(promptBox).toHaveValue('长画风提示词');
    adapter.dispose();
  });
});

it.each([
  [' user ', ' directive ', 'directive\nuser'],
  ['', ' directive ', 'directive'],
  [' user ', '   ', 'user'],
  ['  ', '  ', ''],
])('directive composition trims and joins user=%s directive=%s', (user, prompt, expected) => {
  expect(composeDirectivePrompt(user, { id: 'one', name: 'one', scope: 'image', apply_mode: 'replace', prompt })).toBe(expected);
  expect(composeDirectivePrompt(user)).toBe(user.trim());
});
