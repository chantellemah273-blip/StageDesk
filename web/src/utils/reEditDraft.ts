import { composerVideoModelId, defaultModelForMode } from '../config/creationModels';
import { availableLora, migrateQwenLora, REMOVED_QWEN_LORA_ID } from './qwenLora';
import type { Asset, Job, KreaLoraRegistryEntry, PromptPreset, PresetSnapshot, KreaLoraSelection } from '../types/domain';
import type { ReEditDraft } from '../components/desktop/DesktopComposer';

function restoredPreset(value: PresetSnapshot | null | undefined, date: string): PromptPreset | null {
  return value ? { ...value, active: false, created_at: date, updated_at: date } : null;
}

/** Resolve only historical asset IDs. The output asset is never an edit source. */
export async function jobToReEditDraft(
  job: Job,
  getAsset: (id: string) => Promise<Asset | null>,
  getKreaLoras: () => Promise<KreaLoraRegistryEntry[]> = async () => [],
): Promise<ReEditDraft> {
  if (job.type !== 'generate_image' && job.type !== 'edit_image' && job.type !== 'generate_video') throw new Error('REEDIT_UNSUPPORTED');
  const snapshot = job.request_snapshot && [1, 2].includes(job.request_snapshot.version) ? job.request_snapshot : null;
  const input = job.input;
  const mode = job.type === 'edit_image' ? 'edit' : job.type === 'generate_video' ? 'video' : 'image';
  const prompt = snapshot?.user_prompt ?? ('user_prompt' in input ? input.user_prompt : undefined) ?? ('prompt' in input ? input.prompt : '');
  const sourceId = snapshot?.source_asset_id ?? ('source_asset_id' in input ? input.source_asset_id : null);
  const refIds = snapshot?.reference_asset_ids ?? ('reference_asset_ids' in input ? input.reference_asset_ids ?? [] : []);
  const ids = mode === 'edit' || mode === 'video' ? (sourceId ? [sourceId] : []) : refIds;
  const assets = await Promise.all(ids.map(id => getAsset(id)));
  if (assets.some(asset => !asset || asset.kind !== 'image')) throw new Error('历史参考图或原图已不可用');
  const historicalModel = snapshot?.model_id ?? ('model_id' in input ? input.model_id : undefined);
  const modelId = mode === 'video' ? composerVideoModelId(historicalModel, true) : historicalModel ?? defaultModelForMode(mode).model_id;
  const quality = snapshot?.quality ?? ('quality' in input ? input.quality : undefined) ?? (mode === 'video' ? 'standard' : 'hd');
  const historicalLoras = snapshot?.loras ?? ('loras' in input ? input.loras?.map(lora => ({ ...lora, display_name: '', filename: '', sha256: '', version: '', version_id: 0 })) : []) ?? [];
  const loras: KreaLoraSelection[] = [];
  if (mode !== 'video' && historicalLoras.length) {
    const registry = await getKreaLoras();
    for (const lora of historicalLoras) {
      if (lora.id === REMOVED_QWEN_LORA_ID) {
        const selection = availableLora(modelId, migrateQwenLora(modelId, lora), registry);
        if (selection) loras.push(selection);
        continue;
      }
      const current = registry.find(entry => entry.id === lora.id);
      if (!current || !current.available || current.filename !== lora.filename || current.sha256 !== lora.sha256 || current.version_id !== lora.version_id) {
        throw new Error(`历史任务使用的 LoRA 当前不可用。${lora.display_name || lora.id}`);
      }
      loras.push({ id: lora.id, strength: lora.strength });
    }
  }
  const references = assets as Asset[];
  return {
    prompt,
    mode,
    modelId,
    aspectRatio: snapshot?.aspect_ratio ?? ('aspect_ratio' in input ? input.aspect_ratio : undefined) ?? '3:4',
    quality,
    count: snapshot?.count === 4 || snapshot?.count === 8 ? snapshot.count : ('count' in input ? input.count : 1),
    editMode: snapshot?.edit_mode ?? ('edit_mode' in input ? input.edit_mode : 'full'),
    mask: snapshot?.mask ?? ('mask' in input ? input.mask : null),
    sourceAsset: (mode === 'edit' || mode === 'video') ? references[0] ?? null : null,
    references,
    stylePack: restoredPreset(snapshot?.style_snapshot ?? ('style_snapshot' in input ? input.style_snapshot : null), job.created_at),
    presetPack: restoredPreset(snapshot?.preset_snapshot ?? ('preset_snapshot' in input ? input.preset_snapshot : null), job.created_at),
    loras: snapshot || ('loras' in input && input.loras !== undefined) ? loras : undefined,
    videoFast: snapshot?.fast ?? (quality === 'fast' || ('fast' in input && Boolean(input.fast))),
    ...(mode === 'video' && { videoMotionAmplitude: snapshot?.motion_amplitude ?? ('motion_amplitude' in input ? input.motion_amplitude : undefined) ?? 1 }),
    videoResolution: (snapshot?.resolution as '360p' | '480p' | '720p') ?? ('resolution' in input ? (input.resolution as '360p' | '480p' | '720p') : '360p'),
    videoDuration: (snapshot?.duration_sec as 3.5 | 5 | 7 | undefined) ?? ('duration_sec' in input ? (input.duration_sec as 3.5 | 5 | 7) : 5),
    sourceTurnId: job.job_id,
    hasSnapshot: Boolean(snapshot),
    summary: prompt.length > 40 ? `${prompt.slice(0, 38)}…` : prompt || '历史生成',
  };
}
