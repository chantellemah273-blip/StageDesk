import { defaultModelForMode } from '../../config/creationModels';
import { FastModeButton } from '../work/FastModeButton';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  Asset,
  AspectRatio,
  EditMode,
  KreaLoraSelection,
  MaskDocument,
  PromptPreset,
  Quality,
  VideoResolution,
} from '../../types/domain';
import { useBackend } from '../../context/BackendContext';
import {
  getModelCapabilities,
  creationModelDescription,
  VIDEO_CINEMA_QUALITIES,
  VIDEO_MOTION_AMPLITUDES,
  type CreationMode,
  type CreationModel,
} from '../../config/creationModels';
import { ASPECT_RATIOS, IMAGE_COUNTS, QUALITY_PRESETS } from '../../config/presets';
import { useCreationComposer } from '../../hooks/useCreationComposer';
import { AssetThumb } from '../common/AssetThumb';
import { AssetPicker } from '../work/AssetPicker';
import { DesktopDropdown } from './DesktopDropdown';
import { KreaLoraControls } from '../work/KreaLoraControls';

function modelCapabilityBadges(model: CreationModel): string[] {
  const badges: string[] = [];
  if (model.mode === 'image' && model.model_id.startsWith('qwen21_')) badges.push('支持参考图');
  if (model.capabilities?.lora) badges.push('支持 LoRA');
  if (model.mode === 'edit' && model.model_id.startsWith('flux_klein')) badges.push('支持局部重绘');
  if (model.mode === 'video') badges.push('I2V 首帧参考图');
  return badges;
}

const VIDEO_RATIOS: AspectRatio[] = ['9:16', '16:9', '1:1', '3:4'];
const VIDEO_RESOLUTIONS: Array<{ value: VideoResolution; label: string; title?: string }> = [
  { value: '360p', label: '360P' },
  { value: '480p', label: '480P' },
  { value: '720p', label: '720P', title: '原生高清（已开 INT8 加速 + 分块防爆显存，耗时偏长）' },
];
const VIDEO_DURATIONS: Array<{ value: 3.5 | 5 | 7; label: string }> = [
  { value: 3.5, label: '3.5 秒' },
  { value: 5, label: '5 秒' },
  { value: 7, label: '7 秒' },
];

export interface ReEditDraft {
  prompt: string;
  mode: CreationMode;
  modelId: string;
  aspectRatio: AspectRatio;
  quality: Quality;
  count: 1 | 4 | 8;
  editMode?: EditMode;
  references?: Asset[];
  sourceAsset?: Asset | null;
  stylePack?: PromptPreset | null;
  presetPack?: PromptPreset | null;
  mask?: MaskDocument | null;
  loras?: KreaLoraSelection[];
  videoFast?: boolean;
  videoMotionAmplitude?: number;
  videoResolution?: VideoResolution;
  videoDuration?: 5 | 7 | number;
  sourceTurnId: string;
  hasSnapshot?: boolean;
  isInspiration?: boolean;
  summary: string;
}

