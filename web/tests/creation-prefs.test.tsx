import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobToReEditDraft } from '../src/utils/reEditDraft';
import type { ReEditDraft } from '../src/components/desktop/DesktopComposer';
import { UnifiedComposer } from '../src/components/work/UnifiedComposer';
import { BackendProvider } from '../src/context/BackendContext';
import { ToastProvider } from '../src/context/ToastContext';
import { MockBackendAdapter } from '../src/adapters';
import { CREATION_MODELS, getModelDefaults, defaultModelForMode, modelById, selectableModels } from '../src/config/creationModels';
import { creationPrefsKey, hasSavedLastUsedConfig, loadCreationPrefs, loadLastUsedConfig, saveCreationPrefs, syncGatewayPreferences, updateLastUsedConfig } from '../src/utils/creationPrefs';

const WORKSPACE = 'ws_creation_prefs';
const OTHER_WORKSPACE = 'ws_somewhere_else';

function makeAdapter() {
  return new MockBackendAdapter({ seedJobs: false, jobStepMs: 20, chatDelayMs: 20 });
}

function renderComposer(adapter: MockBackendAdapter, workspaceId: string | undefined = WORKSPACE, initialMode: 'image' | 'video' | 'remember' = 'image', reEditDraft?: ReEditDraft) {
  return render(
    <BackendProvider adapter={adapter}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/work']}>
          <UnifiedComposer reEditDraft={reEditDraft} workspaceId={workspaceId} initialMode={initialMode === 'remember' ? undefined : initialMode} />
        </MemoryRouter>
      </ToastProvider>
    </BackendProvider>,
  );
}

/** Picks an option from one of the composer's parameter sheets. */
async function pickOption(
  user: ReturnType<typeof userEvent.setup>,
  chipTestId: string,
  optionLabel: string,
) {
  await user.click(screen.getByTestId(chipTestId));
  const sheet = await screen.findByRole('dialog');
  await user.click(within(sheet).getByRole('option', { name: new RegExp(optionLabel) }));
}

async function chooseModel(user: ReturnType<typeof userEvent.setup>, label: RegExp) {
  await user.click(screen.getByTestId('model-chip'));
  const sheet = await screen.findByRole('dialog', { name: '选择模型' });
  await user.click(within(sheet).getByRole('option', { name: label }));
}

