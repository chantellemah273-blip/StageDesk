import { useMediaDoublePreview } from '../../hooks/useMediaDoublePreview';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { jobOutputKind, type Asset, type Job } from '../../types/domain';
import { useBackend } from '../../context/BackendContext';
import { useCreationSession } from '../../context/CreationSessionContext';
import { useJobs } from '../../hooks/useJobs';
import { GENERATION_PHASE_LABELS, useGenerationStatus } from '../../hooks/useGenerationStatus';
import { generationError } from '../../utils/generationError';
import { useAsset } from '../../hooks/useAsset';
import { JOB_TYPE_LABELS } from '../../config/presets';
import { AssetThumb } from '../common/AssetThumb';
import { StatusBadge } from '../common/StatusBadge';
import { BottomSheet } from '../common/BottomSheet';
import { Lightbox } from '../common/Lightbox';
import { formatTime } from '../../utils/format';
import { downloadAsset, prefetchOriginal, saveImage } from '../../utils/download';
import { useDeletedAssetIds } from '../../utils/assetChanges';
import type { SaveOutcome } from '../../utils/download';
import { isWeChat, resolveSavePlatform } from '../../utils/platform';

/**
 * iOS cannot be told to write into 相册 from a web page, so when the share sheet
 * is not the answer the user has to go through the long-press menu — say so
 * plainly instead of leaving them with a button that quietly downloads.
 */
function longPressHint(asset: Asset): string {
  return asset.kind === 'video' ? '长按视频 → 存储视频' : '长按图片 → 保存图片';
}

function promptOf(job: Job): string {
  if ('prompt' in job.input) return job.input.prompt;
  if ('scale' in job.input) return `放大 ${job.input.scale}×`;
  return '';
}

/**
 * Which real assets each completed job produced.
 *
 * Primary source is `job.output_asset_ids`, which the gateway owns and now
 * returns as a real array of `asset_id` strings.
 *
 * Jobs indexed before that fix can carry an empty array (the gateway had
 * persisted raw ComfyUI history instead of asset ids), which is why a completed
 * card used to render nothing but a status line. For those we recover the real
 * output from the model's own asset list using only signals `Asset` actually
 * carries:
 *
 *   - the asset was created at or after the job was submitted
 *   - its kind matches the job's type
 *   - it has not already been claimed by an earlier job
 *
 * Only an unambiguous pairing is reported. If a job has no candidate, or two
 * jobs compete for the same candidate, we emit nothing and the card says so.
 * We never draw media that does not exist.
 */
function planJobOutputs(jobs: Job[], recentAssets: Asset[]): Map<string, string[]> {
  const plan = new Map<string, string[]>();
  const claimed = new Set<string>();
  // Oldest first, so an earlier job has first claim on the older asset.
  const ordered = [...jobs].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

  for (const job of ordered) {
    if (job.output_asset_ids.length > 0) {
      plan.set(job.job_id, job.output_asset_ids.filter(id => !job.retired_output_asset_ids?.includes(id)));
      for (const id of job.output_asset_ids) claimed.add(id);
      continue;
    }
    plan.set(job.job_id, []);
    if (job.status !== 'completed') continue;
    const wantedKind = jobOutputKind(job);
    const submittedAt = Date.parse(job.created_at);
    const candidates = recentAssets.filter((asset) => {
      if (claimed.has(asset.asset_id)) return false;
      if (asset.kind !== wantedKind) return false;
      const createdAt = Date.parse(asset.created_at);
      if (!Number.isFinite(submittedAt) || !Number.isFinite(createdAt)) return false;
      return createdAt >= submittedAt;
    });
    if (candidates.length !== 1) continue; // ambiguous or absent: say nothing
    const chosen = candidates[0]!.asset_id;
    claimed.add(chosen);
    plan.set(job.job_id, [chosen]);
  }
  return plan;
}

