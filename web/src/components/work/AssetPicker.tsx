import { useEffect, useRef, useState } from 'react';
import type { Asset, AssetKind } from '../../types/domain';
import { useBackend } from '../../context/BackendContext';
import { BottomSheet } from '../common/BottomSheet';
import { AssetThumb } from '../common/AssetThumb';

export type AssetFilterTab = 'recent' | 'image' | 'video';

export function AssetPicker({
  open,
  title = '选择素材',
  kind = 'image',
  allowUpload = true,
  onSelect,
  onClose,
}: {
  open: boolean;
  title?: string;
  kind?: AssetKind | 'all';
  allowUpload?: boolean;
  onSelect: (asset: Asset) => void;
  onClose: () => void;
}) {
  const adapter = useBackend();
  const [assets, setAssets] = useState<Asset[]>([]);
  const [tab, setTab] = useState<AssetFilterTab>('recent');
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setBusy(true);
    void adapter
      .listAssets({ kind: tab === 'recent' ? 'all' : tab })
      .then((items) => {
        if (alive) setAssets(items);
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    const unsubscribe = adapter.subscribe('asset.created', () => {
      void adapter.listAssets({ kind: tab === 'recent' ? 'all' : tab }).then((items) => {
        if (alive) setAssets(items);
      });
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [adapter, open, tab]);

  useEffect(() => {
    if (kind === 'image') setTab('image');
    else if (kind === 'video') setTab('video');
    else setTab('recent');
  }, [kind, open]);

  const tabs: { value: AssetFilterTab; label: string }[] = [
    { value: 'recent', label: '最近' },
    ...(kind !== 'video' ? [{ value: 'image' as const, label: '图片' }] : []),
    ...(kind !== 'image' ? [{ value: 'video' as const, label: '视频' }] : []),
  ];

  async function handleUpload(file: File) {
    const asset = await adapter.uploadAsset(file, file.type.startsWith('video/') ? 'video' : 'image');
    onSelect(asset);
  }

  return (
    <BottomSheet open={open} title={title} onClose={onClose}>
      <div className="asset-picker">
        <div className="chip-row">
          {tabs.map((item) => (
            <button
              key={item.value}
              type="button"
              className={`chip${tab === item.value ? ' is-selected' : ''}`}
              onClick={() => setTab(item.value)}
            >
              {item.label}
            </button>
          ))}
          {allowUpload && (
            <button type="button" className="chip chip--accent" onClick={() => fileInput.current?.click()}>
              + 上传
            </button>
          )}
        </div>
        <input
          ref={fileInput}
          type="file"
          hidden
          accept={kind === 'video' ? 'video/*' : kind === 'image' ? 'image/*' : 'image/*,video/*'}
          data-testid="asset-upload-input"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void handleUpload(file);
            event.target.value = '';
          }}
        />
        <div className="asset-grid" data-testid="asset-grid">
          {busy && <p className="muted">加载中…</p>}
          {!busy &&
            assets.map((asset) => (
              <button
                key={asset.asset_id}
                type="button"
                className="asset-grid__item"
                aria-label={`选择素材 ${asset.title}`}
                onClick={() => onSelect(asset)}
              >
                <AssetThumb assetId={asset.asset_id} asset={asset} size="medium" />
                <span className="asset-grid__name">{asset.title}</span>
              </button>
            ))}
          {!busy && assets.length === 0 && <p className="muted">暂无素材</p>}
        </div>
      </div>
    </BottomSheet>
  );
}