function params() {
  // Chip labels render a caret glyph next to the value.
  const text = (testId: string) => screen.getByTestId(testId).textContent?.replace(/[⌄▾\s]/g, '') ?? '';
  return {
    ratio: text('ratio-chip'),
    quality: text('quality-chip'),
    count: text('count-chip'),
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('创作参数记忆', () => {
  it('用户改参数立即按 workspace 保存，刷新（重新挂载）后仍然是最后一次选择', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const first = renderComposer(adapter);

    await chooseModel(user, /Z-Image Turbo · 实验 \/ Beta/);
    await pickOption(user, 'ratio-chip', '16:9');
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9'));

    // 立即持久化（不用等生成）
    const saved = loadCreationPrefs(WORKSPACE, 'image');
    expect(saved).toMatchObject({ aspectRatio: '16:9', quality: 'hd', count: 1, modelId: 'z_image_turbo' });
    expect(localStorage.getItem(creationPrefsKey(WORKSPACE))).toContain('16:9');

    first.unmount();
    renderComposer(adapter);
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9');
    expect(screen.getByTestId('quality-chip')).toHaveTextContent('高画质');
    expect(screen.getByTestId('count-chip')).toHaveTextContent('1张');
    adapter.dispose();
  });

  it('生成完成 / 失败都不重置参数', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter);

    await chooseModel(user, /Z-Image Turbo · 实验 \/ Beta/);

    await pickOption(user, 'ratio-chip', '3:4');
    await pickOption(user, 'quality-chip', '快速');
    await pickOption(user, 'count-chip', '4');
    expect(params()).toEqual({ ratio: '3:4', quality: '快速', count: '4张' });

    await user.type(screen.getByTestId('composer-input'), '宗门天才');
    await waitFor(() => expect(screen.getByTestId('composer-submit')).toBeEnabled());
    await user.click(screen.getByTestId('composer-submit'));

    // Job 跑到完成（含 running → completed 的状态变化）
    await waitFor(
      async () => {
        const jobs = await adapter.listJobs();
        expect(jobs[0]?.status).toBe('completed');
      },
      { timeout: 4000 },
    );
    expect(params()).toEqual({ ratio: '3:4', quality: '快速', count: '4张' });
    expect(loadCreationPrefs(WORKSPACE, 'image')).toMatchObject({ aspectRatio: '3:4', quality: 'fast', count: 4 });

    // 取消 / 失败同样不重置
    const running = await adapter.submitJob('generate_image', { prompt: 'x', quality: 'fast', aspect_ratio: '3:4', count: 4 });
    await adapter.cancelJob(running.job_id);
    await waitFor(() => expect(params()).toEqual({ ratio: '3:4', quality: '快速', count: '4张' }));
    adapter.dispose();
  });

  it('文生图与改图共用参数，切回文生图时恢复主模型', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter);

    // 文生图与改图共用最近一次手动设置的画幅。
    await chooseModel(user, /Z-Image Turbo · 实验 \/ Beta/);
    await pickOption(user, 'ratio-chip', '16:9');
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9'));

    // 切到改图 → 设置 1:1
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '改图' }));
    await waitFor(() => expect(screen.getByTestId('edit-mode-chip')).toBeInTheDocument());
    await pickOption(user, 'ratio-chip', '1:1');
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('1:1'));

    expect(loadCreationPrefs(WORKSPACE, 'image')).toMatchObject({ aspectRatio: '1:1', modelId: 'z_image_turbo' });
    expect(loadCreationPrefs(WORKSPACE, 'edit')).toMatchObject({ aspectRatio: '1:1' });

    // 切回文生图，保留改图画幅并恢复 Beta 主模型。
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('1:1'));
    expect(screen.getByTestId('model-chip')).toHaveTextContent('Z-Image · Beta');

    // 再切回改图 → 恢复 1:1
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '改图' }));
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('1:1'));
    adapter.dispose();
  });

  it('参数按 workspace 隔离：另一个 workspace 不会读到别人的设置', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const first = renderComposer(adapter, WORKSPACE);
    await pickOption(user, 'ratio-chip', '16:9');
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9'));
    first.unmount();

    renderComposer(adapter, OTHER_WORKSPACE);
    // 另一个 workspace 自己还没选过 → 保持默认，且它的 bucket 不会被写上别人的值
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('3:4');
    expect(loadCreationPrefs(OTHER_WORKSPACE, 'image')).toBeNull();

    // 在另一个 workspace 里改参数：只写它自己的 bucket
    await pickOption(user, 'ratio-chip', '1:1');
    await waitFor(() => expect(loadCreationPrefs(OTHER_WORKSPACE, 'image')).toMatchObject({ aspectRatio: '1:1' }));
    expect(loadCreationPrefs(WORKSPACE, 'image')).toMatchObject({ aspectRatio: '16:9' });
    adapter.dispose();
  });

  it('不持久化参考图这类临时状态', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const asset = await adapter.uploadAsset(new File(['x'], 'ref.png', { type: 'image/png' }), 'image');
    const first = renderComposer(adapter);

    await chooseModel(user, /Qwen Image 2\.1 · 原版/);
    // 选一张参考图（走资产库入口）
    await user.click(screen.getByTestId('add-reference'));
    await user.click(screen.getByRole('button', { name: /资产库/ }));
    const picker = await screen.findByTestId('asset-grid');
    await user.click(within(picker).getByRole('button', { name: /ref/ }));
    await waitFor(() => expect(screen.getByTestId('composer-input')).toBeInTheDocument());
    const stored = localStorage.getItem(creationPrefsKey(WORKSPACE)) ?? '';
    expect(stored).not.toContain(asset.asset_id);
    expect(stored).not.toContain('ref');

    first.unmount();
    renderComposer(adapter);
    // 刷新后不恢复参考图（只记参数）
    expect(screen.queryByLabelText(/移除参考/)).toBeNull();
    adapter.dispose();
  });

  it('偏好迁移只替换隐藏模型；Beta 选择、比例及其他参数保持不变', () => {
    localStorage.setItem(creationPrefsKey(WORKSPACE), JSON.stringify({
      image: { modelId: 'qwen21_stock_t2i', aspectRatio: '16:9', quality: 'hd', count: 1 },
      edit: { modelId: 'flux_klein_4b', aspectRatio: '16:9', quality: 'standard', count: 1 },
    }));
    expect(loadCreationPrefs(WORKSPACE, 'image')).toMatchObject({ modelId: 'qwen21_stock_t2i', aspectRatio: '3:4', version: 3 });
    expect(loadCreationPrefs(WORKSPACE, 'edit')).toMatchObject({ modelId: 'qwen21_stock_edit', aspectRatio: '3:4', version: 3 });

    localStorage.setItem(creationPrefsKey(WORKSPACE), JSON.stringify({
      image: { version: 2, modelId: 'krea2_turbo', aspectRatio: '16:9', quality: 'fast', count: 4 },
      edit: { version: 2, modelId: 'qwen21_stock_edit', aspectRatio: '1:1', quality: 'hd', count: 8 },
    }));
    expect(loadCreationPrefs(WORKSPACE, 'image')).toMatchObject({ modelId: 'qwen21_stock_t2i', aspectRatio: '16:9', quality: 'fast', count: 4, version: 3 });
    expect(loadCreationPrefs(WORKSPACE, 'edit')).toMatchObject({ modelId: 'qwen21_stock_edit', aspectRatio: '1:1', quality: 'hd', count: 8, version: 3 });

    localStorage.setItem(creationPrefsKey(WORKSPACE), JSON.stringify({
      image: { version: 2, modelId: 'z_image_turbo', aspectRatio: '16:9', quality: 'hd', count: 4 },
      edit: { version: 2, modelId: 'flux_klein_4b', aspectRatio: '1:1', quality: 'standard', count: 8 },
    }));
    expect(loadCreationPrefs(WORKSPACE, 'image')).toMatchObject({ modelId: 'z_image_turbo', aspectRatio: '16:9', quality: 'hd', count: 4, version: 3 });
    expect(loadCreationPrefs(WORKSPACE, 'edit')).toMatchObject({ modelId: 'flux_klein_4b', aspectRatio: '1:1', quality: 'standard', count: 8, version: 3 });

    saveCreationPrefs(WORKSPACE, 'image', { modelId: 'qwen21_stock_t2i', aspectRatio: '16:9', quality: 'hd', count: 1 });
    expect(loadCreationPrefs(WORKSPACE, 'image')).toMatchObject({ modelId: 'qwen21_stock_t2i', aspectRatio: '16:9' });
  });
});

