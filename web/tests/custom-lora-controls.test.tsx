import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { KreaLoraControls } from '../src/components/work/KreaLoraControls';
import type { KreaLoraRegistryEntry, KreaLoraSelection } from '../src/types/domain';
import { DEFAULT_QWEN_LORA, migrateQwenLora, REMOVED_QWEN_LORA_ID, availableLora } from '../src/utils/qwenLora';

function customEntry(overrides: Partial<KreaLoraRegistryEntry> = {}): KreaLoraRegistryEntry {
  return {
    id: 'ink_wash_style',
    display_name: 'Ink Wash Style',
    category: '自定义',
    filename: 'ink_wash_style.safetensors',
    base_model: 'Qwen Image 2.1',
    compatible_models: ['qwen21_stock_t2i', 'qwen21_stock_edit'],
    compatibility_status: { qwen21_stock_t2i: 'LOAD PASS / EFFECT NOT VERIFIED' },
    creator: 'local',
    source: '',
    download_source: '',
    source_type: 'LOCAL',
    version: '1',
    version_id: 1,
    released_at: '',
    bytes: 128,
    sha256: 'A'.repeat(64),
    license: {
      name: 'UNKNOWN',
      allow_no_credit: true,
      allow_commercial_use: [],
      allow_derivatives: true,
      allow_different_license: true,
    },
    default_strength: 0.8,
    min_strength: 0.2,
    max_strength: 1.5,
    strength_step: 0.05,
    strength_source: 'config',
    available: true,
    ...overrides,
  };
}

describe('自定义 LoRA 控件', () => {
  it('未配置 LoRA 时默认关闭，并引导用户安装或编辑本地配置', () => {
    render(
      <KreaLoraControls
        modelId="qwen21_stock_t2i"
        registry={[]}
        selection={null}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('启用 LoRA')).not.toBeChecked();
    expect(screen.getByLabelText('启用 LoRA')).toBeDisabled();
    expect(screen.getByText(/npm run lora:install/)).toBeInTheDocument();
    expect(screen.getByText(/config\/loras\.local\.json/)).toBeInTheDocument();
  });

  it('已安装的自定义 LoRA 可勾选启用、选择并调节强度', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn<(value: KreaLoraSelection | null) => void>();
    const entries = [
      customEntry(),
      customEntry({ id: 'cinematic_light', display_name: 'Cinematic Light', compatible_models: ['qwen21_stock_t2i'] }),
    ];
    const { rerender } = render(
      <KreaLoraControls
        modelId="qwen21_stock_t2i"
        registry={entries}
        selection={null}
        onChange={onChange}
      />,
    );
    const toggle = screen.getByLabelText('启用 LoRA');
    expect(toggle).toBeEnabled();
    await user.click(toggle);
    expect(onChange).toHaveBeenLastCalledWith({ id: 'ink_wash_style', strength: 0.8 });

    rerender(
      <KreaLoraControls
        modelId="qwen21_stock_t2i"
        registry={entries}
        selection={{ id: 'ink_wash_style', strength: 0.8 }}
        onChange={onChange}
      />,
    );
    const picker = screen.getByRole('combobox', { name: '选择 LoRA' });
    expect(Array.from(picker.querySelectorAll('option')).map(option => option.textContent)).toEqual([
      'Ink Wash Style · 自定义',
      'Cinematic Light · 自定义',
    ]);
    const strength = screen.getByRole('slider', { name: 'LoRA Strength' });
    expect(strength).toHaveAttribute('min', '0.2');
    expect(strength).toHaveAttribute('max', '1.5');
    fireEvent.change(strength, { target: { value: '1.15' } });
    expect(onChange).toHaveBeenLastCalledWith({ id: 'ink_wash_style', strength: 1.15 });

    await user.click(toggle);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('不兼容或不可用的 LoRA 不会出现在列表中', () => {
    const entries = [
      customEntry({ id: 'video_only', compatible_models: ['krea2_turbo'] }),
      customEntry({ id: 'missing_file', available: false }),
      customEntry({ id: 'failed', compatibility_status: { qwen21_stock_t2i: 'FAIL' } }),
    ];
    render(
      <KreaLoraControls
        modelId="qwen21_stock_t2i"
        registry={entries}
        selection={null}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('启用 LoRA')).toBeDisabled();
    expect(screen.getByText(/尚未配置可用的自定义 LoRA/)).toBeInTheDocument();
  });

  it('默认不绑定任何 LoRA，并迁移旧版已移除的 LoRA 选择', () => {
    expect(DEFAULT_QWEN_LORA).toBeNull();
    expect(migrateQwenLora('qwen21_stock_t2i', { id: REMOVED_QWEN_LORA_ID, strength: 1 })).toBeNull();
    expect(availableLora('qwen21_stock_t2i', { id: 'ink_wash_style', strength: 0.8 }, [customEntry()]))
      .toEqual({ id: 'ink_wash_style', strength: 0.8 });
    expect(availableLora('qwen21_stock_t2i', { id: 'missing', strength: 0.8 }, [customEntry()])).toBeNull();
  });

  it('不支持 LoRA 的模型不渲染控件', () => {
    const { container } = render(
      <KreaLoraControls modelId="z_image_turbo" registry={[customEntry()]} selection={null} onChange={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
