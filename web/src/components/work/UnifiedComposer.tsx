import { FastModeButton } from './FastModeButton';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AspectRatio, EditMode, Quality } from '../../types/domain';
import type { ReEditDraft } from '../desktop/DesktopComposer';
import { ASPECT_RATIOS, IMAGE_COUNTS, QUALITY_PRESETS } from '../../config/presets';
import {
  getModelCapabilities,
  VIDEO_CINEMA_QUALITIES,
  VIDEO_MOTION_AMPLITUDES,
  type CreationMode,
} from '../../config/creationModels';
import type { SharedAssetRef } from '../../context/CreationSessionContext';
import { useJobs } from '../../hooks/useJobs';
import { useCreationComposer } from '../../hooks/useCreationComposer';
import { MobileSettingsSheet } from './MobileSettingsSheet';
import { AssetPicker } from './AssetPicker';
import { ComposerChip } from './ComposerChip';
import { SegmentedControl } from '../common/SegmentedControl';
import { MaskEditor } from './MaskEditor';
import { ModelPickerSheet } from './ModelPickerSheet';
import { ParamSheet } from './ParamSheet';
import { PresetControls } from './PresetControls';
import { ReferenceSheet } from './ReferenceSheet';
import { AssetThumb } from '../common/AssetThumb';
import { KreaLoraControls } from './KreaLoraControls';

const EDIT_MODE_OPTIONS = [
  { value: 'full' as EditMode, label: '整图' },
  { value: 'local' as EditMode, label: '局部' },
];

function aspectLabel(value: AspectRatio) {
  return ASPECT_RATIOS.find((item) => item.value === value)?.label ?? value;
}

function qualityLabel(value: Quality) {
  return QUALITY_PRESETS.find((item) => item.value === value)?.label ?? value;
}

