import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UnifiedComposer } from '../src/components/work/UnifiedComposer';
import { DesktopComposer } from '../src/components/desktop/DesktopComposer';
import { BackendProvider } from '../src/context/BackendContext';
import { ToastProvider } from '../src/context/ToastContext';
import { CreationSessionProvider, useCreationSession } from '../src/context/CreationSessionContext';
import { MockBackendAdapter } from '../src/adapters';
import { creationPrefsKey, loadCreationPrefs, saveCreationPrefs } from '../src/utils/creationPrefs';
import type { ReEditDraft } from '../src/components/desktop/DesktopComposer';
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

describe('Phase A: 四个 P0 定点验证', () => {
  it('P0-1: 历史任务 snapshot 恢复后，workspaceId 异步解析/切换不得覆盖 snapshot', async () => {
    const adapter = makeAdapter();
    const mockAsset: Asset = {
      asset_id: 'ast_test_1',
      name: 'test.png',
      kind: 'image',
      url: 'http://localhost/test.png',
      created_at: new Date().toISOString(),
    };
    // Prior prefs in WS_B has 1:1
    saveCreationPrefs('WS_B', 'image', {
      modelId: 'qwen21_stock_t2i',
      aspectRatio: '1:1',
      quality: 'standard',
      count: 1,
    });

    const snapshotDraft: ReEditDraft = {
      prompt: '古风女剑仙',
      mode: 'image',
      modelId: 'krea2_turbo',
      aspectRatio: '16:9',
      quality: 'hd',
      count: 4,
      editMode: 'full',
      mask: null,
      sourceAsset: null,
      references: [mockAsset],
      stylePack: null,
      presetPack: null,
      loras: [],
      hasSnapshot: true,
      summary: '古风女剑仙',
    };

    const { rerender } = render(
      <BackendProvider adapter={adapter}>
        <ToastProvider>
          <CreationSessionProvider>
            <MemoryRouter>
              <UnifiedComposer workspaceId="WS_A" reEditDraft={snapshotDraft} />
            </MemoryRouter>
          </CreationSessionProvider>
        </ToastProvider>
      </BackendProvider>,
    );

    // Initial render shows snapshot's 16:9
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9'));
    expect(screen.getByTestId('count-chip')).toHaveTextContent('4张');

    // Simulate workspaceId resolving or switching to WS_B (which has 1:1)
    rerender(
      <BackendProvider adapter={adapter}>
        <ToastProvider>
          <CreationSessionProvider>
            <MemoryRouter>
              <UnifiedComposer workspaceId="WS_B" reEditDraft={snapshotDraft} />
            </MemoryRouter>
          </CreationSessionProvider>
        </ToastProvider>
      </BackendProvider>,
    );

    // MUST NOT be overwritten by WS_B's 1:1! Must retain snapshot's 16:9!
    expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9');
    expect(screen.getByTestId('count-chip')).toHaveTextContent('4张');
    adapter.dispose();
  });

  it('P0-2: DesktopComposer mount 时不把旧 workspace 的参数写进新 workspace', async () => {
    const adapter = makeAdapter();
    // Pre-populate WS_A with custom values
    saveCreationPrefs('WS_A', 'image', {
      modelId: 'qwen21_stock_t2i',
      aspectRatio: '1:1',
      quality: 'fast',
      count: 8,
      videoResolution: '480p',
      videoDuration: 7,
    });

    // Mount DesktopComposer on a completely brand new workspace 'WS_BRAND_NEW' without user action
    const { unmount } = render(
      <BackendProvider adapter={adapter}>
        <ToastProvider>
          <CreationSessionProvider>
            <MemoryRouter>
              <DesktopComposer workspaceId="WS_BRAND_NEW" />
            </MemoryRouter>
          </CreationSessionProvider>
        </ToastProvider>
      </BackendProvider>,
    );

    // Must NOT write to WS_BRAND_NEW bucket simply by mounting
    const stored = localStorage.getItem(creationPrefsKey('WS_BRAND_NEW'));
    expect(stored).toBeNull();
    expect(loadCreationPrefs('WS_BRAND_NEW', 'image')).toBeNull();

    unmount();
    adapter.dispose();
  });

  it('P0-3: 视频/改图模式下触发 referenceHandoff 不会把旧模式参数写脏文生图 bucket', async () => {
    const user = userEvent.setup();
    const adapter = makeAdapter();
    const mockAsset: Asset = {
      asset_id: 'ast_ref_output',
      name: 'output.png',
      kind: 'image',
      url: 'http://localhost/output.png',
      created_at: new Date().toISOString(),
    };

    // Pre-set image mode prefs to 3:4 / hd / 4
    saveCreationPrefs('WS_P0_3', 'image', {
      modelId: 'qwen21_stock_t2i',
      aspectRatio: '3:4',
      quality: 'hd',
      count: 4,
    });

    // Save video prefs with 16:9
    saveCreationPrefs('WS_P0_3', 'video', {
      modelId: 'minimax_h3_standard',
      aspectRatio: '16:9',
      quality: 'standard',
      count: 1,
      videoResolution: '360p',
      videoDuration: 5,
    });

    let triggerHandoff: ((asset: Asset) => void) | null = null;
    function TestConsumer() {
      const session = useCreationSession();
      triggerHandoff = session.useAsComposerReference;
      return null;
    }

    render(
      <BackendProvider adapter={adapter}>
        <ToastProvider>
          <CreationSessionProvider>
            <TestConsumer />
            <MemoryRouter>
              <UnifiedComposer workspaceId="WS_P0_3" initialMode="video" />
            </MemoryRouter>
          </CreationSessionProvider>
        </ToastProvider>
      </BackendProvider>,
    );

    // In video mode, aspect ratio is 16:9
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('16:9'));

    // Trigger referenceHandoff using the button/hook
    await act(async () => {
      triggerHandoff?.(mockAsset);
    });

    // A single handoff reference uses the edit route, while the image bucket retains its count.
    await waitFor(() => expect(screen.getByTestId('ratio-chip')).toHaveTextContent('3:4'));
    expect(screen.getByTestId('edit-mode-chip')).toHaveTextContent('整图');
    expect(screen.queryByTestId('count-chip')).toBeNull();

    // And image bucket must remain intact, not corrupted with 16:9
    const imagePrefs = loadCreationPrefs('WS_P0_3', 'image');
    expect(imagePrefs?.aspectRatio).toBe('3:4');
    expect(imagePrefs?.count).toBe(4);
    adapter.dispose();
  });

  it('P0-4: saveCreationPrefs 采用字段合并，不抹除既有自定义字段 (如 lora, stylePackId)', () => {
    const ws = 'WS_MERGE_TEST';
    // Manually place a bucket with lora and stylePackId
    const initialRaw = {
      image: {
        modelId: 'krea2_turbo',
        aspectRatio: '3:4',
        quality: 'hd',
        count: 1,
        version: 3,
        lora: { enabled: true, id: 'chinese_ink', strength: 0.72 },
        stylePackId: 'preset_ink_1',
      },
    };
    localStorage.setItem(creationPrefsKey(ws), JSON.stringify(initialRaw));

    // Update aspect ratio to 16:9 via saveCreationPrefs
    saveCreationPrefs(ws, 'image', {
      modelId: 'krea2_turbo',
      aspectRatio: '16:9',
      quality: 'hd',
      count: 4,
    });

    // Verify raw JSON in localStorage still retains lora and stylePackId!
    const rawAfter = JSON.parse(localStorage.getItem(creationPrefsKey(ws))!);
    expect(rawAfter.image.aspectRatio).toBe('16:9');
    expect(rawAfter.image.count).toBe(4);
    expect(rawAfter.image.lora).toEqual({ enabled: true, id: 'chinese_ink', strength: 0.72 });
    expect(rawAfter.image.stylePackId).toBe('preset_ink_1');
  });
});
