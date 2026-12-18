import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Asset } from '../../types/domain';

/** Original media fitted to the viewport; empty backdrop and Escape dismiss. */
export function Lightbox({
  asset,
  onClose,
  onSave,
  saving = false,
  saveLabel,
  onDownload,
  downloadLabel,
  hint,
  items,
  onNavigate,
}: {
  asset: Asset | null;
  onClose: () => void;
  onSave: (asset: Asset) => void;
  saving?: boolean;
  saveLabel?: string;
  onDownload?: (asset: Asset) => void;
  downloadLabel?: string;
  hint?: string | null;
  items?: Asset[];
  onNavigate?: (asset: Asset) => void;
}) {
  const [dimensions, setDimensions] = useState({ url: '', ratio: 1 });
  const ratio = dimensions.url === asset?.url ? dimensions.ratio : 1;
  const mediaStyle = { width: `min(100vw, ${ratio * 100}dvh)`, aspectRatio: ratio };
  const viewerRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number } | null>(null);
  const swipedRef = useRef(false);
  const lastWheel = useRef(-Infinity);
  const index = items?.findIndex(item => item.asset_id === asset?.asset_id) ?? -1;
  const canNavigate = index >= 0 && !!items && items.length > 1 && !!onNavigate;
  const navigate = useCallback((direction: 1 | -1) => {
    const next = canNavigate ? items?.[index + direction] : undefined;
    if (next) onNavigate?.(next);
  }, [canNavigate, index, items, onNavigate]);

  useEffect(() => {
    if (!asset) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (canNavigate && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
        event.preventDefault();
        navigate(event.key === 'ArrowRight' ? 1 : -1);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [asset, canNavigate, navigate, onClose]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !canNavigate) return undefined;
    const onWheel = (event: WheelEvent) => {
      const horizontal = Math.abs(event.deltaX);
      if (horizontal < 36 || horizontal <= Math.abs(event.deltaY)) return;
      event.preventDefault();
      const now = performance.now();
      if (now - lastWheel.current < 320) return;
      lastWheel.current = now;
      navigate(event.deltaX > 0 ? 1 : -1);
    };
    viewer.addEventListener('wheel', onWheel, { passive: false });
    return () => viewer.removeEventListener('wheel', onWheel);
  }, [canNavigate, navigate]);

  // The feed behind the viewer must not scroll while it is open.
  const open = !!asset;
  useEffect(() => {
    if (!open) return undefined;
    pointer.current = null;
    swipedRef.current = false;
    lastWheel.current = -Infinity;
    const previous = document.body.style.overflow;
    const previousDocument = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
      document.documentElement.style.overflow = previousDocument;
    };
  }, [open]);

  if (!asset) return null;

  return createPortal(
    // A click anywhere on the backdrop (i.e. not on the media or the buttons)
    // closes the viewer.
    <div
      ref={viewerRef}
      className="lightbox"
      style={canNavigate ? { touchAction: 'pan-y' } : undefined}
      role="dialog"
      aria-modal="true"
      aria-label={asset.title}
      data-testid="feed-viewer"
      onClickCapture={event => {
        if (!swipedRef.current) return;
        swipedRef.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={event => { event.stopPropagation(); onClose(); }}
      onDoubleClick={event => event.stopPropagation()}
      onPointerDown={event => {
        event.stopPropagation();
        if (!event.isPrimary || event.button !== 0) return;
        swipedRef.current = false;
        pointer.current = null;
        if (!canNavigate || (event.target as Element).closest('button')) return;
        pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      }}
      onPointerMove={event => {
        const start = pointer.current;
        if (!start || start.id !== event.pointerId) return;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12) swipedRef.current = true;
      }}
      onPointerUp={event => {
        event.stopPropagation();
        const start = pointer.current;
        if (!start || start.id !== event.pointerId) return;
        pointer.current = null;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (Math.hypot(dx, dy) > 12) swipedRef.current = true;
        if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.2) navigate(dx < 0 ? 1 : -1);
      }}
      onPointerCancel={event => {
        if (pointer.current?.id !== event.pointerId) return;
        pointer.current = null;
        swipedRef.current = false;
      }}
    >
      <div className="lightbox__figure">
        {asset.kind === 'video' ? (
          <video
            key={asset.asset_id}
            className="lightbox__media"
            src={asset.url}
            poster={asset.thumb_url}
            style={mediaStyle}
            autoPlay
            loop
            playsInline
            muted
            onLoadedMetadata={event => {
              const video = event.currentTarget;
              if (video.videoWidth && video.videoHeight) setDimensions({ url: asset.url, ratio: video.videoWidth / video.videoHeight });
            }}
            onClick={event => {
              event.stopPropagation();
              const video = event.currentTarget;
              if (video.paused) {
                const playback = video.play() as Promise<void> | undefined;
                if (playback && typeof playback.catch === 'function') void playback.catch(() => {});
              } else video.pause();
            }}
            data-testid="lightbox-video"
          />
        ) : asset.kind === 'audio' ? (
          <audio key={asset.asset_id} src={asset.url} controls preload="metadata" aria-label={asset.title}
            onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()} />
        ) : (
          <img
            style={{ ...mediaStyle, WebkitTouchCallout: 'default', userSelect: 'auto', WebkitUserSelect: 'auto' }}
            className="lightbox__media"
            src={asset.url}
            alt={asset.title}
            draggable={false}
            onLoad={event => {
              const image = event.currentTarget;
              if (image.naturalWidth && image.naturalHeight) setDimensions({ url: asset.url, ratio: image.naturalWidth / image.naturalHeight });
            }}
            onClick={(event) => event.stopPropagation()}
            data-testid="lightbox-image"
          />
        )}
      </div>
      {hint ? <div className="lightbox__hint" data-testid="lightbox-hint">{hint}</div> : null}
      <div className="lightbox__bar" onClick={event => { if ((event.target as HTMLElement).closest('button')) event.stopPropagation(); }}>
        <button
          type="button"
          className="btn btn--ghost btn--small"
          onClick={() => onSave(asset)}
          disabled={saving}
          data-testid="lightbox-save"
        >
          {saving ? '处理中…' : (saveLabel ?? '下载原文件')}
        </button>
        {onDownload ? (
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={() => onDownload(asset)}
            disabled={saving}
            data-testid="lightbox-download"
          >
            {downloadLabel ?? '下载文件'}
          </button>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
