import { useEffect, useState } from 'react';
import type { Asset, Job } from '../../types/domain';
import { modelById } from '../../config/creationModels';
import { JOB_STATUS_LABELS, JOB_TYPE_LABELS } from '../../config/presets';

function formatLocalTime(iso?: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function DesktopDetailsModal({
  open,
  job,
  asset,
  onClose,
}: {
  open: boolean;
  job: Job | null;
  asset: Asset | null;
  onClose: () => void;
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open || !job) return null;

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const rawPrompt =
    job.request_snapshot?.user_prompt
    || (job.input && 'user_prompt' in job.input && job.input.user_prompt ? String(job.input.user_prompt) : '')
    || (job.input && 'prompt' in job.input && job.input.prompt ? String(job.input.prompt) : '');

  const modelId =
    job.request_snapshot?.model_id
    || (job.input && 'model_id' in job.input && job.input.model_id ? String(job.input.model_id) : '');
  const modelLabel = modelId ? modelById(modelId).label : '—';
  const ratio =
    job.request_snapshot?.aspect_ratio
    || (job.input && 'aspect_ratio' in job.input && job.input.aspect_ratio ? String(job.input.aspect_ratio) : '—');
  const qualityRaw =
    job.request_snapshot?.quality
    ?? (job.input && 'quality' in job.input && job.input.quality ? String(job.input.quality) : '');
  const qualityLabel = qualityRaw === 'hd' ? '高画质' : qualityRaw === 'fast' ? '快速' : qualityRaw === 'standard' ? '标准' : '—';

  return (
    <div
      className="desktop-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="任务生成详情"
      data-testid="desktop-details-modal"
    >
      <div className="desktop-modal-panel">
        <header className="desktop-modal-header">
          <h2 className="desktop-modal-title">生成记录详情</h2>
          <button
            type="button"
            className="desktop-modal-close"
            onClick={onClose}
            aria-label="关闭详情"
          >
            ×
          </button>
        </header>

        <div className="desktop-modal-body">
          {rawPrompt && (
            <div className="desktop-details-prompt">
              <div className="desktop-details-prompt__head">
                <span className="desktop-details-key">提示词</span>
                <button
                  type="button"
                  className="desktop-btn desktop-btn--ghost desktop-btn--xs"
                  onClick={() => copyText('prompt', rawPrompt)}
                  data-testid="details-copy-prompt"
                >
                  {copiedKey === 'prompt' ? '已复制 ✓' : '复制提示词'}
                </button>
              </div>
              <p className="desktop-details-prompt__text">{rawPrompt}</p>
            </div>
          )}

          <div className="desktop-details-list">
            <div className="desktop-details-row">
              <span className="desktop-details-key">创作模型</span>
              <span className="desktop-details-val">{modelLabel}{modelId && modelLabel !== modelId ? ` (${modelId})` : ''}</span>
            </div>

            <div className="desktop-details-row">
              <span className="desktop-details-key">任务类型</span>
              <span className="desktop-details-val">{JOB_TYPE_LABELS[job.type] ?? job.type}</span>
            </div>

            <div className="desktop-details-row">
              <span className="desktop-details-key">生成状态</span>
              <span className="desktop-details-val">{JOB_STATUS_LABELS[job.status] ?? job.status}</span>
            </div>

            <div className="desktop-details-row">
              <span className="desktop-details-key">画面比例</span>
              <span className="desktop-details-val">{ratio}</span>
            </div>

            <div className="desktop-details-row">
              <span className="desktop-details-key">输出画质</span>
              <span className="desktop-details-val">{qualityLabel}</span>
            </div>

            <div className="desktop-details-row">
              <span className="desktop-details-key">创建时间</span>
              <span className="desktop-details-val">{formatLocalTime(job.created_at)}</span>
            </div>

            <div className="desktop-details-row">
              <span className="desktop-details-key">完成时间</span>
              <span className="desktop-details-val">{formatLocalTime(job.updated_at)}</span>
            </div>

            <div className="desktop-details-row">
              <span className="desktop-details-key">任务 ID</span>
              <div className="desktop-details-value-row">
                <code className="desktop-details-code">{job.job_id}</code>
                <button
                  type="button"
                  className="desktop-btn desktop-btn--ghost desktop-btn--xs"
                  onClick={() => copyText('job_id', job.job_id)}
                >
                  {copiedKey === 'job_id' ? '已复制 ✓' : '复制'}
                </button>
              </div>
            </div>

            {asset && (
              <div className="desktop-details-row">
                <span className="desktop-details-key">资产 ID</span>
                <div className="desktop-details-value-row">
                  <code className="desktop-details-code">{asset.asset_id}</code>
                  <button
                    type="button"
                    className="desktop-btn desktop-btn--ghost desktop-btn--xs"
                    onClick={() => copyText('asset_id', asset.asset_id)}
                  >
                    {copiedKey === 'asset_id' ? '已复制 ✓' : '复制'}
                  </button>
                </div>
              </div>
            )}

            {job.error && (
              <div className="desktop-details-row desktop-details-row--error">
                <span className="desktop-details-key">错误信息</span>
                <span className="desktop-details-val desktop-details-val--error">{job.error}</span>
              </div>
            )}
          </div>

          <details className="desktop-details-json-details">
            <summary className="desktop-details-json-summary">查看原始请求 JSON</summary>
            <pre className="desktop-details-json-pre">
              {JSON.stringify(job.input, null, 2)}
            </pre>
          </details>
        </div>

        <footer className="desktop-modal-footer">
          <button
            type="button"
            className="desktop-btn desktop-btn--secondary desktop-btn--sm"
            onClick={onClose}
          >
            关闭
          </button>
        </footer>
      </div>
    </div>
  );
}