describe('创作模型目录与默认值', () => {
  it('新建文生图默认 Qwen Image 2.1 原版 + 3:4，并显示画质与张数', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    renderComposer(adapter);

    expect(screen.queryByRole('group', { name: '模式' })).toBeNull();
    expect(screen.getByRole('group', { name: '任务' })).toBeInTheDocument();
    expect(screen.getByTestId('model-chip')).toHaveTextContent('Qwen · 标准');
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('3:4');
    expect(screen.getByTestId('quality-chip')).toHaveTextContent('高画质');
    expect(screen.getByTestId('count-chip')).toHaveTextContent('1张');
    expect(screen.getByTestId('add-reference')).toBeEnabled();

    await user.click(screen.getByTestId('model-chip'));
    const sheet = await screen.findByRole('dialog');
    for (const label of [
      /Qwen Image 2\.1 · 原版/,
      /Qwen Image 2\.1 改图 · 原版/,
      'Z-Image Turbo · 实验 / Beta',
      'FLUX.2 Klein 4B · 实验 / Beta',
    ]) {
      expect(within(sheet).getByText(label)).toBeInTheDocument();
    }
    expect(within(sheet).queryByText('Krea 2 Turbo')).toBeNull();
    adapter.dispose();
  });

  it('原版模型默认可选，目录只暴露受支持模型', () => {
    const stock = CREATION_MODELS.filter((model) => model.model_id.includes('qwen21_stock'));
    expect(stock.map((model) => model.model_id).sort()).toEqual(['qwen21_stock_edit', 'qwen21_stock_t2i']);
    expect(stock.every((model) => !model.hidden)).toBe(true);
    expect(modelById('krea2_turbo').hidden).toBe(true);
    const experimental = CREATION_MODELS.filter((model) => ['z_image_turbo', 'flux_klein_4b'].includes(model.model_id));
    expect(experimental.every((model) => model.hidden !== true && model.label.includes('实验 / Beta') && model.description.includes('实验 / Beta'))).toBe(true);
    expect(modelById('qwen21_stock_t2i').label).toContain('原版');
    expect(defaultModelForMode('image').model_id).toBe('qwen21_stock_t2i');
    expect(defaultModelForMode('edit').model_id).toBe('qwen21_stock_edit');
    expect(defaultModelForMode('video').model_id).toBe('wan22_cinema_i2v');
    for (const id of ['wan22_i2v_lightning', 'minimax_h3_standard']) {
      expect(modelById(id)).toMatchObject({ model_id: id, hidden: true });
    }
    expect(CREATION_MODELS.some(model => ['wan22_ti2v_5b', 'wan21_vace_1_3b'].includes(model.model_id))).toBe(false);
    expect(selectableModels().map((model) => model.model_id)).toEqual([
      'qwen21_stock_t2i', 'qwen21_stock_edit', 'z_image_turbo', 'flux_klein_4b',
      'wan22_cinema_i2v', 'wan22_fun_control', 'wan22_fun_camera',
    ]);
  });
});

