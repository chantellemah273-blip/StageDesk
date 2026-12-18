import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { MockBackendAdapter } from '../src/adapters';
import { renderWithBackend, makeAdapter } from './utils';
import type { KreaLoraRegistryEntry } from '../src/types/domain';
import { DesktopComposer } from '../src/components/desktop/DesktopComposer';
import { loadLastUsedConfig } from '../src/utils/creationPrefs';
import { jobToReEditDraft } from '../src/utils/reEditDraft';

function fastAdapter() {
  return new MockBackendAdapter({ seedJobs: false, jobStepMs: 20, chatDelayMs: 20 });
}

async function chooseModel(user: ReturnType<typeof userEvent.setup>, label: RegExp) {
  await user.click(screen.getByTestId('model-chip'));
  const sheet = await screen.findByRole('dialog', { name: '选择模型' });
  await user.click(within(sheet).getByRole('option', { name: label }));
}

describe('统一 Composer', () => {
  beforeEach(() => localStorage.clear());
  it('创作台不再出现四个一级 Tab，统一创作页存在', async () => {
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('creator-page')).toBeInTheDocument();
    expect(screen.getByTestId('unified-composer')).toBeInTheDocument();
    expect(screen.getByTestId('creation-feed')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('mobile-header-more-btn'));
    expect(screen.getByTestId('assets-entry')).toHaveTextContent('素材库');
    adapter.dispose();
  });

  it('模型选择器只展示图片和改图分组', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });

    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    await user.click(screen.getByTestId('model-chip'));
    const sheet = await screen.findByRole('dialog', { name: '选择模型' });
    for (const group of ['图片', '改图']) {
      expect(within(sheet).getByText(group)).toBeInTheDocument();
    }
    for (const label of [
      'Qwen Image 2.1 · 原版',
      'Qwen Image 2.1 改图 · 原版',
      'Z-Image Turbo · 实验 / Beta',
      'FLUX.2 Klein 4B · 实验 / Beta',
    ]) {
      expect(within(sheet).getByRole('option', { name: new RegExp(label) })).toBeInTheDocument();
    }
    expect(within(sheet).queryByText('Krea 2 Turbo')).toBeNull();
    expect(within(sheet).queryByRole('option', { name: /Wan 2.2|MiniMax H3/ })).toBeNull();
    adapter.dispose();
  });

  it('显式切换文生图后默认 Qwen Image 2.1 原版 + 3:4，并显示画质与张数', async () => {
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    await act(async () => {
      await Promise.resolve();
    });
    await userEvent.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    expect(screen.getByTestId('model-chip')).toHaveTextContent('Qwen · 标准');
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('3:4');
    expect(screen.getByTestId('quality-chip')).toHaveTextContent('高画质');
    expect(screen.getByTestId('count-chip')).toHaveTextContent('1张');
    expect(screen.getByTestId('add-reference')).toBeEnabled();
    expect(screen.queryByTestId('edit-mode-chip')).not.toBeInTheDocument();
    expect(screen.queryByText(/steps|CFG|sampler|scheduler|width|height|seed|workflow|fps/i)).not.toBeInTheDocument();
    adapter.dispose();
  });

  it('视频任务隐藏模型选择并显示闪电快速开关', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '视频' }));

    expect(screen.getByTestId('ratio-chip')).toBeInTheDocument();
    expect(screen.getByTestId('video-resolution-chip')).toBeInTheDocument();
    expect(screen.getByTestId('video-duration-chip')).toBeInTheDocument();
    expect(screen.queryByTestId('count-chip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('edit-mode-chip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('model-chip')).toBeNull();
    await user.click(screen.getByTestId('mobile-settings'));
    const fast = screen.getByRole('button', { name: '快速模式' });
    expect(fast).toHaveAttribute('aria-pressed', 'false');
    expect(fast.querySelector('svg')).toBeInTheDocument();
    expect(fast).toHaveTextContent(/^$/);
    await user.click(fast);
    expect(fast).toHaveAttribute('aria-pressed', 'true');
    adapter.dispose();
  });

  it('Fresh 改图默认 Qwen Image 2.1，并可切换整图/局部', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '改图' }));

    expect(screen.getByTestId('edit-mode-chip')).toHaveTextContent('整图');
    expect(screen.getByTestId('model-chip')).toHaveTextContent('Qwen');
    expect(screen.queryByTestId('ratio-chip')).toBeInTheDocument();
    expect(screen.queryByTestId('count-chip')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('edit-mode-chip'));
    const modeSheet = await screen.findByRole('dialog', { name: '编辑范围' });
    await user.click(within(modeSheet).getByRole('option', { name: /局部/ }));
    expect(screen.getByTestId('edit-mode-chip')).toHaveTextContent('局部');
    adapter.dispose();
  });

  it('移动端选择电影精修、动态幅度和高精后提交，并保留历史参数', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    const submit = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work', adapter });
    await user.click(screen.getByTestId('mobile-settings'));
    await user.click(screen.getByTestId('video-model-chip'));
    await user.click(within(screen.getByRole('dialog', { name: '视频模型' })).getByRole('option', { name: /电影精修/ }));
    expect(screen.getByTestId('video-motion-chip')).toHaveTextContent('自然');
    expect(screen.getByTestId('video-cinema-quality-chip')).toHaveTextContent('标准 12步');
    await user.click(screen.getByTestId('video-motion-chip'));
    const motion = screen.getByRole('dialog', { name: '动态幅度' });
    expect(within(motion).getAllByRole('option')).toHaveLength(4);
    await user.click(within(motion).getByRole('option', { name: /爆发 1\.4×/ }));
    await user.click(screen.getByTestId('video-cinema-quality-chip'));
    await user.click(within(screen.getByRole('dialog', { name: '精修档位' })).getByRole('option', { name: /高精 16步/ }));
    await user.click(screen.getByRole('button', { name: '完成设置' }));
    await user.click(screen.getByTestId('add-reference'));
    await user.upload(screen.getByTestId('reference-file-input'), new File(['frame'], '电影首帧.png', { type: 'image/png' }));
    expect(await screen.findByRole('button', { name: '移除参考 电影首帧' })).toBeInTheDocument();
    await user.type(screen.getByTestId('composer-input'), '疾跑后侧身急停');
    await user.click(screen.getByTestId('composer-submit'));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      model_id: 'wan22_cinema_i2v', motion_amplitude: 1.4, quality: 'hd',
    })));
    const job = await submit.mock.results[0].value;
    expect(job.request_snapshot).toMatchObject({ motion_amplitude: 1.4, quality: 'hd', steps: 16, high_steps: 6 });
    expect(await jobToReEditDraft(job, id => adapter.getAsset(id))).toMatchObject({
      modelId: 'wan22_cinema_i2v', videoMotionAmplitude: 1.4, quality: 'hd', videoFast: false,
    });
    adapter.dispose();
  });

  it('桌面端在极速时隐藏精修，保留选项并提交正确的视频参数', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    const submit = vi.spyOn(adapter, 'submitJob');
    const asset = (await adapter.listAssets()).find(item => item.kind === 'image')!;
    renderWithBackend(<DesktopComposer externalTargetMode="video" externalTargetAsset={asset} gpuBusy={false}
      reEditDraft={null} onExitReEdit={() => {}} onOpenManagePresets={() => {}} />, { adapter });
    await user.click(screen.getByTestId('composer-params-btn'));
    await user.click(screen.getByTestId('composer-video-model-wan22_cinema_i2v'));
    expect(screen.getByTestId('composer-video-motion-1.15')).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByTestId('composer-video-motion-1.3'));
    await user.click(screen.getByTestId('composer-video-quality-hd'));
    expect(loadLastUsedConfig().video).toMatchObject({ modelId: 'wan22_cinema_i2v', videoMotionAmplitude: 1.3, videoCinemaQuality: 'hd' });
    const fast = screen.getByRole('button', { name: '快速模式' });
    await user.click(fast);
    if (!screen.queryByTestId('composer-video-motion-1.3')) await user.click(screen.getByTestId('composer-params-btn'));
    expect(screen.queryByTestId('composer-video-quality-hd')).toBeNull();
    await user.click(fast);
    if (!screen.queryByTestId('composer-video-motion-1.3')) await user.click(screen.getByTestId('composer-params-btn'));
    expect(screen.getByTestId('composer-video-quality-hd')).toHaveAttribute('aria-pressed', 'true');
    await user.keyboard('{Escape}');
    await user.type(screen.getByTestId('desktop-composer-input'), '迅速挥动长剑');
    await user.click(screen.getByTestId('desktop-composer-submit'));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('generate_video', expect.objectContaining({
      model_id: 'wan22_cinema_i2v', motion_amplitude: 1.3, quality: 'hd', source_asset_id: asset.asset_id,
    })));
    adapter.dispose();
  });

  it('+ 按钮提供 本地上传 与 资产库选择，图片参考显示缩略图', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });

    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    await chooseModel(user, /Qwen Image 2\.1 · 原版/);

    await user.click(screen.getByTestId('add-reference'));
    const sheet = await screen.findByRole('dialog', { name: '添加参考' });
    expect(within(sheet).getByTestId('reference-upload')).toHaveTextContent('从手机上传');
    expect(within(sheet).getByTestId('reference-library')).toHaveTextContent('从资产库选择');

    const file = new File(['local-bytes'], '我的参考图.png', { type: 'image/png' });
    await user.upload(screen.getByTestId('reference-file-input'), file);
    expect(await screen.findByRole('button', { name: '移除参考 我的参考图' })).toBeInTheDocument();

    await user.click(screen.getByTestId('add-reference'));
    await user.click(await screen.findByTestId('reference-library'));
    await user.click(await screen.findByRole('button', { name: '选择素材 城市夜景' }));
    expect(screen.getByRole('button', { name: '移除参考 城市夜景' })).toBeInTheDocument();
    adapter.dispose();
  });

  it('Z-Image Turbo 不提供 LoRA 控件', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    await chooseModel(user, /Z-Image Turbo/);
    expect(screen.getByTestId('model-chip')).toHaveTextContent('Z-Image · Beta');
    expect(screen.queryByLabelText('启用 LoRA')).toBeNull();
    adapter.dispose();
  });

  it('Qwen 原版默认关闭 LoRA，读取共享注册表并提交所选强度', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    const entry = (id: string, display_name: string, min_strength: number, max_strength: number, default_strength: number): KreaLoraRegistryEntry => ({
      id, display_name, category: '自定义', filename: `${id}.safetensors`, base_model: 'Qwen Image 2.1', compatible_models: ['qwen21_stock_t2i'],
      compatibility_status: { qwen21_stock_t2i: 'LOAD PASS / EFFECT NOT VERIFIED' },
      creator: 'local', source: '', download_source: '', source_type: 'LOCAL',
      version: '1', version_id: 1, released_at: '', bytes: 100, sha256: 'A'.repeat(64),
      license: { name: 'UNKNOWN', allow_no_credit: true, allow_commercial_use: [], allow_derivatives: true, allow_different_license: true },
      default_strength, min_strength, max_strength, strength_step: 0.05, strength_source: 'config', available: true,
    });
    vi.spyOn(adapter, 'listKreaLoras').mockResolvedValue([
      entry('ink_wash_style', 'Ink Wash Style', 0.2, 1.5, 0.8),
      entry('cinematic_light', 'Cinematic Light', 0.4, 1.2, 0.7),
    ]);
    const submitSpy = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work', adapter });
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    await user.click(screen.getByTestId('mobile-settings'));
    await chooseModel(user, /Qwen Image 2\.1 · 原版/);
    const toggle = await screen.findByLabelText('启用 LoRA');
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();

    await user.click(toggle);
    const loraPicker = screen.getByRole('combobox', { name: '选择 LoRA' });
    expect(Array.from(loraPicker.querySelectorAll('option')).map((option) => option.textContent)).toEqual([
      'Ink Wash Style · 自定义', 'Cinematic Light · 自定义',
    ]);
    expect(loraPicker).toHaveValue('ink_wash_style');
    await user.selectOptions(loraPicker, 'cinematic_light');
    const strength = screen.getByRole('slider', { name: 'LoRA Strength' });
    expect(strength).toHaveAttribute('min', '0.4');
    expect(strength).toHaveAttribute('max', '1.2');
    fireEvent.change(strength, { target: { value: '1.05' } });
    expect(strength).toHaveValue('1.05');

    await user.click(screen.getByRole('button', { name: '完成设置' }));
    await user.type(screen.getByTestId('composer-input'), 'Studio portrait');
    await user.click(screen.getByTestId('composer-submit'));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledWith('generate_image', expect.objectContaining({
      model_id: 'qwen21_stock_t2i', loras: [{ id: 'cinematic_light', strength: 1.05 }], aspect_ratio: '3:4',
    })));
    adapter.dispose();
  });

  it('视频模式上传首帧并提交 generate_video，结果留在当前页结果流', async () => {
    const user = userEvent.setup();
    const adapter = fastAdapter();
    const submitSpy = vi.spyOn(adapter, 'submitJob');
    renderWithBackend(<App />, { route: '/work', adapter });

    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '视频' }));

    await user.click(screen.getByTestId('add-reference'));
    const sheet = await screen.findByRole('dialog', { name: '添加首帧' });
    expect(sheet).toBeInTheDocument();
    const file = new File(['frame'], '首帧.png', { type: 'image/png' });
    await user.upload(screen.getByTestId('reference-file-input'), file);
    expect(await screen.findByRole('button', { name: '移除参考 首帧' })).toBeInTheDocument();

    await user.type(screen.getByTestId('composer-input'), '人物缓慢转身看向镜头');
    await user.click(screen.getByTestId('composer-submit'));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        'generate_video',
        expect.objectContaining({
          prompt: '人物缓慢转身看向镜头',
          source_asset_id: expect.stringMatching(/^asset_upload_/),
          model_id: 'wan22_cinema_i2v',
        }),
      );
    });
    expect(screen.getByTestId('creator-page')).toBeInTheDocument();
    expect(await screen.findByText('人物缓慢转身看向镜头')).toBeInTheDocument();
    adapter.dispose();
  });

  it('Mock Job 在结果流原位显示 排队/生成中/完成', async () => {
    const user = userEvent.setup();
    const adapter = new MockBackendAdapter({ seedJobs: false, jobStepMs: 60, chatDelayMs: 20 });
    const statuses: string[] = [];
    adapter.subscribe('*', (payload) => {
      if ('job' in payload) statuses.push(payload.job.status);
    });
    renderWithBackend(<App />, { route: '/work', adapter });

    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    await user.type(screen.getByTestId('composer-input'), '一只戴宇航头盔的橘猫');
    await user.click(screen.getByTestId('composer-submit'));

    // The job stays in the current feed while the simulator moves it forward.
    expect(await screen.findByTestId('feed-job-card')).toBeInTheDocument();
    expect(await screen.findByTestId('feed-image', undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getAllByTestId('feed-job-card').length).toBeGreaterThan(0);
    expect(statuses).toContain('queued');
    expect(statuses).toContain('running');
    expect(statuses).toContain('completed');
    adapter.dispose();
  });

  it('375px 布局：Composer 可横向滚动、全局不横向溢出', async () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });
    const adapter = fastAdapter();
    renderWithBackend(<App />, { route: '/work', adapter });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('creator-page')).toBeInTheDocument();

    const root = resolve(__dirname, '..');
    const css = `${readFileSync(resolve(root, 'src/styles/global.css'), 'utf-8')}\n${readFileSync(
      resolve(root, 'src/styles/components.css'),
      'utf-8',
    )}`;
    expect(css).toContain('overflow-x: hidden');
    expect(css).toMatch(/\.composer__chips\s*\{[^}]*overflow-x:\s*auto/s);
    expect(css).toMatch(/\.composer__refs\s*\{[^}]*overflow-x:\s*auto/s);
    adapter.dispose();
  });
});
