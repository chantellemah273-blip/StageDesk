import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Job, JobStatus } from '../types/domain';
import { useJobs } from '../hooks/useJobs';
import { GENERATION_PHASE_LABELS, useGenerationStatus } from '../hooks/useGenerationStatus';
import { useBackend } from '../context/BackendContext';
import { useToast } from '../context/ToastContext';
import { JOB_TYPE_LABELS } from '../config/presets';
import { PageHeader } from '../components/common/PageHeader';
import { AssetThumb } from '../components/common/AssetThumb';
import { StatusBadge } from '../components/common/StatusBadge';
import { formatTime } from '../utils/format';
import { generationError } from '../utils/generationError';

type Filter = 'all' | JobStatus;

const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'running', label: '进行中' },
  { value: 'queued', label: '排队中' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'cancelled', label: '已取消' },
];

function sourceAssetIdOf(job: Job): string | undefined {
  return 'source_asset_id' in job.input ? job.input.source_asset_id : undefined;
}

function promptOf(job: Job): string {
  if ('prompt' in job.input) return job.input.prompt;
  if ('text' in job.input) return job.input.text;
  if ('scale' in job.input) return `放大 ${job.input.scale}×`;
  return '';
}

export function TaskListPage() {
  const adapter = useBackend();
  const { jobs, error, refresh, cancel, retry } = useJobs();
  const hasActiveJobs = jobs.some((j) => j.status === 'running' || j.status === 'queued');
  const runtimeStatus = useGenerationStatus(hasActiveJobs);
  const retrySupported = adapter.capabilities?.retry_job !== false;
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>('all');
  const visible = filter === 'all' ? jobs : jobs.filter((job) => job.status === filter);

  return (
    <main className="page task-page">
      <PageHeader title="任务" backTo="/work" />
      {error && (
        <p role="alert">
          任务加载失败：{error}
          <button className="btn" onClick={() => void refresh()}>
            重新加载
          </button>
        </p>
      )}
      <div className="chip-row">
        {FILTERS.map((item) => (
          <button
            key={item.value}
            type="button"
            className={`chip${filter === item.value ? ' is-selected' : ''}`}
            onClick={() => setFilter(item.value)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="task-list" data-testid="task-list">
        {visible.map((job) => {
          const sourceId = sourceAssetIdOf(job);
          const cancellable = job.status === 'queued' || job.status === 'running';
          const retriable = job.status === 'failed' || job.status === 'cancelled';
          const live =
            job.status === 'running'
              ? runtimeStatus.active.find((r) => r.job_id === job.job_id)
              : undefined;
          const livePct =
            live && live.total && live.step > 0
              ? Math.min(99, Math.max(1, Math.round((live.step / live.total) * 100)))
              : 0;
          const pct = livePct || job.progress;
          const phaseText = live
            ? `${GENERATION_PHASE_LABELS[live.phase] || '正在生成'}${live.total && live.step ? ` · ${live.step}/${live.total}` : ''}`
            : job.status === 'queued' && (job.priority ?? 0) >= 100 ? '优先重抽' : null;
          return (
            <article key={job.job_id} className="task-card" data-testid="task-card">
              <div className="task-card__head">
                <span className="task-card__type">{JOB_TYPE_LABELS[job.type] ?? job.type}</span>
                <StatusBadge status={job.status} />
                <span className="task-card__time">{formatTime(job.created_at)}</span>
              </div>

              <p className="task-card__prompt">{promptOf(job)}</p>

              {(sourceId || job.output_asset_ids.length > 0) && (
                <div className="task-card__media">
                  {sourceId && (
                    <div className="task-card__asset">
                      <span className="muted">输入</span>
                      <AssetThumb assetId={sourceId} size="small" />
                    </div>
                  )}
                  {job.output_asset_ids.map((assetId) => (
                    <div key={assetId} className="task-card__asset">
                      <span className="muted">输出</span>
                      <AssetThumb assetId={assetId} size="small" />
                    </div>
                  ))}
                </div>
              )}

              {(job.status === 'queued' || job.status === 'running') && (
                <div className="task-card__live-progress">
                  {phaseText && <span className="task-card__phase">{phaseText}</span>}
                  <div className={`progress${pct > 0 ? '' : ' progress--indeterminate'}`}>
                    <div className="progress__bar" style={{ width: `${Math.max(pct, 8)}%` }} />
                  </div>
                </div>
              )}
              {job.status === 'failed' && job.error && (
                <p className="task-card__error">{generationError(job.error)}</p>
              )}

              <div className="task-card__actions">
                {retriable && ['generate_image', 'edit_image', 'generate_video'].includes(job.type) && (
                  <Link className="btn btn--ghost btn--small" to={`/work?job=${encodeURIComponent(job.job_id)}`}>
                    重新编辑
                  </Link>
                )}
                {cancellable && (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    onClick={() => {
                      void cancel(job.job_id)
                        .then((result) => {
                          toast.show(result?.status === 'cancelled' ? '已停止任务' : '任务未取消');
                        })
                        .catch(() => toast.show('取消失败'));
                    }}
                  >
                    停止生成
                  </button>
                )}
                {retriable && retrySupported && (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    onClick={() => {
                      void retry(job.job_id)
                        .then((created) => {
                          toast.show(created ? '已重新提交任务' : '当前后端不支持重试');
                        })
                        .catch((err) =>
                          toast.show(generationError(err instanceof Error ? err.message : ''), 'error'),
                        );
                    }}
                  >
                    再次生成
                  </button>
                )}
                {job.status === 'completed' && (
                  <span className="muted">任务已完成 · 输出已入素材库</span>
                )}
              </div>
            </article>
          );
        })}
        {visible.length === 0 && <p className="empty">当前筛选条件下没有任务</p>}
      </div>
    </main>
  );
}
