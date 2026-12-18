import { composeDirectivePrompt, isImageDirective, isVideoDirective } from '../utils/directives';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Asset,
  AspectRatio,
  EditImageInput,
  EditMode,
  GenerateImageInput,
  GenerateVideoInput,
  KreaLoraRegistryEntry,
  KreaLoraSelection,
  MaskDocument,
  PromptPreset,
  Quality,
  VideoCinemaQuality,
  VideoResolution,
} from '../types/domain';
import type { ReEditDraft } from '../components/desktop/DesktopComposer';
import { useBackend } from '../context/BackendContext';
import { useToast } from '../context/ToastContext';
import {
  composerVideoModelId,
  DEFAULT_VIDEO_MOTION_AMPLITUDE,
  defaultModelForMode,
  getModelCapabilities,
  VIDEO_MODEL_ID,
  modelById,
  normalizeVideoMotionAmplitude,
  selectableModels,
  type CreationMode,
} from '../config/creationModels';
import {
  loadLastUsedConfig,
  loadModelPreferences,
  pairedImageModel,
  syncGatewayPreferences,
  updateLastUsedConfig,
  workbenchCount,
  type LastUsedCreationConfig,
} from '../utils/creationPrefs';
import { useOptionalCreationSession, type SharedAssetRef } from '../context/CreationSessionContext';
import { availableLora, migrateQwenLora } from '../utils/qwenLora';
import { isKreaModelId } from '../components/work/KreaLoraControls';

export function emptyMask(source: Asset): MaskDocument {
  return {
    version: 1,
    source_asset_id: source.asset_id,
    width: source.width ?? 640,
    height: source.height ?? 400,
    brush_size: 32,
    strokes: [],
    updated_at: new Date().toISOString(),
  };
}

function shortVideoDuration(duration?: number): 3.5 | 5 | 7 {
  return duration === 3.5 ? 3.5 : duration !== undefined && duration >= 7 ? 7 : 5;
}

export interface UseCreationComposerOptions {
  view: 'desktop' | 'mobile';
  workspaceId?: string;
  conversationId?: string;
  conversationReady?: boolean;
  resolveConversationId?: () => Promise<string | undefined>;
  presetsVersion?: number;
  initialMode?: CreationMode;
  initialAssetId?: string;
  initialJobId?: string;
  reEditDraft?: ReEditDraft | null;
  onExitReEdit?: () => void;
  onSubmitted?: () => void | Promise<void>;
  onSelectionChange?: (assets: SharedAssetRef[]) => void;
  externalTargetAsset?: Asset | null;
  externalTargetMode?: CreationMode | null;
  gpuBusy?: boolean;
  requireMaskForLocalEdit?: boolean;
  showReEditToast?: boolean;
  onFocusPrompt?: () => void;
}

/**
 * Shared business-logic controller for both DesktopComposer and UnifiedComposer.
 * Enforces one source of truth for:
 * - workspace last-used configuration and reference routing
 * - Priority order: Snapshot (reEditDraft) > last-used prefs > model defaults
 * - Reference handoff, external handoff, LoRA & Preset management
 * - Job validation and submission across image / edit / video modes
 */