/** Real media for one resolved asset id, with enlarge-on-click. */
function FeedMedia({
  assetId,
  seed,
  multi,
  onExpand,
}: {
  assetId: string;
  seed?: Asset | null;
  multi: boolean;
  onExpand: (asset: Asset) => void;
}) {
  const resolved = useAsset(seed ? undefined : assetId);
  const asset = seed ?? resolved;
  const preview = useMediaDoublePreview(() => { if (asset) onExpand(asset); });
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [assetId]);

  if (!asset) {
    return (
      <div className={`feed-media feed-media--empty${multi ? ' feed-media--grid' : ''}`} data-testid="feed-media-loading">
        加载中…
      </div>
    );
  }

  if (asset.missing) {
    return (
      <div className={`feed-media feed-media--empty${multi ? ' feed-media--grid' : ''}`} data-testid="feed-media-deleted">
        图片已删除
      </div>
    );
  }

  if (failed) {
    return (
      <div className={`feed-media feed-media--empty${multi ? ' feed-media--grid' : ''}`} data-testid="feed-media-unavailable">
        素材暂不可用 · {asset.asset_id.slice(0, 8)}
      </div>
    );
  }

  const isVideo = asset.kind === 'video';
  return (
    <button
      type="button"
      className="feed-media__button"
      {...preview}
      style={{ touchAction: 'manipulation' }}
      onClick={event => { if (!(event.target instanceof HTMLVideoElement)) onExpand(asset); }}
      aria-label={isVideo ? `查看视频 ${asset.title}` : `查看图片 ${asset.title}`}
      data-testid="feed-media-open"
    >
      {isVideo ? (
        <video
          className="feed-media"
          src={asset.url}
          poster={asset.poster_url ?? (asset.thumb_url !== asset.url ? asset.thumb_url : undefined)}
          controls
          controlsList="nofullscreen"
          playsInline
          preload="metadata"
          data-testid="feed-video"
        />
      ) : (
        <img
          className="feed-media"
          src={asset.url}
          alt={asset.title}
          loading="lazy"
          onError={() => setFailed(true)}
          data-testid="feed-image"
        />
      )}
    </button>
  );
}

function CompletedJobBody({
  assetIds,
  recentAssets,
  onExpand,
}: {
  assetIds: string[];
  recentAssets: Asset[];
  onExpand: (asset: Asset) => void;
}) {
  const multi = assetIds.length > 1;

  if (assetIds.length === 0) {
    // Honest empty state: we never draw placeholder media for a job whose
    // outputs we cannot resolve, and a bare "已完成" is not an answer.
    return (
      <p className="feed-card__note" data-testid="feed-no-media">
        这个任务没有可显示的素材。
      </p>
    );
  }

  return (
    <div className={`feed-card__media feed-card__media--${multi ? 'grid' : 'single'}`} data-testid="feed-job-media">
      {assetIds.map((assetId) => (
        <FeedMedia
          key={assetId}
          assetId={assetId}
          seed={recentAssets.find((item) => item.asset_id === assetId) ?? null}
          multi={multi}
          onExpand={onExpand}
        />
      ))}
    </div>
  );
}

