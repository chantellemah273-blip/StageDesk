import { useMediaDoublePreview } from '../hooks/useMediaDoublePreview';
import { Lightbox } from '../components/common/Lightbox';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Asset, AssetDeletionInfo, Job } from '../types/domain';
import { useBackend } from '../context/BackendContext';
import { useToast } from '../context/ToastContext';
import { UPSCALE_FACTORS } from '../config/presets';
import { DesktopBrandHeader } from '../components/desktop/DesktopBrand';
import { PageHeader } from '../components/common/PageHeader';
import { AssetThumb } from '../components/common/AssetThumb';
import { BottomSheet } from '../components/common/BottomSheet';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { SegmentedControl } from '../components/common/SegmentedControl';
import { formatDuration } from '../utils/format';
import { subscribeAssetDeletions } from '../utils/assetChanges';
import { downloadAsset } from '../utils/download';

type Tab = 'all' | 'image' | 'video' | 'audio' | 'favorite';

const ALL_TABS: { value: Tab; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
  { value: 'audio', label: '音频' },
  { value: 'favorite', label: '收藏' },
];

export function AssetGalleryPage() {
  const adapter = useBackend();
  const navigate = useNavigate();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('all');
  const [origin, setOrigin] = useState<'all' | 'conversation' | 'canvas'>('all');
  const tabs = ALL_TABS.filter((item) => item.value !== 'favorite' || adapter.capabilities?.favorites !== false);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [previewing, setPreviewing] = useState<Asset | null>(null);
  const preview = useMediaDoublePreview(event => {
    const id = (event.target as HTMLElement).closest<HTMLElement>('[data-preview-id]')?.dataset.previewId;
    const media = id ? assets.find(item => item.asset_id === id) : viewing;
    if (media && !selectMode) setPreviewing(media);
  });
  const [viewing, setViewing] = useState<Asset | null>(null);
  const [upscaleOpen, setUpscaleOpen] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [deletionInfo, setDeletionInfo] = useState<AssetDeletionInfo | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState('');
  const requestSequence = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const deletedAssets = useRef(new Set<string>());
  useEffect(() => subscribeAssetDeletions(({ asset_id }) => {
    deletedAssets.current.add(asset_id);
    setAssets(previous => previous.filter(a => a.asset_id !== asset_id));
    setViewing(previous => previous?.asset_id === asset_id ? null : previous);
    setSelectedIds(previous => previous.filter(id => id !== asset_id));
  }), []);

  const loadAssets = useCallback(
    async (offset = 0) => {
      const request = ++requestSequence.current;
      setLoading(true);
      setLoadError('');
      const filter = {
        origin_type: origin === 'all' ? undefined : origin,
        kind: tab === 'all' || tab === 'favorite' ? ('all' as const) : tab,
        favorite: tab === 'favorite' ? true : undefined,
        ...(showArchive ? { scope: 'archive' as const } : {}),
      };
      try {
        const page = adapter.listAssetPage
          ? await adapter.listAssetPage(filter, offset)
          : { assets: await adapter.listAssets(filter), next_offset: null };
        if (request !== requestSequence.current) return;
        setAssets((previous) =>
          offset
            ? [...previous, ...page.assets.filter((item) => item.source !== 'upload' && !deletedAssets.current.has(item.asset_id) && !previous.some((existing) => existing.asset_id === item.asset_id))]
            : page.assets.filter(item => item.source !== 'upload' && !deletedAssets.current.has(item.asset_id)),
        );
        setNextOffset(page.next_offset);
      } catch (error) {
        if (request === requestSequence.current) {
          setLoadError(error instanceof Error ? error.message : '资产库加载失败，请重试。');
        }
      } finally {
        if (request === requestSequence.current) setLoading(false);
      }
    },
    [adapter, tab, showArchive, origin],
  );

  useEffect(() => {
    setAssets([]);
    setSelectedIds([]);
    void loadAssets();
    const unsubscribe = adapter.subscribe('asset.created', () => {
      void loadAssets();
    });
    return () => {
      ++requestSequence.current;
      unsubscribe();
    };
  }, [adapter, loadAssets]);

  useEffect(() => {
    let alive = true;
    setDeletionInfo(null);
    setDeleteError('');
    if (viewing && adapter.getAssetDeletionInfo) {
      void adapter
        .getAssetDeletionInfo(viewing.asset_id)
        .then((info) => {
          if (alive) setDeletionInfo(info);
        })
        .catch((error) => {
          if (alive) setDeleteError(error instanceof Error ? error.message : '无法检查素材引用，请重试。');
        });
    }
    return () => {
      alive = false;
    };
  }, [adapter, viewing?.asset_id]);

  useEffect(() => {
    void adapter.listJobs().then(setJobs).catch(() => setJobs([]));
  }, [adapter]);

  function originJobFor(asset: Asset): Job | undefined {
    return jobs.find((job) => job.output_asset_ids.includes(asset.asset_id));
  }

  function displayTitle(asset: Asset): string {
    const raw = asset.title || '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(raw)) return raw;
    const origin = originJobFor(asset);
    const input = origin?.input;
    const prompt = (input && ('text' in input ? input.text : 'prompt' in input ? input.prompt : ''))?.trim() || '';
    if (prompt) return prompt.split(/[，。！？\n]/)[0].slice(0, 22);
    return asset.kind === 'video' ? '视频作品' : asset.kind === 'audio' ? '台词音频' : '图片作品';
  }

  async function toggleFavorite(asset: Asset) {
    try {
      const updated = await adapter.setAssetFavorite(asset.asset_id, !asset.favorite);
      setViewing(updated);
      setAssets((current) =>
        current.map((item) => (item.asset_id === asset.asset_id && updated ? updated : item)),
      );
    } catch (error) {
      toast.show(error instanceof Error ? error.message : '收藏失败，请重试。', 'error');
    }
  }

  async function deleteViewingAsset() {
    if (!viewing || !adapter.changeAssetLibrary || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await adapter.changeAssetLibrary(viewing.asset_id, 'retire');
      setDeleteOpen(false);
      setViewing(null);
      setUpscaleOpen(false);
      await loadAssets();
      toast.show('素材已从资产库、画布和对话中删除。', 'success');
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : '素材操作失败，请重试。');
    } finally {
      setDeleteBusy(false);
    }
  }

  function toggleSelectMode() {
    setSelectMode((prev) => {
      if (prev) setSelectedIds([]);
      return !prev;
    });
  }

  function toggleSelectAsset(assetId: string) {
    setSelectedIds((prev) =>
      prev.includes(assetId) ? prev.filter((id) => id !== assetId) : [...prev, assetId],
    );
  }

  const allSelected = assets.length > 0 && assets.every((a) => selectedIds.includes(a.asset_id));

  function toggleSelectAll() {
    if (allSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(assets.map((a) => a.asset_id));
    }
  }

  async function runBatchDelete() {
    if (!adapter.changeAssetLibrary || batchBusy || selectedIds.length === 0) return;
    setBatchBusy(true);
    setBatchError('');
    let succeeded = 0;
    const failedIds: string[] = [];
    let firstReason = '';
    try {
      for (const id of selectedIds) {
        try {
          await adapter.changeAssetLibrary(id, 'retire');
          succeeded++;
        } catch (err) {
          failedIds.push(id);
          if (!firstReason) firstReason = err instanceof Error ? err.message : '操作失败';
        }
      }
      setBatchOpen(false);
      await loadAssets();
      if (failedIds.length === 0) {
        setSelectedIds([]);
        setSelectMode(false);
        toast.show(`已删除 ${succeeded} 张图片。对应的生成记录仍留在对话里。`, 'success');
      } else if (succeeded > 0) {
        setSelectedIds(failedIds);
        toast.show(`已删除 ${succeeded} 张，跳过 ${failedIds.length} 张（${firstReason}）`, 'info');
      } else {
        setBatchError(firstReason || '删除失败');
        toast.show(`未能删除所选图片：${firstReason}`, 'error');
      }
    } finally {
      setBatchBusy(false);
    }
  }

  function sendTo(mode: 'image' | 'edit' | 'video', asset: Asset) {
    setViewing(null);
    navigate(`/work?mode=${mode}&asset=${encodeURIComponent(asset.asset_id)}`);
  }

  function recreate(asset: Asset) {
    const job = originJobFor(asset);
    if (!job) return;
    setViewing(null);
    navigate(`/work?job=${encodeURIComponent(job.job_id)}&asset=${encodeURIComponent(asset.asset_id)}`);
  }

  return (
    <main className={`page asset-library${selectMode ? ' is-selecting' : ''}`} data-testid="asset-library">
      <div className="asset-library__heading">
        <PageHeader title="资产库" backTo="/work" />
        <div className="asset-library__heading-actions">
          {adapter.changeAssetLibrary && assets.length > 0 && (
            <button
              type="button"
              className={`chip asset-library__select-btn${selectMode ? ' is-selected' : ''}`}
              data-testid="gallery-select-mode-btn"
              onClick={toggleSelectMode}
            >
              {selectMode ? '完成' : '多选'}
            </button>
          )}
          <button
            type="button"
            className="chip chip--accent asset-library__upload-btn"
            onClick={() => fileInput.current?.click()}
          >
            + 上传
          </button>
          <Link to="/work" className="asset-library__brand" aria-label="StageDesk · 返回创作">
            <DesktopBrandHeader />
          </Link>
        </div>
      </div>

      <div className="chip-row">
        {tabs.map((item) => (
          <button
            key={item.value}
            type="button"
            className={`chip${tab === item.value ? ' is-selected' : ''}`}
            data-testid={`gallery-tab-${item.value}`}
            onClick={() => setTab(item.value)}
          >
            {item.label}
          </button>
        ))}
        <button
          type="button"
          className={`chip${showArchive ? ' is-selected' : ''}`}
          data-testid="gallery-archive-toggle"
          aria-pressed={showArchive}
          title="显示早期验收/测试留下的素材"
          onClick={() => setShowArchive((current) => !current)}
        >
          归档/测试
        </button>
        <input
          ref={fileInput}
          type="file"
          hidden
          accept="image/*,video/*"
          data-testid="gallery-upload-input"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) {
              void adapter
                .uploadAsset(file)
                .then(() => loadAssets())
                .catch((error) => toast.show(error instanceof Error ? error.message : '上传失败，请重新选择文件。', 'error'));
            }
            event.target.value = '';
          }}
        />
      </div>

      <div className="asset-origin-tabs" role="tablist" aria-label="项目来源">{([{ value: 'all', label: '全部' }, { value: 'conversation', label: '对话创作' }, { value: 'canvas', label: '无限画布' }] as const).map(t => <button key={t.value} role="tab" aria-selected={origin === t.value} onClick={() => setOrigin(t.value)}>{t.label}</button>)}</div>
      <div className="asset-grid asset-grid--page" data-testid="gallery-grid">
        {assets.map((asset) => {
          const isChecked = selectedIds.includes(asset.asset_id);
          return (
            <button
              key={asset.asset_id}
              type="button"
              className={`asset-grid__item${isChecked ? ' is-checked' : ''}`}
              data-preview-id={asset.asset_id}
              {...preview}
              aria-pressed={selectMode ? isChecked : viewing?.asset_id === asset.asset_id}
              aria-label={selectMode ? `选择素材 ${displayTitle(asset)}` : `查看素材 ${displayTitle(asset)}`}
              onClick={() => (selectMode ? toggleSelectAsset(asset.asset_id) : setViewing(asset))}
            >
              <div className="asset-grid__media-wrap">
                <AssetThumb assetId={asset.asset_id} asset={asset} size="medium" />
                {selectMode && (
                  <span
                    className={`asset-grid__check${isChecked ? ' is-checked' : ''}`}
                    aria-hidden="true"
                  >
                    {isChecked && (
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="3.5 8.5 6.8 11.5 12.8 4.5" />
                      </svg>
                    )}
                  </span>
                )}
              </div>
              <span className="asset-origin-badge" title={asset.origin_title || '上传素材'}>{asset.origin_type === 'canvas' ? '▧ 画布' : asset.origin_type === 'conversation' ? '◌ 对话' : '↑ 上传'} · {asset.origin_title || '上传素材'}</span>
              <span className="asset-grid__name">
                {asset.favorite ? '★ ' : ''}
                {displayTitle(asset)}
              </span>
            </button>
          );
        })}
        {!loading && !loadError && assets.length === 0 && (
          <p className="empty">暂无素材</p>
        )}
      </div>
      {loading && <p role="status">正在加载素材…</p>}
      {loadError && (
        <div role="alert">
          <p>{loadError}</p>
          <button className="btn" onClick={() => void loadAssets()}>
            重新加载资产库
          </button>
        </div>
      )}
      {nextOffset !== null && !loading && (
        <button className="btn" onClick={() => void loadAssets(nextOffset)}>
          加载更多素材
        </button>
      )}

      <Lightbox asset={previewing} onClose={() => setPreviewing(null)} onSave={asset => { void downloadAsset(asset).catch(error => toast.show(error instanceof Error ? error.message : '下载失败', 'error')); }} />
      <BottomSheet
        className="sheet--library"
        open={viewing !== null}
        title={viewing ? displayTitle(viewing) : '查看素材'}
        onClose={() => setViewing(null)}
      >
        {viewing && (
          <div className="asset-viewer" data-testid="asset-viewer">
            {viewing.kind === 'video' ? (
              <video
                className="asset-viewer__media"
                {...preview}
                src={viewing.url}
                poster={viewing.poster_url ?? (viewing.thumb_url !== viewing.url ? viewing.thumb_url : undefined)}
                controls
                controlsList="nofullscreen"
                playsInline
                data-testid="asset-viewer-video"
              />
            ) : viewing.kind === 'audio' ? (
              <audio className="asset-viewer__media" src={viewing.url} controls preload="metadata" aria-label={viewing.title} />
            ) : (
              <img
                className="asset-viewer__media"
                {...preview}
                src={viewing.url}
                alt={viewing.title}
                data-testid="asset-viewer-image"
              />
            )}
            <div className="asset-viewer__meta">
              <details className="asset-viewer__id">
                <summary>素材信息{viewing.duration_sec ? ` · ${formatDuration(viewing.duration_sec)}` : ''}</summary>
                <p>
                  编号：<code>{viewing.asset_id}</code>
                </p>
              </details>
              {adapter.capabilities?.favorites !== false && (
                <button
                  type="button"
                  className="header-chip"
                  data-testid="favorite-toggle"
                  onClick={() => void toggleFavorite(viewing)}
                >
                  {viewing.favorite ? '★ 已收藏' : '☆ 收藏'}
                </button>
              )}
            </div>
            <div className="asset-viewer__actions" data-testid="asset-actions">
              <button type="button" className="btn btn--ghost" onClick={() => { void downloadAsset(viewing).catch(error => toast.show(error instanceof Error ? error.message : '下载失败', 'error')); }}>下载原文件</button>
              {viewing.kind === 'image' && (
                <>
                  <button type="button" className="btn btn--primary" onClick={() => sendTo('image', viewing)}>
                    用作参考
                  </button>
                  <button type="button" className="btn btn--primary" onClick={() => sendTo('edit', viewing)}>
                    改图
                  </button>
                  <button type="button" className="btn btn--primary" onClick={() => sendTo('video', viewing)}>
                    做视频
                  </button>
                  <button type="button" className="btn btn--primary" onClick={() => setUpscaleOpen(true)}>
                    超分
                  </button>
                </>
              )}
              {viewing.kind === 'video' && (
                <button type="button" className="btn btn--primary" onClick={() => setUpscaleOpen(true)}>
                  超分
                </button>
              )}
              {viewing.kind !== 'audio' && <button
                type="button"
                className="btn btn--ghost"
                disabled={!originJobFor(viewing)}
                onClick={() => recreate(viewing)}
              >
                再次创作
              </button>}
            </div>
            {adapter.changeAssetLibrary && (
              <div className="asset-viewer__management">
                {deletionInfo?.protected && deletionInfo.reason && <p>{deletionInfo.reason}</p>}
                {deleteError && !deleteOpen && <p role="alert">{deleteError}</p>}
                <button
                  className="btn btn--ghost"
                  disabled={!deletionInfo || deletionInfo.protected || deleteBusy}
                  onClick={() => setDeleteOpen(true)}
                >
                  删除
                </button>
              </div>
            )}
          </div>
        )}
      </BottomSheet>
      <ConfirmDialog
        open={deleteOpen}
        title="删除这张图片？"
        body="素材将从资产库、画布和对话中删除。"
        confirmLabel="删除"
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => {
          setDeleteOpen(false);
          setDeleteError('');
        }}
        onConfirm={() => {
          void deleteViewingAsset();
        }}
      />

      {selectMode && adapter.changeAssetLibrary && (
        <div className="asset-batch-bar" role="region" aria-label="批量操作栏" data-testid="gallery-batch-bar">
          <div className="asset-batch-bar__left">
            <button
              type="button"
              className={`chip asset-batch-bar__select-all${allSelected ? ' is-selected' : ''}`}
              data-testid="gallery-select-all-btn"
              onClick={toggleSelectAll}
            >
              {allSelected ? '取消全选' : '全选'}
            </button>
            <span className="asset-batch-bar__count" data-testid="gallery-selected-count">
              已选 {selectedIds.length} / {assets.length}
            </span>
          </div>
          <div className="asset-batch-bar__actions">
            <button
              type="button"
              className="btn btn--danger btn--small"
              disabled={selectedIds.length === 0 || batchBusy}
              data-testid="gallery-batch-delete-btn"
              onClick={() => {
                setBatchError('');
                setBatchOpen(true);
              }}
            >
              删除 ({selectedIds.length})
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={batchOpen}
        title={`删除选中的 ${selectedIds.length} 张图片？`}
        body="这些图片会从资产库和对话窗口消失。对应的生成记录会留下，并标明图片已删除。故事或系统素材会跳过。"
        confirmLabel={`删除 (${selectedIds.length})`}
        busy={batchBusy}
        error={batchError}
        onCancel={() => {
          setBatchOpen(false);
          setBatchError('');
        }}
        onConfirm={() => {
          void runBatchDelete();
        }}
        testId="gallery-batch-confirm"
      />

      <UpscaleSheet
        open={upscaleOpen}
        asset={viewing}
        onClose={() => setUpscaleOpen(false)}
        onDone={() => {
          setUpscaleOpen(false);
          setViewing(null);
          toast.show('超分任务已提交', 'success');
        }}
      />
    </main>
  );
}