describe('Wan short draft duration', () => {
  it('restores 3.5s on mobile and allows returning to 5s', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    saveCreationPrefs(WORKSPACE, 'video', {
      modelId: 'wan22_cinema_i2v', aspectRatio: '16:9', quality: 'standard', count: 1,
      videoResolution: '360p', videoDuration: 3.5,
    });
    const first = renderComposer(adapter, WORKSPACE, 'video');
    expect(await screen.findByTestId('video-duration-chip')).toHaveTextContent('3.5 秒');
    await pickOption(user, 'video-duration-chip', '^5 秒$');
    expect(screen.getByTestId('video-duration-chip')).toHaveTextContent('5 秒');
    await pickOption(user, 'video-duration-chip', '3.5 秒');
    first.unmount();
    renderComposer(adapter, WORKSPACE, 'video');
    expect(await screen.findByTestId('video-duration-chip')).toHaveTextContent('3.5 秒');
    adapter.dispose();
  });
});


describe('视频快速开关与模式记忆', () => {
  it('首次默认电影精修视频且关闭快速；切换图像/视频后重挂载恢复最后模式与状态', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    let view = renderComposer(adapter, WORKSPACE, 'remember');
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('3:4');
    expect(screen.queryByTestId('model-chip')).toBeNull();
    expect(screen.getByTestId('video-fast-toggle')).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByTestId('video-fast-toggle'));
    expect(loadCreationPrefs(WORKSPACE, 'video')?.videoFast).toBe(true);
    view.unmount();
    view = renderComposer(adapter, WORKSPACE, 'remember');
    expect(screen.getByTestId('video-fast-toggle')).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '文生图' }));
    view.unmount();
    view = renderComposer(adapter, WORKSPACE, 'remember');
    expect(screen.getByTestId('model-chip')).toHaveTextContent('Qwen · 标准');
    expect(screen.queryByTestId('video-fast-toggle')).toBeNull();
    await user.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '视频' }));
    view.unmount();
    renderComposer(adapter, WORKSPACE, 'remember');
    expect(screen.getByTestId('video-fast-toggle')).toHaveAttribute('aria-pressed', 'true');
    adapter.dispose();
  });

  it('Wan 所有时长的快速开关独立控制请求质量与帧数，清晰度不改变开关', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const submit = vi.spyOn(adapter, 'submitJob');
    renderComposer(adapter, WORKSPACE, 'video');
    for (const [duration, fastFrames, standardFrames] of [[3.5, 37, 57], [5, 53, 81], [7, 73, 113]]) {
      await pickOption(user, 'video-duration-chip', `^${duration} 秒$`);
      for (const fast of [true, false]) {
        if (screen.getByTestId('video-fast-toggle').getAttribute('aria-pressed') !== String(fast)) {
          await user.click(screen.getByTestId('video-fast-toggle'));
        }
        fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '镜头缓缓前进' } });
        await user.click(screen.getByTestId('composer-submit'));
        await waitFor(() => expect(submit).toHaveBeenLastCalledWith('generate_video', expect.objectContaining({
          quality: fast ? 'fast' : 'standard', duration_sec: duration, frames: fast ? fastFrames : standardFrames,
        })));
        await waitFor(() => expect(screen.getByTestId('composer-input')).toHaveValue(''));
      }
    }
    await pickOption(user, 'video-resolution-chip', '720p');
    expect(screen.getByTestId('video-fast-toggle')).toHaveAttribute('aria-pressed', 'false');
    adapter.dispose();
  });
});