export function useCreationComposer(options: UseCreationComposerOptions) {
  const {
    view,
    workspaceId,
    conversationId,
    conversationReady = true,
    resolveConversationId,
    presetsVersion = 0,
    initialMode,
    initialAssetId,
    initialJobId,
    reEditDraft = null,
    onExitReEdit,
    onSubmitted,
    onSelectionChange,
    externalTargetAsset = null,
    externalTargetMode = null,
    gpuBusy = false,
    requireMaskForLocalEdit = false,
    showReEditToast = false,
    onFocusPrompt,
  } = options;

  const adapter = useBackend();
  const session = useOptionalCreationSession();
  const toast = useToast();

  const [localRefs, setLocalRefs] = useState<Asset[]>([]);
  const refs = session?.composerReferences ?? localRefs;
  const setRefs = session?.setComposerReferences ?? setLocalRefs;
  const lastReferenceHandoff = useRef(session?.referenceHandoff ?? 0);

  const [lastUsed, setLastUsed] = useState(() => loadLastUsedConfig(workspaceId));
  const changedWorkspace = useRef<{ id?: string } | null>(null);
  const referenceMode = useRef<CreationMode | null>(null);
  const canAdopt = useRef(true);
  canAdopt.current = !reEditDraft && !initialJobId && !externalTargetMode;
  const seedMode: CreationMode = initialMode ?? lastUsed.mode;
  const initialPrefs = lastUsed[seedMode === 'video' ? 'video' : 'image'];

  const [mode, setModeState] = useState<CreationMode>(seedMode);
  const [selectedModelId, setModelId] = useState<string>(
    seedMode === 'video' ? composerVideoModelId(lastUsed.video.modelId, true) : (seedMode === 'edit' ? lastUsed.image.editModelId : lastUsed.image.modelId)
      ?? defaultModelForMode(seedMode).model_id,
  );
  const [prompt, setPrompt] = useState<string>('');
  const [aspectRatio, setAspectRatioState] = useState<AspectRatio>(initialPrefs.aspectRatio);
  const [quality, setQualityState] = useState<Quality>(lastUsed.image.quality);
  const [count, setCountState] = useState<1 | 4 | 8>(workbenchCount(initialPrefs.count));
  const [editMode, setEditMode] = useState<EditMode>('full');
  const [mask, setMask] = useState<MaskDocument | null>(null);
  const [videoResolution, setVideoResolutionState] = useState<VideoResolution>(lastUsed.video.resolution);
  const [videoFast, setVideoFastState] = useState(lastUsed.video.fast);
  const [videoMotionAmplitude, setVideoMotionAmplitudeState] = useState(
    normalizeVideoMotionAmplitude(lastUsed.video.videoMotionAmplitude),
  );
  const [videoCinemaQuality, setVideoCinemaQualityState] = useState<VideoCinemaQuality>(
    lastUsed.video.videoCinemaQuality ?? 'standard',
  );
  const [videoDuration, setVideoDurationState] = useState<3.5 | 5 | 7>(shortVideoDuration(lastUsed.video.duration));
  const [kreaLoras, setKreaLoras] = useState<KreaLoraRegistryEntry[]>([]);
  const [loraOverride, setLoraOverride] = useState<{
    modelId: string;
    workspaceId?: string;
    selection: KreaLoraSelection | null;
  } | null>(null);
  const [presets, setPresets] = useState<PromptPreset[]>([]);
  const [draftStylePack, setDraftStylePack] = useState<PromptPreset | null>(null);
  const [editPreset, setEditPreset] = useState<PromptPreset | null>(null);
  const [draftVideoDirective, setDraftVideoDirective] = useState<PromptPreset | null>(null);
  const useDraft = Boolean(reEditDraft || initialJobId);
  const stylePack = useDraft ? draftStylePack : presets.find(item => item.id === lastUsed.image.directiveId && isImageDirective(item)) ?? null;
  const videoDirective = useDraft ? draftVideoDirective : presets.find(item => item.id === lastUsed.video.directiveId && isVideoDirective(item)) ?? null;
  const [submitting, setSubmitting] = useState(false);

  // A single reference uses an edit model. Adding a second reference restores the image route.
  const autoEdit = mode === 'image' && refs.length === 1 && !reEditDraft
;
  const selectedModel = modelById(selectedModelId);
  const editModelId = lastUsed.image.editModelId ?? defaultModelForMode('edit').model_id;
  const modelId = mode === 'video' ? composerVideoModelId(selectedModelId, true) : autoEdit
    ? selectedModel.mode === 'edit' ? selectedModelId : editModelId
    : mode === 'image' && selectedModel.mode === 'edit'
      ? pairedImageModel(selectedModelId, 'image') ?? lastUsed.image.modelId
      : mode === 'image' && refs.length > 1 && !selectedModelId.startsWith('qwen21_')
        ? pairedImageModel(editModelId, 'image') ?? defaultModelForMode('image').model_id
        : selectedModelId;
  const currentModel = modelById(modelId);
  const modelCapabilities = getModelCapabilities(modelId);
  const effectiveMode: CreationMode = (view === 'mobile' || autoEdit) && currentModel.mode !== 'audio' ? currentModel.mode : mode;
  const configuredLora = (reEditDraft || initialJobId) && loraOverride?.modelId === modelId && loraOverride.workspaceId === workspaceId
    ? loraOverride.selection
    : lastUsed.image.loraEnabled && lastUsed.image.loraId
      ? { id: lastUsed.image.loraId, strength: lastUsed.image.loraStrength }
      : null;
  const loraSelection = effectiveMode === 'video' ? null : availableLora(modelId, configuredLora, kreaLoras);
  const configureLora = (target: string, selection: KreaLoraSelection | null) =>
    setLoraOverride({ modelId: target, workspaceId, selection: selection && migrateQwenLora(target, selection) });

  const remember = useCallback((patch: Parameters<typeof updateLastUsedConfig>[1]): LastUsedCreationConfig | null => {
    if (reEditDraft || initialJobId) return null;
    changedWorkspace.current = { id: workspaceId };
    const config = updateLastUsedConfig(workspaceId, patch, adapter);
    setLastUsed(config);
    return config;
  }, [workspaceId, adapter, reEditDraft, initialJobId]);

  const applyConfig = useCallback((nextMode: CreationMode, config: LastUsedCreationConfig) => {
    const prefs = config[nextMode === 'video' ? 'video' : 'image'];
    setLastUsed(config);
    setModeState(nextMode);
    setModelId(nextMode === 'edit' ? config.image.editModelId ?? defaultModelForMode('edit').model_id : prefs.modelId);
    setAspectRatioState(prefs.aspectRatio);
    setQualityState(config.image.quality);
    setCountState(workbenchCount(prefs.count));
    setVideoFastState(config.video.fast);
    setVideoMotionAmplitudeState(config.video.videoMotionAmplitude ?? DEFAULT_VIDEO_MOTION_AMPLITUDE);
    setVideoCinemaQualityState(config.video.videoCinemaQuality ?? 'standard');
    setVideoResolutionState(config.video.resolution);
    setVideoDurationState(shortVideoDuration(config.video.duration));
  }, []);

  useEffect(() => {
    let active = true;
    const adopt = () => {
      if (!active || !canAdopt.current || (changedWorkspace.current && changedWorkspace.current.id === workspaceId)) return;
      const config = loadLastUsedConfig(workspaceId);
      applyConfig(referenceMode.current ?? initialMode ?? config.mode, config);
    };
    adopt();
    if (workspaceId) void syncGatewayPreferences(workspaceId, adapter).then(adopt);
    return () => { active = false; };
  }, [adapter, workspaceId, initialMode, applyConfig]);

  const setMode = (nextMode: CreationMode) => {
    referenceMode.current = null;
    const config = remember({ mode: nextMode === 'video' ? 'video' : 'image' }) ?? lastUsed;
    applyConfig(nextMode, config);
  };
  const setAspectRatio = (value: AspectRatio) => {
    setAspectRatioState(value);
    remember(mode === 'video' ? { mode: 'video', video: { aspectRatio: value } } : { mode: 'image', image: { aspectRatio: value } });
  };
  const setQuality = (value: Quality) => {
    setQualityState(value);
    if (mode !== 'video') remember({ mode: 'image', image: { quality: value } });
  };
  const setCount = (value: 1 | 4 | 8) => {
    setCountState(value);
    remember(mode === 'video' ? { mode: 'video', video: { count: value } } : { mode: 'image', image: { count: value } });
  };
  const setVideoFast = (value: boolean) => {
    setVideoFastState(value);
    remember({ mode: 'video', video: { fast: value } });
  };
  const setVideoMotionAmplitude = (value: number) => {
    setVideoMotionAmplitudeState(value);
    remember({ mode: 'video', video: { videoMotionAmplitude: value } });
  };
  const setVideoCinemaQuality = (value: VideoCinemaQuality) => {
    setVideoCinemaQualityState(value);
    remember({ mode: 'video', video: { videoCinemaQuality: value } });
  };
  const setVideoResolution = (value: VideoResolution) => {
    setVideoResolutionState(value);
    remember({ mode: 'video', video: { resolution: value } });
  };
  const setVideoDuration = (value: 3.5 | 5 | 7) => {
    setVideoDurationState(value);
    remember({ mode: 'video', video: { duration: value } });
  };
  const setLoraSelection = (selection: KreaLoraSelection | null) => {
    if (useDraft) configureLora(modelId, selection);
    remember({ mode: 'image', image: selection
      ? { loraEnabled: true, loraId: selection.id, loraStrength: selection.strength }
      : { loraEnabled: false } });
  };
  const visibleModelsForMode = useMemo(
    () => selectableModels().filter((item) => item.mode === effectiveMode),
    [effectiveMode],
  );
  const sourceAsset = refs[0] ?? null;

  // Reference handoff from result cards and the asset library.
  useEffect(() => {
    if (!session || session.referenceHandoff === lastReferenceHandoff.current) return;
    lastReferenceHandoff.current = session.referenceHandoff;
    referenceMode.current = 'image';
    if (mode !== 'image') applyConfig('image', loadLastUsedConfig(workspaceId));
    onFocusPrompt?.();
  }, [session?.referenceHandoff, mode, workspaceId, onFocusPrompt, applyConfig]);

  const loadPresets = useCallback(async () => {
    try {
      setPresets(await adapter.listPromptPresets());
    } catch { /* Catalog may be temporarily unavailable. */ }
  }, [adapter]);

  useEffect(() => {
    void loadPresets();
  }, [loadPresets, presetsVersion]);

  useEffect(() => {
    if (presetsVersion) setLastUsed(loadLastUsedConfig(workspaceId));
  }, [presetsVersion, workspaceId]);

  useEffect(() => {
    let active = true;
    setKreaLoras([]);
    void adapter.listKreaLoras().then(list => { if (active) setKreaLoras(list); }).catch(() => {});
    return () => { active = false; };
  }, [adapter]);

  // External handoff (e.g. Desktop "做视频" or "改图" action from card / library)
  useEffect(() => {
    if (!externalTargetMode) return;
    const normalizedMode: CreationMode =
      view === 'desktop' && externalTargetMode === 'edit' ? 'image' : externalTargetMode;
    applyConfig(normalizedMode, loadLastUsedConfig(workspaceId));
    if (externalTargetAsset) {
      setRefs([externalTargetAsset]);
    }
    onFocusPrompt?.();
  }, [externalTargetMode, externalTargetAsset, workspaceId, onFocusPrompt, view]);

  // Re-edit draft restoration (highest priority over stored prefs)
  useEffect(() => {
    if (!reEditDraft) return;
    if (reEditDraft.isInspiration) {
      setPrompt(reEditDraft.prompt);
      onFocusPrompt?.();
      return;
    }
    const normalizedMode: CreationMode =
      view === 'desktop' && reEditDraft.mode === 'edit' ? 'image' : reEditDraft.mode;
    const normalizedModelId =
      normalizedMode === 'video' ? composerVideoModelId(reEditDraft.modelId, true)
        : view === 'desktop' && reEditDraft.mode === 'edit'
          ? (pairedImageModel(reEditDraft.modelId, 'image') ?? reEditDraft.modelId)
          : reEditDraft.modelId;
    setModeState(normalizedMode);
    setModelId(normalizedModelId);
    setPrompt(reEditDraft.prompt);
    setAspectRatioState(reEditDraft.aspectRatio);
    setQualityState(reEditDraft.quality);
    setCountState(reEditDraft.count);
    if (reEditDraft.editMode) setEditMode(reEditDraft.editMode);
    if (reEditDraft.references && reEditDraft.references.length > 0) {
      setRefs(reEditDraft.references);
    } else if (reEditDraft.sourceAsset) {
      setRefs([reEditDraft.sourceAsset]);
    } else {
      setRefs([]);
    }
    setDraftStylePack(reEditDraft.mode === 'video' ? null : reEditDraft.stylePack ?? reEditDraft.presetPack ?? null);
    if (reEditDraft.mode === 'video') setDraftVideoDirective(reEditDraft.stylePack ?? null);
    setEditPreset(reEditDraft.presetPack ?? null);
    setMask(reEditDraft.mask ?? null);
    configureLora(normalizedModelId, reEditDraft.loras?.[0] ?? null);
    setVideoFastState(reEditDraft.videoFast ?? reEditDraft.quality === 'fast');
    if (normalizedMode === 'video') {
      setVideoMotionAmplitudeState(normalizeVideoMotionAmplitude(reEditDraft.videoMotionAmplitude ?? 1));
      setVideoCinemaQualityState(reEditDraft.quality === 'hd' ? 'hd' : 'standard');
    }
    if (reEditDraft.videoResolution) setVideoResolutionState(reEditDraft.videoResolution);
    if (reEditDraft.videoDuration) setVideoDurationState(reEditDraft.videoDuration === 3.5 ? 3.5 : reEditDraft.videoDuration === 7 ? 7 : 5);
    onFocusPrompt?.();
    if (showReEditToast) {
      toast.show(
        reEditDraft.sourceTurnId && !reEditDraft.hasSnapshot
          ? '旧记录缺少完整快照，请核对默认参数'
          : '已载入历史生成参数，可编辑后再次生成',
        reEditDraft.sourceTurnId && !reEditDraft.hasSnapshot ? 'error' : 'success',
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reEditDraft]);

  // Keep selected references visible to session listeners
  useEffect(() => {
    onSelectionChange?.(
      refs.map((asset) => ({
        asset_id: asset.asset_id,
        source: asset.source === 'gateway' ? 'gateway' : 'mock',
        title: asset.title,
      })),
    );
  }, [refs, onSelectionChange]);

  // Deep-link / gallery hand-off seeding once on mount
  const seedApplied = useRef(false);
  useEffect(() => {
    if (seedApplied.current) return;
    seedApplied.current = true;
    if (initialAssetId) {
      void adapter.getAsset(initialAssetId).then((asset) => {
        if (asset) setRefs([asset]);
      });
    }
    if (initialJobId) {
      void adapter.getJob(initialJobId).then((job) => {
        if (!job) return;
        if (job.type === 'generate_image' && 'prompt' in job.input) {
          const input = job.input as GenerateImageInput;
          setModeState('image');
          const target = input.model_id ?? defaultModelForMode('image').model_id;
          setModelId(target);
          setPrompt(input.user_prompt ?? input.prompt);
          if (input.style_snapshot) setDraftStylePack({ ...input.style_snapshot, active: false, created_at: job.created_at, updated_at: job.updated_at });
          setQualityState(input.quality);
          setAspectRatioState(input.aspect_ratio);
          setCountState(input.count);
          if (input.loras) configureLora(target, input.loras[0] ?? null);
          const ids = input.reference_asset_ids ?? [];
          void Promise.all(ids.map((id) => adapter.getAsset(id))).then((assets) => {
            setRefs(assets.filter((item): item is Asset => item !== null));
          });
        }
        if (job.type === 'generate_video') {
          const input = job.input as GenerateVideoInput;
          setModeState('video');
          setModelId(composerVideoModelId(job.request_snapshot?.model_id ?? input.model_id, true));
          setPrompt(input.user_prompt ?? input.prompt);
          setQualityState(input.quality);
          if (input.style_snapshot) setDraftVideoDirective({ ...input.style_snapshot, active: false, created_at: job.created_at, updated_at: job.updated_at });
          const quality = job.request_snapshot?.quality ?? input.quality;
          setVideoFastState(job.request_snapshot?.fast ?? (quality === 'fast' || Boolean(input.fast)));
          setVideoMotionAmplitudeState(normalizeVideoMotionAmplitude(job.request_snapshot?.motion_amplitude ?? input.motion_amplitude ?? 1));
          setVideoCinemaQualityState(quality === 'hd' ? 'hd' : 'standard');
          setAspectRatioState(input.aspect_ratio);
          if (input.resolution) setVideoResolutionState(input.resolution);
          if (input.duration_sec) setVideoDurationState(input.duration_sec === 3.5 ? 3.5 : input.duration_sec === 7 ? 7 : 5);
          if (input.source_asset_id) {
            void adapter.getAsset(input.source_asset_id).then((asset) => {
              if (asset) setRefs([asset]);
            });
          }
        }
        if (job.type === 'edit_image') {
          const input = job.input as EditImageInput;
          setModeState('edit');
          const target = input.model_id ?? defaultModelForMode('edit').model_id;
          setModelId(target);
          if (input.loras) configureLora(target, input.loras[0] ?? null);
          setPrompt(input.user_prompt ?? input.prompt);
          setQualityState(input.quality);
          setAspectRatioState(input.aspect_ratio ?? '3:4');
          if (input.preset_snapshot) setDraftStylePack({ ...input.preset_snapshot, active: false, created_at: job.created_at, updated_at: job.updated_at });
          setEditMode(input.edit_mode);
          if (input.source_asset_id) {
            void adapter.getAsset(input.source_asset_id).then((asset) => {
              if (asset) {
                setRefs([asset]);
                if (input.edit_mode === 'local') setMask(input.mask);
              }
            });
          }
        }
      });
    }
  }, [adapter, initialAssetId, initialJobId, initialMode, workspaceId]);

  const selectModel = (nextId: string) => {
    const next = modelById(nextId);
    if (next.mode === 'audio') return;
    referenceMode.current = null;
    if (next.mode === 'video') {
      const videoModelId = composerVideoModelId(nextId);
      if (mode === 'video' && modelId === videoModelId) return;
      const { prefs } = loadModelPreferences(workspaceId, 'video', videoModelId);
      const video = {
        ...lastUsed.video,
        modelId: videoModelId,
        aspectRatio: prefs.aspectRatio,
        resolution: prefs.videoResolution ?? '480p',
        duration: prefs.videoDuration ?? 5,
        fast: prefs.videoFast ?? !getModelCapabilities(videoModelId).videoCinemaQuality,
        videoMotionAmplitude: prefs.videoMotionAmplitude ?? DEFAULT_VIDEO_MOTION_AMPLITUDE,
        videoCinemaQuality: prefs.videoCinemaQuality ?? 'standard',
      };
      applyConfig('video', remember({ mode: 'video', video }) ?? { ...lastUsed, video });
      setRefs(current => current.slice(0, 1));
      return;
    }
    const nextMode = autoEdit && next.mode === 'edit' ? 'image' : next.mode;
    const config = remember({
      mode: 'image',
      image: next.mode === 'edit' ? { editModelId: nextId } : { modelId: nextId },
    });
    if (nextMode !== mode) applyConfig(nextMode, config ?? lastUsed);
    setModeState(nextMode);
    setModelId(nextId);
    if (next.mode !== 'image') setRefs(current => current.slice(0, 1));
    if (next.mode === 'image' && isKreaModelId(nextId)) setRefs([]);
    if (next.mode === 'edit' && sourceAsset && mask?.source_asset_id !== sourceAsset.asset_id) setMask(null);
  };

  const switchMode = (nextMode: CreationMode) => {
    if (nextMode === mode || (autoEdit && nextMode === 'image')) return;
    setMode(nextMode);
    if (nextMode !== 'image') setRefs(current => current.slice(0, 1));
    onFocusPrompt?.();
  };

  const setDirective = (pack: PromptPreset | null, group: 'image' | 'video') => {
    if (group === 'video') setDraftVideoDirective(pack);
    else setDraftStylePack(pack);
    remember(group === 'video' ? { video: { directiveId: pack?.id ?? null } } : { image: { directiveId: pack?.id ?? null } });
  };

  const selectDirective = useCallback(async (pack: PromptPreset | null, group: 'image' | 'video') => {
    const targets = pack ? [pack] : presets.filter(p => isVideoDirective(p) === (group === 'video') && p.active);
    try {
      for (const target of targets) await adapter.updatePromptPreset(target.id, {
        name: target.name, prompt: target.prompt, scope: group, apply_mode: 'append', active: Boolean(pack),
      });
      await loadPresets();
      setDirective(pack, group);
    } catch (error) {
      toast.show(error instanceof Error ? error.message : '切换指令失败', 'error');
    }
  }, [adapter, loadPresets, presets, toast, setDirective]);
  const selectStylePack = useCallback((pack: PromptPreset | null) => selectDirective(pack, 'image'), [selectDirective]);
  const selectVideoDirective = useCallback((pack: PromptPreset | null) => selectDirective(pack, 'video'), [selectDirective]);
  const applyEditPreset = selectStylePack;
  const selectedDirective = effectiveMode === 'video' ? videoDirective : stylePack;
  const currentDirective = selectedDirective && isVideoDirective(selectedDirective) === (effectiveMode === 'video') ? selectedDirective : null;

  const keepMultipleRefs = effectiveMode === 'image' || autoEdit;
  const addUploadedAsset = useCallback(
    async (file: File) => {
      if (!file.type.startsWith('image/')) {
        toast.show('请选择图片文件', 'error');
        return null;
      }
      try {
        const asset = await adapter.uploadAsset(file, 'image');
        if (keepMultipleRefs) {
          setRefs((cur) => (cur.length >= 6 ? cur : [...cur, asset]));
        } else {
          setRefs([asset]);
          if (effectiveMode === 'edit') setMask(null);
        }
        toast.show(
          view === 'mobile'
            ? effectiveMode === 'video'
              ? '首帧已添加'
              : '参考已添加'
            : effectiveMode === 'video'
              ? '视频首帧已添加'
              : '图片已添加，输入描述即可改图或参考生图',
          'success',
        );
        return asset;
      } catch {
        toast.show('上传图片失败', 'error');
        return null;
      }
    },
    [adapter, effectiveMode, keepMultipleRefs, setRefs, toast, view],
  );

  const addLibraryAsset = useCallback(
    (asset: Asset) => {
      if (asset.kind !== 'image') {
        toast.show('只有图片可用作参考图', 'error');
        return false;
      }
      if (keepMultipleRefs) {
        setRefs((cur) => (cur.length >= 6 ? cur : [...cur, asset]));
      } else {
        setRefs([asset]);
        if (effectiveMode === 'edit') setMask(null);
      }
      return true;
    },
    [effectiveMode, keepMultipleRefs, setRefs, toast],
  );

  const removeRef = useCallback(
    (assetId: string) => {
      setRefs((cur) => cur.filter((item) => item.asset_id !== assetId));
      if (sourceAsset?.asset_id === assetId) setMask(null);
    },
    [setRefs, sourceAsset?.asset_id],
  );

  const needsVideoFrame = effectiveMode === 'video' && modelId !== VIDEO_MODEL_ID && modelCapabilities.videoMotionAmplitude;
  const canSubmit = useMemo(() => {
    if (!conversationReady || (!prompt.trim() && !currentDirective?.prompt.trim()) || submitting) return false;
    if (needsVideoFrame && !sourceAsset) return false;
    if (effectiveMode === 'edit') {
      if (!sourceAsset) return false;
      if (requireMaskForLocalEdit && editMode === 'local' && (!mask || mask.strokes.length === 0)) {
        return false;
      }
    }
    return true;
  }, [conversationReady, prompt, currentDirective, submitting, effectiveMode, sourceAsset, requireMaskForLocalEdit, editMode, mask, needsVideoFrame]);

  const submit = useCallback(async () => {
    if (!conversationReady) return;
    const text = prompt.trim();
    if (!text && !currentDirective?.prompt.trim()) return;

    if (needsVideoFrame && !sourceAsset) {
      toast.show('请先添加一张首帧图片再生成视频', 'error');
      return;
    }
    if (effectiveMode === 'edit' && !sourceAsset) {
      toast.show(view === 'desktop' ? '改图请先添加原图' : '请先添加原图', 'error');
      return;
    }
    if (effectiveMode === 'image' && refs.length && !modelId.startsWith('qwen21_')) {
      toast.show('当前模型不支持参考图，请选择 Qwen Image 2.1', 'error');
      return;
    }
    if (requireMaskForLocalEdit && effectiveMode === 'edit' && editMode === 'local' && (!mask || mask.strokes.length === 0)) {
      toast.show('请先涂抹需要修改的区域', 'error');
      return;
    }

    const finalPrompt = composeDirectivePrompt(text, currentDirective);

    setSubmitting(true);
    try {
      const targetConversationId = resolveConversationId ? await resolveConversationId() : conversationId;
      if (effectiveMode === 'image') {
        await adapter.submitJob('generate_image', {
          conversation_id: targetConversationId,
          prompt: finalPrompt,
          user_prompt: text,
          style_snapshot: currentDirective,
          quality,
          aspect_ratio: aspectRatio,
          count,
          model_id: modelId,
          reference_asset_ids: refs.map((item) => item.asset_id),
          loras: loraSelection ? [loraSelection] : [],
        });
      } else if (effectiveMode === 'video') {
        await adapter.submitJob('generate_video', {
          conversation_id: targetConversationId,
          prompt: finalPrompt,
          user_prompt: text,
          style_snapshot: currentDirective,
          quality: videoFast ? 'fast' : modelCapabilities.videoCinemaQuality ? videoCinemaQuality : 'standard',
          ...(modelCapabilities.videoMotionAmplitude && { motion_amplitude: videoMotionAmplitude }),
          aspect_ratio: aspectRatio,
          source_asset_id: sourceAsset?.asset_id ?? '',
          model_id: modelId,
          resolution: videoResolution,
          duration_sec: videoDuration,
          frames: videoFast ? (videoDuration === 3.5 ? 37 : videoDuration === 7 ? 73 : 53) : (videoDuration === 3.5 ? 57 : videoDuration === 7 ? 113 : 81),
        });
      } else if (effectiveMode === 'edit' && sourceAsset) {
        const effectiveMask =
          view === 'desktop'
            ? reEditDraft?.mask?.source_asset_id === sourceAsset.asset_id
              ? reEditDraft.mask
              : emptyMask(sourceAsset)
            : mask ?? emptyMask(sourceAsset);
        await adapter.submitJob('edit_image', {
          conversation_id: targetConversationId,
          prompt: finalPrompt,
          user_prompt: text,
          quality,
          source_asset_id: sourceAsset.asset_id,
          mask: effectiveMask,
          edit_mode: editMode,
          model_id: modelId,
          aspect_ratio: aspectRatio,
          preset_snapshot: currentDirective,
          loras: loraSelection ? [loraSelection] : [],
        });
      }

      remember(effectiveMode === 'video' ? { video: { prompt: text } } : { image: { prompt: text } });
      await onSubmitted?.();
      setPrompt('');
      if (reEditDraft) onExitReEdit?.();
      toast.show(
        view === 'desktop'
          ? gpuBusy
            ? '已加入生成队列，GPU 将按序生成'
            : '已开始生成，结果已加入创作流'
          : '已开始生成，结果会出现在上方',
        'success',
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '任务提交失败';
      toast.show(
        message.includes('MASK_EDIT_NOT_SUPPORTED')
          ? '局部 Mask 编辑后端暂未支持，请改用整图修改'
          : message.includes('COMFY_BUSY')
            ? 'ComfyUI 当前繁忙，请稍后重试'
            : view === 'desktop'
              ? `提交失败：${message}`
              : `任务提交失败：${message}`,
        'error',
      );
    } finally {
      setSubmitting(false);
    }
  }, [
    conversationReady,
    prompt,
    effectiveMode,
    sourceAsset,
    refs,
    modelId,
    requireMaskForLocalEdit,
    editMode,
    mask,
    stylePack,
    videoDirective,
    currentDirective,
    adapter,
    conversationId,
    resolveConversationId,
    quality,
    aspectRatio,
    count,
    loraSelection,
    videoFast,
    videoMotionAmplitude,
    videoCinemaQuality,
    modelCapabilities,
    needsVideoFrame,
    videoResolution,
    videoDuration,
    view,
    reEditDraft,
    editPreset,
    onSubmitted,
    onExitReEdit,
    toast,
    gpuBusy,
    remember,
  ]);

  const imageDirectives = useMemo(() => presets.filter(isImageDirective), [presets]);
  const videoDirectives = useMemo(() => presets.filter(isVideoDirective), [presets]);

  return {
    mode: effectiveMode,
    setMode,
    modelId,
    setModelId,
    currentModel,
    visibleModelsForMode,
    prompt,
    setPrompt: (value: string) => {
      changedWorkspace.current = { id: workspaceId };
      setPrompt(value);
    },
    aspectRatio,
    setAspectRatio,
    quality,
    setQuality,
    count,
    setCount,
    editMode,
    setEditMode,
    mask,
    setMask,
    videoFast,
    setVideoFast,
    videoMotionAmplitude,
    setVideoMotionAmplitude,
    videoCinemaQuality,
    setVideoCinemaQuality,
    videoResolution,
    setVideoResolution,
    videoDuration,
    setVideoDuration,
    kreaLoras,
    loraSelection,
    rememberedLora: useDraft ? configuredLora : lastUsed.image.loraId ? { id: lastUsed.image.loraId, strength: lastUsed.image.loraStrength } : null,
    setLoraSelection,
    presets,
    imageDirectives,
    videoDirectives,
    videoDirective,
    setVideoDirective: (pack: PromptPreset | null) => setDirective(pack, 'video'),
    selectVideoDirective,
    currentDirective,
    stylePack,
    setStylePack: (pack: PromptPreset | null) => setDirective(pack, 'image'),
    editPreset,
    setEditPreset,
    refs,
    setRefs,
    sourceAsset,
    submitting,
    canSubmit,
    selectModel,
    switchMode,
    selectStylePack,
    applyEditPreset,
    addUploadedAsset,
    addLibraryAsset,
    removeRef,
    submit,
    loadPresets,
  };
}
