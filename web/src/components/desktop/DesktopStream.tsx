import { isCanvasJob } from '../../hooks/useCreationConversations';
import { useMemo } from 'react';
import { jobOutputKind, type Asset, type Job } from '../../types/domain';
import { DesktopRenderingCard } from './DesktopRenderingCard';
import { DesktopTurnCard } from './DesktopTurnCard';
import { useDeletedAssetIds } from '../../utils/assetChanges';
import { ThumbImage } from '../common/ThumbImage';

/**
 * Plans which assets correspond to which completed jobs.
 * Uses primary source job.output_asset_ids, and gracefully falls back to
 * matching recent assets by creation timestamp for legacy rows.
 */
function planJobOutputs(jobs: Job[], recentAssets: Asset[]): Map<string, string[]> {
  const plan = new Map<string, string[]>();
  const claimed = new Set<string>();
  const ordered = [...jobs].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

  for (const job of ordered) {
    if (job.output_asset_ids && job.output_asset_ids.length > 0) {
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
    if (candidates.length !== 1) continue;
    const chosen = candidates[0]!.asset_id;
    claimed.add(chosen);
    plan.set(job.job_id, [chosen]);
  }
  return plan;
}

export function DesktopStream({
  jobs: incomingJobs,
  recentAssets: incomingAssets,
  onExpandMedia,
  onReEdit,
  onRegenerate,
  onMakeVideo,
  onEditImage,
  onUseAsReference,
  onUpscale,
  onSaveMedia,
  onViewDetails,
  onDeleteRecord,
  onCancelJob,
  onRetryJob,
  onSelectInspiration: _onSelectInspiration,
}: {
  jobs: Job[];
  recentAssets: Asset[];
  onExpandMedia: (asset: Asset) => void;
  onReEdit: (job: Job, asset: Asset | null) => void;
  onRegenerate: (job: Job) => Promise<void>;
  onMakeVideo: (asset: Asset) => void;
  onEditImage: (asset: Asset) => void;
  onUseAsReference: (asset: Asset) => void;
  onUpscale: (assetId: string, scale?: 2 | 4, kind?: 'image' | 'video') => Promise<void>;
  onSaveMedia: (asset: Asset) => Promise<void>;
  onViewDetails: (job: Job, asset: Asset | null) => void;
  onDeleteRecord: (job: Job) => void;
  onCancelJob: (jobId: string) => Promise<void>;
  onRetryJob?: (job: Job) => Promise<void>;
  onSelectInspiration?: (prompt: string) => void;
}) {
  const deleted = useDeletedAssetIds();
  const jobs = useMemo(() => incomingJobs.filter(j => !isCanvasJob(j)
    && !(j.status === 'completed' && j.output_asset_ids?.length && j.output_asset_ids.every(id => deleted.has(id) || j.retired_output_asset_ids?.includes(id))))
    .map(j => ({ ...j, retired_output_asset_ids: [...(j.retired_output_asset_ids || []), ...(j.output_asset_ids || []).filter(id => deleted.has(id))] })), [incomingJobs, deleted]);
  const recentAssets = useMemo(() => incomingAssets.filter(a => !a.missing && !deleted.has(a.asset_id) && a.origin_type !== 'canvas'), [incomingAssets, deleted]);
  const plan = useMemo(() => planJobOutputs(jobs, recentAssets), [jobs, recentAssets]);

  const queuedJobsInOrder = useMemo(() => {
    return jobs
      .filter((j) => j.status === 'queued')
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }, [jobs]);

  const queuePositionMap = useMemo(() => {
    const map = new Map<string, number>();
    queuedJobsInOrder.forEach((j, index) => {
      map.set(j.job_id, index + 1);
    });
    return map;
  }, [queuedJobsInOrder]);

  const recentGallery = useMemo(() => recentAssets.slice(0, 6), [recentAssets]);
  const visibleJobs = jobs.filter(job => job.status !== 'cancelled');

  if (visibleJobs.length === 0) {
    return (
      <div
        className={`desktop-stream-empty desktop-launchpad${recentGallery.length === 0 ? ' desktop-launchpad--minimal' : ''}`}
        data-testid="desktop-stream-empty"
      >
        <div className="desktop-stream-empty__hero">
          <h2 className="desktop-stream-empty__title">今天想创作什么？</h2>
        </div>

        {recentGallery.length > 0 && (
          <div className="desktop-launchpad__section">
            <div className="desktop-launchpad__section-head">
              <span>近期作品速览</span>
            </div>
            <div className="desktop-launchpad__recent-grid">
              {recentGallery.map((asset) => (
                <div
                  key={asset.asset_id}
                  className="desktop-launchpad__recent-item"
                  onClick={() => onExpandMedia(asset)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onExpandMedia(asset);
                    }
                  }}
                >
                  {asset.kind === 'video' ? (
                    <video
                      src={asset.url}
                      poster={asset.thumb_url && asset.thumb_url !== asset.url ? asset.thumb_url : undefined}
                      muted
                      playsInline
                      preload="metadata"
                      className="desktop-launchpad__recent-media"
                    />
                  ) : asset.kind === 'audio' ? (
                    <span className="desktop-launchpad__recent-media" aria-label={asset.title}>♪</span>
                  ) : (
                    <ThumbImage
                      src={asset.thumb_url || asset.url}
                      fallbackSrc={asset.url}
                      alt={asset.title}
                      loading="lazy"
                      className="desktop-launchpad__recent-media"
                    />
                  )}
                  <div className="desktop-launchpad__recent-overlay">
                    <span className="desktop-launchpad__recent-kind">
                      {asset.kind === 'video' ? '视频' : asset.kind === 'audio' ? '音频' : '图片'}
                    </span>
                    {asset.kind === 'image' && (
                      <button
                        type="button"
                        className="desktop-launchpad__recent-ref"
                        onClick={(e) => {
                          e.stopPropagation();
                          onUseAsReference(asset);
                        }}
                      >
                        设为参考
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  const layoutMode: 'spotlight' | 'grid' = visibleJobs.length >= 2 ? 'grid' : 'spotlight';

  return (
    <div
      className={`desktop-stream desktop-stream--${layoutMode}`}
      data-layout={layoutMode}
      data-testid="desktop-stream"
    >
      {visibleJobs.map((job) => {
        const isQueuedOrRunning = job.status === 'queued' || job.status === 'running';

        if (isQueuedOrRunning || job.status === 'failed') {
          return (
            <DesktopRenderingCard
              key={job.job_id}
              job={job}
              layout={layoutMode}
              queuePosition={queuePositionMap.get(job.job_id)}
              totalQueued={queuedJobsInOrder.length}
              onCancel={onCancelJob}
              onRetry={onRetryJob}
              onReEdit={
                ['generate_image', 'edit_image', 'generate_video'].includes(job.type)
                  ? () => onReEdit(job, null)
                  : undefined
              }
            />
          );
        }

        if (job.status === 'completed') {
          const assetIds = plan.get(job.job_id) ?? [];
          const primaryId = assetIds[0] ?? null;
          const matchedAsset = recentAssets.find((a) => a.asset_id === primaryId) ?? null;
          const outputAssets = assetIds
            .map((id) => recentAssets.find((a) => a.asset_id === id))
            .filter((a): a is Asset => Boolean(a));

          return (
            <DesktopTurnCard
              key={job.job_id}
              job={job}
              layout={layoutMode}
              assetId={primaryId}
              cachedAsset={matchedAsset}
              outputAssets={outputAssets}
              onExpandMedia={onExpandMedia}
              onReEdit={onReEdit}
              onRegenerate={onRegenerate}
              onMakeVideo={onMakeVideo}
              onEditImage={onEditImage}
              onUseAsReference={onUseAsReference}
              onUpscale={onUpscale}
              onSaveMedia={onSaveMedia}
              onViewDetails={onViewDetails}
              onDeleteRecord={record => onDeleteRecord({ ...record, output_asset_ids: assetIds })}
            />
          );
        }

        return null;
      })}
    </div>
  );
}