function UpscaleSheet({
  open,
  asset,
  onClose,
  onDone,
}: {
  open: boolean;
  asset: Asset | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const adapter = useBackend();
  const toast = useToast();
  const [scale, setScale] = useState<2 | 4>(2);
  const [submitting, setSubmitting] = useState(false);

  async function start() {
    if (!asset || asset.kind === 'audio' || submitting) return;
    setSubmitting(true);
    try {
      await adapter.submitJob('upscale', { source_asset_id: asset.asset_id, scale, kind: asset.kind });
      onDone();
    } catch (error) {
      toast.show(error instanceof Error ? error.message : '超分提交失败，请检查本地服务后重试。', 'error');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <BottomSheet className="sheet--library" open={open && asset !== null} title="超分" onClose={onClose}>
      {asset && (
        <div className="upscale-sheet" data-testid="upscale-sheet">
          <AssetThumb assetId={asset.asset_id} asset={asset} size="large" />
          <SegmentedControl name="超分倍数" options={UPSCALE_FACTORS} value={scale} onChange={setScale} />
          <button
            type="button"
            className="btn btn--primary btn--block"
            disabled={submitting}
            onClick={() => void start()}
          >
            {submitting ? '提交中…' : '开始超分'}
          </button>
        </div>
      )}
    </BottomSheet>
  );
}
