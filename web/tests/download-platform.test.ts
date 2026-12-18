import { afterEach, expect, it, vi } from 'vitest';
import { assetDownloadName, buildAttachmentDownloadUrl, downloadAsset, prefetchOriginal, saveImage } from '../src/utils/download';
import { canShareOriginal, isIOS, resolveSavePlatform } from '../src/utils/platform';
import type { Asset } from '../src/types/domain';

const asset = { asset_id: 'ipad-download', kind: 'image', title: '原图.png', url: '/api/assets/ipad-download/file', source: 'gateway' } as Asset;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function ipad() {
  vi.stubGlobal('navigator', { platform: 'MacIntel', maxTouchPoints: 5, userAgent: 'desktop Safari' });
}
it('detects desktop-class iPadOS using MacIntel and touch points', () => {
  ipad();
  expect(isIOS()).toBe(true);
  expect(resolveSavePlatform()).toBe('ios-album');
  expect(isIOS('desktop Safari', 0, 'MacIntel')).toBe(false);
});
it('builds an accurate same-origin attachment URL and sanitizes the filename', () => {
  const url = new URL(buildAttachmentDownloadUrl(asset, '../原图".png'));
  expect(url.origin).toBe(location.origin);
  expect(url.pathname).toBe('/api/assets/ipad-download/file');
  expect(url.searchParams.get('download')).toBe('1');
  expect(url.searchParams.get('filename')).toBe('原图_.png');
  expect(assetDownloadName(asset)).toBe('原图.png');
});
it.each(['download', 'save'])('iPad HTTP %s clicks server attachment synchronously without fetching blobs', async action => {
  ipad(); vi.stubGlobal('isSecureContext', false);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}));
  const anchors: HTMLAnchorElement[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { anchors.push(this); });
  const pending = action === 'download' ? downloadAsset(asset) : saveImage(asset);
  expect(anchors).toHaveLength(1); // before awaiting the result: still in the user gesture
  expect(anchors[0].download).toBe('原图.png');
  expect(new URL(anchors[0].href).searchParams.get('download')).toBe('1');
  expect(fetch).not.toHaveBeenCalled();
  await pending;
});
it('desktop without file sharing also uses the synchronous attachment path', async () => {
  vi.stubGlobal('isSecureContext', false);
  const fetch = vi.spyOn(globalThis, 'fetch');
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const promise = downloadAsset(asset);
  expect(click).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
  await promise;
});
it.each(['NotAllowedError', 'TypeError', 'AbortError'])('secure file share handles %s truthfully', async name => {
  ipad(); vi.stubGlobal('isSecureContext', true);
  const sharingAsset = { ...asset, asset_id: `share-${name}` };
  vi.stubGlobal('navigator', { platform: 'MacIntel', maxTouchPoints: 5, userAgent: 'Safari',
    canShare: vi.fn(() => true), share: vi.fn(async () => { throw Object.assign(new Error(name), { name }); }) });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Blob(['original'], { type: 'image/png' })));
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  expect(canShareOriginal(new File([], 'image.png'))).toBe(true);
  prefetchOriginal(sharingAsset);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(await saveImage(sharingAsset)).toBe(name === 'AbortError' ? 'cancelled' : 'downloaded');
  expect(click).toHaveBeenCalledTimes(name === 'AbortError' ? 0 : 1);
});