/** Metadata and follow-up actions for one completed output asset. */
function CompletedJobActions({
  job,
  assetId,
  albumSave,
  onSave,
  onRegenerate,
  onDelete,
  onReEdit,
}: {
  job: Job;
  assetId: string | null;
  /** iOS: the primary action saves to 相册 and 下载文件 stays secondary. */
  albumSave: boolean;
  onSave: (asset: Asset) => Promise<SaveOutcome>;
  onRegenerate: (job: Job) => Promise<void>;
  onDelete: (job: Job) => void;
  onReEdit?: (job: Job, asset: Asset | null) => void;
}) {
  const adapter = useBackend();
  const navigate = useNavigate();
  const [routeParams] = useSearchParams();
  const followupUrl = (mode: string) => { const next = new URLSearchParams(routeParams); next.set('mode', mode); next.set('asset', assetId ?? ''); next.delete('job'); return `/work?${next}`; };
  const session = useCreationSession();
  // The primary output, resolved through the existing asset read path so the
  // save action can hand the real file (and its own name) to the platform.
  const output = useAsset(assetId);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [upscaling, setUpscaling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingFile, setSavingFile] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  if (!assetId) return null;

  const useAsReference = () => {
    if (!output || output.kind !== 'image') { setNote('只有图片可用作参考图'); return; }
    session.useAsComposerReference(output);
    session.addRecentAsset(assetId);
    session.setSelectedAssets((current) =>
      current.some((item) => item.asset_id === assetId)
        ? current
        : [...current, { asset_id: assetId, source: 'gateway', title: assetId }],
    );
    setNote('已加入参考');
  };

  const upscale = async (scale: 2 | 4 = 2) => {
    setUpscaling(true);
    setNote(null);
    try {
      await adapter.submitJob('upscale', { source_asset_id: assetId, scale, kind: isVideo ? 'video' : 'image', conversation_id: routeParams.get('conversation') ?? job.conversation_id });
      setNote('超分任务已提交');
    } catch (error) {
      setNote(error instanceof Error ? error.message : '超分提交失败');
    } finally {
      setUpscaling(false);
    }
  };

  // The platform-correct save: download on PC, 相册 (share sheet / long-press)
  // on iOS. `preview` means the caller opened the original for a long-press.
  const save = async () => {
    if (!output) return;
    setSaving(true);
    setNote(null);
    try {
      const outcome = await onSave(output);
      if (outcome === 'shared') setNote('已打开分享面板，选“存储图像”');
      else if (outcome === 'downloaded') setNote('已保存到本地');
      // 'cancelled' — the user dismissed the sheet, say nothing.
      // 'preview'   — the original is open above with its long-press hint.
    } catch {
      setNote('保存失败');
    } finally {
      setSaving(false);
    }
  };

  // Secondary on iOS, and never the default there: an attachment download is
  // what lands PNGs in 微信's file cache instead of 相册.
  const saveAsFile = async () => {
    if (!output) return;
    setSavingFile(true);
    setNote(null);
    try {
      await downloadAsset(output);
      setNote('已保存到本地');
    } catch {
      setNote('保存失败');
    } finally {
      setSavingFile(false);
    }
  };

  // 重新生成: a brand new job from this record's own parameters (the gateway
  // rebuilds the request it stored at the time, 画风包 included) with a new seed.
  // It never reuses this job or its output, and never overwrites them.
  const regenerate = async () => {
    setRegenerating(true);
    setNote(null);
    try {
      await onRegenerate(job);
      setNote('已重新生成，结果会出现在上方');
    } catch (error) {
      setNote(error instanceof Error ? error.message : '重新生成失败');
    } finally {
      setRegenerating(false);
    }
  };

  const isVideo = output?.kind === 'video' || jobOutputKind(job) === 'video';
  return (
    <div className="feed-card__actions" data-testid="feed-job-actions">
      {['generate_image', 'edit_image', 'generate_video'].includes(job.type) && onReEdit && <button type="button" className="mobile-result-edit" data-testid="feed-reedit" onClick={() => onReEdit(job, output)}>重新编辑 <span>↗</span></button>}
      <button type="button" className="mobile-result-save" data-testid={albumSave ? 'feed-save-album' : 'feed-save'} disabled={saving || !output} onClick={() => void save()}>{saving ? '保存中…' : albumSave ? '保存到相册' : '保存'}</button>
      <button type="button" className="mobile-result-more" aria-label="作品更多操作" onClick={() => setActionsOpen(true)}><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>
      <BottomSheet open={actionsOpen} title="作品操作" className="mobile-studio-sheet" onClose={() => setActionsOpen(false)}>
    <div className="mobile-action-list" onClick={(event) => { if ((event.target as HTMLElement).closest('button')) setActionsOpen(false); }}>
      {!isVideo && (
        <button
          type="button"
          className="feed-action-btn feed-action-btn--primary btn btn--ghost btn--small"
          onClick={regenerate}
          disabled={regenerating}
          data-testid="feed-regenerate"
        >
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="23 4 23 10 17 10" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
          <span>{regenerating ? '提交中…' : '重新生成'}</span>
        </button>
      )}
      {!isVideo && output?.kind === 'image' && <button
        type="button"
        className="feed-action-btn btn btn--ghost btn--small"
        onClick={useAsReference}
        data-testid="feed-use-as-reference"
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <polyline points="21 15 16 10 5 21" />
        </svg>
        <span>用作参考</span>
      </button>}
      {!isVideo && <button
        type="button"
        className="feed-action-btn btn btn--ghost btn--small"
        onClick={() => navigate(followupUrl('edit'))}
        data-testid="feed-edit"
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
        </svg>
        <span>改图</span>
      </button>}
      {assetId && (
        <button
          type="button"
          className="feed-action-btn btn btn--ghost btn--small"
          onClick={() => void upscale(2)}
          disabled={upscaling}
          data-testid="feed-upscale"
        >
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
          </svg>
          <span>{upscaling ? '提交中…' : `高清增强 2× · ${isVideo ? 'SeedVR2' : 'VOSR2'}`}</span>
        </button>
      )}
      {!isVideo && <button
        type="button"
        className="feed-action-btn btn btn--ghost btn--small"
        onClick={() => navigate(followupUrl('video'))}
        data-testid="feed-make-video"
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="23 7 16 12 23 17 23 7" />
          <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
        </svg>
        <span>做视频</span>
      </button>}
      <button type="button" className="feed-action-btn btn btn--ghost btn--small" disabled={upscaling} data-testid="feed-upscale-4" onClick={() => void upscale(4)}>高清增强 4× · {isVideo ? 'SeedVR2' : 'VOSR2'}</button>
      {albumSave && <button type="button" className="feed-action-btn btn btn--ghost btn--small" onClick={() => void saveAsFile()} disabled={savingFile || !output} data-testid="feed-download">{savingFile ? '保存中…' : '下载文件'}</button>}
      <button
        type="button"
        className="feed-action-btn feed-action-btn--danger btn btn--ghost btn--small btn--danger"
        onClick={() => onDelete({ ...job, output_asset_ids: assetId ? [assetId] : job.output_asset_ids })}
        data-testid="feed-delete"
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="3 6 5 6 21 6" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </svg>
        <span>删除记录</span>
      </button>
      {note && <span className="feed-card__note">{note}</span>}
    </div>
      </BottomSheet>
      {note && <span className="feed-card__note" role="status">{note}</span>}
    </div>
  );
}

