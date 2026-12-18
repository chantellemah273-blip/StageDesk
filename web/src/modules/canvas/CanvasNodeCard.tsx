import { useMediaDoublePreview } from '../../hooks/useMediaDoublePreview';
import { memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import type { ActiveGenerationRun } from '../../hooks/useGenerationStatus';
import { GENERATION_PHASE_LABELS } from '../../hooks/useGenerationStatus';
import { AnchoredPopover } from '../../components/common/AnchoredPopover';
import { ThumbImage } from '../../components/common/ThumbImage';
import { FastModeButton } from '../../components/work/FastModeButton';
import { KreaLoraControls } from '../../components/work/KreaLoraControls';
import type { KreaLoraRegistryEntry, PromptPreset, Asset } from '../../types/domain';
import { active, canvasDirective, canvasLoraSelection, isBatchNode, mediaMode, referenceIds, outputAssetId, creationRoute, routeModels, generationCount, segmentCountForDuration, NODE_WIDTH, PORT_Y, type CanvasNode } from './canvasModel';
import { AUDIO_VIDEO_MODEL_ID, CAMERA_VIDEO_MODEL_ID, CONTROL_VIDEO_MODEL_ID, CREATION_MODELS, DEFAULT_VIDEO_MOTION_AMPLITUDE, getModelCapabilities, modelById, MUX_VIDEO_MODEL_ID, S2V_VIDEO_MODEL_ID, VIDEO_CINEMA_QUALITIES, VIDEO_MOTION_AMPLITUDES } from '../../config/creationModels';
import { canvasInputLocked, CONTROL_VIDEO_REQUIRED, hasImageReferenceLimit, IMAGE_REFERENCE_LIMIT, isCanvasVideoAudio, isCanvasVideoMux, MAX_IMAGE_REFERENCES, readyAudioId, speechInputError, videoModelInputError } from './canvasModel';
import { CanvasPromptInput, type CanvasMentionCandidate } from './CanvasPromptInput';

export interface CanvasModelOption { model_id: string; display_name: string; mode: string; available: boolean; hidden?: boolean; capabilities?: { reference_images?: boolean; speech_driven?: boolean } }
export const mockCanvasModels: CanvasModelOption[] = CREATION_MODELS.filter(m => !m.hidden).map(m => ({ model_id: m.model_id, display_name: m.label, mode: m.mode, available: m.model_id !== S2V_VIDEO_MODEL_ID }));
export const nodeMode = creationRoute;
function ElapsedSeconds({ startedAt }: { startedAt?: string }) {
  const [now, setNow] = useState(Date.now);
  const start = startedAt ? Date.parse(startedAt) : NaN;
  useEffect(() => {
    if (!Number.isFinite(start)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [start]);
  return <span>{Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 1000)) : 0}s</span>;
}

function CanvasImage({ asset, alt, eager, draggable }: {
  asset?: Asset; alt: string; eager: boolean; draggable?: boolean;
}) {
  const original = asset?.url;
  const thumb = asset?.thumb_url;
  const gatewayFile = asset && original?.endsWith('/api/assets/' + encodeURIComponent(asset.asset_id) + '/file');
  const src = thumb && thumb !== original ? thumb
    : gatewayFile && asset?.kind === 'image' && original ? original.slice(0, -4) + 'thumbnail' : original;
  return <ThumbImage loading={eager ? 'eager' : 'lazy'} decoding="async" src={src} fallbackSrc={original} alt={alt} draggable={draggable} />;
}

export const CanvasNodeCard = memo(function CanvasNodeCard({ node, inViewport = false, inheritedLastFrame = false, loras = [], stylePacks = [], catalogError, selected, connectTarget, assets, models, runtime, startedAt, aggregate, submitting, zoom, onPatch: patch, onSelect, onGenerate, onCancel, onCancelBatch, onUpload: upload, onLibrary, onRemove, onPreview: openPreview, onDownload, onBatch, onDerive, onAddUpscale, onAddAudio, onAddMux, onManageDirectives, onRemoveReference, getMentionCandidates, onConnectMention, onHoverReference, onAgentReference, pipelineParents, onResumePipeline, flashing,
  controlBindingId = node.controlVideoAssetId, controlSource, audioBindingId, audioSource, audioLinked = false, muxVideoId }: {
  onAddUpscale?: (nodeId: string) => void;
  onAddAudio?: (nodeId: string) => void;
  onAddMux?: (nodeId: string) => void;
  onManageDirectives?: (tab: 'image' | 'video') => void;
  inViewport?: boolean; inheritedLastFrame?: boolean; loras?: KreaLoraRegistryEntry[]; stylePacks?: PromptPreset[]; catalogError?: string;
  node: CanvasNode; selected: boolean; assets: Record<string, Asset>; models: CanvasModelOption[]; runtime?: ActiveGenerationRun; startedAt?: string; aggregate?: string; submitting: boolean; zoom: number;
  connectTarget?: boolean;
  onAgentReference?: (code: string) => void;
  pipelineParents?: string;
  controlBindingId?: string | null;
  controlSource?: CanvasNode;
  audioBindingId?: string;
  audioSource?: CanvasNode;
  audioLinked?: boolean;
  muxVideoId?: string;
  onResumePipeline?: (nodeId: string) => void;
  onRemoveReference?: (nodeId: string, index: number) => void;
  getMentionCandidates?: (nodeId: string) => CanvasMentionCandidate[];
  onConnectMention?: (nodeId: string, sourceId: string, insert: (index: number) => string) => boolean;
  onHoverReference?: (assetId?: string) => void;
  onPatch: (nodeId: string, patch: Partial<CanvasNode>) => void; onSelect: (nodeId: string) => void; onGenerate: (nodeId: string) => void; onCancel: (nodeId: string) => void; onCancelBatch: (nodeId: string) => void;
  onUpload: (nodeId: string, files: File[]) => void; onLibrary: (nodeId: string) => void; onRemove: (nodeId: string) => void; onPreview: (nodeId: string, asset: Asset) => void; onDownload: (asset: Asset) => void; onBatch: (nodeId: string) => void; onDerive: (nodeId: string) => void; flashing: boolean;
}) {
  const onPatch = (value: Partial<CanvasNode>) => patch(node.id, value);
  const onUpload = (files: File[]) => upload(node.id, files);
  const onPreview = (asset: Asset) => openPreview(node.id, asset);
  const [directiveOpen, setDirectiveOpen] = useState(false);
  const directiveButton = useRef<HTMLButtonElement>(null);
  const [parameters, setParameters] = useState(false);
  const [modelFolderOpen, setModelFolderOpen] = useState(false);
  const toggleParameters = (open: boolean) => {
    setParameters(open);
    if (!open) setModelFolderOpen(false);
  };
  const parameterButton = useRef<HTMLButtonElement>(null);
  const previousStatus = useRef(node.status);
  const [completionFlash, setCompletionFlash] = useState(false);
  useEffect(() => {
    if (previousStatus.current === 'running' && node.status === 'completed') setCompletionFlash(true);
    previousStatus.current = node.status;
    if (node.status === 'completed') { const timer = setTimeout(() => setCompletionFlash(false), 800); return () => clearTimeout(timer); }
  }, [node.status]);
  const count = generationCount(node.count);
  const pipelinePending = node.status === 'waiting_upstream' || node.pipelineState === 'waiting_upstream';
  const qcChecking = node.pipelineState === 'qc_pending' || node.qcState === 'checking';
  const upscaleCard = node.pipelineKind === 'video_upscale';
  const mergeCard = node.pipelineKind === 'video_merge';
  const audioCard = isCanvasVideoAudio(node);
  const muxCard = isCanvasVideoMux(node);
  const speechCard = node.type === 'audio';
  const speechVideo = node.modelId === S2V_VIDEO_MODEL_ID;
  const audibleVideo = audioCard || speechVideo || upscaleCard || mergeCard;
  const videoUpscaling = node.pipelineState === 'upscaling' || node.upscaleState === 'running';
  const qcRetrying = node.qcState === 'retrying';
  const paused = node.pipelineState === 'paused';
  const waiting = node.status === 'waiting_prev' || pipelinePending;
  const batch = isBatchNode(node), busy = active(node.status), mode = nodeMode(node);
  const refs = referenceIds(node);
  const countInParameters = batch && (refs.length >= 5 || Boolean(node.summaryOfBatchId));
  const total = refs.length * count;
  const batchLabel = `批量生成 (${refs.length}${count > 1 ? `×${count}${total >= 10 ? `=${total}` : ''}` : ''})`;
  const locked = submitting || canvasInputLocked(node);
  const overReferenceLimit = hasImageReferenceLimit(node) && refs.length > MAX_IMAGE_REFERENCES;
  const removeReference = (index: number) => {
    if (onRemoveReference) onRemoveReference(node.id, index);
    else onPatch({ batchAssetIds: refs.filter((_, i) => i !== index) });
  };
  const longVideo = mode === 'video' && !audibleVideo && node.duration > 7 && !node.chainId && !batch;
  const displayedId = outputAssetId(node);
  const asset = displayedId ? assets[displayedId] : undefined;
  const completedVideoCard = mode === 'video' && node.status === 'completed';
  const canDerive = asset && !asset.missing && (asset.kind === 'image' || (asset.kind === 'video' && node.type === 'video' && node.status === 'completed'));
  const preview = useMediaDoublePreview(() => { if (asset && !asset.missing) onPreview(asset); });
  const relayRunning = !!node.chainId && node.chainState === 'running';
  const sourceId = node.sourceAssetId || (audioCard ? refs[0] : undefined);
  const source = sourceId ? assets[sourceId] : undefined;
  const audioId = readyAudioId(audioBindingId, assets);
  const muxVideo = assets[muxVideoId ?? ''];
  const speechError = speechInputError(node, audioLinked, audioId)
    || (!models.some(m => m.model_id === node.modelId && m.available) ? 'Qwen3-TTS 模型未就绪' : '');
  const muxError = muxVideo?.kind !== 'video' || muxVideo.missing ? '音画合流需要已就绪的源视频'
    : !audioId ? '需连接已就绪的台词节点'
    : !models.some(m => m.model_id === MUX_VIDEO_MODEL_ID && m.available) ? '音画合流工具未就绪' : '';
  const audioInputError = muxCard ? muxError : !sourceId || source?.missing || (source && source.kind !== 'video')
    ? '请先选择一段源视频再配音'
    : models.some(m => m.model_id === AUDIO_VIDEO_MODEL_ID && !m.available) ? 'MMAudio 模型未就绪' : '';
  const downstreamSegment = node.chainRole === 'segment' && (node.chainIndex ?? 0) > 1;
  const capabilities = getModelCapabilities(node.modelId);
  const videoSlotLabels = mode === 'video' && !batch && capabilities.endFrame
    ? ['首帧', '尾帧', ...(capabilities.referenceImage ? ['角色参考'] : [])]
    : undefined;
  const sourceLabel = videoSlotLabels?.[0] ?? (inheritedLastFrame || downstreamSegment ? '尾帧' : '参考图');
  const options = routeModels(node, models);
  const model = options.find(m => m.model_id === node.modelId);
  const controlAsset = assets[controlBindingId ?? ''];
  const controlId = controlAsset?.missing ? undefined : controlBindingId ?? undefined;
  const controlRequired = controlSource ? '等待上游骨骼控制素材' : CONTROL_VIDEO_REQUIRED;
  const firstFrame = assets[refs[0]];
  const modelInputError = mode === 'video' ? videoModelInputError(node, controlId, controlSource, audioId)
    || (speechVideo && (firstFrame?.kind !== 'image' || firstFrame.missing) ? '对口型需要一张可用的首帧图片' : '') : '';
  const inputError = modelInputError === CONTROL_VIDEO_REQUIRED ? controlRequired : modelInputError;
  const motionAmplitude = node.motionAmplitude ?? DEFAULT_VIDEO_MOTION_AMPLITUDE;
  const motionLabel = VIDEO_MOTION_AMPLITUDES.find(item => item.value === motionAmplitude)?.label ?? `${motionAmplitude}×`;
  const videoSummary = [node.aspectRatio, node.resolution.toUpperCase(), speechVideo ? '随台词时长' : node.duration + 's',
    capabilities.videoMotionAmplitude && motionAmplitude !== DEFAULT_VIDEO_MOTION_AMPLITUDE && motionLabel,
    capabilities.videoCinemaQuality && !node.fast && node.quality === 'hd' && '高精'].filter(Boolean).join(' · ');
  const modelInfo = modelById(node.modelId);
  const imageSubtitle = modelInfo.model_id === node.modelId ? modelInfo.shortLabel : model?.display_name ?? node.modelId;
  const loraSelection = canvasLoraSelection(node, loras);
  const parameterSummary = mode === 'video' ? videoSummary
    : node.aspectRatio + (loraSelection ? ' · LoRA' : '');
  const nodePacks = stylePacks.filter(p => (p.scope === 'video') === (mode === 'video'));
  const directive = canvasDirective(node, stylePacks);
  const chainLabel = node.chainRole === 'merged' ? `完整成片 (${node.chainDuration ?? node.duration}s)` : node.chainRole === 'segment' ? `段 ${node.chainIndex}/${node.chainTotal}` : undefined;
  const label = node.agentRole === 'rejected' ? '废片' : speechCard ? '台词' : muxCard ? '音画合流' : audioCard ? '视频配音' : upscaleCard ? '视频超分' : mergeCard ? '整片拼接' : node.summaryOfBatchId ? '批量汇总' : chainLabel || (batch ? '批量' : mode === 'edit' ? '改图' : mode === 'video' ? '视频' : '图片');
  const subtitle = speechCard ? imageSubtitle : muxCard ? undefined : audioCard ? node.agentNote || 'MMAudio 44kHz'
    : (upscaleCard || mergeCard) ? node.agentNote || videoSummary : mode === 'video' ? (speechVideo ? imageSubtitle : videoSummary) : imageSubtitle;
  const audioProgress = muxCard ? (pipelinePending ? '等待上游' : node.status === 'queued' ? '合流排队中' : '音画合流中')
    : pipelinePending ? '等待上游' : node.status === 'queued' ? '配音排队中'
    : node.status === 'submitting' ? '正在提交配音…' : '配音合成中';
  const qcRetryLabel = node.qcDirectorIntervened ? '导演调优重抽' : '质检重抽';
  const qcRetryCount = `(${node.qcRetries ?? (node.qcDirectorIntervened ? 2 : 1)}/3)`;
  const progress = audioCard ? audioProgress : qcChecking ? '视觉质检中'
    : pipelinePending ? (paused ? '已暂停' : qcRetrying ? `${qcRetryLabel} ${qcRetryCount}` : '等待上游' + (pipelineParents ? ' ' + pipelineParents : ''))
    : waiting ? (node.chainState === 'paused' ? '接力已暂停' : '等待上一段')
    : runtime ? `${runtime.phase === 'sampling' ? '采样' : runtime.phase === 'decoding' ? '解码分块' : GENERATION_PHASE_LABELS[runtime.phase] ?? runtime.phase}${runtime.total ? ` ${runtime.step}/${runtime.total}` : ''}`
    : node.status === 'queued' ? (qcRetrying ? `${qcRetryLabel}排队 ${qcRetryCount}` : 'GPU 排队中')
    : node.status === 'submitting' ? '正在提交…' : '正在生成';
  useEffect(() => { setDirectiveOpen(false); if (!selected) toggleParameters(false); else setModelFolderOpen(false); }, [selected, mode]);
  const invalid = (!node.prompt.trim() && !directive?.prompt.trim()) || !model?.available || (batch && !refs.length) || overReferenceLimit || !!modelInputError;
  return <article data-node-id={node.id} data-testid={`canvas-node-${node.type}`} className={`canvas-node ${speechCard ? 'canvas-speech-node' : ''} ${selected ? 'is-selected' : ''} ${connectTarget ? 'is-connect-target' : ''} ${busy ? 'is-busy' : ''} ${flashing || completionFlash ? 'card-completed-flash' : ''}`} style={{ left: node.x, top: node.y, width: NODE_WIDTH, '--pop-delay': `${node.delay ?? 0}ms` } as CSSProperties} onClick={() => { if (!selected) onSelect(node.id); }} onPointerDown={e => { if ((e.target as HTMLElement).closest('.canvas-parameters')) e.stopPropagation(); }}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
      event.preventDefault(); event.stopPropagation();
      const images = Array.from(event.dataTransfer.files).filter(file => file.type.startsWith('image/'));
      if (!audioCard && !speechCard && images.length) onUpload(images);
    }}>
    <header className="canvas-node-header"><span className="canvas-node-mark">{speechCard ? '♪' : batch ? '▦' : node.type === 'video' ? '▷' : '▧'}</span>{node.refCode && (onAgentReference
      ? <button type="button" className="canvas-ref-code" data-prefix={node.refCode[0]} title={'引用 ' + node.refCode}
          onPointerDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); onAgentReference(node.refCode!); }}>{node.refCode}</button>
      : <span className="canvas-ref-code" data-prefix={node.refCode[0]}>{node.refCode}</span>)}<strong>{label}</strong>
      {node.type === 'video' && audioLinked && <span className="canvas-audio-badge">{speechVideo ? '对口型' : '配台词'}{audioSource?.refCode && ' · ' + audioSource.refCode}</span>}
      {node.promptPlanMode && <span className="canvas-plan-badge">{node.promptPlanMode === 'llm' ? '智能拆镜' : '分段承接'}</span>}{batch ? <span className="canvas-batch-status" role="status" title={aggregate} aria-label="批量状态">{aggregate || '尚未开始'}</span> : <span className="canvas-node-subtitle" title={upscaleCard || audioCard ? subtitle : undefined}>{subtitle}</span>}<button aria-label="移除节点" title={busy ? '请先取消任务' : node.summaryOfBatchId ? '移除汇总节点' : '删除节点及其专属生成作品'} disabled={busy || submitting || relayRunning} onClick={e => { e.stopPropagation(); onRemove(node.id); }}>×</button></header>
    {selected && <nav className="canvas-node-action-strip canvas-glass" aria-label="节点操作" style={{ bottom: `calc(100% + ${12 / zoom}px)`, transform: `translateX(-50%) scale(${1 / zoom})`, transformOrigin: 'bottom center' }} onPointerDown={e => { if (!(e.target as HTMLElement).closest('[data-derive-source]')) e.stopPropagation(); }} onClick={e => e.stopPropagation()}>
      {node.refCode && onAgentReference && <button className="canvas-director-reference" onClick={() => onAgentReference(node.refCode!)}>✦ 引用</button>}
      {asset && !asset.missing && <button onClick={() => onDownload(asset)}>保存</button>}
      {canDerive &&
        <button type="button" data-derive-source={node.id} style={{ touchAction: 'none' }}
          onClick={event => { if (event.detail === 0) onDerive(node.id); }}>派生</button>}
      {onAddUpscale && node.type === 'video' && node.status === 'completed' && asset?.kind === 'video' && !asset.missing
        && !upscaleCard && !busy && !submitting && <button type="button" onClick={() => onAddUpscale(node.id)}>2× 超分</button>}
      {onAddAudio && node.type === 'video' && node.status === 'completed' && asset?.kind === 'video' && !asset.missing
        && !audioCard && !busy && !submitting && <button type="button" onClick={() => onAddAudio(node.id)}>♪ 配音效</button>}
      {onAddMux && node.type === 'video' && !muxCard && node.status === 'completed' && asset?.kind === 'video' && !asset.missing
        && !submitting && <button type="button" onClick={() => onAddMux(node.id)}>配台词</button>}
      {!audioCard && !speechCard && !batch && (node.jobId || node.status === 'failed' || node.status === 'cancelled') && (!upscaleCard || node.status === 'failed' || node.status === 'cancelled') && !busy && !waiting && <button disabled={(!upscaleCard && invalid) || submitting || relayRunning} onClick={() => onGenerate(node.id)}>{upscaleCard ? '重试超分' : '重试'}</button>}
      {!batch && (busy || waiting) && <button disabled={!node.chainId && !node.jobId && !node.pipelineId} onClick={() => onCancel(node.id)}>取消</button>}
      {batch && <button disabled={!aggregate?.includes('运行中') && !aggregate?.includes('排队中') && !submitting} onClick={() => onCancelBatch(node.id)}>取消剩余排队</button>}
      <button aria-label="删除节点" disabled={busy || submitting || relayRunning} onClick={() => onRemove(node.id)}>×</button>
    </nav>}
    <span className="canvas-input-port" data-input-port={node.id} style={{ top: PORT_Y - 6 }} />
    {selected && (canDerive || speechCard) && <button type="button" className="canvas-output-port" data-port={node.id} data-derive-source={node.id}
      aria-label={speechCard ? '连接台词' : '派生下游节点'} title={speechCard ? '拖动连线或选择目标' : '拖动连线或点击派生'} style={{ top: PORT_Y - 20 }}
      onClick={event => { event.stopPropagation(); if (event.detail === 0) onDerive(node.id); }}>＋</button>}
    <div className={`canvas-media ${busy ? 'is-loading' : ''}`} {...preview} onClick={e => { e.stopPropagation(); onSelect(node.id); }} style={{ touchAction: 'manipulation' }}>
      {speechCard ? <div className="canvas-speech-content">
        {(node.speakerName || audioSource?.refCode) && <div className="canvas-speech-meta">
          {node.speakerName && <span className="canvas-audio-badge" title={node.speakerName}>{node.speakerName}</span>}
          {audioSource?.refCode && <span className="canvas-audio-badge">音色克隆 · {audioSource.refCode}</span>}
        </div>}
        {node.voiceInstruct && <p className="canvas-voice-summary" title={node.voiceInstruct}>{node.voiceInstruct}</p>}
        <p className="canvas-speech-line" title={node.prompt || undefined}>{node.prompt || '尚未填写台词'}</p>
        {!selected && node.error && <p className="canvas-node-error" role="alert">{node.error}</p>}
        {asset?.kind === 'audio' && !asset.missing && <audio controls preload="metadata" src={asset.url}
          aria-label={node.refCode ? node.refCode + ' 台词试听' : '台词试听'}
          onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()} />}
      </div> : !audioCard && (batch || refs.length >= 2) && refs.length > 0 && !node.assetId ? <div className="canvas-thumbnail-grid">{refs.map((id, i) => <div key={`${id}-${i}`}><CanvasImage eager={inViewport} asset={assets[id]} alt={`输入 #${i + 1}`} /><span>{videoSlotLabels?.[i] ?? '#' + (i + 1)}</span>{selected && <button aria-label={`移除输入 ${i + 1}`} disabled={locked} onClick={e => { e.stopPropagation(); removeReference(i); }}>×</button>}</div>)}</div>
        : asset ? <>{asset.kind === 'video' ? <video preload="none" src={asset.url} poster={asset.poster_url ?? (asset.thumb_url !== asset.url ? asset.thumb_url : undefined)} muted={!audibleVideo} loop playsInline controls controlsList="nofullscreen" />
          : asset.kind === 'image' && <button className="canvas-media-preview" aria-label="预览图片" onClick={e => { if (e.detail === 0) onPreview(asset); }}><CanvasImage eager={inViewport} asset={asset} alt={asset.title} draggable={false} /></button>}</>
        : <div className="canvas-media-empty">{audioCard ? null : upscaleCard ? (node.error && <p role="alert">{node.error}</p>) : pipelinePending || paused || videoUpscaling ? null : busy || waiting ? <p>{progress}</p> : !selected && <div className="canvas-import canvas-initial-upload"><label className="canvas-file-button" onClick={e => e.stopPropagation()}>+ 上传<input aria-label="上传图片" type="file" multiple accept="image/*" disabled={locked} onChange={e => { onSelect(node.id); onUpload(Array.from(e.target.files ?? [])); e.target.value = ''; }} /></label><button className="canvas-library-link" disabled={locked} onClick={() => onLibrary(node.id)}>从资产库选</button></div>}</div>}
      {!speechCard && !audioCard && !upscaleCard && source?.kind === 'image' && (node.assetId || (videoSlotLabels ? refs.length === 1 : !node.smart)) && <div className="canvas-source-badge"><CanvasImage eager={inViewport} asset={source} alt="来源图片" /><span>{videoSlotLabels?.[0] ?? '参考图'}</span></div>}
      {audioCard && !muxCard && node.status === 'completed' && asset?.kind === 'video' && !asset.missing &&
        <span className="canvas-source-badge" style={{ left: 'auto', right: 10, padding: '4px 8px', pointerEvents: 'none' }}>♪ 44kHz 有声</span>}
      {!audioCard && mode === 'video' && (controlId || controlSource || (capabilities.cameraControl && (node.cameraSpec || node.cameraPreset))) &&
        <span className="canvas-source-badge" style={{ left: 'auto', right: 10, padding: '4px 8px', color: '#bdd7ef' }}>
          {node.modelId === CAMERA_VIDEO_MODEL_ID ? '3D 运镜' : node.modelId === CONTROL_VIDEO_MODEL_ID ? '骨骼控制' : '运镜锁定'}
          {controlSource?.refCode ? ' · ' + controlSource.refCode : ''}
        </span>}
      {(pipelinePending || paused || qcChecking || videoUpscaling) && <div className="canvas-pipeline-status" data-waiting={(pipelinePending || qcChecking || videoUpscaling) && !paused}
        style={videoUpscaling && !upscaleCard ? { inset: '10px 10px auto auto', pointerEvents: 'none' } : undefined}>
        <span role="status">{videoUpscaling ? (upscaleCard && runtime ? `2× 超分中 · ${progress}` : '2× 超分中') : paused ? '已暂停' : progress}</span>
        {paused && onResumePipeline && <button type="button" onPointerDown={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); onResumePipeline(node.id); }}>继续下游</button>}
      </div>}
      {!videoUpscaling && (busy || node.status === 'waiting_prev') && <div className="canvas-progress" role={speechCard ? 'status' : undefined}><span>{progress}</span><ElapsedSeconds startedAt={startedAt} /></div>}
    </div>
    {selected && !upscaleCard && (node.chainRole !== 'merged' || node.status === 'failed' || node.status === 'cancelled') && <div className="canvas-node-controls is-open canvas-glass" aria-label="节点创作控制" style={{ top: `calc(100% + ${14 / zoom}px)`, left: '50%', transform: `translateX(-50%) scale(${1 / zoom})`, transformOrigin: 'top center' }} onPointerDown={e => e.stopPropagation()}>
      {speechCard ? <>
        <div className="canvas-speech-editor">
          <label>说话人<input maxLength={120} value={node.speakerName ?? ''} disabled={locked} onChange={e => onPatch({ speakerName: e.target.value })} /></label>
          <label>台词正文<textarea maxLength={1000} value={node.prompt} disabled={locked} onChange={e => onPatch({ prompt: e.target.value })} /></label>
          <label>音色设定<textarea maxLength={400} value={node.voiceInstruct ?? ''} disabled={locked} onChange={e => onPatch({ voiceInstruct: e.target.value })} /></label>
        </div>
        <div className="canvas-dock-footer"><button type="button" className="canvas-primary" disabled={locked || !!speechError} onClick={() => onGenerate(node.id)}>
          {node.status === 'failed' || node.status === 'cancelled' ? '重试台词' : node.assetId ? '重新生成台词' : '生成台词'}
        </button></div>
        {(node.error || (!waiting && speechError && !!node.prompt.trim())) && <p className="canvas-node-error" role="alert">{node.error || speechError}</p>}
      </> : audioCard ? <>
        {!muxCard && <div className="canvas-prompt-row">
          <textarea aria-label="配音提示词" placeholder="英文拟音与氛围词，如 soft footsteps on wet stone, gentle wind rustling silk robes"
            value={node.prompt} disabled={locked} onChange={event => onPatch({ prompt: event.target.value })} />
        </div>}
        <div className="canvas-dock-footer">
          <button type="button" className="canvas-primary" disabled={locked || !!audioInputError} onClick={() => onGenerate(node.id)}>
            {muxCard ? (node.assetId || node.status === 'failed' ? '重新合流' : '合流台词') : node.assetId ? '重配音效' : '生成配音'}
          </button>
        </div>
        {(node.error || (!waiting && audioInputError)) && <p className="canvas-node-error" role="alert">{node.error || audioInputError}</p>}
      </> : <>
      <div className="canvas-dock-top">
        {!completedVideoCard && <div className="canvas-segment" role="group" aria-label="创作模式">{(['video', 'image'] as const).map(value => (
          <button key={value} disabled={locked} aria-pressed={mediaMode(node) === value} onClick={() => onPatch({ smart: true, creationMode: value })}>{value === 'video' ? '视频' : '图片'}</button>
        ))}</div>}
        {!completedVideoCard && <button className="canvas-batch-pill" aria-pressed={batch} disabled={locked || speechVideo || (!refs.length && !batch)}
          title={!refs.length && !batch ? '请先添加图片以启用批量' : '每张图片分别生成'} onClick={() => onBatch(node.id)}>批量</button>}
        <div className="canvas-dock-materials">
          <label className="canvas-file-button" title="上传图片" data-disabled={locked || undefined}>
            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4M12 15V4m-4 4 4-4 4 4" />
            </svg>
            <input aria-label="上传图片" type="file" multiple accept="image/*" disabled={locked} onChange={e => { onUpload(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
          </label>
          <button type="button" className="canvas-dock-library" aria-label="从资产库选" title="从资产库选" disabled={locked} onClick={() => onLibrary(node.id)}>
            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="5" width="18" height="14" rx="2.5" /><circle cx="8.5" cy="9.5" r="1.3" /><path d="m4 16 4-3 3 2 4-4 5 5" />
            </svg>
          </button>
        </div>
      </div>
      <CanvasPromptInput prompt={node.prompt} refs={refs} assets={assets} batch={batch} video={mode === 'video'} videoSlotLabels={videoSlotLabels}
        locked={locked} disabled={busy || submitting || pipelinePending} onChange={value => onPatch({ prompt: value })}
        onRemove={removeReference} onHover={onHoverReference}
        previewSource={source && !source.missing ? { asset: source, label: sourceLabel, onPreview } : undefined}
        waitingForSource={downstreamSegment && !node.sourceAssetId}
        getCandidates={getMentionCandidates && (() => getMentionCandidates(node.id))}
        onConnect={onConnectMention && ((sourceId, insert) => onConnectMention(node.id, sourceId, insert))} />
      <div className="canvas-dock-bar">
        <button ref={directiveButton} data-testid="canvas-directive-btn" title={directive ? `指令 · ${directive.name}` : '指令'} aria-pressed={Boolean(directive)} aria-expanded={directiveOpen} disabled={busy || submitting} onClick={() => { toggleParameters(false); setDirectiveOpen(!directiveOpen); }}>{directive?.name ?? '指令'}</button>
        <AnchoredPopover open={directiveOpen} anchorRef={directiveButton} onClose={() => setDirectiveOpen(false)} ariaLabel="指令" panelClassName="canvas-directive-menu" testId="canvas-directive-menu">
          <button onClick={() => { onPatch({ stylePack: null }); setDirectiveOpen(false); }}>未启用</button>
          {nodePacks.map(p => <button key={p.id} aria-pressed={directive?.id === p.id} onClick={() => { onPatch({ stylePack: p }); setDirectiveOpen(false); }}>{p.name}</button>)}
          <button disabled={!onManageDirectives} onClick={() => { setDirectiveOpen(false); onManageDirectives?.(mode === 'video' ? 'video' : 'image'); }}>管理指令</button>
        </AnchoredPopover>
        {mode === 'video' && <FastModeButton pressed={node.fast} disabled={busy || submitting} onClick={() => onPatch({ fast: !node.fast })} />}
        <button ref={parameterButton} className="canvas-parameter-button" aria-expanded={parameters} aria-label="参数" title="参数" onClick={() => { setDirectiveOpen(false); toggleParameters(!parameters); }}>{parameterSummary}</button>
      </div>
      <AnchoredPopover open={parameters} anchorRef={parameterButton} onClose={() => toggleParameters(false)} ariaLabel="节点参数" panelClassName="canvas-parameters" testId="canvas-parameters">
      {countInParameters && <label className="canvas-control-row canvas-per-image-count">每图张数<select aria-label="每图张数" value={count} disabled={busy || submitting} onChange={e => onPatch({ count: Number(e.target.value) })}>{[1, 2, 3, 4].map(value => <option key={value}>{value}</option>)}</select></label>}
      <div className="canvas-control-row"><select aria-label="画幅比例" value={node.aspectRatio} disabled={busy || submitting} onChange={e => onPatch({ aspectRatio: e.target.value as CanvasNode['aspectRatio'] })}>{(capabilities.supportedAspectRatios ?? ['16:9', '9:16', '1:1', '3:4']).map(r => <option key={r}>{r}</option>)}</select>
        {mode === 'image' && capabilities.quality && <select aria-label="画质" value={node.quality ?? (node.fast ? 'fast' : 'standard')} disabled={busy || submitting} onChange={e => onPatch({ quality: e.target.value as CanvasNode['quality'] })}><option value="fast">快速</option><option value="standard">标准</option><option value="hd">高清</option></select>}
        {mode === 'video' && <><select aria-label="分辨率" value={node.resolution} disabled={busy || submitting} onChange={e => onPatch({ resolution: e.target.value as CanvasNode['resolution'] })}>{(capabilities.supportedResolutions ?? ['360p', '480p', '720p']).map(r => <option key={r}>{r}</option>)}</select>
          {!speechVideo && <select aria-label="时长" value={node.duration} disabled={busy || submitting} onChange={e => onPatch({ duration: Number(e.target.value) })}>{(node.chainId ? [5] : [...new Set([...(capabilities.supportedDurations ?? [3.5, 5, 7]), ...(!batch && !capabilities.controlVideo ? [15, 20, 30] : [])])]).map(d => <option key={d} value={d}>{d}s</option>)}</select>}</>}
      </div>
      {mode === 'video' && capabilities.videoMotionAmplitude && (
        <label className="canvas-control-row">
          动态幅度
          <select aria-label="动态幅度" data-testid="canvas-video-motion-select" value={motionAmplitude} disabled={busy || submitting}
            onChange={event => onPatch({ motionAmplitude: Number(event.target.value) })}>
            {VIDEO_MOTION_AMPLITUDES.map(item => <option key={item.value} value={item.value} title={item.title}>{item.label} ({item.multiplier})</option>)}
            {!VIDEO_MOTION_AMPLITUDES.some(item => item.value === motionAmplitude) && <option value={motionAmplitude}>{motionLabel}</option>}
          </select>
        </label>
      )}
      {mode === 'video' && capabilities.videoCinemaQuality && !node.fast && (
        <label className="canvas-control-row">
          精修档位
          <select aria-label="精修档位" data-testid="canvas-video-quality-select" value={node.quality === 'hd' ? 'hd' : 'standard'} disabled={busy || submitting}
            onChange={event => onPatch({ quality: event.target.value as CanvasNode['quality'] })}>
            {VIDEO_CINEMA_QUALITIES.map(item => <option key={item.value} value={item.value} title={item.title}>{item.label}</option>)}
          </select>
        </label>
      )}
      {mode === 'video' && <label className="canvas-control-row canvas-video-model">
        视频模型
        <select aria-label="视频模型" value={node.modelId} disabled={locked} onChange={event => onPatch({ modelId: event.target.value, videoModelExplicit: true })}>
          {!model && <option value={node.modelId} disabled>{imageSubtitle} · 未就绪</option>}
          {options.map(m => {
            const known = modelById(m.model_id);
            const error = m.model_id === CAMERA_VIDEO_MODEL_ID || m.model_id === CONTROL_VIDEO_MODEL_ID
              ? videoModelInputError({ ...node, modelId: m.model_id }, controlId, controlSource) : '';
            const reason = !m.available ? '未就绪' : error === CONTROL_VIDEO_REQUIRED ? controlRequired : error;
            return <option key={m.model_id} value={m.model_id} disabled={!!reason}>
              {known.model_id === m.model_id ? known.shortLabel : m.display_name}{reason ? ` · ${reason}` : ''}
            </option>;
          })}
        </select>
      </label>}
      {mode !== 'video' && <div className="canvas-model-folder">
        <button type="button" className="canvas-model-folder-toggle" aria-expanded={modelFolderOpen}
          data-testid="canvas-model-folder-toggle" onClick={() => setModelFolderOpen(!modelFolderOpen)}>
          <span>模型 · {imageSubtitle}</span><span aria-hidden="true">{modelFolderOpen ? '▴' : '▾'}</span>
        </button>
        {modelFolderOpen && <div className="canvas-model-folder-list" data-testid="canvas-model-folder-list">
          {options.map(m => <button type="button" key={m.model_id} aria-pressed={m.model_id === node.modelId}
            disabled={!m.available || busy || submitting} onClick={() => {
              onPatch({ modelId: m.model_id });
              setModelFolderOpen(false);
            }}>{m.display_name}{m.available ? '' : ' · 未就绪'}</button>)}
        </div>}
      </div>}
      {mode !== 'video' && <fieldset className="canvas-enhancements" disabled={busy || submitting}>
        {capabilities.lora && <KreaLoraControls modelId={node.modelId} registry={loras} selection={loraSelection} rememberedSelection={node.rememberedLora} onChange={l => onPatch({ loras: l ? [l] : [], loraDisabled: !l })} />}
        {catalogError && <small role="status">{catalogError}</small>}
      </fieldset>}
      </AnchoredPopover>
      <div className="canvas-dock-footer">
        {!longVideo && !countInParameters && !capabilities.cameraControl && !speechVideo && <label className="canvas-count-slider">
          <input type="range" min={1} max={4} step={1} value={count} aria-label={batch ? '每图生成数量' : '生成数量'}
            disabled={busy || submitting} style={{ '--canvas-count-progress': (count - 1) / 3 * 100 + '%' } as CSSProperties}
            onPointerDown={e => e.stopPropagation()} onChange={e => onPatch({ count: e.currentTarget.valueAsNumber })} />
          <span aria-hidden="true">{batch && '每图 '}×{count}</span>
        </label>}
        <button className="canvas-primary" disabled={invalid || submitting || busy || waiting || relayRunning} onClick={() => onGenerate(node.id)}>
          {longVideo && node.chainRole !== 'merged' ? `生成 ${node.duration}s (${segmentCountForDuration(node.duration)}段)` : batch ? batchLabel : count > 1 && !capabilities.cameraControl && !speechVideo ? `生成 (${count})` : '生成'}
        </button>
      </div>
      {(node.error || overReferenceLimit || inputError || !model?.available) && <p role="alert" className="canvas-node-error"
        title={node.error || inputError || (overReferenceLimit ? IMAGE_REFERENCE_LIMIT : '模型未就绪，请选择可用模型')}>
        {node.error || inputError || (overReferenceLimit ? IMAGE_REFERENCE_LIMIT : '模型未就绪，请选择可用模型')}
      </p>}
      </>}
    </div>}
  </article>;
});
