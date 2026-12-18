import { useCallback, useEffect, useMemo, useState } from 'react';
import { generationError } from '../../utils/generationError';
import { jobOutputKind, type AspectRatio, type Job } from '../../types/domain';
import { isKreaModelId } from '../work/KreaLoraControls';
import { modelById } from '../../config/creationModels';
import {
  GENERATION_PHASE_LABELS,
  GENERATION_PIPELINE_STEPS,
  phaseStepIndex,
  useGenerationStatus,
} from '../../hooks/useGenerationStatus';

function formatElapsedDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m ${rem}s`;
}

function resolveRunningStartMs(job: Job, liveStartedAt?: string): number | null {
  if (job.status !== 'running') return null;
  const started = job.started_at ? Date.parse(job.started_at) : NaN;
  if (Number.isFinite(started)) return started;
  const liveStarted = liveStartedAt ? Date.parse(liveStartedAt) : NaN;
  if (Number.isFinite(liveStarted)) return liveStarted;
  const created = Date.parse(job.created_at);
  const updated = Date.parse(job.updated_at);
  if (Number.isFinite(updated) && Number.isFinite(created) && updated > created + 500) {
    return updated;
  }
  return Number.isFinite(created) ? created : Date.now();
}

export function DesktopRenderingCard({
  job,
  queuePosition,
  totalQueued: _totalQueued,
  layout = 'spotlight',
  onCancel,
  onRetry,
  onViewError,
  onReEdit,
}: {
  job: Job;
  queuePosition?: number;
  totalQueued?: number;
  layout?: 'spotlight' | 'grid';
  onCancel: (jobId: string) => Promise<void>;
  onRetry?: (job: Job) => Promise<void>;
  onViewError?: (error: string) => void;
  onReEdit?: () => void;
}) {
  const isQueued = job.status === 'queued';
  const isRunning = job.status === 'running';
  const isFailed = job.status === 'failed';
  const isCancelled = job.status === 'cancelled';

  // Live telemetry from /api/generation-status (shared singleton poller, no-op in mock/tests)
  const runtimeStatus = useGenerationStatus(isRunning);
  const liveRun = useMemo(() => {
    if (!isRunning || !runtimeStatus.supported) return null;
    return (
      runtimeStatus.active.find((run) => run.job_id === job.job_id) ??
      (runtimeStatus.active.length === 1 ? runtimeStatus.active[0] : null)
    );
  }, [isRunning, runtimeStatus.supported, runtimeStatus.active, job.job_id]);

  // 1. Precise time tracking: Queued wait duration strictly separated from running duration
  const [waitElapsed, setWaitElapsed] = useState(() => {
    const created = Date.parse(job.created_at);
    return Number.isFinite(created) ? Math.max(0, Math.round((Date.now() - created) / 1000)) : 0;
  });

  useEffect(() => {
    if (!isQueued) return;
    const created = Date.parse(job.created_at);
    if (!Number.isFinite(created)) return;
    const update = () => {
      setWaitElapsed(Math.max(0, Math.round((Date.now() - created) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [isQueued, job.created_at]);

  // Track the exact timestamp when job transitioned to 'running' (persisted started_at survives refresh)
  const [runningStartedAt, setRunningStartedAt] = useState<number | null>(() =>
    resolveRunningStartMs(job, liveRun?.started_at)
  );

  useEffect(() => {
    if (job.status !== 'running') {
      setRunningStartedAt(null);
      return;
    }
    const persistedStart = job.started_at ? Date.parse(job.started_at) : NaN;
    const liveStart = liveRun?.started_at ? Date.parse(liveRun.started_at) : NaN;
    if (Number.isFinite(persistedStart)) {
      setRunningStartedAt(persistedStart);
    } else if (Number.isFinite(liveStart)) {
      setRunningStartedAt(liveStart);
    } else if (runningStartedAt === null) {
      setRunningStartedAt(resolveRunningStartMs(job, liveRun?.started_at) ?? Date.now());
    }
  }, [job.status, job.started_at, job.created_at, job.updated_at, liveRun?.started_at, runningStartedAt]);

  const [runElapsed, setRunElapsed] = useState(() => {
    if (!runningStartedAt) return 0;
    return Math.max(0, Math.round((Date.now() - runningStartedAt) / 1000));
  });

  useEffect(() => {
    if (!isRunning || !runningStartedAt) return;
    const update = () => {
      setRunElapsed(Math.max(0, Math.round((Date.now() - runningStartedAt) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, runningStartedAt]);

  // 2. Tab visibility detection: pause visual animations when tab is backgrounded
  const [isPageVisible, setIsPageVisible] = useState(() =>
    typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true
  );

  useEffect(() => {
    const onVisibilityChange = () => {
      setIsPageVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  // 3. Extract title, prompt, specs matching DesktopTurnCard
  const fullPrompt =
    job.input && 'prompt' in job.input && typeof job.input.prompt === 'string'
      ? job.input.prompt
      : '';
  const promptSummary = fullPrompt || '无提示词描述';
  const isLongPrompt = fullPrompt.length > 32;
  const workTitle = isLongPrompt ? fullPrompt.split(/[，。！？\n]/)[0].slice(0, 28) : promptSummary;

  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  // Model & specs
  const modelId = (job.input && 'model_id' in job.input && job.input.model_id) || 'qwen21_stock_t2i';
  const model = modelById(modelId);
  const aspectRatio: AspectRatio =
    (job.input && 'aspect_ratio' in job.input && (job.input.aspect_ratio as AspectRatio)) || '3:4';
  const quality = (job.input && 'quality' in job.input && job.input.quality) || 'standard';
  const qualityLabel = quality === 'hd' ? '高画质' : quality === 'fast' ? '快速' : '标准';
  const count = (job.input && 'count' in job.input && job.input.count) || 1;
  const isVideo = jobOutputKind(job) === 'video';

  const ratioRatioMap: Record<AspectRatio, string> = {
    '1:1': '1 / 1',
    '3:4': '3 / 4',
    '9:16': '9 / 16',
    '16:9': '16 / 9',
  };
  const cssRatio = ratioRatioMap[aspectRatio] || '16 / 9';

  const metaSummary = useMemo(() => {
    return [
      model.shortLabel,
      aspectRatio,
      isKreaModelId(modelId) ? null : qualityLabel,
      count > 1 ? `${count} 张` : null,
      job.input && 'loras' in job.input && job.input.loras?.length ? 'LoRA' : null,
      isRunning ? formatElapsedDuration(runElapsed) : isQueued ? '排队中' : null,
    ]
      .filter(Boolean)
      .join(' · ');
  }, [model.shortLabel, aspectRatio, modelId, qualityLabel, count, job.input, isRunning, runElapsed, isQueued]);

  const handleCopyPrompt = useCallback(() => {
    if (!fullPrompt) return;
    void navigator.clipboard?.writeText(fullPrompt);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [fullPrompt]);

  // 4. Progress truthfulness: use live ComfyUI step/total first, then real job.progress; never fake percent
  const liveStepPercent =
    liveRun && liveRun.total && liveRun.total > 0 && liveRun.step > 0
      ? Math.min(99, Math.max(1, Math.round((liveRun.step / liveRun.total) * 100)))
      : null;
  const jobRealPercent =
    typeof job.progress === 'number' && job.progress > 0 && job.progress < 100
      ? Math.round(job.progress)
      : null;
  const progressPercent = liveStepPercent ?? jobRealPercent ?? 0;
  const hasRealProgress = liveStepPercent !== null || jobRealPercent !== null;

  const livePhaseLabel = liveRun ? (GENERATION_PHASE_LABELS[liveRun.phase] || '扩散渲染') : null;
  const activePipelineIdx = liveRun ? phaseStepIndex(liveRun.phase) : -1;
  const gpuUtil = runtimeStatus.device?.utilization;
  const gpuShort = runtimeStatus.device?.name
    .replace('NVIDIA GeForce ', '')
    .replace(' Laptop GPU', '');

  // Queue title maintaining compatibility with tests
  const queueTitle =
    queuePosition === 1
      ? '排队中 · 第 1 位'
      : queuePosition && queuePosition > 1
        ? `排队中 · 前面还有 ${queuePosition - 1} 个任务`
        : '排队中 · 等待 GPU 调度';

  return (
    <article
      className={`desktop-turn-card desktop-turn-card--${layout} desktop-rendering-card desktop-rendering-card--${job.status} ${
        !isPageVisible ? 'is-page-hidden' : ''
      }`}
      data-testid="desktop-rendering-card"
      data-history-id={job.job_id}
    >
      {/* 1. Visual Stage (Hero Media Placeholder) */}
      <div className="desktop-turn-card__hero" data-testid="turn-card-hero">
        <div className="desktop-turn-card__media-container desktop-rendering-card__media-stage">
          <div
            className={isRunning ? 'desktop-rendering-card__canvas' : 'desktop-rendering-card__compact'}
            style={{ aspectRatio: cssRatio }}
            data-ratio={aspectRatio}
          >
            {/* Layered aurora darkroom shimmer & studio canvas veil */}
            <div className="desktop-rendering-card__developing" aria-hidden="true" />
            {isRunning && <div className="desktop-rendering-card__canvas-grid" aria-hidden="true" />}

            {/* Center Telemetry Stage (Running only) */}
            {isRunning && (
              <div className="desktop-rendering-card__center-stage">
                <div className="desktop-rendering-card__orb" aria-hidden="true">
                  <span className="desktop-rendering-card__orb-ring" />
                  <span className="desktop-rendering-card__orb-core" />
                </div>

                {hasRealProgress ? (
                  <div className="desktop-rendering-card__big-metric">
                    <span className="desktop-rendering-card__percent desktop-rendering-card__big-percent">
                      {progressPercent}%
                    </span>
                    {liveRun && liveRun.total && liveRun.step > 0 && (
                      <span className="desktop-rendering-card__step-counter">
                        {liveRun.phase === 'decoding'
                          ? `解码分块 ${liveRun.step} / ${liveRun.total}`
                          : `Step ${liveRun.step} / ${liveRun.total}`}
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="desktop-rendering-card__phase-headline">
                    <span>{livePhaseLabel ?? model.shortLabel}</span>
                  </div>
                )}

                {/* Real 4-stage pipeline pills when live telemetry is active */}
                {activePipelineIdx >= 0 && (
                  <div className="desktop-rendering-card__pipeline" aria-label="实时生成阶段">
                    {GENERATION_PIPELINE_STEPS.map((step, idx) => {
                      const state =
                        idx < activePipelineIdx
                          ? 'is-done'
                          : idx === activePipelineIdx
                            ? 'is-current'
                            : 'is-pending';
                      return (
                        <span key={step.key} className={`desktop-rendering-card__stage-pill ${state}`}>
                          <span className="desktop-rendering-card__stage-dot" />
                          {step.label}
                        </span>
                      );
                    })}
                  </div>
                )}

                {gpuShort && typeof gpuUtil === 'number' && (
                  <div className="desktop-rendering-card__gpu-badge">
                    <span>{gpuShort}</span>
                    <span>·</span>
                    <span>GPU {gpuUtil}%</span>
                  </div>
                )}
              </div>
            )}

            {/* Progress bar along bottom edge of preview frame */}
            {isRunning && (
              hasRealProgress ? (
                <div className="desktop-rendering-card__progress-track" aria-valuenow={progressPercent}>
                  <div
                    className="desktop-rendering-card__progress-fill"
                    style={{ width: `${Math.min(100, Math.max(0, progressPercent))}%` }}
                  />
                </div>
              ) : (
                <div className="desktop-rendering-card__indeterminate-track">
                  <div className="desktop-rendering-card__indeterminate-bar" />
                </div>
              )
            )}

            {/* RUNNING STATE: Bottom-Left Frosted Status Capsule */}
            {isRunning && (
              <div
                className="desktop-rendering-card__corner-status"
                data-testid="rendering-card-running"
              >
                <span className="desktop-rendering-card__pulse-dot is-running" />
                <span className="desktop-rendering-card__state-title desktop-rendering-card__state-title--shimmer">
                  造梦中
                </span>
                {livePhaseLabel && (
                  <>
                    <span className="desktop-rendering-card__corner-sep">·</span>
                    <span className="desktop-rendering-card__phase-tag">{livePhaseLabel}</span>
                  </>
                )}
                <span className="desktop-rendering-card__corner-sep">·</span>
                <span className="desktop-rendering-card__elapsed">{formatElapsedDuration(runElapsed)}</span>
                <button
                  type="button"
                  className="desktop-rendering-card__stop-btn"
                  onClick={() => void onCancel(job.job_id)}
                  data-testid="rendering-card-stop"
                  title="停止生成"
                >
                  <svg
                    className="desktop-rendering-card__stop-icon"
                    viewBox="0 0 16 16"
                    width="9"
                    height="9"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
                  </svg>
                  <span>停止</span>
                </button>
              </div>
            )}

            {/* QUEUED / FAILED / CANCELLED: Centered status HUD in compact mode */}
            {!isRunning && (
              <div className="desktop-rendering-card__hud">
                {/* QUEUED STATE */}
                {isQueued && (
                  <div className="desktop-rendering-card__state is-queued" data-testid="rendering-card-queued">
                    <div className="desktop-rendering-card__status-indicator">
                      <span className="desktop-rendering-card__pulse-dot is-queued" />
                      <span className="desktop-rendering-card__status-pill">排队中</span>
                    </div>
                    <div className="desktop-rendering-card__state-info">
                      <div className="desktop-rendering-card__state-header">
                        <strong className="desktop-rendering-card__state-title">{queueTitle}</strong>
                      </div>
                      <div className="desktop-rendering-card__state-meta">
                        <span className="desktop-rendering-card__elapsed">已等待 {formatElapsedDuration(waitElapsed)}</span>
                      </div>
                    </div>
                    <div className="desktop-rendering-card__state-actions">
                      <button
                        type="button"
                        className="desktop-btn desktop-btn--secondary desktop-btn--sm"
                        onClick={() => void onCancel(job.job_id)}
                        data-testid="rendering-card-cancel"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {/* FAILED STATE */}
                {isFailed && (
                  <div className="desktop-rendering-card__state is-failed" data-testid="rendering-card-failed">
                    <div className="desktop-rendering-card__status-indicator is-failed">
                      <span className="desktop-rendering-card__failed-icon">✕</span>
                      <span className="desktop-rendering-card__status-pill is-failed">生成中断</span>
                    </div>
                    <div className="desktop-rendering-card__state-info">
                      <strong className="desktop-rendering-card__state-title">生成失败</strong>
                      <div className="desktop-rendering-card__state-meta is-error-meta">
                        <span className="desktop-rendering-card__error-text">
                          {generationError(job.error)}
                        </span>
                      </div>
                    </div>
                    <div className="desktop-rendering-card__state-actions">
                      {onReEdit && (
                        <button type="button" className="desktop-btn desktop-btn--secondary desktop-btn--sm" onClick={onReEdit}>
                          重新编辑
                        </button>
                      )}
                      {job.error && onViewError && (
                        <button
                          type="button"
                          className="desktop-btn desktop-btn--secondary desktop-btn--sm"
                          onClick={() => onViewError(job.error || '未知错误')}
                        >
                          查看原因
                        </button>
                      )}
                      {onRetry && (
                        <button
                          type="button"
                          className="desktop-btn desktop-btn--primary desktop-btn--sm"
                          onClick={() => void onRetry(job)}
                        >
                          再次生成
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* CANCELLED STATE */}
                {isCancelled && (
                  <div className="desktop-rendering-card__state is-cancelled" data-testid="rendering-card-cancelled">
                    <div className="desktop-rendering-card__status-indicator">
                      <span className="desktop-rendering-card__pulse-dot" />
                    </div>
                    <div className="desktop-rendering-card__state-info">
                      <strong className="desktop-rendering-card__state-title">已停止</strong>
                      <span className="desktop-rendering-card__state-meta">已主动中断生成</span>
                    </div>
                    {(onRetry || onReEdit) && (
                      <div className="desktop-rendering-card__state-actions">
                        {onReEdit && (
                          <button type="button" className="desktop-btn desktop-btn--secondary desktop-btn--sm" onClick={onReEdit}>
                            重新编辑
                          </button>
                        )}
                        {onRetry && (
                          <button
                            type="button"
                            className="desktop-btn desktop-btn--primary desktop-btn--sm"
                            onClick={() => void onRetry(job)}
                          >
                            再次生成
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 2. Right/Bottom Body Panel */}
      <div className="desktop-turn-card__body">
        <div className="desktop-turn-card__meta-bar">
          <div className="desktop-turn-card__summary-block">
            <h2
              className="desktop-turn-card__title"
              data-testid={isLongPrompt ? undefined : 'turn-card-prompt-summary'}
            >
              {workTitle}
            </h2>
            {isLongPrompt && (
              <p
                className={`desktop-turn-card__prompt-line ${promptExpanded ? 'is-expanded' : ''}`}
                data-testid="turn-card-prompt-summary"
              >
                {promptSummary}
              </p>
            )}
            <div className="desktop-turn-card__info-row">
              <span className="desktop-turn-card__specs-line" data-testid="turn-card-specs">
                {metaSummary}
              </span>
              <button
                type="button"
                className="desktop-turn-card__collapse-btn"
                onClick={() => setPromptExpanded((prev) => !prev)}
                aria-expanded={promptExpanded}
                data-testid="turn-card-toggle-params"
              >
                <span className={`desktop-turn-card__collapse-arrow ${promptExpanded ? 'is-open' : ''}`}>
                  ▸
                </span>
                <span>{promptExpanded ? '收起' : isLongPrompt ? '展开提示词' : '参数'}</span>
              </button>
            </div>
          </div>
        </div>

        {promptExpanded && (
          <div className="desktop-turn-card__params-panel" data-testid="turn-card-expanded-params">
            <div className="desktop-turn-card__param-field">
              <div className="desktop-turn-card__param-field-head">
                <span className="desktop-turn-card__param-label">创作参数</span>
                <button
                  type="button"
                  className="desktop-turn-card__copy-btn"
                  onClick={handleCopyPrompt}
                  title="复制完整提示词"
                >
                  {copied ? '已复制 ✓' : '复制 Prompt'}
                </button>
              </div>
            </div>

            <div className="desktop-turn-card__param-grid">
              <div className="desktop-turn-card__param-item">
                <span className="desktop-turn-card__param-label">模型：</span>
                <span className="desktop-turn-card__param-value">{model.label}</span>
              </div>
              <div className="desktop-turn-card__param-item">
                <span className="desktop-turn-card__param-label">比例：</span>
                <span className="desktop-turn-card__param-value">{aspectRatio}</span>
              </div>
              {!isKreaModelId(modelId) && (
                <div className="desktop-turn-card__param-item">
                  <span className="desktop-turn-card__param-label">画质：</span>
                  <span className="desktop-turn-card__param-value">{qualityLabel}</span>
                </div>
              )}
              {!isVideo && (
                <div className="desktop-turn-card__param-item">
                  <span className="desktop-turn-card__param-label">张数：</span>
                  <span className="desktop-turn-card__param-value">{count} 张</span>
                </div>
              )}
              {isRunning && (
                <div className="desktop-turn-card__param-item">
                  <span className="desktop-turn-card__param-label">已用时：</span>
                  <span className="desktop-turn-card__param-value">{runElapsed}s</span>
                </div>
              )}
              {isQueued && (
                <div className="desktop-turn-card__param-item">
                  <span className="desktop-turn-card__param-label">已等待：</span>
                  <span className="desktop-turn-card__param-value">{waitElapsed}s</span>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="desktop-turn-card__content desktop-rendering-card__content">
          <div className="desktop-turn-card__actions desktop-rendering-card__actions-placeholder" aria-hidden="true" />
        </div>
      </div>
    </article>
  );
}
