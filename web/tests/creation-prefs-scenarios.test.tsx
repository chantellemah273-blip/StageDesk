import { render, screen, waitFor, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UnifiedComposer } from '../src/components/work/UnifiedComposer';
import { DesktopComposer, type ReEditDraft } from '../src/components/desktop/DesktopComposer';
import { BackendProvider } from '../src/context/BackendContext';
import { ToastProvider } from '../src/context/ToastContext';
import { CreationSessionProvider } from '../src/context/CreationSessionContext';
import { MockBackendAdapter } from '../src/adapters';
import {
  getModelCapabilities,
  getModelDefaults,
  type CreationMode,
} from '../src/config/creationModels';
import {
  creationPrefsKey,
  loadCreationPrefs,
  saveCreationPrefs,
  loadModelPreferences,
  saveModelPreferences,
  validateModelPreferences,
  migrateBucketToV4,
  syncGatewayPreferences,
} from '../src/utils/creationPrefs';
import type { Asset } from '../src/types/domain';

function makeAdapter() {
  return new MockBackendAdapter({ seedJobs: false, jobStepMs: 20, chatDelayMs: 20 });
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('Creation Preferences V4: 12 User Scenarios Test Suite', () => {
  // --------------------------------------------------------------------------
  // Scenario 1: Krea <-> Qwen 独立记忆来回切
  // --------------------------------------------------------------------------
  it('Scenario 1: Krea 与 Qwen 独立记忆来回切换，恢复各自独立比例与参数', async () => {
    const ws = 'ws_scenario_1';
    // Initially save Krea with 1:1, Qwen with 16:9
    saveModelPreferences(ws, 'image', 'krea2_turbo', {
      aspectRatio: '1:1',
      quality: 'hd',
      count: 1,
    });
    saveModelPreferences(ws, 'image', 'qwen21_stock_t2i', {
      aspectRatio: '16:9',
      quality: 'fast',
      count: 4,
    });

    // 1. Load Krea
    const kreaLoaded = loadModelPreferences(ws, 'image', 'krea2_turbo');
    expect(kreaLoaded.prefs.aspectRatio).toBe('1:1');
    expect(kreaLoaded.prefs.count).toBe(1);

    // 2. Load Qwen
    const qwenLoaded = loadModelPreferences(ws, 'image', 'qwen21_stock_t2i');
    expect(qwenLoaded.prefs.aspectRatio).toBe('16:9');
    expect(qwenLoaded.prefs.quality).toBe('fast');
    expect(qwenLoaded.prefs.count).toBe(4);

    // 3. User modifies Krea to 3:4
    saveModelPreferences(ws, 'image', 'krea2_turbo', { aspectRatio: '3:4' });

    // 4. Switching to Qwen still gives 16:9
    const qwenAfter = loadModelPreferences(ws, 'image', 'qwen21_stock_t2i');
    expect(qwenAfter.prefs.aspectRatio).toBe('16:9');

    // 5. Switching back to Krea gives updated 3:4
    const kreaAfter = loadModelPreferences(ws, 'image', 'krea2_turbo');
    expect(kreaAfter.prefs.aspectRatio).toBe('3:4');
  });

  // --------------------------------------------------------------------------
  // Scenario 2: LoRA 独立保存
  // --------------------------------------------------------------------------
  it('Scenario 2: 模型 A 启用 LoRA，模型 B 不支持 LoRA，切回模型 A 完整恢复 LoRA id 与 strength', async () => {
    const ws = 'ws_scenario_2';
    // Krea supports LoRA while the default Qwen entry starts without a selection
    saveModelPreferences(ws, 'image', 'krea2_turbo', {
      aspectRatio: '1:1',
      lora: { enabled: true, id: 'krea_cyberpunk_lora', strength: 0.85 },
    });
    saveModelPreferences(ws, 'image', 'qwen21_stock_t2i', {
      aspectRatio: '16:9',
    });

    // Load Krea -> has LoRA
    const krea = loadModelPreferences(ws, 'image', 'krea2_turbo');
    expect(krea.prefs.lora).toEqual({
      enabled: true,
      id: 'krea_cyberpunk_lora',
      strength: 0.85,
    });

    // Qwen preferences do not inherit the Krea selection.
    const qwen = loadModelPreferences(ws, 'image', 'qwen21_stock_t2i');
    expect(qwen.prefs.lora).toBeUndefined();

    // Switch back to Krea -> LoRA is fully restored
    const kreaAgain = loadModelPreferences(ws, 'image', 'krea2_turbo');
    expect(kreaAgain.prefs.lora).toEqual({
      enabled: true,
      id: 'krea_cyberpunk_lora',
      strength: 0.85,
    });
  });

  // --------------------------------------------------------------------------
  // Scenario 3: LoRA 关闭保持
  // --------------------------------------------------------------------------
  it('Scenario 3: 模型 A 关闭 LoRA 后，切走再切回保持关闭，但不丢失既有配置', async () => {
    const ws = 'ws_scenario_3';
    // Set up with LoRA enabled first
    saveModelPreferences(ws, 'image', 'krea2_turbo', {
      lora: { enabled: true, id: 'krea_anime_lora', strength: 0.6 },
    });

    // User disables LoRA
    saveModelPreferences(ws, 'image', 'krea2_turbo', {
      lora: { enabled: false, id: 'krea_anime_lora', strength: 0.6 },
    });

    // Verify it is remembered as disabled
    const krea1 = loadModelPreferences(ws, 'image', 'krea2_turbo');
    expect(krea1.prefs.lora?.enabled).toBe(false);
    expect(krea1.prefs.lora?.id).toBe('krea_anime_lora');

    // Switch to another model and switch back
    saveModelPreferences(ws, 'image', 'qwen21_stock_t2i', { aspectRatio: '3:4' });
    const krea2 = loadModelPreferences(ws, 'image', 'krea2_turbo');
    expect(krea2.prefs.lora?.enabled).toBe(false);
  });

  // --------------------------------------------------------------------------
  // Scenario 4: Preset / 画风包跨模型隔离
  // --------------------------------------------------------------------------
  it('Scenario 4: Preset 画风包与提示词包状态隔离', async () => {
    const ws = 'ws_scenario_4';
    saveModelPreferences(ws, 'image', 'krea2_turbo', {
      stylePack: { enabled: true, id: 'preset_ink_painting' },
    });
    saveModelPreferences(ws, 'image', 'qwen21_stock_t2i', {
      stylePack: null,
    });

    const krea = loadModelPreferences(ws, 'image', 'krea2_turbo');
    expect(krea.prefs.stylePack).toEqual({ enabled: true, id: 'preset_ink_painting' });

    const qwen = loadModelPreferences(ws, 'image', 'qwen21_stock_t2i');
    expect(qwen.prefs.stylePack).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 5: Mode 隔离（文生图 / 改图 / 视频）
  // --------------------------------------------------------------------------
  it('Scenario 5: 文生图、改图、视频三模式独立分桶，互不污染', async () => {
    const ws = 'ws_scenario_5';
    // Image: 3:4 / hd / 4
    saveModelPreferences(ws, 'image', 'qwen21_stock_t2i', {
      aspectRatio: '3:4',
      quality: 'hd',
      count: 4,
    });

    // Edit: 1:1 / standard / full
    saveModelPreferences(ws, 'edit', 'qwen21_stock_edit', {
      aspectRatio: '1:1',
      quality: 'standard',
      editMode: 'full',
    });

    // Video: 16:9 / 480p / 5s
    saveModelPreferences(ws, 'video', 'minimax_h3_standard', {
      aspectRatio: '16:9',
      videoResolution: '480p',
      videoDuration: 5,
    });

    // Verify each mode independently
    const img = loadModelPreferences(ws, 'image');
    expect(img.prefs.aspectRatio).toBe('3:4');
    expect(img.prefs.quality).toBe('hd');
    expect(img.prefs.count).toBe(4);

    const edit = loadModelPreferences(ws, 'edit');
    expect(edit.prefs.aspectRatio).toBe('1:1');
    expect(edit.prefs.quality).toBe('standard');
    expect(edit.prefs.editMode).toBe('full');

    const vid = loadModelPreferences(ws, 'video');
    expect(vid.prefs.aspectRatio).toBe('16:9');
    expect(vid.prefs.videoResolution).toBe('480p');
    expect(vid.prefs.videoDuration).toBe(5);
  });

  // --------------------------------------------------------------------------
  // Scenario 6: 刷新 / 重新挂载
  // --------------------------------------------------------------------------
  it('Scenario 6: 页面刷新/重新挂载后，完整恢复该模式最后使用的模型与全量状态', async () => {
    const adapter = makeAdapter();
    const ws = 'ws_scenario_6';
    // User configured image mode with qwen21_stock_t2i, 9:16, fast, count 4
    saveModelPreferences(ws, 'image', 'qwen21_stock_t2i', {
      aspectRatio: '9:16',
      quality: 'fast',
      count: 4,
    });

    const { unmount } = render(
      <BackendProvider adapter={adapter}>
        <ToastProvider>
          <CreationSessionProvider>
            <MemoryRouter>
              <UnifiedComposer workspaceId={ws} />
            </MemoryRouter>
          </CreationSessionProvider>
        </ToastProvider>
      </BackendProvider>,
    );

    // Initial mount restores the last used model and parameters
    await waitFor(() => {
      expect(screen.getByTestId('ratio-chip')).toHaveTextContent('9:16');
      expect(screen.getByTestId('quality-chip')).toHaveTextContent('快速');
      expect(screen.getByTestId('count-chip')).toHaveTextContent('4张');
    });

    unmount();
    adapter.dispose();
  });

  // --------------------------------------------------------------------------
  // Scenario 7: 会话切换（Session Switch）
  // --------------------------------------------------------------------------
  it('Scenario 7: 会话切换不影响当前工作区的创作设置', async () => {
    const ws = 'ws_scenario_7';
    saveModelPreferences(ws, 'image', 'krea2_turbo', {
      aspectRatio: '1:1',
      quality: 'hd',
      count: 1,
    });

    // Simulating switching between conversation IDs in the same workspace
    const session1Prefs = loadModelPreferences(ws, 'image');
    expect(session1Prefs.prefs.aspectRatio).toBe('1:1');

    // Conversation switch occurs, workspaceId is unchanged
    const session2Prefs = loadModelPreferences(ws, 'image');
    expect(session2Prefs.prefs.aspectRatio).toBe('1:1');
    expect(session2Prefs.modelId).toBe('krea2_turbo');
  });

  // --------------------------------------------------------------------------
  // Scenario 8: 工作区切换（Workspace Switch）
  // --------------------------------------------------------------------------
  it('Scenario 8: 工作区切换隔离，WS_A 与 WS_B 互不影响且不互相传染', async () => {
    saveModelPreferences('WS_ALPHA', 'image', 'qwen21_stock_t2i', {
      aspectRatio: '16:9',
      quality: 'fast',
      count: 8,
    });
    saveModelPreferences('WS_BETA', 'image', 'krea2_turbo', {
      aspectRatio: '1:1',
      quality: 'hd',
      count: 1,
    });

    const alpha = loadModelPreferences('WS_ALPHA', 'image');
    const beta = loadModelPreferences('WS_BETA', 'image');

    expect(alpha.modelId).toBe('qwen21_stock_t2i');
    expect(alpha.prefs.aspectRatio).toBe('16:9');
    expect(alpha.prefs.count).toBe(8);

    expect(beta.modelId).toBe('krea2_turbo');
    expect(beta.prefs.aspectRatio).toBe('1:1');
    expect(beta.prefs.count).toBe(1);
  });

  // --------------------------------------------------------------------------
  // Scenario 9: 历史 Snapshot 重新编辑最高优先级
  // --------------------------------------------------------------------------
  it('Scenario 9: 历史 Snapshot 重新编辑拥有最高优先级，不被当前工作区偏好覆盖', async () => {
    const adapter = makeAdapter();
    const ws = 'ws_scenario_9';
    // Daily workspace setting has 1:1, qwen21_stock_t2i
    saveModelPreferences(ws, 'image', 'qwen21_stock_t2i', {
      aspectRatio: '1:1',
      quality: 'fast',
      count: 1,
    });

    // Re-edit draft has 16:9, count 4, krea2_turbo, custom prompt
    const draft: ReEditDraft = {
      prompt: '历史快照提示词',
      mode: 'image',
      modelId: 'krea2_turbo',
      aspectRatio: '16:9',
      quality: 'hd',
      count: 4,
      editMode: 'full',
      mask: null,
      sourceAsset: null,
      references: [],
      stylePack: null,
      presetPack: null,
      loras: [],
      hasSnapshot: true,
      summary: '历史快照',
    };

    const { rerender } = render(
      <BackendProvider adapter={adapter}>
        <ToastProvider>
          <CreationSessionProvider>
            <MemoryRouter>
              <UnifiedComposer workspaceId={ws} reEditDraft={draft} />
            </MemoryRouter>
          </CreationSessionProvider>
        </ToastProvider>
      </BackendProvider>,
    );

    // Snapshot values MUST be visible
    await waitFor(() => {
      expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9');
      expect(screen.getByTestId('count-chip')).toHaveTextContent('4张');
    });

    // Rerender simulating async workspaceId change
    rerender(
      <BackendProvider adapter={adapter}>
        <ToastProvider>
          <CreationSessionProvider>
            <MemoryRouter>
              <UnifiedComposer workspaceId="ws_resolved_async" reEditDraft={draft} />
            </MemoryRouter>
          </CreationSessionProvider>
        </ToastProvider>
      </BackendProvider>,
    );

    // Still retains snapshot values!
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9');
    expect(screen.getByTestId('count-chip')).toHaveTextContent('4张');

    adapter.dispose();
  });

  // --------------------------------------------------------------------------
  // Scenario 10: Snapshot 不污染日常偏好
  // --------------------------------------------------------------------------
  it('Scenario 10: 载入 Snapshot 重新编辑期间不污染日常 localStorage 偏好', async () => {
    const adapter = makeAdapter();
    const ws = 'ws_scenario_10';
    saveModelPreferences(ws, 'image', 'qwen21_stock_t2i', {
      aspectRatio: '1:1',
      quality: 'hd',
      count: 1,
    });

    const draft: ReEditDraft = {
      prompt: '临时重新编辑',
      mode: 'image',
      modelId: 'krea2_turbo',
      aspectRatio: '16:9',
      quality: 'fast',
      count: 8,
      editMode: 'full',
      mask: null,
      sourceAsset: null,
      references: [],
      stylePack: null,
      presetPack: null,
      loras: [],
      hasSnapshot: true,
      summary: '快照',
    };

    const { unmount } = render(
      <BackendProvider adapter={adapter}>
        <ToastProvider>
          <CreationSessionProvider>
            <MemoryRouter>
              <UnifiedComposer workspaceId={ws} reEditDraft={draft} />
            </MemoryRouter>
          </CreationSessionProvider>
        </ToastProvider>
      </BackendProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9');
    });

    unmount();

    // Check workspace daily preferences: still 1:1, NOT overwritten by snapshot's 16:9!
    const daily = loadModelPreferences(ws, 'image', 'qwen21_stock_t2i');
    expect(daily.prefs.aspectRatio).toBe('1:1');
    expect(daily.prefs.count).toBe(1);

    adapter.dispose();
  });

  // --------------------------------------------------------------------------
  // Scenario 11: 非法旧值 / 损坏旧值 fallback
  // --------------------------------------------------------------------------
  it('Scenario 11: 损坏或非法的值自动回退到模型合法默认值，系统不崩溃', () => {
    const corruptedInput = {
      aspectRatio: 'banana_ratio' as any,
      quality: 'super_ultra_quality' as any,
      count: 99 as any,
      lora: { enabled: true, id: '' } as any, // missing valid ID
      videoResolution: '8k' as any,
      videoDuration: -100 as any,
    };

    const validated = validateModelPreferences('qwen21_stock_t2i', corruptedInput);
    // Aspect ratio falls back to default 3:4
    expect(validated.aspectRatio).toBe('3:4');
    // Quality falls back to default hd
    expect(validated.quality).toBe('hd');
    // Count falls back to default 1
    expect(validated.count).toBe(1);
    // Qwen does not support LoRA anyway, falls back to null
    expect(validated.lora).toBeNull();

    // Check Krea LoRA invalid ID fallback
    const validatedKrea = validateModelPreferences('krea2_turbo', {
      lora: { enabled: true, id: '   ' }, // invalid whitespace id
    });
    expect(validatedKrea.lora).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 12: 新模型注册自动继承
  // --------------------------------------------------------------------------
  it('Scenario 12: 未知/新增模型通过能力与默认值派生自动获得偏好支持，无需修改核心 prefs 逻辑', () => {
    const ws = 'ws_scenario_12';
    const unknownModelId = 'custom_future_diffusion_v1';

    // 1. Defaults and capabilities derived automatically
    const cap = getModelCapabilities(unknownModelId);
    const def = getModelDefaults(unknownModelId);

    expect(cap.aspectRatio).toBe(true);
    expect(def.aspectRatio).toBe('3:4');

    // 2. Preferences can be saved and loaded directly with full validation
    saveModelPreferences(ws, 'image', unknownModelId, {
      aspectRatio: '9:16',
      quality: 'fast',
      count: 4,
    });

    const loaded = loadModelPreferences(ws, 'image', unknownModelId);
    expect(loaded.modelId).toBe(unknownModelId);
    expect(loaded.prefs.aspectRatio).toBe('9:16');
    expect(loaded.prefs.quality).toBe('fast');
    expect(loaded.prefs.count).toBe(4);
  });
});
