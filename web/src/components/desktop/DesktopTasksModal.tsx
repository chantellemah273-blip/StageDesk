import { useEffect, useMemo, useState } from 'react';
import type { Job } from '../../types/domain';

type FilterTab = 'all' | 'running' | 'queued' | 'completed' | 'failed';

export function DesktopTasksModal({
  isOpen,
  onClose,
  jobs,
  onCancelJob,
  onRetryJob,
  onViewResult,
}: {
  isOpen: boolean;
  onClose: () => void;
  jobs: Job[];
  onCancelJob: (jobId: string) => Promise<void>;
  onRetryJob?: (job: Job) => Promise<void>;
  onViewResult?: (job: Job) => void;
}) {
  const [activeTab, setActiveTab] = useState<FilterTab>('all');

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Compute queued FIFO order for accurate position numbers
  const queuedOrderMap = useMemo(() => {
    const map = new Map<string, number>();
    const queued = jobs
      .filter((j) => j.status === 'queued')
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    queued.forEach((j, idx) => map.set(j.job_id, idx + 1));
    return map;
  }, [jobs]);

  // Counts by status
  const runningJobs = useMemo(() => jobs.filter((j) => j.status === 'running'), [jobs]);
  const queuedJobs = useMemo(() => jobs.filter((j) => j.status === 'queued'), [jobs]);
  const completedJobs = useMemo(() => jobs.filter((j) => j.status === 'completed'), [jobs]);
  const failedJobs = useMemo(() => jobs.filter((j) => j.status === 'failed'), [jobs]);

  const filteredJobs = useMemo(() => {
    switch (activeTab) {
      case 'running':
        return runningJobs;
      case 'queued':
        return queuedJobs;
      case 'completed':
        return completedJobs;
      case 'failed':
        return failedJobs;
      default:
        // 'all': running first, queued second, then others by created_at DESC
        return [...jobs].sort((a, b) => {
          const rank = (st: string) => (st === 'running' ? 0 : st === 'queued' ? 1 : 2);
          const diff = rank(a.status) - rank(b.status);
          if (diff !== 0) return diff;
          return Date.parse(b.created_at) - Date.parse(a.created_at);
        });
    }
  }, [activeTab, jobs, runningJobs, queuedJobs, completedJobs, failedJobs]);

  if (!isOpen) return null;

  const typeIconLabel = (type: string) => {
    switch (type) {
      case 'generate_image':
        return { icon: '🎨', label: '文生图' };
      case 'edit_image':
        return { icon: '🖼️', label: '改图' };
      case 'generate_video':
        return { icon: '🎬', label: '视频' };
      case 'add_video_audio':
        return { icon: '♪', label: '视频配音' };
      case 'upscale':
        return { icon: '🔍', label: '超分' };
      default:
        return { icon: '⚡', label: '生成' };
    }
  };

  const formatTime = (iso: string) => {
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      return '';
    }
  };

  return (
    <div className="desktop-modal-backdrop" onClick={onClose} data-testid="desktop-tasks-modal">
      <div
        className="desktop-modal-card desktop-tasks-modal-card"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="统一任务队列"
      >
        {/* Header */}
        <div className="desktop-modal-header">
          <div className="desktop-tasks-modal__header-title">
            <h2>统一生成任务队列</h2>
            <span className="desktop-tasks-modal__badge">GPU 单卡串行 · FIFO 调度</span>
          </div>
          <button
            type="button"
            className="desktop-modal-close"
            onClick={onClose}
            aria-label="关闭"
            data-testid="desktop-tasks-modal-close"
          >
            ×
          </button>
        </div>

        {/* Status Tabs */}
        <div className="desktop-tasks-tabs" role="tablist">
          <button
            type="button"
            className={`desktop-tasks-tab ${activeTab === 'all' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('all')}
          >
            全部 ({jobs.length})
          </button>
          <button
            type="button"
            className={`desktop-tasks-tab ${activeTab === 'running' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('running')}
          >
            正在生成 ({runningJobs.length})
          </button>
          <button
            type="button"
            className={`desktop-tasks-tab ${activeTab === 'queued' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('queued')}
          >
            排队中 ({queuedJobs.length})
          </button>
          <button
            type="button"
            className={`desktop-tasks-tab ${activeTab === 'completed' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('completed')}
          >
            已完成 ({completedJobs.length})
          </button>
          <button
            type="button"
            className={`desktop-tasks-tab ${activeTab === 'failed' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('failed')}
          >
            失败 ({failedJobs.length})
          </button>
        </div>

        {/* Task List Body */}
        <div className="desktop-tasks-list" data-testid="desktop-tasks-list">
          {filteredJobs.length === 0 ? (
            <div className="desktop-tasks-empty">
              <span className="desktop-tasks-empty__icon">📭</span>
              <p>暂无此类任务</p>
            </div>
          ) : (
            filteredJobs.map((job) => {
              const { icon, label } = typeIconLabel(job.type);
              const prompt =
                job.input && 'prompt' in job.input && typeof job.input.prompt === 'string'
                  ? job.input.prompt
                  : '无描述';
              const queueNum = queuedOrderMap.get(job.job_id);

              return (
                <div
                  key={job.job_id}
                  className={`desktop-task-row desktop-task-row--${job.status}`}
                  data-testid="desktop-task-row"
                >
                  <div className="desktop-task-row__kind">
                    <span className="desktop-task-row__kind-icon">{icon}</span>
                    <span className="desktop-task-row__kind-name">{label}</span>
                  </div>

                  <div className="desktop-task-row__main">
                    <div className="desktop-task-row__prompt" title={prompt}>
                      {prompt.length > 38 ? `${prompt.slice(0, 36)}…` : prompt}
                    </div>
                    <div className="desktop-task-row__meta">
                      <span className="desktop-task-row__time">{formatTime(job.created_at)}</span>
                      {job.input && 'model_id' in job.input && (
                        <span className="desktop-task-row__model">
                          {String(job.input.model_id)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="desktop-task-row__status">
                    {job.status === 'running' && (
                      <span className="desktop-status-pill is-running">
                        <span className="desktop-status-pill__dot is-pulsing" />
                        生成中 {job.progress > 0 ? `${Math.round(job.progress)}%` : ''}
                      </span>
                    )}
                    {job.status === 'queued' && (
                      <span className="desktop-status-pill is-queued">
                        <span className="desktop-status-pill__dot" />
                        排队中 · #{queueNum || 1}
                      </span>
                    )}
                    {job.status === 'completed' && (
                      <span className="desktop-status-pill is-completed">✓ 已完成</span>
                    )}
                    {job.status === 'failed' && (
                      <span className="desktop-status-pill is-failed">✕ 失败</span>
                    )}
                    {job.status === 'cancelled' && (
                      <span className="desktop-status-pill is-cancelled">已取消</span>
                    )}
                  </div>

                  <div className="desktop-task-row__actions">
                    {job.status === 'queued' && (
                      <button
                        type="button"
                        className="desktop-btn desktop-btn--ghost desktop-btn--sm"
                        onClick={() => void onCancelJob(job.job_id)}
                        data-testid="task-action-cancel"
                      >
                        取消
                      </button>
                    )}
                    {job.status === 'running' && (
                      <button
                        type="button"
                        className="desktop-btn desktop-btn--ghost desktop-btn--sm"
                        onClick={() => void onCancelJob(job.job_id)}
                        data-testid="task-action-stop"
                      >
                        停止
                      </button>
                    )}
                    {job.status === 'completed' && (
                      <button
                        type="button"
                        className="desktop-btn desktop-btn--ghost desktop-btn--sm"
                        onClick={() => {
                          onClose();
                          onViewResult?.(job);
                        }}
                        data-testid="task-action-view"
                      >
                        查看结果
                      </button>
                    )}
                    {job.status === 'failed' && onRetryJob && (
                      <button
                        type="button"
                        className="desktop-btn desktop-btn--primary desktop-btn--sm"
                        onClick={() => void onRetryJob(job)}
                        data-testid="task-action-retry"
                      >
                        重试
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
