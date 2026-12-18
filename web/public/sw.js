/* StageDesk service worker cleanup shim.
 *
 * Online AIGC workbench requires live connectivity to the workstation; keeping
 * an active fetch-intercepting SW causes iPadOS standalone PWA cold-start and
 * auth-redirect black screens. This shim evicts any legacy stagedesk-* caches
 * and unregisters itself without intercepting navigation or API requests.
 * (Reference: ./index.html is always fetched directly from the network.)
 */

const PREFIX = 'stagedesk-';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key.startsWith(PREFIX)).map((key) => caches.delete(key)),
      );
      await self.registration.unregister().catch(() => undefined);
    })(),
  );
});

self.addEventListener('fetch', () => {
  // Pass through directly to browser network stack.
});
