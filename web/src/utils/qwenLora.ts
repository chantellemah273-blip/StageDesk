import { getModelCapabilities, modelById } from '../config/creationModels';
import type { KreaLoraRegistryEntry, KreaLoraSelection } from '../types/domain';

/**
 * StageDesk ships no bundled or adult LoRA weights. The default selection is
 * intentionally empty: users install their own LoRAs with `npm run lora:install`
 * (or by editing `config/loras.local.json`).
 */
export const DEFAULT_QWEN_LORA: KreaLoraSelection | null = null;
/** Legacy id from an older local profile; migrated away by dropping the selection. */
export const REMOVED_QWEN_LORA_ID = 'qwen21_fix';

export function defaultQwenLora(_modelId: string): KreaLoraSelection | null {
  return null;
}

export function migrateQwenLora(_modelId: string, selection: KreaLoraSelection): KreaLoraSelection | null {
  return selection.id === REMOVED_QWEN_LORA_ID ? null : selection;
}

export function isCompatibleLora(entry: KreaLoraRegistryEntry, modelId: string): boolean {
  if (!entry.available || !entry.compatible_models.includes(modelId)) return false;
  const status = entry.compatibility_status?.[modelId];
  if (status === 'FAIL' || status === 'NOT TESTED') return false;
  // A user may install a LoRA whose local config omits per-model status; treat
  // missing status as usable so custom entries do not silently disappear.
  return true;
}

export function availableLora(
  modelId: string,
  selection: KreaLoraSelection | null,
  registry: KreaLoraRegistryEntry[],
): KreaLoraSelection | null {
  if (!selection || !getModelCapabilities(modelId).lora) return null;
  if (modelById(modelId).model_id !== modelId) return null;
  const migrated = migrateQwenLora(modelId, selection);
  return migrated && registry.some(entry => entry.id === migrated.id && isCompatibleLora(entry, modelId))
    ? migrated
    : null;
}