export function DesktopComposer({
  conversationId,
  conversationReady = true,
  resolveConversationId,
  presetsVersion = 0,
  onSubmitted,
  workspaceId,
  reEditDraft,
  onExitReEdit,
  onOpenManagePresets,
  gpuBusy,
  externalTargetAsset,
  externalTargetMode,
}: {
  conversationId?: string;
  conversationReady?: boolean;
  resolveConversationId?: () => Promise<string | undefined>;
  presetsVersion?: number;
  onSubmitted?: () => Promise<void>;
  workspaceId?: string;
  reEditDraft: ReEditDraft | null;
  onExitReEdit: () => void;
  onOpenManagePresets: (tab: 'image' | 'video') => void;
  gpuBusy: boolean;
  onOpenMaskEditor?: (source: Asset) => void;
  externalTargetAsset?: Asset | null;
  externalTargetMode?: CreationMode | null;
}) {
  const adapter = useBackend();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const focusPrompt = useCallback(() => {
    textareaRef.current?.focus();
  }, []);

  // Compact Design C popover states
  const [refDropdownOpen, setRefDropdownOpen] = useState(false);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [modeDropdownOpen, setModeDropdownOpen] = useState(false);
  const [directiveOpen, setDirectiveOpen] = useState(false);
  const [paramsDropdownOpen, setParamsDropdownOpen] = useState(false);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [moreModelsOpen, setMoreModelsOpen] = useState(false);
  useEffect(() => { if (!modelDropdownOpen) setMoreModelsOpen(false); }, [modelDropdownOpen]);

  const {
    mode,
    modelId,
    currentModel,
    visibleModelsForMode,
    prompt,
    setPrompt,
    aspectRatio,
    setAspectRatio,
    quality,
    setQuality,
    count,
    setCount,
    videoFast,
    videoMotionAmplitude,
    setVideoMotionAmplitude,
    videoCinemaQuality,
    setVideoCinemaQuality,
    setVideoFast,
    videoResolution,
    setVideoResolution,
    videoDuration,
    setVideoDuration,
    kreaLoras,
    loraSelection,
    rememberedLora,
    setLoraSelection,
    imageDirectives,
    videoDirectives,
    currentDirective,
    selectVideoDirective,
    refs,
    sourceAsset,
    submitting,
    canSubmit,
    selectModel,
    switchMode: switchComposerMode,
    selectStylePack: selectComposerStylePack,
    addUploadedAsset,
    addLibraryAsset,
    removeRef,
    submit: handleSubmit,
  } = useCreationComposer({
    view: 'desktop',
    workspaceId,
    conversationId,
    conversationReady,
    resolveConversationId,
    presetsVersion,
    reEditDraft,
    onExitReEdit,
    onSubmitted,
    externalTargetAsset,
    externalTargetMode,
    gpuBusy,
    onFocusPrompt: focusPrompt,
  });

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 56), 180);
    el.style.height = `${nextHeight}px`;
  }, [prompt, mode]);

  const primaryModelId = defaultModelForMode(mode).model_id;
  const primaryModels = visibleModelsForMode.filter(m => m.model_id === primaryModelId || m.model_id === modelId);
  const moreModels = visibleModelsForMode.filter(m => !primaryModels.includes(m));
  const renderModel = (m: CreationModel) => {
    const badges = modelCapabilityBadges(m);
    return (
      <button
        key={m.model_id}
        type="button"
        aria-pressed={modelId === m.model_id}
        className={`desktop-dropdown__item ${modelId === m.model_id ? 'is-selected' : ''}`}
        onClick={() => {
          selectModel(m.model_id);
          setModelDropdownOpen(false);
        }}
      >
        <strong className="desktop-dropdown__item-title">{m.label}</strong>
        <span className="desktop-dropdown__item-desc">
          {creationModelDescription(m, adapter.capabilities?.real_jobs)}
        </span>
        {badges.length > 0 && (
          <span className="desktop-dropdown__item-badges">
            {badges.map((badge) => (
              <em key={badge}>{badge}</em>
            ))}
          </span>
        )}
      </button>
    );
  };

  const closeAllDropdowns = () => {
    setDirectiveOpen(false);
    setRefDropdownOpen(false);
    setModeDropdownOpen(false);
    setParamsDropdownOpen(false);
    setModelDropdownOpen(false);
  };

  const switchMode = (nextMode: CreationMode) => {
    closeAllDropdowns();
    if (nextMode === mode) return;
    switchComposerMode(nextMode);
  };

  const selectDirective = async (pack: PromptPreset | null) => {
    setDirectiveOpen(false);
    await (mode === 'video' ? selectVideoDirective(pack) : selectComposerStylePack(pack));
  };

  const ingestImageFile = async (file: File) => {
    await addUploadedAsset(file);
  };

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      await ingestImageFile(file);
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.type.startsWith('image/'));
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (!file) return;
    event.preventDefault();
    void ingestImageFile(file);
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDraggingFile(false);
    const file = Array.from(event.dataTransfer?.files ?? []).find((f) => f.type.startsWith('image/'));
    if (file) void ingestImageFile(file);
  };

  const submitTooltip = submitting
    ? '正在提交…'
    : mode === 'edit' && !sourceAsset
      ? '改图请先添加原图'
      : !prompt.trim() && !currentDirective?.prompt.trim()
        ? '请输入提示词'
        : gpuBusy
          ? '加入队列'
          : '生成';

  const supportsQuality = mode !== 'video' && getModelCapabilities(modelId).quality;
  const videoCapabilities = getModelCapabilities(modelId);
  const supportsLora = (mode === 'image' || mode === 'edit') && getModelCapabilities(modelId).lora;
  const showStyleTag = Boolean(currentDirective);
  const showLoraTag = supportsLora && Boolean(loraSelection);
  const hasActiveTags = showStyleTag || showLoraTag;

  const paramsSummary =
    mode === 'video'
      ? `${aspectRatio} · ${videoResolution.toUpperCase()} · ${videoDuration}s`
      : supportsQuality
        ? `${aspectRatio} · ${quality === 'hd' ? '高画质' : quality === 'fast' ? '快速' : '标准'} · ${count} 张`
        : `${aspectRatio} · ${count} 张`;

  const compactModelName = currentModel.shortLabel
    .replace(/ · (开放|标准)$/, '')
    .replace(/\s*·\s*/g, ' ');

  return (
    <div className="desktop-composer-dock" data-testid="desktop-composer-dock">
      <div className="desktop-composer-container">
        {/* Re-edit Hint Banner */}
        {reEditDraft && !reEditDraft.isInspiration && (
          <div className="desktop-composer-reedit-bar" data-testid="composer-reedit-bar">
            <span className="desktop-composer-reedit-text">
              正在编辑历史生成：<strong>“{reEditDraft.summary}”</strong>
            </span>
            <button
              type="button"
              className="desktop-composer-reedit-exit"
              onClick={onExitReEdit}
              title="退出编辑模式"
              data-testid="composer-exit-reedit"
            >
              × 退出编辑
            </button>
          </div>
        )}

        <div
          className={`desktop-composer-card${isDraggingFile ? ' is-dragging' : ''}`}
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
              e.preventDefault();
              if (!isDraggingFile) setIsDraggingFile(true);
            }
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setIsDraggingFile(false);
          }}
          onDrop={handleDrop}
        >
          {/* Reference / Edit Media Strip */}
          {(refs.length > 0 || (mode === 'video' && sourceAsset)) && (
            <div className="desktop-composer-refs" data-testid="composer-refs-strip">
              {refs.map((asset, idx) => (
                <div key={asset.asset_id} className="desktop-composer-ref-chip">
                  <div className="desktop-composer-ref-thumb">
                    <AssetThumb assetId={asset.asset_id} asset={asset} size="small" />
                  </div>
                  <span className="desktop-composer-ref-name">
                    {mode === 'video' && idx === 0
                      ? '首帧'
                      : refs.length === 1
                        ? '原图 / 参考'
                        : `图 ${idx + 1}`}
                  </span>
                  <button
                    type="button"
                    className="desktop-composer-ref-remove"
                    onClick={() => removeRef(asset.asset_id)}
                    aria-label="移除此参考"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Active Directive / LoRA dismissible chips */}
          {hasActiveTags && (
            <div className="desktop-composer-tags" data-testid="composer-active-tags">
              {showStyleTag && currentDirective && (
                <span className="desktop-composer-tag" data-testid="composer-active-style-tag">
                  <button
                    type="button"
                    className="desktop-composer-tag__body"
                    onClick={() => {
                      closeAllDropdowns();
                      setDirectiveOpen(true);
                    }}
                  >
                    指令 · {currentDirective.name}
                  </button>
                  <button
                    type="button"
                    className="desktop-composer-tag__close"
                    aria-label="关闭指令"
                    onClick={() => void selectDirective(null)}
                  >
                    ×
                  </button>
                </span>
              )}
              {showLoraTag && (
                <span className="desktop-composer-tag" data-testid="composer-active-lora-tag">
                  <button
                    type="button"
                    className="desktop-composer-tag__body"
                    onClick={() => {
                      closeAllDropdowns();
                      setParamsDropdownOpen(true);
                    }}
                  >
                    LoRA · 已启用
                  </button>
                  <button
                    type="button"
                    className="desktop-composer-tag__close"
                    aria-label="关闭 LoRA"
                    onClick={() => setLoraSelection(null)}
                  >
                    ×
                  </button>
                </span>
              )}
            </div>
          )}

          {/* Prompt Textarea */}
          <div className="desktop-composer-input-row">
            <textarea
              ref={textareaRef}
              className="desktop-composer-textarea"
              rows={2}
              placeholder={
                mode === 'video'
                  ? sourceAsset
                    ? '描述从首帧开始的动态变化…'
                    : '描述视频画面与运镜…'
                  : refs.length > 0
                    ? '描述你想要的修改或画面…'
                    : '描述你想要的画面…'
              }
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                const isTouchOrNarrow =
                  typeof window !== 'undefined' &&
                  typeof window.matchMedia === 'function' &&
                  window.matchMedia('(max-width: 900px), (pointer: coarse)').matches;
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (!e.shiftKey && !isTouchOrNarrow))) {
                  e.preventDefault();
                  if (canSubmit) void handleSubmit();
                }
              }}
              data-testid="desktop-composer-input"
            />
          </div>

          {/* Design C Ultra-Clean Bottom Bar */}
          <div className="desktop-composer-toolbar">
            <div className="desktop-composer-toolbar__left">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => void handleFileUpload(e)}
              />

              {/* 1. Circular + button (Upload / Library) */}
              <DesktopDropdown
                isOpen={refDropdownOpen}
                onClose={() => setRefDropdownOpen(false)}
                preferredPlacement="top"
                align="left"
                minWidth={184}
                dataTestId="composer-ref-dropdown"
                trigger={
                  <button
                    type="button"
                    className="desktop-composer-circle-btn"
                    onClick={() => {
                      const next = !refDropdownOpen;
                      closeAllDropdowns();
                      setRefDropdownOpen(next);
                    }}
                    aria-label={mode === 'video' ? '添加首帧图片' : '添加图片'}
                    title={mode === 'video' ? '添加首帧图片' : '上传或从资产库选择参考图'}
                    data-testid="composer-add-ref-btn"
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                  </button>
                }
              >
                <button
                  type="button"
                  className="desktop-dropdown__item"
                  onClick={() => {
                    setRefDropdownOpen(false);
                    fileInputRef.current?.click();
                  }}
                >
                  <span>从本地上传图片</span>
                </button>
                <button
                  type="button"
                  className="desktop-dropdown__item"
                  onClick={() => {
                    setRefDropdownOpen(false);
                    setLibraryPickerOpen(true);
                  }}
                >
                  <span>从资产库选择</span>
                </button>
              </DesktopDropdown>

              {/* 2. Mode Dropdown Pill (图片 ▾ / 生成视频 ▾) */}
              <DesktopDropdown
                isOpen={modeDropdownOpen}
                onClose={() => setModeDropdownOpen(false)}
                preferredPlacement="top"
                align="left"
                minWidth={156}
                dataTestId="composer-mode-dropdown"
                trigger={
                  <button
                    type="button"
                    className="desktop-toolbar-btn desktop-toolbar-btn--mode"
                    onClick={() => {
                      const next = !modeDropdownOpen;
                      closeAllDropdowns();
                      setModeDropdownOpen(next);
                    }}
                    aria-label="切换创作模式"
                    aria-expanded={modeDropdownOpen}
                    data-testid="composer-mode-btn"
                  >
                    {mode === 'video' ? (
                      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
                        <rect x="3" y="5" width="14" height="14" rx="2.5" />
                        <path d="m17 10 4-2.5v9L17 14" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
                        <rect x="3" y="4" width="18" height="16" rx="3" />
                        <circle cx="9" cy="10" r="1.6" />
                        <path d="m21 16-5-5-9 9" />
                      </svg>
                    )}
                    <span>{mode === 'video' ? '生成视频' : '图片'}</span>
                    <svg className="desktop-btn__chevron-svg" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.4">
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </button>
                }
              >
                <button
                  type="button"
                  className={`desktop-dropdown__item ${mode !== 'video' ? 'is-selected' : ''}`}
                  onClick={() => switchMode('image')}
                  data-testid="composer-tab-image"
                >
                  <span>图片</span>
                  {mode !== 'video' && <span className="desktop-dropdown__check">✓</span>}
                </button>
                <button
                  type="button"
                  className={`desktop-dropdown__item ${mode === 'video' ? 'is-selected' : ''}`}
                  onClick={() => switchMode('video')}
                  data-testid="composer-tab-video"
                >
                  <span>生成视频</span>
                  {mode === 'video' && <span className="desktop-dropdown__check">✓</span>}
                </button>
              </DesktopDropdown>

              {mode === 'video' && (
                <FastModeButton pressed={videoFast} onClick={() => setVideoFast(!videoFast)} />
              )}

              <DesktopDropdown isOpen={directiveOpen} onClose={() => setDirectiveOpen(false)} preferredPlacement="top" align="left" minWidth={220} dataTestId="composer-directive-menu" trigger={
                <button type="button" className={`desktop-toolbar-btn ${currentDirective ? 'is-active' : ''}`} aria-pressed={Boolean(currentDirective)} aria-expanded={directiveOpen} data-testid="composer-directive-btn" title={currentDirective ? `指令 · ${currentDirective.name}` : '指令'} onClick={() => { const next = !directiveOpen; closeAllDropdowns(); setDirectiveOpen(next); }}>
                  {currentDirective ? `指令 · ${currentDirective.name}` : '指令'}
                </button>
              }>
                <button type="button" className="desktop-dropdown__item" onClick={() => void selectDirective(null)}>未启用</button>
                {(mode === 'video' ? videoDirectives : imageDirectives).map(p => <button type="button" key={p.id} className={`desktop-dropdown__item ${currentDirective?.id === p.id ? 'is-selected' : ''}`} onClick={() => void selectDirective(p)}>{p.name}</button>)}
                <button type="button" className="desktop-dropdown__item" onClick={() => { setDirectiveOpen(false); onOpenManagePresets(mode === 'video' ? 'video' : 'image'); }}>管理指令</button>
              </DesktopDropdown>

              {/* 3. Unified Parameters Popover Pill (⚙ 3:4 · 1 张) */}
              <DesktopDropdown
                isOpen={paramsDropdownOpen}
                onClose={() => setParamsDropdownOpen(false)}
                preferredPlacement="top"
                align="left"
                minWidth={332}
                dataTestId="composer-params-popover"
                trigger={
                  <button
                    type="button"
                    className={`desktop-toolbar-btn desktop-toolbar-btn--params${paramsDropdownOpen ? ' is-open' : ''}`}
                    onClick={() => {
                      const next = !paramsDropdownOpen;
                      closeAllDropdowns();
                      setParamsDropdownOpen(next);
                    }}
                    aria-label="生成参数设置"
                    aria-expanded={paramsDropdownOpen}
                    data-testid="composer-params-btn"
                  >
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
                      <circle cx="16" cy="7" r="2" />
                      <circle cx="10" cy="17" r="2" />
                    </svg>
                    <span>{paramsSummary}</span>
                  </button>
                }
              >
                <div className="desktop-params-sheet">
                  {/* Aspect Ratio */}
                  <div className="desktop-params-sheet__group">
                    <div className="desktop-params-sheet__label">画面比例</div>
                    <div className="desktop-params-sheet__chips" data-testid="composer-ratio-group">
                      {(mode === 'video'
                        ? ASPECT_RATIOS.filter((r) => VIDEO_RATIOS.includes(r.value))
                        : ASPECT_RATIOS
                      ).map((r) => (
                        <button
                          key={r.value}
                          type="button"
                          className={`desktop-params-chip ${aspectRatio === r.value ? 'is-selected' : ''}`}
                          onClick={() => setAspectRatio(r.value)}
                          data-testid={`composer-ratio-${r.value}`}
                        >
                          {r.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Image Quality */}
                  {supportsQuality && (
                    <div className="desktop-params-sheet__group">
                      <div className="desktop-params-sheet__label">画质</div>
                      <div className="desktop-params-sheet__chips" data-testid="composer-quality-group">
                        {QUALITY_PRESETS.map((q) => (
                          <button
                            key={q.value}
                            type="button"
                            className={`desktop-params-chip ${quality === q.value ? 'is-selected' : ''}`}
                            onClick={() => setQuality(q.value)}
                            data-testid={`composer-quality-${q.value}`}
                          >
                            {q.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Image Count */}
                  {mode === 'image' && (
                    <div className="desktop-params-sheet__group">
                      <div className="desktop-params-sheet__label">生成张数</div>
                      <div className="desktop-params-sheet__chips" data-testid="composer-count-group">
                        {IMAGE_COUNTS.map((c) => (
                          <button
                            key={c.value}
                            type="button"
                            className={`desktop-params-chip ${count === c.value ? 'is-selected' : ''}`}
                            onClick={() => setCount(c.value)}
                            data-testid={`composer-count-${c.value}`}
                          >
                            {c.label} 张
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Video Resolution & Duration */}
                  {mode === 'video' && (
                    <>
                      <div className="desktop-params-sheet__group">
                        <div className="desktop-params-sheet__label">清晰度</div>
                        <div className="desktop-params-sheet__chips">
                          {VIDEO_RESOLUTIONS.filter((res) =>
                            (getModelCapabilities(modelId).supportedResolutions ?? ['360p', '480p']).includes(res.value)
                          ).map((res) => (
                            <button
                              key={res.value}
                              type="button"
                              className={`desktop-params-chip ${videoResolution === res.value ? 'is-selected' : ''}`}
                              onClick={() => setVideoResolution(res.value)}
                              title={res.title}
                              data-testid={`composer-video-res-${res.value}`}
                            >
                              {res.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="desktop-params-sheet__group">
                        <div className="desktop-params-sheet__label">视频时长</div>
                        <div className="desktop-params-sheet__chips">
                          {VIDEO_DURATIONS.map((dur) => (
                            <button
                              key={dur.value}
                              type="button"
                              className={`desktop-params-chip ${videoDuration === dur.value ? 'is-selected' : ''}`}
                              onClick={() => setVideoDuration(dur.value)}
                              data-testid={`composer-video-dur-${dur.value}`}
                            >
                              {dur.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      {videoCapabilities.videoMotionAmplitude && (
                        <div className="desktop-params-sheet__group">
                          <div className="desktop-params-sheet__label">动态幅度</div>
                          <div className="desktop-params-sheet__chips">
                            {VIDEO_MOTION_AMPLITUDES.map(item => (
                              <button key={item.value} type="button" title={item.title}
                                data-testid={`composer-video-motion-${item.value}`}
                                aria-pressed={videoMotionAmplitude === item.value}
                                className={`desktop-params-chip ${videoMotionAmplitude === item.value ? 'is-selected' : ''}`}
                                onClick={() => setVideoMotionAmplitude(item.value)}>{item.label}</button>
                            ))}
                          </div>
                        </div>
                      )}
                      {videoCapabilities.videoCinemaQuality && !videoFast && (
                        <div className="desktop-params-sheet__group">
                          <div className="desktop-params-sheet__label">精修档位</div>
                          <div className="desktop-params-sheet__chips">
                            {VIDEO_CINEMA_QUALITIES.map(item => (
                              <button key={item.value} type="button" title={item.title}
                                data-testid={`composer-video-quality-${item.value}`}
                                aria-pressed={videoCinemaQuality === item.value}
                                className={`desktop-params-chip ${videoCinemaQuality === item.value ? 'is-selected' : ''}`}
                                onClick={() => setVideoCinemaQuality(item.value)}>{item.label}</button>
                            ))}
                          </div>
                        </div>
                      )}
                      <div className="desktop-params-sheet__group">
                        <div className="desktop-params-sheet__label">视频模型</div>
                        <div className="desktop-params-sheet__chips">
                          {visibleModelsForMode.filter(item => item.capabilities?.videoMotionAmplitude).map(item => (
                            <button key={item.model_id} type="button" title={item.description}
                              data-testid={`composer-video-model-${item.model_id}`}
                              aria-pressed={modelId === item.model_id}
                              className={`desktop-params-chip ${modelId === item.model_id ? 'is-selected' : ''}`}
                              onClick={() => selectModel(item.model_id)}>{item.shortLabel}</button>
                          ))}
                        </div>
                      </div>
                    </>
                  )}

                  {/* LoRA Controls */}
                  {supportsLora && (
                    <div className="desktop-params-sheet__group" data-testid="composer-lora-section">
                      <div className="desktop-params-sheet__label">LoRA</div>
                      <div className="desktop-lora-panel">
                        <KreaLoraControls
                          modelId={modelId}
                          registry={kreaLoras}
                          selection={loraSelection}
                          rememberedSelection={rememberedLora}
                          onChange={setLoraSelection}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </DesktopDropdown>
            </div>

            {/* Right Side: Model Selector + Apple Blue Circular Send Button */}
            <div className="desktop-composer-toolbar__right">
              {mode !== 'video' && visibleModelsForMode.length > 0 && (
                <DesktopDropdown
                  isOpen={modelDropdownOpen}
                  onClose={() => setModelDropdownOpen(false)}
                  preferredPlacement="top"
                  align="right"
                  minWidth={260}
                  dataTestId="composer-model-dropdown"
                  trigger={
                    <button
                      type="button"
                      className="desktop-toolbar-btn desktop-toolbar-btn--model"
                      onClick={() => {
                        const next = !modelDropdownOpen;
                        closeAllDropdowns();
                        setModelDropdownOpen(next);
                      }}
                      data-testid="composer-model-btn"
                    >
                      <span>{compactModelName}</span>
                      <svg className="desktop-btn__chevron-svg" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.4">
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </button>
                  }
                >
                  {primaryModels.map(renderModel)}
                  {moreModels.length > 0 && <>
                    <button type="button" className="desktop-dropdown__item desktop-more-models-toggle"
                      data-testid="composer-more-models-toggle" aria-expanded={moreModelsOpen}
                      onClick={() => setMoreModelsOpen(!moreModelsOpen)}>
                      <span>其他模型 ({moreModels.length})</span><span aria-hidden="true">{moreModelsOpen ? '▾' : '▸'}</span>
                    </button>
                    {moreModelsOpen && <div className="desktop-more-models-list">{moreModels.map(renderModel)}</div>}
                  </>}
                </DesktopDropdown>
              )}

              <button
                type="button"
                className="desktop-submit-btn"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                aria-label={submitting ? '提交中' : gpuBusy ? '加入队列' : mode === 'video' ? '生成视频' : '生成'}
                title={submitTooltip}
                data-testid="desktop-composer-submit"
              >
                {submitting ? (
                  <span className="desktop-submit-btn__spinner" />
                ) : (
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 19V5M6 11l6-6 6 6" />
                  </svg>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>

      <AssetPicker
        open={libraryPickerOpen}
        kind="image"
        title={mode === 'video' ? '选择首帧图片' : mode === 'edit' ? '选择要修改的原图' : '选择参考图片'}
        onSelect={(asset) => {
          if (addLibraryAsset(asset)) setLibraryPickerOpen(false);
        }}
        onClose={() => setLibraryPickerOpen(false)}
      />
    </div>
  );
}
