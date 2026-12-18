import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Asset, Job, KreaLoraRegistryEntry, RequestSnapshot } from '../src/types/domain';
import { jobToReEditDraft } from '../src/utils/reEditDraft';
import { Lightbox } from '../src/components/common/Lightbox';

const asset = (id: string): Asset => ({ asset_id: id, kind: 'image', title: id, url: `/api/assets/${id}/file`, source: 'gateway', created_at: '2026-09-01T00:00:00Z' });
const snapshot: RequestSnapshot = {
  version: 1, mode: 'image', prompt: '旧风格\n原文', user_prompt: '原文', model_id: 'qwen21_stock_t2i',
  aspect_ratio: '16:9', quality: 'hd', count: 4, seed: 9283, source_asset_id: null,
  reference_asset_ids: ['ref-1'], style_snapshot: { id: 'style-a', name: '旧风格', prompt: '旧风格', scope: 'image', apply_mode: 'append' }, preset_snapshot: null,
};

describe('历史生成输入', () => {
  it('使用历史快照恢复字段、用户原文、参考图和旧画风，不读取当前画风', async () => {
    const job: Job = { job_id: 'old-job', type: 'generate_image', status: 'completed', progress: 100,
      input: { prompt: snapshot.prompt, quality: 'standard', aspect_ratio: '1:1', count: 1 },
      request_snapshot: snapshot, output_asset_ids: ['output-not-source'],
      created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:01:00Z' };
    const getAsset = vi.fn(async (id: string) => asset(id));
    const draft = await jobToReEditDraft(job, getAsset);
    expect(draft).toMatchObject({ prompt: '原文', modelId: 'qwen21_stock_t2i', aspectRatio: '16:9', quality: 'hd', count: 4 });
    expect(draft.stylePack?.id).toBe('style-a');
    expect(draft.references?.map(item => item.asset_id)).toEqual(['ref-1']);
    expect(getAsset).toHaveBeenCalledWith('ref-1');
    expect(getAsset).not.toHaveBeenCalledWith('output-not-source');
  });

  it('改图恢复原始 source、mask、提示词包；缺失素材明确失败', async () => {
    const mask = { version: 1 as const, source_asset_id: 'source-1', width: 512, height: 512, brush_size: 32, strokes: [], updated_at: '2026-09-01' };
    const job: Job = { job_id: 'edit-job', type: 'edit_image', status: 'completed', progress: 100,
      input: { prompt: '改衣服', quality: 'hd', source_asset_id: 'source-1', edit_mode: 'local', mask },
      request_snapshot: { ...snapshot, mode: 'edit', prompt: '改衣服', user_prompt: '改衣服', source_asset_id: 'source-1', reference_asset_ids: [], style_snapshot: null, preset_snapshot: { id: 'preset-a', name: '旧预设', prompt: '改衣服', scope: 'edit', apply_mode: 'replace' }, edit_mode: 'local', mask },
      output_asset_ids: ['output-1'], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:01:00Z' };
    const draft = await jobToReEditDraft(job, async id => asset(id));
    expect(draft.sourceAsset?.asset_id).toBe('source-1');
    expect(draft.mask).toEqual(mask);
    expect(draft.presetPack?.id).toBe('preset-a');
    await expect(jobToReEditDraft(job, async () => null)).rejects.toThrow('历史参考图或原图已不可用');
  });

  it('历史快照恢复原模型、LoRA 与 Strength；LoRA 文件不可用时阻止重新编辑', async () => {
    const loraSnapshot = {
      id: 'ink_wash_style', display_name: 'Ink Wash Style', filename: 'ink_wash_style.safetensors',
      strength: 0.75, sha256: 'A'.repeat(64), version: '1', version_id: 1,
    };
    const modelId = 'krea2_turbo';
    const kreaJob: Job = {
      job_id: 'krea-history-job', type: 'generate_image', status: 'completed', progress: 100,
      input: { prompt: 'ink wash landscape', user_prompt: 'ink wash landscape', quality: 'hd', aspect_ratio: '3:4', count: 1, model_id: modelId, loras: [{ id: loraSnapshot.id, strength: 0.75 }] },
      request_snapshot: { ...snapshot, version: 2, model_id: modelId, prompt: 'ink wash landscape', user_prompt: 'ink wash landscape', aspect_ratio: '3:4', quality: null, count: 1, loras: [loraSnapshot], reference_asset_ids: [] },
      output_asset_ids: ['krea-out'], created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:01:00Z',
    };
    const entry = {
      id: loraSnapshot.id, display_name: loraSnapshot.display_name, category: '自定义', filename: loraSnapshot.filename,
      base_model: 'Krea 2', compatible_models: ['krea2_turbo'], compatibility_status: { krea2_turbo: 'LOAD PASS / EFFECT NOT VERIFIED' },
      creator: 'local', source: '', download_source: '', source_type: 'LOCAL',
      version: loraSnapshot.version, version_id: loraSnapshot.version_id, released_at: '', bytes: 1, sha256: loraSnapshot.sha256,
      license: { name: 'UNKNOWN', allow_no_credit: true, allow_commercial_use: [], allow_derivatives: true, allow_different_license: true },
      default_strength: 0.7, min_strength: 0.2, max_strength: 1.5, strength_step: 0.05, strength_source: 'local', available: true,
    } as KreaLoraRegistryEntry;
    const draft = await jobToReEditDraft(kreaJob, async () => null, async () => [entry]);
    expect(draft).toMatchObject({ modelId, aspectRatio: '3:4', loras: [{ id: loraSnapshot.id, strength: 0.75 }] });
    await expect(jobToReEditDraft(kreaJob, async () => null, async () => [{ ...entry, available: false }]))
      .rejects.toThrow('历史任务使用的 LoRA 当前不可用');
  });
});

describe('Lightbox layout behavior', () => {
  it('iOS 提示为覆盖层，视口用 dvh 和安全区约束', () => {
    const css = readFileSync(resolve('src/styles/global.css'), 'utf8');
    expect(css).toMatch(/\.lightbox\s*\{[^}]*height:\s*100dvh/s);
    expect(css).toMatch(/\.lightbox__hint\s*\{[^}]*position:\s*absolute/s);
    expect(css).toMatch(/\.lightbox__bar button\s*\{[^}]*min-height:\s*44px/s);
  });
  it.each([[576, 1024], [1600, 900], [400, 3000]])('Portal、关闭、Escape 与滚动恢复 (%i×%i)', (width, height) => {
    const onClose = vi.fn();
    document.body.style.overflow = 'auto';
    document.documentElement.style.overflow = 'scroll';
    const view = render(<div data-testid="host"><Lightbox asset={{ ...asset('image'), width, height }} hint="长按图片 → 保存图片" onClose={onClose} onSave={vi.fn()} /></div>);
    expect(screen.getByTestId('feed-viewer').parentElement).toBe(document.body);
    expect(screen.getByTestId('lightbox-hint')).toHaveTextContent('长按图片');
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.click(screen.getByTestId('lightbox-image'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('feed-viewer'));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(document.body.style.overflow).toBe('auto');
    expect(document.documentElement.style.overflow).toBe('scroll');
  });
});
