import type { Asset, AssetKind } from '../types/domain';
import { canShareOriginal, isIOS, isWeChat, shareOriginal } from './platform';

/** Extensions we accept as evidence that a title really is a file name. */
const MEDIA_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'avif',
  'tif',
  'tiff',
  'mp4',
  'webm',
  'mov',
  'mkv',
  'm4v',
  'wav',
  'mp3',
  'm4a',
  'ogg',
  'flac',
]);

const defaultExtension: Record<AssetKind, string> = { image: 'png', video: 'mp4', audio: 'wav' };
const defaultMime: Record<AssetKind, string> = { image: 'image/png', video: 'video/mp4', audio: 'audio/wav' };

function extensionOf(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /\.([a-z0-9]{1,5})(?:[?#].*)?$/i.exec(value.trim());
  if (!match) return null;
  const extension = match[1]!.toLowerCase();
  return MEDIA_EXTENSIONS.has(extension) ? extension : null;
}

/** Keeps a name the filesystem will accept; never touches the file itself. */
function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const cleaned = base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'asset';
  return cleaned;
}

function two(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Documented fallback: `YYYYMMDD-HHmm_<asset_id[0..8]>.<ext>` in local time.
 *
 * The extension follows the asset's real media type (a video is never saved as
 * `.png`); images fall back to `png`.
 */
export function fallbackDownloadName(asset: Asset, at: Date = new Date()): string {
  const stamp =
    `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}` +
    `-${two(at.getHours())}${two(at.getMinutes())}`;
  const extension = extensionOf(asset.url) ?? defaultExtension[asset.kind];
  return `${stamp}_${asset.asset_id.slice(0, 8)}.${extension}`;
}

/**
 * The name an asset is saved under.
 *
 * AgentGateway keeps the produced file's own name (e.g. `…_00001_.png`) and the
 * adapter surfaces it as `title`, so a real file name is preserved. Anything
 * that is not a media file name (a synthesised title, a bare asset id) uses the
 * documented timestamp pattern instead.
 */
export function assetDownloadName(asset: Asset, at: Date = new Date()): string {
  const title = asset.title?.trim();
  if (title && extensionOf(title)) return safeFileName(title);
  return fallbackDownloadName(asset, at);
}

export function buildAttachmentDownloadUrl(asset: Asset, fileName = assetDownloadName(asset)): string {
  const url = new URL(asset.url, window.location.href);
  if (url.origin !== window.location.origin || !/^\/api\/assets\/[^/]+\/file$/.test(url.pathname)) {
    // Gateway assets always have this same-origin route, even when their preview URL is absolute.
    if (asset.source !== 'gateway') return asset.url;
    url.href = new URL(`/api/assets/${encodeURIComponent(asset.asset_id)}/file`, window.location.origin).href;
  }
  url.searchParams.set('download', '1');
  url.searchParams.set('filename', safeFileName(fileName));
  return url.href;
}

function startBrowserDownload(href: string, fileName: string): void {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/** Download the original bytes. iOS and HTTP LAN use the server attachment
 * synchronously so Safari retains user activation; capable desktops can use a blob. */
export async function downloadAsset(asset: Asset, at: Date = new Date()): Promise<void> {
  const fileName = assetDownloadName(asset, at);
  const probe = new File([], fileName, { type: defaultMime[asset.kind] });
  if (isIOS() || !canShareOriginal(probe)) {
    // Deliberately before any await: Safari must retain the click's user activation.
    startBrowserDownload(buildAttachmentDownloadUrl(asset, fileName), fileName);
    return;
  }
  const response = await fetch(asset.url, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const objectUrl = URL.createObjectURL(await response.blob());
  try {
    startBrowserDownload(objectUrl, fileName);
  } finally {
    // The browser needs the URL to stay alive until the download has started.
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }
}

/** What the platform-aware save actually managed to do. */
export type SaveOutcome = 'shared' | 'downloaded' | 'preview' | 'cancelled';

/**
 * The ORIGINAL bytes of an asset, as a `File` — never a thumbnail, a scaled
 * preview or a screenshot of the page.
 *
 * Kept in a tiny cache because the iOS share sheet must be opened from inside
 * the tap that asked for it, and the preview requests the same bytes anyway.
 */
const originals = new Map<string, File>();
const ORIGINAL_CACHE_LIMIT = 3;

async function fetchOriginal(asset: Asset, at: Date = new Date()): Promise<File> {
  const cached = originals.get(asset.asset_id);
  if (cached) return cached;

  const response = await fetch(asset.url, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  const file = new File([blob], assetDownloadName(asset, at), {
    type: blob.type || defaultMime[asset.kind],
  });

  originals.set(asset.asset_id, file);
  if (originals.size > ORIGINAL_CACHE_LIMIT) {
    const oldest = originals.keys().next().value;
    if (oldest !== undefined) originals.delete(oldest);
  }
  return file;
}

/** Load the original in the background so a later tap can share it instantly. */
export function prefetchOriginal(asset: Asset): void {
  void fetchOriginal(asset).catch(() => {
    // A failed warm-up is not an error: the tap itself will retry and report.
  });
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError';
}

/** Share the original only in a secure, file-sharing capable iOS browser.
 * HTTP LAN and unsupported/failed shares use the real server attachment download. */
export async function saveImage(asset: Asset): Promise<SaveOutcome> {
  if (!isIOS()) {
    if (!globalThis.isSecureContext) {
      // Plain HTTP LAN: the attachment route is the only reliable download path.
      await downloadAsset(asset);
      return 'downloaded';
    }
    // Desktop reports download failures honestly by fetching the original bytes
    // first and then handing a blob URL to the browser.
    const fileName = assetDownloadName(asset);
    const response = await fetch(asset.url, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const file = new File([blob], fileName, { type: blob.type || defaultMime[asset.kind] });
    const objectUrl = URL.createObjectURL(file);
    try {
      startBrowserDownload(objectUrl, fileName);
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    }
    return 'downloaded';
  }
  // Plain HTTP LAN cannot use the Web Share API; fall back to the attachment.
  if (!globalThis.isSecureContext) {
    await downloadAsset(asset);
    return 'downloaded';
  }
  // 微信's webview cannot store a shared file into 相册, and an attachment
  // download would land in its file cache; show the original + long-press hint.
  if (isWeChat()) return 'preview';
  const cached = originals.get(asset.asset_id);
  const probe = cached ?? new File([], assetDownloadName(asset), { type: defaultMime[asset.kind] });
  if (!canShareOriginal(probe)) return 'preview';
  try {
    const file = cached ?? await fetchOriginal(asset);
    if (!canShareOriginal(file)) return 'preview';
    await shareOriginal(file);
    return 'shared';
  } catch (error) {
    if (isAbort(error)) return 'cancelled';
    await downloadAsset(asset);
    return 'downloaded';
  }
}
