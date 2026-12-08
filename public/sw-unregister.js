// Served as /sw.js on public hosts. Public pages no longer use a service worker: this one replaces
// any worker an older release installed, deletes that worker's caches and unregisters itself.
// It has no fetch handler, so requests go straight to the network and pages are never reloaded.
const OWNED_CACHE_PREFIXES = ['app-shell-', 'static-', 'data-', 'tiles-'];

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cacheNames = await caches.keys();
        await Promise.all(
          cacheNames
            .filter((cacheName) => OWNED_CACHE_PREFIXES.some((prefix) => cacheName.startsWith(prefix)))
            .map((cacheName) => caches.delete(cacheName))
        );
      } catch (error) {
        console.warn('[sw] Unable to clear caches while unregistering.', error);
      }

      try {
        await self.registration.unregister();
      } catch (error) {
        console.warn('[sw] Unable to unregister.', error);
      }
    })()
  );
});