it.each(['fast', 'standard', 'hd'] as const)('视频重新编辑按历史 %s 恢复快速状态，覆盖当前偏好', async (quality) => {
  const adapter = makeAdapter();
  const job = await adapter.submitJob('generate_video', { prompt: '历史视频', quality, model_id: 'wan22_cinema_i2v', aspect_ratio: '16:9', source_asset_id: '', duration_sec: 3.5, resolution: '360p' });
  job.request_snapshot = { version: 1, mode: 'video', prompt: '历史视频', user_prompt: '历史视频', quality, model_id: 'minimax_h3_standard', aspect_ratio: '16:9', duration_sec: 3.5 };
  const draft = await jobToReEditDraft(job, async () => null);
  expect(draft.modelId).toBe('wan22_cinema_i2v');
  expect(draft.videoFast).toBe(quality === 'fast');
  expect(draft.videoDuration).toBe(3.5);
  renderComposer(adapter, WORKSPACE, 'remember', draft);
  expect(screen.getByTestId('video-fast-toggle')).toHaveAttribute('aria-pressed', String(quality === 'fast'));
  expect(screen.getByTestId('video-duration-chip')).toHaveTextContent('3.5 秒');
  adapter.dispose();
});


it.each(['wan22_ti2v_5b', 'wan21_vace_1_3b', 'wan22_i2v_lightning'])('migrates saved video preferences for %s and submits with the cinema model', async (modelId) => {
  const user = userEvent.setup();
  const adapter = makeAdapter();
  const submit = vi.spyOn(adapter, 'submitJob');
  localStorage.setItem(creationPrefsKey(WORKSPACE), JSON.stringify({
    version: 4, lastMode: 'video',
    video: { lastModelId: modelId, models: { [modelId]: {
      aspectRatio: '16:9', videoResolution: '480p', videoDuration: 3.5, videoFast: false,
    } } },
  }));
  expect(loadCreationPrefs(WORKSPACE, 'video')).toMatchObject({ modelId: 'wan22_cinema_i2v', aspectRatio: '16:9', videoDuration: 3.5, videoFast: false });
  renderComposer(adapter, WORKSPACE, 'video');
  expect(screen.queryByTestId('model-chip')).toBeNull();
  await user.click(screen.getByTestId('add-reference'));
  expect(await screen.findByRole('dialog', { name: '添加首帧' })).toBeInTheDocument();
  await user.upload(screen.getByTestId('reference-file-input'), new File(['frame'], 'reference.png', { type: 'image/png' }));
  fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '主体进入新场景' } });
  await user.click(screen.getByTestId('composer-submit'));
  await waitFor(() => expect(submit).toHaveBeenLastCalledWith('generate_video', expect.objectContaining({
    model_id: 'wan22_cinema_i2v', source_asset_id: expect.stringMatching(/^asset_upload_/),
    duration_sec: 3.5, quality: 'standard', frames: 57,
  })));
  adapter.dispose();
});

it.each(['image', 'edit', 'video'] as const)('%s fresh preferences and default model use 3:4', mode => {
  expect(getModelDefaults(defaultModelForMode(mode).model_id).aspectRatio).toBe('3:4');
  expect(loadCreationPrefs(WORKSPACE, mode)?.aspectRatio ?? getModelDefaults(defaultModelForMode(mode).model_id).aspectRatio).toBe('3:4');
  for (const model of CREATION_MODELS.filter(model => model.mode === mode)) {
    expect(model.defaults?.aspectRatio ?? getModelDefaults(model.model_id).aspectRatio).toBeDefined();
    expect(model.capabilities?.supportedAspectRatios ?? ['1:1', '3:4', '9:16', '16:9']).toContain(getModelDefaults(model.model_id).aspectRatio);
  }
});