export function UnifiedComposer({
  initialAssetId,
  conversationId,
  conversationReady = true,
  resolveConversationId,
  onSubmitted,
  initialMode,
  initialJobId,
  workspaceId,
  onSelectionChange,
  modeSwitch,
  reEditDraft,
  onExitReEdit,
}: {
  initialAssetId?: string;
  conversationId?: string;
  conversationReady?: boolean;
  resolveConversationId?: () => Promise<string | undefined>;
  onSubmitted?: () => void | Promise<void>;
  initialMode?: CreationMode;
  initialJobId?: string;
  /** Remembers 文生图/改图 parameters per workspace. */
  workspaceId?: string;
  onSelectionChange?: (assets: SharedAssetRef[]) => void;
  modeSwitch?: React.ReactNode;
  reEditDraft?: ReEditDraft | null;
  onExitReEdit?: () => void;
}) {
  const { jobs } = useJobs();
  const gpuBusy = jobs.some((j) => j.status === 'running' || j.status === 'queued');

  // Presentation-only sheet/input state
  const [modelOpen, setModelOpen] = useState(false);
  const [ratioOpen, setRatioOpen] = useState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  const [countOpen, setCountOpen] = useState(false);
  const [editModeOpen, setEditModeOpen] = useState(false);
  const [videoResolutionOpen, setVideoResolutionOpen] = useState(false);
  const [videoDurationOpen, setVideoDurationOpen] = useState(false);
  const [videoMotionOpen, setVideoMotionOpen] = useState(false);
  const [videoCinemaQualityOpen, setVideoCinemaQualityOpen] = useState(false);
  const [videoModelOpen, setVideoModelOpen] = useState(false);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [maskOpen, setMaskOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [inputExpanded, setInputExpanded] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const focusPrompt = useCallback(() => { textareaRef.current?.focus(); }, []);

  const {
    mode,
    modelId,
    currentModel: model,
    visibleModelsForMode: availableModelsForMode,
    prompt,
    setPrompt,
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
    stylePack,
    setStylePack,
    loadPresets,
    videoDirective,
    setVideoDirective,
    refs,
    sourceAsset: source,
    submitting,
    canSubmit,
    selectModel,
    switchMode,
    addUploadedAsset: uploadAsset,
    addLibraryAsset: pickLibraryAsset,
    removeRef,
    submit,
  } = useCreationComposer({
    view: 'mobile',
    workspaceId,
    conversationId,
    conversationReady,
    resolveConversationId,
    initialMode,
    initialAssetId,
    initialJobId,
    reEditDraft,
    onExitReEdit,
    onSubmitted,
    onSelectionChange,
    gpuBusy,
    requireMaskForLocalEdit: true,
    showReEditToast: true,
    onFocusPrompt: focusPrompt,
  });

  const showModelChip = mode !== 'video' && availableModelsForMode.length > 0;
  const videoCapabilities = getModelCapabilities(modelId);
  const videoMotionLabel = VIDEO_MOTION_AMPLITUDES.find(item => item.value === videoMotionAmplitude)?.label ?? `${videoMotionAmplitude}×`;
  const cinemaQualityLabel = VIDEO_CINEMA_QUALITIES.find(item => item.value === videoCinemaQuality)?.label;

  // Auto-grow textarea with reasonable bounds
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextH = inputExpanded
      ? Math.max(150, Math.round(window.innerHeight * 0.24))
      : Math.min(Math.max(el.scrollHeight, 48), 110);
    el.style.height = `${nextH}px`;
  }, [prompt, inputExpanded]);

  async function addUploadedAsset(file: File) {
    const added = await uploadAsset(file);
    if (added) setReferenceOpen(false);
  }

  function addLibraryAsset(asset: Parameters<typeof pickLibraryAsset>[0]) {
    if (pickLibraryAsset(asset)) setLibraryOpen(false);
  }

  function chooseEditMode(value: EditMode) {
    setEditMode(value);
    if (value === 'local' && source) {
      setEditModeOpen(false);
      setMaskOpen(true);
    }
  }

  return (
    <>
      <form
        className={`composer${inputExpanded ? ' is-expanded' : ''}`}
        data-testid="unified-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {/* Compact top control row: Segmented control (文生图/改图/视频) + Mode switch (创作/Agent) */}
        <div className="composer__header-row">
          <div className="qwen-controls" data-testid="qwen-controls">
            <SegmentedControl
              name="任务"
              value={mode}
              options={[
                { value: 'image', label: '文生图' },
                { value: 'edit', label: '改图' },
                { value: 'video', label: '视频' },
              ]}
              onChange={switchMode}
            />
          </div>
          {modeSwitch}
          <button
            type="button"
            className="mobile-input-expand"
            aria-label={inputExpanded ? '收起输入' : '展开输入'}
            onClick={() => setInputExpanded((value) => !value)}
          >
            {inputExpanded ? '收起' : '展开'}
          </button>
        </div>

        {/* Reference asset previews if active */}
        {(refs.length > 0 || (mode === 'edit' && editMode === 'local')) && (
          <div className="composer__refs">
            {refs.map((asset) => (
              <span key={asset.asset_id} className="composer-ref">
                <AssetThumb assetId={asset.asset_id} asset={asset} size="small" />
                <button
                  type="button"
                  className="composer-ref__remove"
                  aria-label={`移除参考 ${asset.title}`}
                  onClick={() => removeRef(asset.asset_id)}
                >
                  ×
                </button>
              </span>
            ))}
            {mode === 'edit' && editMode === 'local' && source && (
              <button
                type="button"
                className={`composer-ref composer-ref--mask${mask && mask.strokes.length > 0 ? ' has-mask' : ''}`}
                data-testid="mask-edit-button"
                onClick={() => setMaskOpen(true)}
              >
                {mask && mask.strokes.length > 0 ? `已选区域 · ${mask.strokes.length} 笔` : '涂抹区域'}
              </button>
            )}
          </div>
        )}

        {/* Input box with floating circular submit button in bottom right */}
        <div className="composer__input-area">
          <textarea
            ref={textareaRef}
            className="composer__text"
            rows={2}
            placeholder={
              mode === 'video'
                ? '描述动作，例如：人物缓慢转身看向镜头…'
                : mode === 'edit'
                  ? '描述修改要求，例如：把天空改成夕阳…'
                  : '描述你想生成什么…'
            }
            value={prompt}
            data-testid="composer-input"
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                if (canSubmit) void submit();
              }
            }}
          />
          <button
            type="submit"
            className="composer__send"
            aria-label="生成"
            title={submitting ? '生成中' : gpuBusy ? '排队生成' : '生成'}
            data-testid="composer-submit"
            disabled={!canSubmit}
          >
            <svg
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="12" y1="19" x2="12" y2="5" />
              <polyline points="5 12 12 5 19 12" />
            </svg>
          </button>
        </div>

        {/* Parameter chips strip */}
        <div className="composer__chips">
          <button
            type="button"
            className="composer-chip composer-chip--add"
            aria-label="添加参考"
            data-testid="add-reference"
            onClick={() => setReferenceOpen(true)}
          >
            <span className="composer-chip__plus">+</span>
            <span>参考图</span>
          </button>

          <button
            type="button"
            className="mobile-settings-trigger"
            data-testid="mobile-settings"
            onClick={() => setSettingsOpen(true)}
          >
            <span>{model.shortLabel}</span>
            <span>
              {aspectLabel(aspectRatio)} · {mode === 'image' ? `${count}张` : mode === 'video' ? `${videoDuration}秒` : '改图'}
            </span>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M4 7h16M4 17h16M9 4v6M15 14v6" />
            </svg>
          </button>
        </div>
      </form>

      <MobileSettingsSheet open={settingsOpen} onClose={() => setSettingsOpen(false)}>
        <div className="mobile-settings-controls">
          <PresetControls
            mode={mode}
            currentPrompt={prompt}
            styleOverride={mode === 'video' ? videoDirective : stylePack}
            onUserStyleChange={next => {
              if (mode === 'video') setVideoDirective(next); else setStylePack(next);
              void loadPresets();
            }}
            onCatalogChange={loadPresets}
          />

          {mode === 'image' && (
            <>
              <ComposerChip
                label={aspectLabel(aspectRatio)}
                testId="ratio-chip"
                title={`比例 · ${aspectLabel(aspectRatio)}`}
                onClick={() => setRatioOpen(true)}
              />
              {getModelCapabilities(modelId).quality && (
                <ComposerChip
                  label={qualityLabel(quality)}
                  testId="quality-chip"
                  title={`画质 · ${qualityLabel(quality)}`}
                  onClick={() => setQualityOpen(true)}
                />
              )}
              <ComposerChip
                label={`${count}张`}
                testId="count-chip"
                title={`数量 · ${count}张`}
                onClick={() => setCountOpen(true)}
              />
            </>
          )}

          {mode === 'video' && (
            <>
              <ComposerChip
                label={aspectLabel(aspectRatio)}
                testId="ratio-chip"
                title={`比例 · ${aspectLabel(aspectRatio)}`}
                onClick={() => setRatioOpen(true)}
              />
              <FastModeButton pressed={videoFast} onClick={() => setVideoFast(!videoFast)} />
              <ComposerChip
                label={videoResolution}
                testId="video-resolution-chip"
                title={`分辨率 · ${videoResolution}`}
                onClick={() => setVideoResolutionOpen(true)}
              />
              <ComposerChip
                label={`${videoDuration} 秒`}
                testId="video-duration-chip"
                title={`时长 · ${videoDuration} 秒`}
                onClick={() => setVideoDurationOpen(true)}
              />
              {videoCapabilities.videoMotionAmplitude && (
                <ComposerChip label={`动态 · ${videoMotionLabel}`} testId="video-motion-chip"
                  title="动态幅度" onClick={() => setVideoMotionOpen(true)} />
              )}
              {videoCapabilities.videoCinemaQuality && !videoFast && (
                <ComposerChip label={`精修 · ${cinemaQualityLabel}`} testId="video-cinema-quality-chip"
                  title="精修档位" onClick={() => setVideoCinemaQualityOpen(true)} />
              )}
              <ComposerChip label={model.shortLabel} testId="video-model-chip"
                title="视频模型" onClick={() => setVideoModelOpen(true)} />
            </>
          )}

          {mode === 'edit' && (
            <>
              <ComposerChip
                label={aspectLabel(aspectRatio)}
                testId="ratio-chip"
                title={`比例 · ${aspectLabel(aspectRatio)}`}
                onClick={() => setRatioOpen(true)}
              />
              <ComposerChip
                label={editMode === 'local' ? '局部' : '整图'}
                testId="edit-mode-chip"
                title={`编辑范围 · ${editMode === 'local' ? '局部' : '整图'}`}
                onClick={() => setEditModeOpen(true)}
              />
              {getModelCapabilities(modelId).quality && <ComposerChip
                label={qualityLabel(quality)}
                testId="quality-chip"
                title={`画质 · ${qualityLabel(quality)}`}
                onClick={() => setQualityOpen(true)}
              />}
            </>
          )}

          {showModelChip && (
            <ComposerChip
              label={model.shortLabel}
              testId="model-chip"
              title={`模型 · ${model.label}`}
              onClick={() => setModelOpen(true)}
            />
          )}
          {mode !== 'video' && getModelCapabilities(modelId).lora && (
            <KreaLoraControls
              modelId={modelId}
              registry={kreaLoras}
              selection={loraSelection}
              rememberedSelection={rememberedLora}
              onChange={setLoraSelection}
            />
          )}
        </div>
        {mode === 'video' && (
          <p className="mobile-settings-caption">{videoDuration} 秒 · {videoResolution}</p>
        )}
        <button type="button" className="mobile-settings-done" onClick={() => setSettingsOpen(false)}>
          完成设置
        </button>
      </MobileSettingsSheet>

      <ModelPickerSheet open={mode !== 'video' && modelOpen} value={modelId} onSelect={selectModel} onClose={() => setModelOpen(false)} />
      <ParamSheet
        open={mode === 'video' && videoModelOpen}
        title="视频模型"
        options={availableModelsForMode.filter(item => item.capabilities?.videoMotionAmplitude)
          .map(item => ({ value: item.model_id, label: item.shortLabel, hint: item.description }))}
        value={modelId}
        onSelect={selectModel}
        onClose={() => setVideoModelOpen(false)}
      />
      <ParamSheet
        open={mode === 'video' && !!videoCapabilities.videoMotionAmplitude && videoMotionOpen}
        title="动态幅度"
        options={VIDEO_MOTION_AMPLITUDES.map(item => ({ value: item.value, label: `${item.label} ${item.multiplier}`, hint: item.title }))}
        value={videoMotionAmplitude}
        onSelect={setVideoMotionAmplitude}
        onClose={() => setVideoMotionOpen(false)}
      />
      <ParamSheet
        open={mode === 'video' && !!videoCapabilities.videoCinemaQuality && !videoFast && videoCinemaQualityOpen}
        title="精修档位"
        options={VIDEO_CINEMA_QUALITIES.map(item => ({ value: item.value, label: item.label, hint: item.title }))}
        value={videoCinemaQuality}
        onSelect={setVideoCinemaQuality}
        onClose={() => setVideoCinemaQualityOpen(false)}
      />
      <ParamSheet
        open={videoResolutionOpen}
        title="视频分辨率"
        options={(getModelCapabilities(modelId).supportedResolutions ?? ['360p', '480p']).map((res) => ({
          value: res,
          label: res,
        }))}
        value={videoResolution}
        onSelect={setVideoResolution}
        onClose={() => setVideoResolutionOpen(false)}
      />
      <ParamSheet
        open={videoDurationOpen}
        title="视频时长"
        options={[
          { value: 3.5 as const, label: '3.5 秒' },
          { value: 5 as const, label: '5 秒' },
          { value: 7 as const, label: '7 秒' },
        ]}
        value={videoDuration}
        onSelect={setVideoDuration}
        onClose={() => setVideoDurationOpen(false)}
      />
      <ParamSheet
        open={ratioOpen}
        title="比例"
        options={ASPECT_RATIOS}
        value={aspectRatio}
        onSelect={setAspectRatio}
        onClose={() => setRatioOpen(false)}
      />
      <ParamSheet
        open={qualityOpen}
        title="画质"
        options={QUALITY_PRESETS}
        value={quality}
        onSelect={setQuality}
        onClose={() => setQualityOpen(false)}
      />
      <ParamSheet
        open={countOpen}
        title="数量"
        options={IMAGE_COUNTS}
        value={count}
        onSelect={setCount}
        onClose={() => setCountOpen(false)}
      />
      <ParamSheet
        open={editModeOpen}
        title="编辑范围"
        options={EDIT_MODE_OPTIONS}
        value={editMode}
        onSelect={chooseEditMode}
        onClose={() => setEditModeOpen(false)}
      />
      <ReferenceSheet
        open={referenceOpen}
        mode={mode}
        onUpload={(file) => void addUploadedAsset(file)}
        onPickFromLibrary={() => setLibraryOpen(true)}
        onClose={() => setReferenceOpen(false)}
      />
      <AssetPicker
        open={libraryOpen}
        kind="image"
        title={mode === 'video' ? '选择首帧图片（I2V）' : '选择参考图片'}
        onSelect={addLibraryAsset}
        onClose={() => setLibraryOpen(false)}
      />

      {maskOpen && source && (
        <div className="mask-overlay" data-testid="mask-overlay">
          <header className="mask-overlay__header">
            <button type="button" className="icon-btn" aria-label="返回创作" onClick={() => setMaskOpen(false)}>
              ‹
            </button>
            <div>
              <strong>局部修改</strong>
              <span>涂抹要修改的区域，完成后返回</span>
            </div>
            <button type="button" className="btn btn--primary btn--small" onClick={() => setMaskOpen(false)}>
              完成
            </button>
          </header>
          <div className="mask-overlay__body">
            <MaskEditor asset={source} onChange={setMask} />
          </div>
        </div>
      )}
    </>
  );
}
