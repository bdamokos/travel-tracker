# Service worker, offline editing and autosave

Read this before changing `public/sw.js`, `public/sw-unregister.js`, `ServiceWorkerRegistration`, `src/app/lib/serviceWorker*.ts`, `src/app/lib/offlineDeltaSync.ts`, `src/app/lib/unsavedEdits.ts` or editor autosave hooks.

## Scope

- The service worker and offline editing UI exist only on the admin host. On public hosts `src/proxy.ts` rewrites `/sw.js` to `public/sw-unregister.js`, a kill switch that deletes the old worker's caches and unregisters (it never reloads). Public pages and embeds ship none of the offline JS (see `docs/caching-and-derived-data.md` for how layouts load it).
- Fetch handling short-circuits cross-origin requests (except explicitly allowed hosts such as OSM tiles); otherwise `navigate` interception hijacks links to sibling `*.bdamokos.org` subdomains.

## Cache rules

- Private API families (shadow trips, backups, accommodations, expense links, and anything else answering `private, no-store`) are network-only. Their exclusion must run before the document-navigation and warmup branches, use the same classification for activation eviction, and reject private redirect destinations during app-shell precaching.
- Respect server `Cache-Control: no-store`. When nothing is cached and the network fails, return an explicit offline `503`, never throw from the fetch handler.
- Data APIs (`/api/travel-data*`, `/api/cost-tracking*`) are network-first. After a successful non-GET write, invalidate the data cache in the background; `/api/cost-tracking*` writes also invalidate `/api/travel-data*` and `/admin/api/accommodations*`, because some cost endpoints persist travel-side changes.
- Stale-while-revalidate handlers register background revalidation with `FetchEvent.waitUntil`.
- Cache Storage is best-effort: `open`/`put`/`delete` can throw in restricted contexts; fall back to network/offline responses instead of surfacing `TypeError: Load failed`.
- Never store redirected responses (`Response.redirected`, `opaqueredirect`, 3xx). Safari refuses to load them offline ("Response served by service worker has redirections"). `activate` also purges redirect entries from every active cache.
- `OFFLINE_TILE_PNG_BYTES` must remain a valid 1×1 transparent RGBA PNG.

## Install, activation and versioning

- Install precaches only a minimal shell; broad route/data warmup happens later and must not block activation (a long install leaves workers stuck in `installing`). Shell entries such as `/` redirect to `/admin`: with `redirect: 'manual'` the response is an unreadable `opaqueredirect`, so fall back to a followed same-origin fetch and store the final non-redirect response under the original key. Collect every critical failure and throw one combined error.
- Any change to cache-safety rules bumps `CACHE_VERSION` in `public/sw.js` and evicts affected entries from surviving caches; response headers cannot remove copies already in Cache Storage. `ServiceWorkerRegistration` reads the version from `/sw.js` (never hardcode it twice) and performs a one-time legacy reset (unregister + delete old caches) on version migrations.
- Offline navigation fallback is path-aware: `/admin*` prefers the admin shell (exact query for tab routes such as `/admin?tab=cost`, `ignoreSearch` only for path-only fallback keys); `/maps`, `/map`, `/embed`, `/calendars` prefer the public shell.
- Warmup fetches send `x-travel-tracker-precache: 1` (a plain `fetch('/admin/...')` is not a navigation request). Retry counts include only transient failures (network, 5xx, 429). Warmup and update checks pause while the tab is hidden. Offline-ready UX listens for `travel-tracker-service-worker-offline-ready` and reads the latest detail from `sessionStorage` key `travel-tracker-service-worker-offline-ready-detail-v1`.

## Updates and unsaved edits

- Update flow: `travel-tracker-service-worker-update-available` → user → `travel-tracker-service-worker-apply-update`. Reload on `controllerchange` only when this tab sent `SKIP_WAITING`.
- Activation and reloads wait while `window.__TRAVEL_TRACKER_IS_DIRTY__` is truthy. Every autosaving editor must publish its state with `usePublishUnsavedEdits(hasUnsavedChanges || autoSaving)`; the legacy reset reloads only once `whenNoUnsavedEdits` fires. Reload through `reloadPage` (`src/app/lib/pageReload.ts`) so tests can observe it.
- `initializeServiceWorker` checks `isUnmounted` after every await and catches reset/registration errors; ignore transient `registration.update()` `InvalidStateError` (WebKit "newestWorker is null").

## Autosave deltas and the offline queue

- Trip and cost autosave send `PATCH ?id=…` with a `deltaUpdate` (added / updated / removed-by-id / optional order per collection) and fall back to a full `PUT` when the delta fails. The server rebuilds current state and applies only explicit operations: an omitted field is never a deletion; a cleared optional field is sent as `null` in `updated` and deleted by `applyCollectionDelta` (JSON drops `undefined`). Shared logic lives in `src/app/lib/collectionDelta.ts`; both endpoints parse bodies with `dateReviver`, and validators check scalar field types.
- Snapshots must keep `Date` instances (`structuredClone` or reviver parse, never a plain JSON round-trip). `snapshotTravelData` shares `routePoints` arrays with live state: replace them, never mutate in place.
- When offline, deltas are queued in localStorage (`offlineDeltaSync.ts`). A queued delta is not persisted: do not advance `lastSaved*` refs until the server confirms, and guard retries with `hasPendingOfflineDeltaFor*Id`. On successful sync the active editor advances its last-saved snapshot from the synced entry and clears the unsaved indicator only if the current draft still matches it.
- Server-base divergence is a conflict, never auto-merged; conflicts surface in `OfflineDeltaBanner`, which can dismiss/discard them and emits the queue-change event.
- `syncOfflineDeltaQueue` may run concurrently; later callers subscribe their callbacks rather than being dropped. Reads validate metadata and kind-specific delta schema and discard malformed entries (otherwise reconnect crash-loops). Writes watch projected storage use (5 MiB fallback, `navigator.storage.estimate()` when available) and log quota failures with payload size.