function formatJobError(rawError?: string): string {
  return generationError(rawError);
}

function WaitingJobItem({
  job,
  onCancel,
  cancelError,
}: {
  job: Job;
  onCancel: (jobId: string) => Promise<void>;
  cancelError?: string | null;
}) {
  const isQueued = job.status === 'queued';
  const isRunning = job.status === 'running';

  // 1. Page visibility: pause interval ticks when tab is in background
  const [isPageVisible, setIsPageVisible] = useState(() =>
    typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true,
  );

  useEffect(() => {
    const onVisibilityChange = () => setIsPageVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  // 2. Queued wait duration strictly separated
  const [waitElapsed, setWaitElapsed] = useState(() => {
    const created = Date.parse(job.created_at);
    return Number.isFinite(created) ? Math.max(0, Math.round((Date.now() - created) / 1000)) : 0;
  });

  useEffect(() => {
    if (!isQueued || !isPageVisible) return;
    const created = Date.parse(job.created_at);
    if (!Number.isFinite(created)) return;
    const update = () => {
      setWaitElapsed(Math.max(0, Math.round((Date.now() - created) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [isQueued, isPageVisible, job.created_at]);

  // 3. Running elapsed duration
  const [runningStartedAt, setRunningStartedAt] = useState<number | null>(() => {
    if (job.status === 'running') {
      const created = Date.parse(job.created_at);
      const updated = Date.parse(job.updated_at);
      if (Number.isFinite(updated) && Number.isFinite(created) && updated > created + 500) {
        return updated;
      }
      return Number.isFinite(created) ? created : Date.now();
    }
    return null;
  });

  useEffect(() => {
    if (job.status === 'running' && runningStartedAt === null) {
      setRunningStartedAt(Date.now());
    }
  }, [job.status, runningStartedAt]);

  const [runElapsed, setRunElapsed] = useState(() => {
    if (!runningStartedAt) return 0;
    return Math.max(0, Math.round((Date.now() - runningStartedAt) / 1000));
  });

  useEffect(() => {
    if (!isRunning || !runningStartedAt || !isPageVisible) return;
    const update = () => {
      setRunElapsed(Math.max(0, Math.round((Date.now() - runningStartedAt) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, runningStartedAt, isPageVisible]);

  // 4. Progress truthfulness: production gateway progress is always 0, fallback to indeterminate
  const runtimeStatus = useGenerationStatus(isRunning);
  const liveRun = isRunning && runtimeStatus.supported ? runtimeStatus.active.find((run) => run.job_id === job.job_id) ?? (runtimeStatus.active.length === 1 ? runtimeStatus.active[0] : null) : null;
  const liveStepPercent = liveRun && liveRun.total && liveRun.total > 0 && liveRun.step > 0 ? Math.min(99, Math.max(1, Math.round((liveRun.step / liveRun.total) * 100))) : null;
  const jobRealPercent = typeof job.progress === 'number' && job.progress > 0 && job.progress < 100 ? Math.round(job.progress) : null;
  const hasRealProgress = liveStepPercent !== null || jobRealPercent !== null;
  const livePhaseLabel = liveRun ? (GENERATION_PHASE_LABELS[liveRun.phase] || null) : null;
  const progressPercent = liveStepPercent ?? jobRealPercent ?? 0;

  // 5. Geometry & aspect ratio isomorphic with final card (default portrait 3:4 for images and videos)
  const rawRatio =
    (job.input && 'aspect_ratio' in job.input && typeof job.input.aspect_ratio === 'string' && job.input.aspect_ratio) ||
    (job.request_snapshot && 'aspect_ratio' in job.request_snapshot && typeof job.request_snapshot.aspect_ratio === 'string' && job.request_snapshot.aspect_ratio) ||
    '3:4';

  const ratioRatioMap: Record<string, string> = {
    '1:1': '1 / 1',
    '3:4': '3 / 4',
    '4:3': '4 / 3',
    '9:16': '9 / 16',
    '16:9': '16 / 9',
    '2:3': '2 / 3',
    '3:2': '3 / 2',
  };
  const cssRatio = ratioRatioMap[rawRatio] || (rawRatio.includes(':') ? rawRatio.replace(':', ' / ') : '3 / 4');

  const fullPrompt = promptOf(job);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const handleStop = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (cancelling) return;
    setCancelling(true);
    try {
      await onCancel(job.job_id);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <>
      <div
        className={`feed-card__media feed-card__media--single feed-card__media--waiting ${!isPageVisible ? 'is-page-hidden' : ''}`}
        data-testid={isQueued ? 'feed-job-queued' : 'feed-job-running'}
      >
        <div
          className="feed-waiting-media"
          style={{ aspectRatio: cssRatio, '--aspect-ratio': cssRatio } as React.CSSProperties}
        >
          {/* Subtle ambient shimmer & breathing backdrop */}
          <div className="feed-waiting-media__backdrop" aria-hidden="true" />

          {/* Hairline stream progress (Non-determinate hairline, no false percentage) */}
          <div className={`feed-waiting-media__progress ${!hasRealProgress ? 'is-indeterminate' : ''}`}>
            <div
              className="feed-waiting-media__progress-bar"
              style={{ width: hasRealProgress ? `${progressPercent}%` : undefined }}
            />
          </div>

          {/* Corner Status Capsule (Bottom-Left) */}
          <div className="feed-waiting-media__corner-status">
            <span className={`feed-waiting-media__dot ${isRunning ? 'is-running' : 'is-queued'}`} />
            <span className={`feed-waiting-media__state-text feed-card__progress-label ${isRunning ? 'feed-waiting-media__state-text--shimmer' : ''}`}>
              {isQueued ? '排队中' : livePhaseLabel ? `造梦中 · ${livePhaseLabel}` : '造梦中'}
            </span>
            <span className="feed-waiting-media__corner-sep">·</span>
            <span className="feed-waiting-media__elapsed">
              {isRunning ? `${runElapsed}s` : `${waitElapsed}s`}
            </span>
            {hasRealProgress && (
              <>
                <span className="feed-waiting-media__corner-sep">·</span>
                <span className="feed-waiting-media__percent">{progressPercent}%</span>
              </>
            )}
            <span className="feed-waiting-media__corner-sep">·</span>
            <button
              type="button"
              className="feed-waiting-media__stop-btn"
              onClick={handleStop}
              disabled={cancelling}
              data-testid="feed-job-cancel"
              title="停止生成"
            >
              <svg viewBox="0 0 16 16" width="8" height="8" fill="currentColor" aria-hidden="true">
                <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
              </svg>
              <span>{cancelling ? '停止中…' : '停止'}</span>
            </button>
          </div>
        </div>
      </div>

      <div className="feed-card__prompt-wrap">
        <div className="feed-card__prompt-row">
          <p
            className={`feed-card__prompt ${promptExpanded ? 'feed-card__prompt--expanded' : 'feed-card__prompt--collapsed'}`}
            data-testid="feed-job-prompt"
          >
            {fullPrompt}
          </p>
          {fullPrompt.length > 55 && (
            <button
              type="button"
              className="feed-card__prompt-toggle btn btn--ghost btn--small"
              onClick={() => setPromptExpanded(!promptExpanded)}
            >
              {promptExpanded ? '收起' : '展开'}
            </button>
          )}
        </div>
        <p className="feed-card__meta">
          {[formatTime(job.created_at), rawRatio, isRunning ? `${runElapsed}s` : '排队中'].filter(Boolean).join(' · ')}
        </p>
      </div>

      {/* Actions Placeholder (prevents height jump on completed replacement) */}
      <div className="feed-card__actions feed-card__actions--placeholder" aria-hidden="true" />

      {cancelError && (
        <p role="alert" className="feed-card__error">
          {cancelError}
        </p>
      )}
    </>
  );
}

function CompletedJobItem({
  job,
  assetIds,
  recentAssets,
  albumSave,
  onExpand,
  onSave,
  onRegenerate,
  onDelete,
  onReEdit,
}: {
  job: Job;
  assetIds: string[];
  recentAssets: Asset[];
  albumSave: boolean;
  onExpand: (asset: Asset) => void;
  onSave: (asset: Asset) => Promise<SaveOutcome>;
  onRegenerate: (job: Job) => Promise<void>;
  onDelete: (job: Job) => void;
  onReEdit?: (job: Job, asset: Asset | null) => void;
}) {
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const fullPrompt = promptOf(job);
  const primaryAssetId = assetIds[0] ?? null;

  const durationSec = useMemo(() => {
    const start = Date.parse(job.created_at);
    const finish = Date.parse(job.updated_at);
    if (Number.isFinite(start) && Number.isFinite(finish) && finish >= start) {
      const diff = Math.round((finish - start) / 1000);
      return diff > 0 ? `${diff}s` : '1s';
    }
    return null;
  }, [job.created_at, job.updated_at]);

  const aspectRatio =
    (job.input && 'aspect_ratio' in job.input && typeof job.input.aspect_ratio === 'string' && job.input.aspect_ratio) || '3:4';
  const timeStr = formatTime(job.created_at);
  const metaSummary = [timeStr, aspectRatio, durationSec].filter(Boolean).join(' · ');

  const handleCopyPrompt = () => {
    if (!fullPrompt) return;
    void navigator.clipboard?.writeText(fullPrompt);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <>
      <CompletedJobBody
        assetIds={assetIds}
        recentAssets={recentAssets}
        onExpand={onExpand}
      />
      <div className="feed-card__prompt-wrap">
        <div className="feed-card__prompt-row">
          <p
            className={`feed-card__prompt ${promptExpanded ? 'feed-card__prompt--expanded' : 'feed-card__prompt--collapsed'}`}
            data-testid="feed-job-prompt"
          >
            {fullPrompt}
          </p>
          {Boolean(fullPrompt) && (
            <button
              type="button"
              className="feed-card__prompt-toggle"
              onClick={() => setPromptExpanded(!promptExpanded)}
              data-testid="feed-prompt-toggle"
            >
              {promptExpanded ? '收起' : '展开'}
            </button>
          )}
        </div>

        {promptExpanded && (
          <div className="feed-card__prompt-tools" data-testid="feed-prompt-tools">
            <button
              type="button"
              className="feed-card__tool-btn"
              onClick={handleCopyPrompt}
              data-testid="feed-copy-prompt"
            >
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              <span>{copied ? '已复制 ✓' : '复制 Prompt'}</span>
            </button>

          </div>
        )}
      </div>

      <p className="feed-card__meta" data-testid="feed-job-meta">
        <span>{metaSummary}</span>
        {assetIds.length > 0 && (
          <span style={{ display: 'none' }} aria-hidden="true">
            {` · asset_id ${assetIds[0]!.slice(0, 8)}`}
          </span>
        )}
      </p>

      <CompletedJobActions
        job={job}
        assetId={primaryAssetId}
        albumSave={albumSave}
        onSave={onSave}
        onRegenerate={onRegenerate}
        onDelete={onDelete}
        onReEdit={onReEdit}
      />
    </>
  );
}

export function CreationFeed({
  onReEdit,
  onSelectInspiration: _onSelectInspiration,
  visibleJobIds,
}: {
  onReEdit?: (job: Job, asset: Asset | null) => void;
  onSelectInspiration?: (prompt: string) => void;
  visibleJobIds?: string[];
} = {}) {
  const adapter = useBackend();
  const session = useCreationSession();
  const { jobs: allJobs, error: jobsError, refresh, cancel, retry, hideRecord } = useJobs();
  const deleted = useDeletedAssetIds();
  const jobs = useMemo(() => allJobs.filter(j => j.status !== 'cancelled' && (!visibleJobIds || visibleJobIds.includes(j.job_id))
    && !(j.status === 'completed' && j.output_asset_ids.length && j.output_asset_ids.every(id => deleted.has(id) || j.retired_output_asset_ids?.includes(id))))
    .map(j => ({ ...j, retired_output_asset_ids: [...(j.retired_output_asset_ids || []), ...j.output_asset_ids.filter(id => deleted.has(id))] })), [allJobs, visibleJobIds, deleted]);
  const [loadedAssets, setRecentAssets] = useState<Asset[]>([]);
  const recentAssets = useMemo(() => loadedAssets.filter(a => !a.missing && !deleted.has(a.asset_id)), [loadedAssets, deleted]);
  const [expanded, setExpanded] = useState<Asset | null>(null);
  const [savingViewer, setSavingViewer] = useState(false);
  // Set when the preview was opened *because* saving needs the long-press menu.
  const [hint, setHint] = useState<string | null>(null);
  const deletingRecords = useRef(new Set<string>());
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<{ jobId: string; message: string } | null>(null);

  // Resolved once per mount: the platform cannot change under a live page.
  const albumSave = useMemo(() => resolveSavePlatform() === 'ios-album', []);
  // 微信's webview cannot store an image from the share sheet, so its preview
  // always carries the long-press hint.
  const weChatSave = useMemo(() => albumSave && isWeChat(), [albumSave]);

  const openViewer = useCallback((asset: Asset, withHint: boolean) => {
    setExpanded(asset);
    setHint(withHint ? longPressHint(asset) : null);
  }, []);
  const onExpand = useCallback((asset: Asset) => openViewer(asset, false), [openViewer]);
  const closeViewer = useCallback(() => {
    setExpanded(null);
    setHint(null);
  }, []);
  const handleCancelJob = useCallback(
    async (jobId: string) => {
      setCancelError(null);
      try {
        const result = await cancel(jobId);
        if (result?.status !== 'cancelled') {
          setCancelError({ jobId, message: '任务未取消' });
        }
      } catch (error) {
        setCancelError({
          jobId,
          message: error instanceof Error ? error.message : '取消失败',
        });
      }
    },
    [cancel],
  );

  // The preview carries the original file, so on iOS the bytes are fetched
  // while the user looks at it — a later tap can then open the share sheet
  // straight from the gesture instead of waiting on the network.
  useEffect(() => {
    if (!albumSave || !expanded) return undefined;
    prefetchOriginal(expanded);
    return undefined;
  }, [albumSave, expanded]);

  /**
   * One save entry point for the card and the preview alike.
   *
   * `preview` means the platform has no path to 相册 except the long-press menu
   * (微信, or iOS without Web Share), so the original is opened with its hint
   * rather than an attachment being downloaded into 微信's file cache.
   */
  const performSave = useCallback(
    async (asset: Asset): Promise<SaveOutcome> => {
      const outcome = await saveImage(asset);
      if (outcome === 'preview') openViewer(asset, true);
      return outcome;
    },
    [openViewer],
  );

  const saveFromViewer = useCallback(
    async (asset: Asset) => {
      setSavingViewer(true);
      try {
        await performSave(asset);
      } catch {
        // The card's own save button reports failures; the viewer stays minimal.
      } finally {
        setSavingViewer(false);
      }
    },
    [performSave],
  );

  const downloadFromViewer = useCallback(async (asset: Asset) => {
    try {
      await downloadAsset(asset);
    } catch {
      // Same as above: failures surface on the card.
    }
  }, []);

  /**
   * 重新生成 creates a new job on the gateway and leaves the original job and
   * its asset untouched; the refresh below makes the new record show up in the
   * feed even if the websocket event is missed.
   */
  const regenerateJob = useCallback(
    async (job: Job) => {
      await adapter.regenerateJob(job.job_id, job.conversation_id ?? undefined);
      await refresh();
    },
    [adapter, refresh],
  );

  const requestDelete = useCallback(async (job: Job) => {
    if (deletingRecords.current.has(job.job_id) || ['running', 'queued'].includes(job.status)) return;
    deletingRecords.current.add(job.job_id); setDeleteError(null);
    try {
      const outputs = job.output_asset_ids.filter(id => !job.retired_output_asset_ids?.includes(id));
      if (outputs.length && !adapter.changeAssetLibrary) throw new Error('当前后端不支持删除作品');
      for (const id of outputs) await adapter.changeAssetLibrary!(id, 'retire', { jobId: job.job_id });
      await hideRecord(job.job_id);
    } catch (error) { setDeleteError(error instanceof Error ? error.message : '删除作品失败'); }
    finally { deletingRecords.current.delete(job.job_id); }
  }, [adapter, hideRecord]);

  /** Real outputs per job, including recovery for pre-fix rows. */
  const plan = useMemo(() => planJobOutputs(jobs, recentAssets), [jobs, recentAssets]);

  // Manual outputs join the shared session so Agent mode can reference them.
  // Uses the same resolved plan as the cards, so a real output whose job was
  // indexed before the fix still becomes referenceable.
  //
  // This effect MUST converge. `session` is a context value, so listing it in
  // the dependency array re-ran the effect on every context change; the effect
  // then called the session setters, changed the context, and repeated forever
  // ("Maximum update depth exceeded"). It froze the /work tree, which is why
  // navigation looked broken — the hash changed but React never committed the
  // new route. The ref records what has already been synced, so each asset is
  // offered exactly once and the effect settles.
  const syncedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const job of jobs) {
      if (job.status !== 'completed') continue;
      for (const assetId of plan.get(job.job_id) ?? []) {
        if (syncedRef.current.has(assetId)) continue;
        syncedRef.current.add(assetId);
        session.addRecentAsset(assetId);
        void adapter.getAsset(assetId).then((asset) => {
          session.setSelectedAssets((current) =>
            current.some((item) => item.asset_id === assetId)
              ? current
              : [
                  ...current,
                  {
                    asset_id: assetId,
                    source: asset?.source === 'gateway' ? 'gateway' : 'mock',
                    title: asset?.title ?? assetId,
                  },
                ],
          );
        });
      }
    }
  }, [jobs, plan, session, adapter]);

  useEffect(() => {
    let alive = true;
    const load = () => {
      void adapter.listAssets({ recent: true, kind: 'all' }).then((items) => {
        // Keep the whole recent window: the recovery path for a job whose
        // outputs were not indexed needs to see the just-generated asset.
        if (alive) setRecentAssets(items.slice(0, 60));
      });
    };
    // The list itself is scope-correct (the backend adapter applies its own
    // scope), but a foreign surface's asset must not even trigger a reload.
    const ownScope = (adapter as { getScope?: () => string }).getScope?.() ?? null;
    load();
    // Re-list when a new asset lands. Without this the strip stayed stale after
    // a manual generation, because the feed only read once on mount.
    const unsubscribe = adapter.subscribe('*', (payload) => {
      if (payload.type !== 'asset.created') return;
      const eventScope = 'source_scope' in payload ? payload.source_scope : undefined;
      if (ownScope && eventScope && eventScope !== ownScope) return;
      load();
    });
    // Returning from the gallery/settings tab must not show a stale strip.
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      alive = false;
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [adapter]);

  const recentStrip = recentAssets.length > 0 && (
    <section className="feed-recent">
      <h2>最近素材</h2>
      <div className="feed-recent__grid">
        {recentAssets.slice(0, 6).map((asset) => (
          <button
            key={asset.asset_id}
            type="button"
            className="feed-recent__item"
            onClick={event => { if (!(event.target instanceof HTMLVideoElement)) onExpand(asset); }}
          >
            <AssetThumb assetId={asset.asset_id} asset={asset} size="medium" />
          </button>
        ))}
      </div>
    </section>
  );

  const viewer = (
    <Lightbox
      asset={expanded && !deleted.has(expanded.asset_id) ? expanded : null}
      onClose={closeViewer}
      onSave={(asset) => void saveFromViewer(asset)}
      saving={savingViewer}
      saveLabel={albumSave ? '保存到相册' : '保存'}
      onDownload={albumSave ? (asset) => void downloadFromViewer(asset) : undefined}
      hint={expanded ? (hint ?? (weChatSave ? longPressHint(expanded) : null)) : null}
    />
  );

  if (jobs.length === 0) {
    return (
      <div className="creation-feed" data-testid="creation-feed">
        {jobsError && <p role="alert">任务加载失败：{jobsError}<button onClick={() => void refresh()}>重新加载</button></p>}
        <div className="feed-empty">
          <strong>今天想创作什么？</strong>
        </div>
        {visibleJobIds === undefined && recentStrip}
        {viewer}
        {deleteError && <p role="alert">{deleteError}</p>}
      </div>
    );
  }

  return (
    <div className="creation-feed" data-testid="creation-feed">
      {jobsError && <p role="alert">任务加载失败：{jobsError}<button onClick={() => void refresh()}>重新加载</button></p>}
      {jobs.map((job) => (
        <article key={job.job_id} className="feed-card" data-testid="feed-job-card">
          <div className="feed-card__head">
            <span className="feed-card__type">{JOB_TYPE_LABELS[job.type] ?? job.type}</span>
            <StatusBadge status={job.status} />
            <span className="feed-card__time">{formatTime(job.created_at)}</span>
          </div>

          {job.status === 'queued' || job.status === 'running' ? (
            <WaitingJobItem
              job={job}
              onCancel={handleCancelJob}
              cancelError={cancelError?.jobId === job.job_id ? cancelError.message : null}
            />
          ) : job.status === 'completed' ? (
            <CompletedJobItem
              job={job}
              assetIds={plan.get(job.job_id) ?? []}
              recentAssets={recentAssets}
              albumSave={albumSave}
              onExpand={onExpand}
              onSave={performSave}
              onRegenerate={regenerateJob}
              onDelete={requestDelete}
              onReEdit={onReEdit}
            />
          ) : job.status === 'failed' ? (
            <div className="feed-card__terminal" data-testid="feed-job-failed">
              <div className="feed-card__prompt-wrap">
                <div className="feed-card__prompt-row">
                  <p className="feed-card__prompt feed-card__prompt--collapsed" data-testid="feed-job-prompt">
                    {promptOf(job)}
                  </p>
                </div>
                <p className="feed-card__meta">
                  {[formatTime(job.created_at), '生成失败'].filter(Boolean).join(' · ')}
                </p>
              </div>
              <p className="feed-card__error" title={job.error}>
                {formatJobError(job.error)}
              </p>
              {adapter.capabilities?.retry_job !== false ? (
                <button type="button" className="btn btn--ghost btn--small" onClick={() => void retry(job.job_id)}>
                  Retry
                </button>
              ) : null}
              {onReEdit && ['generate_image', 'edit_image', 'generate_video'].includes(job.type) && <button type="button" className="btn btn--ghost btn--small" onClick={() => onReEdit(job, null)}>重新编辑</button>}
            </div>
          ) : null}
        </article>
      ))}
      {viewer}
      {deleteError && <p role="alert">{deleteError}</p>}
    </div>
  );
}
