import type { KreaLoraRegistryEntry, KreaLoraSelection } from '../../types/domain';
import { getModelCapabilities } from '../../config/creationModels';
import { DEFAULT_QWEN_LORA, isCompatibleLora } from '../../utils/qwenLora';
import './kreaLoraControls.css';

export function isKreaModelId(modelId: string): boolean {
  return modelId === 'krea2_turbo';
}

export function KreaLoraControls({
  modelId,
  registry,
  selection,
  rememberedSelection,
  onChange,
}: {
  modelId: string;
  registry: KreaLoraRegistryEntry[];
  selection: KreaLoraSelection | null;
  rememberedSelection?: KreaLoraSelection | null;
  onChange: (value: KreaLoraSelection | null) => void;
}) {
  if (!getModelCapabilities(modelId).lora) return null;
  const compatible = registry.filter(entry => isCompatibleLora(entry, modelId));
  const active = selection ? registry.find((entry) => entry.id === selection.id) : undefined;
  const status = active?.compatibility_status?.[modelId] ?? (active ? 'NOT TESTED' : null);
  const enable = (checked: boolean) => {
    if (!checked) return onChange(null);
    if (rememberedSelection && compatible.some(item => item.id === rememberedSelection.id)) return onChange(rememberedSelection);
    const preferredDefault = DEFAULT_QWEN_LORA;
    const entry = compatible.find(item => item.id === selection?.id)
      ?? (preferredDefault ? compatible.find(item => item.id === preferredDefault.id) : undefined)
      ?? compatible[0];
    if (entry) onChange({ id: entry.id, strength: entry.default_strength });
  };

  return (
    <section className="krea-lora-controls" aria-label="LoRA">
      <label className="krea-lora-controls__toggle">
        <input
          aria-label="启用 LoRA"
          type="checkbox"
          checked={Boolean(selection)}
          disabled={!compatible.length && !selection}
          onChange={(event) => enable(event.currentTarget.checked)}
        />
        <span>LoRA</span>
        <span className="krea-lora-controls__state">{selection ? '已启用' : '关闭'}</span>
      </label>
      {selection && (
        <div className="krea-lora-controls__details">
          <label className="krea-lora-controls__field">
            <span>LoRA</span>
            <select
              aria-label="选择 LoRA"
              value={selection.id}
              onChange={(event) => {
                const entry = compatible.find((item) => item.id === event.currentTarget.value);
                if (entry) onChange({ id: entry.id, strength: entry.default_strength });
              }}
            >
              {compatible.map((entry) => (
                <option key={entry.id} value={entry.id}>{entry.display_name} · {entry.category || 'LoRA'}</option>
              ))}
            </select>
          </label>
          {active && (
            <label className="krea-lora-controls__field krea-lora-controls__strength">
              <span>Strength <strong>{selection.strength.toFixed(2)}</strong></span>
              <input
                aria-label="LoRA Strength"
                type="range"
                min={active.min_strength}
                max={active.max_strength}
                step={active.strength_step}
                value={selection.strength}
                onChange={(event) => onChange({ ...selection, strength: Number(event.currentTarget.value) })}
              />
            </label>
          )}
          {status && <small className="krea-lora-controls__status">兼容性：{status}</small>}
        </div>
      )}
      {!compatible.length && !selection && (
        <small className="krea-lora-controls__status">
          尚未配置可用的自定义 LoRA。运行 <code>npm run lora:install</code> 或编辑 <code>config/loras.local.json</code> 后即可在此选择并调节强度。
        </small>
      )}
    </section>
  );
}
