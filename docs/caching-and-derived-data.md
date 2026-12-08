# Caching, derived data and host-aware delivery

Read this before changing public map/calendar pages, `src/proxy.ts`, `src/app/lib/hostDeliveryPolicy.ts`, ETag/304 handling, or anything under `<dataDir>/.derived/`.

## Host-aware delivery

- One app serves an admin host and public hosts; `isAdminDomain()` / request Host decides. Public responses are derived from privacy-filtered view models, never from whole trips.
- `src/proxy.ts` sets per-request cache policy via `hostDeliveryPolicy.ts`. On public hosts `/maps`, `/map/<id>`, `/embed/<id>`, `/calendars/<id>` documents get `public, max-age=0, s-maxage=600, stale-while-revalidate=600`; RSC requests get `private, no-store`. Keep the stale window short: these pages are gated only by privacy flags (calendar HTML includes accommodation details), so privacy changes must propagate within minutes. On the admin host detail pages are `no-store` and the admin shell `private, no-cache` (so the admin worker can store it).
- Proxy-set `Cache-Control` survives dynamic rendering, except on rewrites to `public/` files (Next's static server sets `public, max-age=0`). Keep these paths out of `next.config.js` `headers()`, which is fixed at build time.
- `next.config.js` sets `skipProxyUrlNormalize: true`; otherwise Next strips `RSC`/`Next-Router-*` headers and `_rsc` before the proxy runs, and a bare `RSC: 1` 307 could be edge-cached for every visitor. Verify proxy header decisions with curl against the built server, not only unit tests.
- The root layout must not call request APIs (`headers()` there makes every route dynamic). `src/app/admin/layout.tsx` renders `AdminOfflineClient` unconditionally; host-aware `/maps`, `/map/[id]`, `/calendars/[tripId]` layouts render the server component `AdminOfflineShell`. `AdminOfflineClient` loads its components via `next/dynamic`, because statically imported client components land in every page's entry script. `/robots.txt` is a host-aware route handler.
- `/embed` must not render `<html>`/`<body>` (the root layout owns them); its styles live in `embed.module.css`.
- `next.config.js` sets `images.unoptimized`: the app has no `next/image`, and `/_next/image` must not become a public remote-image transcoding proxy.

## Public map model

- `/map/[id]` and `/embed/[id]` render from the allow-listed view model in `src/app/lib/publicMapModel.ts`: leaf route segments only, Douglas–Peucker simplified, 5-decimal encoded polylines (`polyline.ts`), a coarse inline overview, finer levels (`DETAIL_LEVEL_SPECS`) from `GET /api/map/<id>/geometry?v=<version>&lod=<n>` loaded by `createDetailLevelLoader` (a level counts only once applied; failures retry on the next zoom, never in a loop). New client fields go into the model allow-list and its privacy test, never by passing trip objects through.
- The geometry route picks the variant from the Host: admin host → admin model, `private, no-store`; otherwise public, `immutable` under a current or retired `v`, 307 to the current version otherwise. `variant=public` (embed) forces the public model.
- Next 16 strips `Content-Encoding`/`Content-Length` from route-handler responses and gzips them itself, so store and return plain JSON (precompressed bodies arrive double-encoded).

## On-disk derived caches (`<dataDir>/.derived/`, all regenerable)

Common rules: build single-flight; write to a temp file/dir, fsync, then rename; stat the source before and after loading and store only if both keys match (content read before a save must never be filed under the saved file's key); keep nothing in process memory (the Bun heap never shrinks). Keys always include the build identity (`src/app/lib/buildIdentity.ts`: `.next/BUILD_ID`, overridable by `TRAVEL_TRACKER_BUILD_ID` in tests) so derived data and edge validators never outlive a deploy that changes privacy filtering or model shape.

- `map/<tripId>/<public|admin>/<key>/` (`publicMapModelStore.ts`): page and geometry JSON keyed by build identity + trip size/mtime/ctime (+ `shadowTravelData.json` for admin). Reads sources through the uncached `loadMapTravelData`. An unreadable `page.json` is replaced, not rebuilt per request. Superseded keys are retired (`.retired` marker), not deleted, for `RETIRED_GRACE_MS` (25 h) and at most 4, because edge-cached and open pages still request their own version's geometry.
- `trip-index/<trip file>` (`tripIndex.ts`): listing summaries keyed by size/mtime/inode and checked against the build identity; read by `listAllTrips`, `/maps`, `/api/travel-data/list`, the preloader and RSS. Add listing fields there (bump `TRIP_INDEX_VERSION`) instead of parsing whole trips.
- `responses/<tripId>/<kind>/<key>.json` (`tripResponseStore.ts`): whole-trip GET bodies for `/api/travel-data?id=` (admin and public), `/api/cost-tracking?id=` and `/api/travel-data/<id>/expense-links`, streamed from the open file. One miss builds every kind in its group from one parse; superseded keys are deleted; a failed write serves the built body; a failed load is never stored (`null` marks a kind the trip has nothing for). Saves need no hook: the new file stat selects a new key. New fields or filters go into the builders in `tripResponses.ts`, never the handlers; `trip-response-store.test.ts` compares every kind byte-for-byte with the pre-store path. Keep `getJsonContentType()` and the 304 check ahead of the store.

## ETags and request-scoped caches

- `/api/travel-data` GET, the admin items endpoint and RSS answer `If-None-Match` (RSS also `If-Modified-Since`) with 304 from the trip file's stat before reading it. `buildTripEtag` always salts with the build identity; each caller adds its own salts (`/api/travel-data`: `TRAVEL_DATA_ETAG_VERSION` and host mode; items: `TRAVEL_ITEMS_ETAG_VERSION`; RSS: `RSS_FORMAT_VERSION` and origin). A new caller whose body varies by host must pass the host mode itself. Bump format constants only for changes within one build. Admin responses stay `no-store`.
- Server components share one trip parse per request via React `cache()` (`loadUnifiedTripDataForRender`, `loadMapPageData`). Never use these in route handlers (save-then-reload would see the cached copy) and never mutate their results.
- Calendar pages get view models without route geometry (`buildPublicCalendarTrip`, `buildAdminCalendarTrip` in `calendarPrivacy.ts`); the admin one also omits cost data.
- Admin travel-item pickers read `GET /api/travel-data/<id>/items` through `loadTravelItems` (`travelItemsCache.ts`, one shared request per trip, 30 s reuse, invalidated by `setCachedTravelData`).
