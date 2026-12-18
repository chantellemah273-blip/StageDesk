import { useMediaDoublePreview } from '../../hooks/useMediaDoublePreview';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { jobOutputKind, type Asset, type Job } from '../../types/domain';
import { useAsset } from '../../hooks/useAsset';
import { isKreaModelId } from '../work/KreaLoraControls';
import { getModelCapabilities, modelById } from '../../config/creationModels';

export interface GenerationTurnData {
  job: Job;
  assetId: string | null;
  asset?: Asset | null;
}

export function DesktopTurnCard({
  job,
  assetId,
  cachedAsset,
  outputAssets = [],
  layout = 'spotlight',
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
}: {
  job: Job;
  assetId: string | null;
  cachedAsset?: Asset | null;
  outputAssets?: Asset[];
  layout?: 'spotlight' | 'grid';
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
}) {
  const resolvedAsset = useAsset(cachedAsset ? undefined : assetId ?? undefined);
  const asset = cachedAsset ?? resolvedAsset;
  const preview = useMediaDoublePreview(event => {
    if ((event.target as HTMLElement).closest('button')) return;
    const id = (event.target as HTMLElement).closest<HTMLElement>('[data-preview-id]')?.dataset.previewId;
    const media = id ? outputAssets.find(item => item.asset_id === id) : asset;
    if (media) onExpandMedia(media);
  });

  const [promptExpanded, setPromptExpanded] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [upscaling, setUpscaling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);

  const moreMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [moreMenuOpen]);

  const fullPrompt =
    job.input && 'prompt' in job.input && typeof job.input.prompt === 'string'
      ? job.input.prompt
      : '';
  const promptSummary = fullPrompt || '无提示词描述';
  const isLongPrompt = fullPrompt.length > 32;
  const workTitle = isLongPrompt ? fullPrompt.split(/[，。！？\n]/)[0].slice(0, 28) : promptSummary;

  const modelId = (job.input && 'model_id' in job.input && job.input.model_id) || 'qwen21_stock_t2i';
  const model = modelById(modelId);
  const aspectRatio =
    (job.input && 'aspect_ratio' in job.input && job.input.aspect_ratio) || '3:4';
  const quality = (job.input && 'quality' in job.input && job.input.quality) || 'standard';
  const qualityLabel = quality === 'hd' ? '高画质' : quality === 'fast' ? '快速' : '标准';
  const count = (job.input && 'count' in job.input && job.input.count) || 1;

  const durationSec = useMemo(() => {
    const start = Date.parse(job.created_at);
    const finish = Date.parse(job.updated_at);
    if (Number.isFinite(start) && Number.isFinite(finish) && finish >= start) {
      const diff = Math.round((finish - start) / 1000);
      return diff > 0 ? `${diff}s` : '1s';
    }
    return null;
  }, [job.created_at, job.updated_at]);

  const isVideo = jobOutputKind(job) === 'video' || asset?.kind === 'video';

  const metaSummary = [
    model.shortLabel,
    aspectRatio,
    isKreaModelId(modelId) || !getModelCapabilities(modelId).quality ? null : qualityLabel,
    job.input && 'loras' in job.input && job.input.loras?.length ? 'LoRA' : null,
    durationSec,
  ]
    .filter(Boolean)
    .join(' · ');

  const handleCopyPrompt = useCallback(() => {
    if (!fullPrompt) return;
    void navigator.clipboard?.writeText(fullPrompt);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [fullPrompt]);

  const handleRegenerate = async () => {
    if (regenerating) return;
    setRegenerating(true);
    try {
      await onRegenerate(job);
    } finally {
      setRegenerating(false);
    }
  };

  const handleUpscale = async (scale: 2 | 4 = 2) => {
    if (!assetId || upscaling) return;
    setUpscaling(true);
    try {
      await onUpscale(assetId, scale, isVideo ? 'video' : 'image');
    } finally {
      setUpscaling(false);
    }
  };

  const handleSave = async () => {
    if (!asset || saving) return;
    setSaving(true);
    setMoreMenuOpen(false);
    try {
      await onSaveMedia(asset);
    } finally {
      setSaving(false);
    }
  };

  const isMulti = outputAssets.length > 1;

  return (
    <article
      className={`desktop-turn-card desktop-turn-card--${layout}${isMulti ? ' desktop-turn-card--multi' : ''}`}
      data-history-id={job.job_id}
      data-testid="desktop-turn-card"
    >
      {/* 1. Meta & Expandable Parameters (DOM-first for accessibility & reading order; CSS Grid/Order arranges visually) */}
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
          {layout === 'spotlight' && !promptExpanded && (
            <div className="desktop-turn-card__spotlight-chips">
              <span className="desktop-turn-card__spec-chip">{model.label}</span>
              <span className="desktop-turn-card__spec-chip">{aspectRatio}</span>
              {!isKreaModelId(modelId) && (
                <span className="desktop-turn-card__spec-chip">{qualityLabel}</span>
              )}
              {durationSec && <span className="desktop-turn-card__spec-chip">耗时 {durationSec}</span>}
              {fullPrompt && (
                <button
                  type="button"
                  className="desktop-turn-card__spec-chip desktop-turn-card__spec-chip--btn"
                  onClick={handleCopyPrompt}
                >
                  {copied ? '已复制 ✓' : '复制提示词'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Collapsible Prompt & Parameters Panel */}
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
            {durationSec && (
              <div className="desktop-turn-card__param-item">
                <span className="desktop-turn-card__param-label">耗时：</span>
                <span className="desktop-turn-card__param-value">{durationSec}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 2. Visual Hero Media / Multi Grid */}
      <div className="desktop-turn-card__hero" data-testid="turn-card-hero" {...preview} style={{ touchAction: 'manipulation' }}>
        {asset?.missing || ((job.retired_output_asset_ids?.length ?? 0) > 0 && outputAssets.length === 0 && !asset) ? (
          <div className="desktop-turn-card__media-empty" data-testid="turn-card-image-deleted">
            <span>图片已删除</span>
          </div>
        ) : isMulti ? (
          <div className="desktop-turn-card__grid" data-count={outputAssets.length} data-testid="turn-card-grid">
            {outputAssets.map((item, idx) => (
              <div
                key={item.asset_id}
                data-preview-id={item.asset_id}
                className="desktop-turn-card__grid-item"
                onClick={() => onExpandMedia(item)}
                title="点击放大查看"
              >
                <img
                  src={item.url}
                  alt={item.title || `${promptSummary} (${idx + 1})`}
                  className="desktop-turn-card__img"
                  loading="lazy"
                  data-testid={idx === 0 ? 'turn-card-image' : undefined}
                />
                <div className="desktop-turn-card__media-hover">
                  <span className="desktop-turn-card__hover-badge">放大查看</span>
                </div>
              </div>
            ))}
          </div>
        ) : asset ? (
          isVideo ? (
            <div className="desktop-turn-card__media-container desktop-turn-card__media-container--video">
              <video
                src={asset.url}
                poster={asset.poster_url ?? (asset.thumb_url && asset.thumb_url !== asset.url ? asset.thumb_url : undefined)}
                width={asset.width ?? undefined}
                height={asset.height ?? undefined}
                controls
                controlsList="nofullscreen"
                playsInline
                preload="metadata"
                className="desktop-turn-card__video"
                data-testid="turn-card-video"
              />
            </div>
          ) : (
            <div
              className={`desktop-turn-card__media-container ${imageLoaded ? 'is-revealed' : 'is-loading'}`}
              onClick={() => onExpandMedia(asset)}
              title="点击查看大图"
              data-testid="turn-card-media-wrap"
            >
              <img
                src={asset.url}
                alt={asset.title || promptSummary}
                className="desktop-turn-card__img"
                loading="lazy"
                onLoad={() => setImageLoaded(true)}
                data-testid="turn-card-image"
              />
              {/* Floating quick-action dock on hover */}
              <div className="desktop-turn-card__media-hover">
                <div
                  className="desktop-turn-card__hover-dock"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="desktop-turn-card__hover-pill"
                    onClick={() => onUseAsReference(asset)}
                    title="作为参考图继续创作"
                  >
                    参考
                  </button>
                  <button
                    type="button"
                    className="desktop-turn-card__hover-pill"
                    onClick={() => onEditImage(asset)}
                    title="基于此图改图"
                  >
                    改图
                  </button>
                  <button
                    type="button"
                    className="desktop-turn-card__hover-pill"
                    onClick={() => onMakeVideo(asset)}
                    title="以此图为首帧生成视频"
                  >
                    视频
                  </button>
                </div>
              </div>
            </div>
          )
        ) : (
          <div className="desktop-turn-card__media-empty">
            <span>素材加载中…</span>
          </div>
        )}
      </div>

      {/* 3. Action Row */}
      <div className="desktop-turn-card__content">
          <div className="desktop-turn-card__actions" data-testid="turn-card-actions">
            {(job.type === 'generate_image' || job.type === 'edit_image' || job.type === 'generate_video') && (
              <button
                type="button"
                className="desktop-btn desktop-btn--secondary desktop-btn--sm"
                onClick={() => onReEdit(job, asset)}
                data-testid="turn-card-reedit"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="desktop-btn__icon"
                >
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                </svg>
                重新编辑
              </button>
            )}

            <button
              type="button"
              className="desktop-btn desktop-btn--secondary desktop-btn--sm"
              onClick={() => void handleRegenerate()}
              disabled={regenerating}
              data-testid="turn-card-regenerate"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`desktop-btn__icon ${regenerating ? 'is-spinning' : ''}`}
              >
                <polyline points="23 4 23 10 17 10" />
                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
              </svg>
              {regenerating ? '正在生成…' : '再次生成'}
            </button>

            <div className="desktop-turn-card__tools" role="group" aria-label="图片工具">
              {asset && (
                <button
                  type="button"
                  className="desktop-image-tool"
                  data-testid="turn-card-action-save"
                  title="下载原文件"
                  aria-label="下载原文件"
                  disabled={saving}
                  onClick={() => void handleSave()}
                >
                  <svg viewBox="0 0 24 24">
                    <path d="M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5" />
                  </svg>
                </button>
              )}

              <div
                className="desktop-dropdown"
                ref={moreMenuRef}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setMoreMenuOpen(false);
                    moreMenuRef.current?.querySelector('button')?.focus();
                  }
                }}
              >
                <button
                  type="button"
                  className={`desktop-btn desktop-btn--secondary desktop-btn--sm ${moreMenuOpen ? 'is-open' : ''}`}
                  onClick={() => setMoreMenuOpen((prev) => !prev)}
                  data-testid="turn-card-more-dropdown"
                  title="更多操作"
                  aria-label="更多操作"
                  aria-haspopup="menu"
                  aria-expanded={moreMenuOpen}
                >
                  <span>···</span>
                </button>

                {moreMenuOpen && (
                  <div className="desktop-dropdown__menu desktop-dropdown__menu--right" role="menu">
                    {asset?.kind === 'image' && (
                      <>
                        <button
                          type="button"
                          className="desktop-dropdown__item"
                          role="menuitem"
                          data-testid="turn-card-action-edit"
                          onClick={() => {
                            onEditImage(asset);
                            setMoreMenuOpen(false);
                          }}
                        >
                          修改这张图
                        </button>
                        <button
                          type="button"
                          className="desktop-dropdown__item"
                          role="menuitem"
                          data-testid="turn-card-action-reference"
                          onClick={() => {
                            onUseAsReference(asset);
                            setMoreMenuOpen(false);
                          }}
                        >
                          用作参考
                        </button>
                      </>
                    )}
                    {assetId && (
                      <>
                        <button
                          type="button"
                          className="desktop-dropdown__item"
                          role="menuitem"
                          disabled={upscaling}
                          onClick={() => {
                            void handleUpscale(2);
                            setMoreMenuOpen(false);
                          }}
                          data-testid="turn-card-action-upscale"
                        >
                          高清增强 (2×)
                        </button>
                        <button
                          type="button"
                          className="desktop-dropdown__item"
                          role="menuitem"
                          disabled={upscaling}
                          onClick={() => {
                            void handleUpscale(4);
                            setMoreMenuOpen(false);
                          }}
                          data-testid="turn-card-action-upscale-4x"
                        >
                          高清增强 (4×)
                        </button>
                      </>
                    )}
                    {asset?.kind === 'image' && (
                      <button
                        type="button"
                        className="desktop-dropdown__item"
                        role="menuitem"
                        onClick={() => {
                          onMakeVideo(asset);
                          setMoreMenuOpen(false);
                        }}
                        data-testid="turn-card-action-video"
                      >
                        做视频
                      </button>
                    )}

                    <button
                      type="button"
                      className="desktop-dropdown__item"
                      role="menuitem"
                      onClick={() => {
                        onViewDetails(job, asset);
                        setMoreMenuOpen(false);
                      }}
                      data-testid="turn-card-action-details"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="desktop-dropdown__item-svg"
                        aria-hidden="true"
                      >
                        <circle cx="12" cy="12" r="9" />
                        <line x1="12" y1="16" x2="12" y2="12" />
                        <line x1="12" y1="8" x2="12.01" y2="8" />
                      </svg>
                      <span>查看详情</span>
                    </button>

                    <div className="desktop-dropdown__divider" />

                    <button
                      type="button"
                      className="desktop-dropdown__item desktop-dropdown__item--danger"
                      role="menuitem"
                      onClick={() => {
                        onDeleteRecord(job);
                        setMoreMenuOpen(false);
                      }}
                      data-testid="turn-card-action-delete"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="desktop-dropdown__item-svg"
                        aria-hidden="true"
                      >
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                        <path d="M10 11v6M14 11v6" />
                      </svg>
                      <span>从创作记录移除</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </article>
  );
}
