import { useEffect, useState } from 'react';
import type { Asset } from '../../types/domain';
import { useAsset } from '../../hooks/useAsset';
import { formatDuration } from '../../utils/format';
import { ThumbImage } from './ThumbImage';

/**
 * One real asset, rendered from its `asset_id`.
 *
 * Every state is explicit and honest:
 *   - still resolving -> loading placeholder
 *   - resolved        -> the real image (or a poster frame for video)
 *   - failed to load  -> a clear "unavailable" fallback, never a broken-image
 *                        icon and never invented placeholder content
 *
 * The thumbnail never fabricates an asset: if the gateway cannot resolve the id,
 * we say so rather than drawing something that was never generated.
 */
export function AssetThumb({
  assetId,
  asset,
  size = 'medium',
}: {
  assetId: string;
  asset?: Asset | null;
  size?: 'small' | 'medium' | 'large';
}) {
  const resolved = useAsset(asset ? null : assetId);
  const current = asset ?? resolved;
  const [failed, setFailed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const poster = current?.poster_url || (current?.thumb_url !== current?.url ? current?.thumb_url : undefined);

  // A different asset id must clear any previous failure state.
  useEffect(() => {
    setFailed(false);
    setPosterFailed(false);
  }, [assetId, poster]);

  if (!current) {
    return (
      <div
        className={`asset-thumb asset-thumb--${size} asset-thumb--empty`}
        data-testid="asset-thumb-loading"
        aria-busy="true"
      >
        <span className="asset-thumb__state">加载中…</span>
      </div>
    );
  }

  if (failed) {
    return (
      <div
        className={`asset-thumb asset-thumb--${size} asset-thumb--empty`}
        data-testid="asset-thumb-unavailable"
      >
        <span className="asset-thumb__state">素材暂不可用</span>
        <code className="asset-thumb__id">{current.asset_id.slice(0, 8)}</code>
      </div>
    );
  }

  return (
    <div className={`asset-thumb asset-thumb--${size}`}>
      {current.kind === 'audio' ? (
        <span className="asset-thumb__state" aria-label={current.title}>♪ 音频{current.duration_sec ? ' · ' + formatDuration(current.duration_sec) : ''}</span>
      ) : current.kind === 'video' && (!poster || posterFailed) ? (
        <video src={current.url} muted playsInline preload="metadata" aria-label={current.title}
          onError={() => setFailed(true)} data-testid="asset-thumb-video" />
      ) : <ThumbImage
        src={current.kind === 'video' ? poster : current.thumb_url ?? current.url}
        fallbackSrc={current.kind === 'image' ? current.url : undefined}
        alt={current.title}
        decoding="async"
        onError={() => current.kind === 'video' ? setPosterFailed(true) : setFailed(true)}
        data-testid="asset-thumb-image"
      />}
      {current.kind === 'video' && (
        <span className="asset-thumb__badge">▶ {formatDuration(current.duration_sec)}</span>
      )}
    </div>
  );
}
