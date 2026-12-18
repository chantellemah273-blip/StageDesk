/** iOS may offer a Photos-capable file share; other platforms use file downloads.
 * Sharing availability is checked separately because HTTP LAN cannot use Web Share. */
export type SavePlatform = 'file-download' | 'ios-album';

/** The share APIs Safari exposes; optional here so the check is honest. */
type ShareNavigator = Navigator & {
  share?: (data: { files?: File[]; title?: string; text?: string }) => Promise<void>;
  canShare?: (data: { files?: File[] }) => boolean;
};

function userAgent(): string {
  return typeof navigator === 'undefined' ? '' : navigator.userAgent || '';
}

function touchPoints(): number {
  return typeof navigator === 'undefined' ? 0 : navigator.maxTouchPoints || 0;
}

/**
 * iPadOS 13+ reports itself as `Macintosh`, so the touch-point count is the only
 * reliable tell that it is still an iOS device.
 */
export function isIOS(userAgentString = userAgent(), maxTouchPoints = touchPoints(), platform = typeof navigator === 'undefined' ? '' : navigator.platform): boolean {
  return /iPad|iPhone|iPod/.test(userAgentString) || ((platform === 'MacIntel' || /Macintosh/.test(userAgentString)) && maxTouchPoints > 1);
}

/** 微信内置浏览器（iOS 与 Android 的 UA 都带这个标识）。 */
export function isWeChat(userAgentString = userAgent()): boolean {
  return /MicroMessenger/i.test(userAgentString);
}

export function resolveSavePlatform(
  userAgentString = userAgent(),
  maxTouchPoints = touchPoints(),
): SavePlatform {
  return isIOS(userAgentString, maxTouchPoints) ? 'ios-album' : 'file-download';
}

/** Whether this navigator can share a real image File (Safari → 存储图像). */
export function canShareOriginal(file: File): boolean {
  const nav = (typeof navigator === 'undefined' ? undefined : navigator) as ShareNavigator | undefined;
  if (!globalThis.isSecureContext || !nav || typeof nav.share !== 'function' || typeof nav.canShare !== 'function') return false;
  try {
    return nav.canShare({ files: [file] });
  } catch {
    return false;
  }
}

/** The share API, only reachable once `canShareOriginal` said yes. */
export function shareOriginal(file: File): Promise<void> {
  const nav = navigator as ShareNavigator;
  return nav.share!({ files: [file] });
}