it('syncs the most recent timestamp in both directions and preserves explicit clears', async () => {
  const workspace = 'clock-sync';
  expect(hasSavedLastUsedConfig(workspace)).toBe(false);
  const older = updateLastUsedConfig(workspace, { mode: 'image', image: { prompt: 'PC draft', count: 2 } });
  const newer = {
    ...older, updatedAt: older.updatedAt + 10,
    image: { ...older.image, prompt: '', directiveId: null, loraEnabled: false, count: 3 },
  };
  const adapter = {
    getCreationPreferences: vi.fn(async () => ({ version: 4, lastUsed: newer })),
    saveCreationPreferences: vi.fn(async () => null),
  };
  await expect(syncGatewayPreferences(workspace, adapter)).resolves.toMatchObject({ lastUsed: newer });
  expect(loadLastUsedConfig(workspace)).toEqual(newer);
  expect(adapter.saveCreationPreferences).not.toHaveBeenCalled();

  const local = updateLastUsedConfig(workspace, { video: { prompt: 'PC video', duration: 20 }, mode: 'video' }, adapter);
  expect(local.updatedAt).toBeGreaterThan(newer.updatedAt);
  await syncGatewayPreferences(workspace, adapter);
  expect(adapter.saveCreationPreferences).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    updatedAt: local.updatedAt, lastUsed: local,
  }), workspace);
  expect(local.image).toEqual(newer.image);
});

it('pushes a workspace mode switch with the newest controls and keeps the video model fixed', async () => {
  const adapter = makeAdapter();
  const save = vi.spyOn(adapter, 'saveCreationPreferences');
  updateLastUsedConfig(WORKSPACE, { mode: 'image', video: { aspectRatio: '9:16', fast: false, count: 3 } });
  renderComposer(adapter, WORKSPACE, 'remember');
  await userEvent.click(within(screen.getByTestId('qwen-controls')).getByRole('button', { name: '视频' }));
  expect(screen.queryByTestId('model-chip')).toBeNull();
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    lastUsed: expect.objectContaining({ mode: 'video', video: expect.objectContaining({
      modelId: 'wan22_cinema_i2v', aspectRatio: '9:16', fast: false, count: 3,
    }) }),
  }), WORKSPACE));
  adapter.dispose();
});

it('restores the image model after a temporary reference edit without rewriting shared image parameters', async () => {
  const adapter = makeAdapter();
  const user = userEvent.setup();
  const submit = vi.spyOn(adapter, 'submitJob');
  updateLastUsedConfig(WORKSPACE, {
    mode: 'image',
    image: { modelId: 'qwen21_stock_t2i', editModelId: 'qwen21_stock_edit', aspectRatio: '16:9', count: 3, loraEnabled: false },
  });
  renderComposer(adapter, WORKSPACE, 'remember');
  expect(screen.getByTestId('model-chip')).toHaveTextContent('Qwen · 标准');
  await user.click(screen.getByTestId('add-reference'));
  await user.upload(screen.getByTestId('reference-file-input'), new File(['ref'], 'reference.png', { type: 'image/png' }));
  await waitFor(() => expect(screen.getByTestId('edit-mode-chip')).toBeInTheDocument());
  expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9');
  await user.type(screen.getByTestId('composer-input'), 'edit lighting');
  await user.click(screen.getByTestId('composer-submit'));
  await waitFor(() => expect(submit).toHaveBeenCalledWith('edit_image', expect.objectContaining({
    model_id: 'qwen21_stock_edit', aspect_ratio: '16:9', loras: [],
  })));
  await user.click(screen.getByRole('button', { name: /移除参考/ }));
  expect(screen.getByTestId('model-chip')).toHaveTextContent('Qwen · 标准');
  expect(loadLastUsedConfig(WORKSPACE).image).toMatchObject({
    modelId: 'qwen21_stock_t2i', aspectRatio: '16:9', count: 3, loraEnabled: false, prompt: 'edit lighting',
  });
  adapter.dispose();
});
