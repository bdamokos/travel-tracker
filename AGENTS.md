# Travel Tracker – Agents Guide

## Project Snapshot
- Next.js 15 + React 19 + TypeScript + Tailwind CSS 4
- Maps via Leaflet/react-leaflet; data fetching with SWR; charts via Recharts
- Private cost tracker with YNAB import, backup management
- Primary UI modes: admin (editing) and public map views
- License: MIT (2025-2026, Bence Damokos)

## Stack
- Package manager: Bun (bun.lock, Docker uses oven/bun)
- Tests: Jest (unit: jsdom, integration: node)
- Linting: ESLint + TypeScript strict mode
- Path alias: `@/` points to `src/`

## Commands

### Development
- Install: `bun install`
- Dev server: `bun run dev` (port 3000; set NEXT_PUBLIC_APP_MODE=admin or embed for role-specific UIs)
- Build: `bun run build`
- Start production: `bun run start`

### Quality Checks
- Lint: `bun run lint`
- Run all tests: `bun run test`
- Unit tests: `bun run test:unit`
- Integration tests: `JEST_INTEGRATION_TESTS=true bun run test:integration`
- Run tests in watch mode: `bun run test:watch`
- Coverage: `bun run test:coverage`
- Accessibility tests: `bun run test:accessibility`

### Running Single Tests
- Unit: `bun run test:unit -- path/to/test.test.ts`
- Integration: `JEST_INTEGRATION_TESTS=true bun run test:integration -- path/to/test.integration.test.ts`
- By test name: `bun run test:unit -- --testNamePattern="test name"`

## Test Data Setup
For seeding a fresh server with sample map data (trips, locations, routes, cost tracking), see `TEST-DATA-SETUP.md`.

## Code Style Guidelines

### Imports
- Use `@/` alias for src imports: `import { Component } from '@/app/components/Component'`
- Group imports: React/external libraries first, then internal, then types
- Client components: `'use client'` directive at file top

### Types
- Strict TypeScript enabled (noImplicitAny, noImplicitReturns, strictNullChecks)
- Define types in `src/app/types/index.ts` (all core data models)
- Use `type` for object shapes, `interface` for extensible contracts
- Explicit return types on exported functions
- Avoid `any` - use `unknown` with type guards when necessary

### Naming Conventions
- Components: PascalCase (e.g., `LocationManager`, `RouteForm`)
- Functions/variables: camelCase (e.g., `getLocationById`, `tripData`)
- Constants: SCREAMING_SNAKE_CASE for true constants, lowercase for config
- Test files: `*.test.ts` or `*.test.tsx` (unit), `*.integration.test.ts` (integration)
- Interfaces: PascalCase with `I` prefix discouraged (use bare interface names)

### Formatting
- Use functional components with hooks (useState, useEffect, etc.)
- Destructure props in function signature
- Keep comments minimal; prefer self-documenting code
- Use template literals for string interpolation
- Arrow functions for callbacks, regular functions for methods

### Error Handling
- API routes: try/catch blocks with NextResponse.json({ error }, { status })
- Use proper HTTP status codes (400 for bad input, 500 for server errors)
- Log errors with context (avoid logging sensitive data)
- Provide user-friendly error messages in UI, technical details in console

### React Patterns
- Props interfaces defined above component
- Use React.Dispatch<React.SetStateAction<T>> for setState types
- Prefer controlled components for forms
- Use `const [value, setValue] = useState<T>(defaultValue)` for typed state

### Testing
- Unit tests: test pure functions, components with jest-axe for a11y
- Integration tests: test API endpoints, data flow, full user journeys
- Use test pyramids: integration tests build on each other (create → update → verify)
- Mock external APIs (routing, YNAB) in tests
- Set environment variable TEST_DATA_DIR to avoid writing to real data during tests

### Data Handling
- Use src/app/lib/dataDirectory.ts for data directory resolution
- Data stored in `data/` directory (JSON files and backups)
- Treat data directory contents as real user data
- Use getDataDir() for data paths to support test environment overrides

### Accessibility (Critical)
- All components must meet WCAG AA level (AAA ideal)
- Use React Aria (@react-aria/*) for accessible component primitives
- Include aria-label, aria-labelledby, aria-describedby appropriately
- Test with jest-axe in unit tests
- Keyboard navigation must work for all interactive elements
- No color-only indicators for information

## Before Finalizing
- Ensure build passes: `bun run build`
- Run linter: `bun run lint`
- Run relevant tests: unit + integration for affected features
- Verify accessibility: `bun run test:accessibility` or manual testing

## Git Workflow
- Remote awareness: github is push target, origin is forgejo
- Feature branches: use `deploy/start-worktree.sh` to create worktrees
- Worktrees created in `.worktrees/` folder - manually cd into them
- Commit only after tests pass and linting is clean

## Deployment
- Multi-stage Dockerfile with Bun runtime
- Standalone Next.js output served on port 3000
- docker-compose.yml: admin UI on 3001, embed maps on 3002
- Both services mount shared `travel-data` volume
- Production configs in `deploy/` directory

## Code Organization
- Pages: `src/app/` with Next.js App Router
- Components: `src/app/components/` and `src/app/admin/components/`
- Utilities: `src/app/lib/` for shared functions
- Tests: `src/app/__tests__/` with `unit/`, `integration/`, and `accessibility/` subdirectories
- Types: All core types in `src/app/types/index.ts`
- API Routes: `src/app/api/` following Next.js route conventions

## Important Patterns
- Data isolation: Tests use `TEST_DATA_DIR` env var to avoid modifying real data
- Mock external services: Routing and YNAB APIs are mocked in integration tests
- Test pyramids: Integration tests build incrementally (create → read → update → delete)
- Accessibility-first: Use React Aria primitives instead of raw HTML elements
- Type safety: All functions have explicit return types, no implicit any

## Philosophy
"Go to the Moon not because it is easy, but because it is hard" - do not compromise on testing or correctness even when difficult. Test thoroughly, write maintainable code, prioritize accessibility.

## New learnings
As you go, document new learnings, discoveries, important structural decisions in this AGENTS.md file.

- `deploy/start-worktree.sh` must not read, copy, or modify the main repository's `deploy/.env`: selected branches control destination filesystem entries, including symlinks. It preserves Bun's existing project environment-file behavior during lifecycle-disabled dependency installation. Provision any needed deployment configuration separately through the approved secrets workflow.
- Restore SSH and SCP must enforce `StrictHostKeyChecking=yes` in their shared authentication wrapper, with DNS auto-trust, connection reuse and localhost/proxy host-authentication bypasses disabled so every connection checks its independently verified known-host entry. Unknown or changed keys must stop before authentication; exercise every transport stage through the synthetic restore harness.

- Restore authentication must keep passwords out of process arguments, exported environment variables and remote command text: use `sshpass -d` with a pipe-backed descriptor and send sudo input through SSH stdin. Run `python3 tools/tests/test_restore_auth.py` for synthetic-only transport, archive-stream and failure-path coverage; never test against real credentials or a host.

- CSV cell quoting must include bare CR as well as LF, commas and quotes after formula-prefix sanitization; otherwise CR-aware readers can turn embedded expense/payee text into new records. Export regression tests roundtrip actual helpers through Python's standard-library CSV reader, so local test environments need `python3`.
- YNAB file preview must index category mappings once and retain the first entry for each exact category name, including `none`; overwriting duplicate names changes preview/import agreement. Keep original transaction indices when processing so instance import keys remain stable.
- Private shadow-trip and backup API families must use network-only service-worker handling and `private, no-store` responses. Cache-safety migrations must bump `CACHE_VERSION` and evict private entries from surviving caches as well as deleting old versions; response headers alone cannot remove legacy Cache Storage copies.
- YNAB ZIP extraction must count actual output bytes before retaining chunks or decoding UTF-8. JSZip pause does not stop an active synchronous inflater call; `ynabZip` reads raw ZIP member bytes with yauzl and owns a native zlib stream inside an awaited `pipeline` so overflow destroys upstream expansion before rejection completes.

- Weather range limits must count the same local calendar days that `formatISO`/`addDays` consume. Construct day ordinals with `setUTCFullYear(year, month, day)` together: both `Date.UTC` and date-fns 4.1.0 calendar differences can normalize year-zero leap days through 1900. Bound enumeration independently because cached summary ranges also reach it.
- Public privacy filtering must sanitize every present collection independently: unified trips can contain `days` alongside top-level `locations` and `routes`, including when `days` is empty. Route privacy rules also apply recursively to nested `subRoutes` while retaining public geometry.

- Next.js 16.4.1 raises the optional Sharp dependency floor to `^0.35.5`. Verify the effective lockfile/platform package separately from Next's version; image optimization is reachable directly through `/_next/image` even without `next/image` imports.

- `zod` is pinned in both `dependencies` and `overrides` in `package.json`; bump the two together. The GitHub `Validate tests` workflow (lint, build, unit, accessibility and integration tests plus the restore harness) runs on every PR again since 7 Dec 2026; a PR that conflicts with `main` gets no `pull_request` runs at all, so rebase before judging CI.

- Next.js 16.3.3 requires regenerating `bun.lock`, including its Next/SWC and Sharp dependencies. Active build CI uses `bun install --frozen-lockfile` to detect manifest-only Dependabot updates. Docker uses Bun 1.3.14 for installation and serving, with Node installed only in the builder stage because Bun-native Next.js 16.3.3 builds crash on Alpine (Bun 1.3.4 during page collection; 1.3.14 on build exit).

- Added `distanceOverride` on travel route segments to support manual distance overrides in admin route editors and distance summaries.
- Date handling in admin trip/cost editors should use browser-local calendar-day semantics. Prefer helpers in `src/app/lib/localDateUtils.ts` (`parseDateAsLocalDay`, `formatLocalDateInput`, `getTodayLocalDay`, `getLocalDateSortValue`) over raw `new Date('YYYY-MM-DD')` and `toISOString().split('T')[0]` in editor flows.
- Running Jest in this repo may hit haste map collisions from `.worktrees/` and `.next/standalone`; when running targeted suites locally, pass `--modulePathIgnorePatterns="<rootDir>/.worktrees"` and `--modulePathIgnorePatterns="<rootDir>/.next"` if needed.
- Location duration calculations in admin editors should use controlled date-picker state and `calculateDurationInDays` from `src/app/lib/durationUtils.ts`; relying on stale form state or fallback-to-today logic can show incorrect day counts while nights remain correct.
- Trip autosave now supports `PATCH /api/travel-data?id=...` with a `deltaUpdate` payload (added/updated/removed-by-id + optional order per collection); server-side merge is defensive and never treats omitted fields as deletions, and clients should fallback to full `PUT` when delta save fails.
- Cost tracker autosave now supports `PATCH /api/cost-tracking?id=...` with `deltaUpdate`; backend reconstructs current cost state first and applies only explicit add/update/remove operations, so partial/dirty deltas cannot implicitly wipe budgets/expenses.
- Delta helper cloning must preserve `Date` instances (prefer `structuredClone` or JSON parse with `dateReviver` fallback); plain `JSON.parse(JSON.stringify(...))` breaks runtime date types in autosave snapshots and merge flows.
- Keep PATCH body parsing consistent between travel and cost endpoints: both should deserialize with `dateReviver` so delta merge/type semantics for date fields stay aligned across autosave APIs.
- Public embeddable map now merges repeated visits by normalized location name + coordinates, shows a count badge on the pin for repeat visits, and renders popup visit history grouped under one marker.
- Shared map-facing trip types now live in `src/app/types/index.ts` as `MapTravelData`/`MapTravelLocation`; avoid duplicating ad-hoc `TravelData` interfaces across map page, embed page, and embeddable map component.
- `createCountMarkerIcon` now supports an optional `highlighted` flag so merged multi-visit markers can preserve the closest-location visual highlight cue.
- Added a lightweight `public/sw.js` service worker + `ServiceWorkerRegistration` client component to cache app shell, Next static assets, OSM tiles, and key travel/cost API responses with stale-while-revalidate for offline-first behavior and automatic update checks on reconnect.
- Service worker caching should respect server cache intent (`Cache-Control: no-store`) and return explicit offline 503 responses when no cached entry exists, instead of throwing fetch-handler errors.
- Shared collection-delta logic now lives in `src/app/lib/collectionDelta.ts`; both travel and cost delta modules should import it to avoid divergence in add/update/remove/order semantics.
- Delta shape validators should enforce scalar field types (e.g., number/string/date-like) in addition to collection structure to reject malformed PATCH payloads early.
- Service worker updates now use `travel-tracker-service-worker-update-available` and `travel-tracker-service-worker-apply-update` window events, and defer activation/reload while `window.__TRAVEL_TRACKER_IS_DIRTY__` is truthy to avoid interrupting unsaved edits. Editors set that flag through `usePublishUnsavedEdits(hasUnsavedChanges || autoSaving)` (`src/app/lib/unsavedEdits.ts`; trip, cost and shadow editors); nothing set it before 8 Dec 2026, so every reload ran regardless. The legacy cache-version reset reloads only once `whenNoUnsavedEdits` fires (it skips registration meanwhile; the reload registers). New autosaving editors must publish their state too; reloads go through `reloadPage` (`src/app/lib/pageReload.ts`) so tests can observe them.
- Autosave flows must treat queued offline deltas as `queued` (not persisted): do not advance `lastSaved*Ref` until server confirmation, and guard repeated offline retries with `hasPendingOfflineDeltaFor*Id` checks.
- `syncOfflineDeltaQueue` may be called concurrently (service worker startup + editor hooks); concurrent callers must subscribe callbacks instead of dropping later `onConflict`/`onSynced`/`onError` handlers.
- Offline queue parsing must validate persisted metadata (`queuedAt`, `updatedAt`, optional `conflictDetectedAt`) and kind-specific delta schema, then discard malformed entries during read to prevent reconnect-time sync crash loops.
- Offline delta queue writes should monitor projected localStorage usage (fallback 5 MiB budget plus `navigator.storage.estimate()` when available) and emit warning/critical logs before quota exhaustion; quota exceptions should be logged explicitly with queue payload size metadata.
- Data API caching in `public/sw.js` should be freshness-first (`networkFirst`) and must invalidate `DATA_CACHE` on non-GET writes to `/api/travel-data*` and `/api/cost-tracking*` so post-save reloads cannot regress to stale snapshots.
- Offline editing now uses a local queued-delta model (`src/app/lib/offlineDeltaSync.ts`): autosave can queue travel/cost deltas when offline, sync retries on reconnect, server-base divergence is treated as a conflict (not auto-merged), and queue state is surfaced via a global banner (`OfflineDeltaBanner`) plus conflict popups.
- Integration test global setup (`jest.integration.setup.js`) starts `next dev`; Next may auto-rewrite `tsconfig.json` (for example forcing `compilerOptions.jsx` to `preserve`) via TypeScript setup verification, so test runs can dirty `tsconfig.json` if it diverges from Next-required defaults.
- `TravelItemSelector` supports an optional quick-link action (`showMostLikelyQuickLink`) that auto-selects the nearest dated travel item (preferring locations on tied day distance), while retaining manual dropdown selection for overrides.
- Nearest-day ranking in `TravelItemSelector` quick-link logic depends on `MS_PER_DAY`; keep this constant defined in the component when refactoring date distance calculations.
- `TravelItemSelector` route labels should resolve dates from `route.date`/`segment.date` first and only fallback to legacy `departureTime`; transport labels should prefer `transportType` with legacy `type` fallback for migrated trips.
- Service worker navigation/cache writes should ignore redirect responses; caching redirected documents can cause Safari offline loads to fail with "Response served by service worker has redirections".
- When service worker cache-safety rules change (for example excluding redirect responses), bump `CACHE_VERSION` in `public/sw.js` to evict previously stored incompatible entries.
- Service worker `activate` should defensively purge redirect responses from all active caches so legacy or manually inserted redirect entries cannot trigger Safari offline navigation errors.
- Critical app-shell precache entries (notably `'/'`) may still resolve through server redirects; pre-cache should follow same-origin `Location` hops manually and cache the final non-redirect response under the original key so install does not fail.
- `createCountMarkerIcon` now supports `badgeVariant` (`cluster`/`visit`) so repeat-visit count badges can stay visually distinct from cluster/spiderfy count badges while preserving counts during group expand/collapse transitions.
- In `EmbeddableMap`, use shared group-item icon selection for both normal and expanded (spiderfied) states so multi-visit locations keep their `visit` badge when groups are expanded/collapsed.
- For CSS lint compatibility, prefer modern color notation (e.g., `rgb(15 23 42 / 35%)`) over legacy `rgba(...)` in new marker styling rules.
- Marker badge colors and visit shadow are now defined as `:root` CSS variables in `globals.css`; new badge styling should use those variables instead of hardcoded literals.
- In Codex/CI-like environments, Turbopack may fail `next/font/google` fetches with TLS errors; older Next 16.1 builds used `experimental.turbopackUseSystemTlsCerts = true`, but Next 16.2 rejects that key, so do not re-add it without checking current Next config support.
- Avoid top-level imports of Node-only modules in `instrumentation.ts`; use runtime-gated dynamic imports inside `register()` so Edge compilation doesn't traverse Node-only dependency graphs.
- Unified trip persistence should serialize writes per file and commit via temp-file rename (atomic replace); overlapping saves to the same `trip-*.json` can otherwise interleave and produce malformed JSON with NUL padding/trailing stale bytes.
- `loadUnifiedTripData` now attempts one-pass self-healing for malformed `trip-*.json` files by parsing the valid JSON prefix (parser position / first NUL cutoff), backing up the original bytes under `data/backups/corrupted-trip-*.json.corrupt`, and atomically rewriting the recovered trip file.
- Train/metro auto-routing now attempts OSM rail-network pathfinding via `src/app/lib/railRouting.ts` (Overpass rail graph + shortest-path) before OSRM road fallback; endpoints are configurable via `NEXT_PUBLIC_RAIL_OVERPASS_ENDPOINTS`/`RAIL_OVERPASS_ENDPOINTS` (comma-separated, CORS-capable endpoint first for client usage).
- In service worker install flows, `fetch(url, { redirect: 'manual' })` can return `opaqueredirect` for same-origin navigational redirects (like `'/' -> '/admin'`) without a readable `Location` header; pre-cache resolution must fallback to a same-origin followed fetch and cache a cloned non-redirect response, or registration may resolve then turn `redundant` with no active controller.
- Service worker offline navigation fallback must be path-aware (`/admin*` should prefer cached admin shell; `/maps|/map|/embed|/calendars*` should prefer public shell) to avoid cross-serving the public UI when admin navigation falls back under stale/offline conditions.
- Service worker fetch handling must short-circuit cross-origin requests (except explicit allowed hosts like OSM tiles); otherwise `navigate` interception can hijack outbound links to sibling `*.bdamokos.org` subdomains from controlled pages.
- Open-Meteo calls in `weatherService` now serialize through a shared in-process queue and honor `429` backoff hints from `Retry-After` plus `RateLimit-Reset`/`X-RateLimit-Reset` (with exponential fallback) to reduce repeated throttle failures under concurrent weather fetches.
- For strict TypeScript builds, async queue resolver callbacks should use a non-null gate object (`{ promise, release }`) instead of nullable closure vars to avoid `never` callable errors in `finally` blocks.
- Embeddable map transport legend clarity now depends on both `transportationConfig` styling (`color`, `dashArray`, `weight`, `opacity`) and `TRANSPORT_LEGEND_ORDER` in `src/app/map/[id]/components/EmbeddableMap.tsx`; update both when introducing new transport types.
- When route payloads contain both legacy (`type`, `fromCoordinates`, `toCoordinates`) and modern (`transportType`, `fromCoords`, `toCoords`) fields, map/shadow transforms should prefer modern fields first so inline edits immediately affect rendered styling/geometry.
- Cached `historical-average` entries for near-future dates should not force immediate re-fetch on every restart: refresh eligibility now uses a time-based staleness window (~6h) and expiry checks, and fallback near-future entries should use forecast-style TTL (`expirationForDate`) rather than immediate expiry timestamps.
- Startup preloading in `mapDataPreloader` remains the hot-path for location enrichment: it should continue calling both `wikipediaService.getLocationData` and `weatherService.getWeatherForLocation`, dedupe Wikipedia by location identity (name+coords), and dedupe weather by location stay key (coords+date range).
- Service worker fetch strategies in `public/sw.js` must treat Cache Storage access as best-effort (open/put/delete can fail in restricted browser contexts); fall back to network/offline responses instead of letting cache exceptions bubble into client-side `TypeError: Load failed`.
- `mapDataPreloader` should call `weatherService.getWeatherForLocation(..., { preferCache: true })` during startup warming so existing cached weather stays hot without triggering immediate upstream refresh churn on every server restart.
- Server-rendered map views (`/map/[id]` and `/embed/[id]`) should normalize map payloads through `normalizeMapTravelData` so route segments consistently prefer `transportType`/`fromCoords`/`toCoords` over legacy `type`/`fromCoordinates`/`toCoordinates` before styling.
- Public map marker enrichment currently requests `/api/weather/date` eagerly for each rendered marker, while `weatherService` serializes upstream Open-Meteo calls through a process-wide `rateLimitQueue` (`RATE_LIMIT_MS = 1000`); large marker fan-out and startup preloading contention can queue requests long enough to hit Cloudflare 524 origin timeouts.
- `weatherService.getWeatherForDate` now routes through `getWeatherForLocation` for single-day ranges first, so `/api/weather/date` reuses the same file-cache/prewarm path before attempting direct upstream fallback.
- Startup weather preloading now warms both stay-range summaries (`getWeatherForLocation`) and a deduped “today by coordinates” single-day set (`getWeatherForDate`) so popup weather requests can hit warm cache.
- `EmbeddableMap` debug mode is query-driven (`/map/[id]?debug=1`): route logs should include parent and leaf-segment point counts, and clicking a rendered segment should open a popup with parent route id/type, segment id/type, point source, and point count.
- Service worker install should only pre-cache a minimal shell and must not block activation on broad route/data pre-cache fetches; long-running install pre-cache can leave registrations stuck in `installing` and keep stale workers controlling chunk/navigation behavior.
- Service worker-driven offline warmup for route documents should mark client fetches with `x-travel-tracker-precache: 1`; plain `fetch('/admin/...')` is not a navigation request and otherwise won't enter the app-shell `networkFirst` branch.
- Admin offline-ready UX now listens for `travel-tracker-service-worker-offline-ready` and can read latest warmup detail from `travel-tracker-service-worker-offline-ready-detail-v1` in `sessionStorage`.
- Instagram importer hardening now lives in `src/app/lib/instagramImportUtils.ts`: API routes should normalize `@handle`/URL usernames, default to IG app id `936619743392459` when unset, optionally send session cookies from `INSTAGRAM_SESSIONID`/`INSTAGRAM_CSRFTOKEN`/`INSTAGRAM_DS_USER_ID`, and parse/dedupe posts from varied payload shapes before failing.
- `normalizeInstagramUsername` must validate parsed hosts against an explicit Instagram hostname allowlist (`instagram.com`, `www.instagram.com`, `i.instagram.com`) instead of substring checks like `.includes('instagram.com')`, which accept lookalike hosts such as `evil-instagram.com`.
- Service worker stale-while-revalidate handlers must register background revalidation with `FetchEvent.waitUntil`; non-GET data cache invalidation should run only after successful mutation responses and in background, while navigation cache lookups should ignore search params and prefer cost/travel-specific admin fallbacks to avoid redirecting edits to `/admin`.
- Admin app-shell fallback matching should preserve exact query params for tab-specific routes (for example `/admin?tab=cost`), only using `ignoreSearch` for path-only fallback keys; `/api/cost-tracking*` mutations must invalidate related `/api/travel-data*` and `/admin/api/accommodations*` cache entries because some cost endpoints persist travel-side changes.
- `OFFLINE_TILE_PNG_BYTES` in `public/sw.js` must stay a valid 1x1 transparent RGBA PNG (IHDR color type 6 with IDAT decompressing to `[0,0,0,0,0]`); app-shell pre-cache result handling should log all failed URLs before throwing on critical failures.
- Service worker runtime caching must never persist redirected responses (`Response.redirected === true`) to avoid replaying redirected HTML under non-redirect route keys, and client reload on `controllerchange` should only happen when this tab explicitly initiated `SKIP_WAITING` for an update.
- `ServiceWorkerRegistration` now performs a one-time legacy SW reset for cache-version migrations (unregister existing workers + delete old `app-shell/static/data/tiles` caches before re-registering) and warmup retry counts should only include transient failures (network/5xx/429), not permanent 4xx misses.
- Avoid hardcoding cache version twice: `ServiceWorkerRegistration` should derive `CACHE_VERSION` by reading `/sw.js` and use that value for legacy-reset key/cache detection; `preCacheAppShell` should aggregate all critical failures and throw one combined error containing every failed critical URL reason.
- `initializeServiceWorker` should guard async continuation with `isUnmounted` after awaited steps (cache-version discovery and legacy reset) and catch reset/registration exceptions so teardown cannot race into post-unmount service-worker setup.
- Daily trip-spending bars in `CostSummaryDashboard` are now interactive buttons: selecting a day opens an `AccessibleModal` with same-day actual trip expenses (date-matched via local-day normalization), per-item details, and day total.
- Trip editor location cards should avoid duplicate expense summaries: keep `LinkedExpensesDisplay` as the single green source of linked expenses and show totals there (allocated/split-aware, grouped by currency).
- Browser-side route generation should call a same-origin OSRM proxy (e.g. `/api/routing/osrm`) instead of `router.project-osrm.org` directly to avoid cross-origin failures/no-CORS 5xx masking in admin route editors; `ServiceWorkerRegistration` should catch/ignore transient `registration.update()` `InvalidStateError` rejections (notably Safari/WebKit `"newestWorker is null"`) so they do not surface as unhandled promise rejections.
- `AccessibleDatePicker` should close its popover immediately after a successful calendar date selection; keep that behavior enforced in the shared component rather than relying on individual form wrappers.
- `AccessibleDatePicker` calendar popup should support typed day selection in the visible month (for example `2` then `0` selects day 20), buffering 1-2 digit input in the shared calendar component rather than per-form handlers.
- Admin cost-tracker list loading can request `/api/cost-tracking/list?includeCostData=1` to seed the client-side `costTrackerCache`; cost tracker edit pages should hydrate from that cache first and then revalidate in the background to avoid a second visible load for already-opened trackers.
- Admin trip editing now uses a client-side `travelDataCache` plus trip-list hover/click prefetch; `useTripEditor` should hydrate travel data from cache first, reuse `costTrackerCache` when available for linked-expense UI, and then revalidate in the background instead of cold-loading an already-opened trip.
- `YnabImportForm` transaction rows should pass `loadExistingLink={false}` to `TravelItemSelector`; those rows represent not-yet-imported YNAB transactions, so prefetching `/api/travel-data/[tripId]/expense-links` is unnecessary noise and can surface misleading link-load errors even when the final link save succeeds.
- Route list cards in the travel editor should avoid controlled native `<details>` + `onToggle` feedback loops; prefer explicit button-driven disclosure state for route expansion/collapse, especially on large route lists.
- Route editor forms should treat redundant same-value callbacks from `AccessibleDatePicker`/`AriaComboBox` as no-ops; recreating route state on unchanged date/location values can trigger render loops when child inputs emit mount-time reconciliation updates.
- Travel editor location/route deletion should prompt for confirmation on the no-linked-expenses path; when linked expenses exist, keep using the dedicated delete warning/reassignment dialog instead of stacking a second generic confirm.
- `AccommodationInput` now surfaces parsed YAML `name` values to parent editors; accommodation add/edit forms should auto-fill the top-level accommodation name only while the field is blank or still tracking the last parsed YAML name, so manual overrides are preserved.
- The deploy script can fail after SSH succeeds because `deploy/build-and-push.sh` builds the Docker image and runs a stricter production TypeScript check than ad-hoc local flows; verify the actual `bun run build` output inside the containerized build before changing the shell wrapper.
- When offline delta sync succeeds for the active trip/cost editor, client state must advance its local last-saved snapshot from the synced queue entry and only clear the unsaved indicator if the current in-memory draft still matches that synced snapshot; otherwise newer local edits get hidden or stale unsaved/error state sticks forever.
- Conflict entries in the offline delta queue should be user-resolvable from the persistent top banner: expose dismiss/discard actions that remove stored `status: 'conflict'` entries from localStorage and emit the queue-change event so the warning clears immediately after confirmation.
- Converted cash-source UI should show both sides of the linkage: converted-source cards should surface `cashTransaction.fundingSegments` as per-source funding, and original source-currency cards should also list later cash events (conversions/refunds) that deducted from that source.
- `TravelItemSelector` hydration effects must not depend on live `expenseLinks` when `loadExistingLink={false}`; otherwise fresh empty-array identities can retrigger the clear-selection branch and make the YNAB import link-type select reset immediately after user choice.
- `MultiRouteLinkManager` loads `initialLinks` in a microtask, so its notify effect must not emit `[]` while that load is pending (it would wipe the parent's links, permanently if the saved split fails validation); removing the last link must still emit `[]`. Keep both behaviours covered.
- Cash refund-to-tracking-currency UI should capture the amount received in the tracking currency and derive the exchange rate from the refunded local amount; funded refund-to-base transactions should not be counted as new on-hand cash sources in the refunded currency group, only as deductions against that group’s remaining balance.
- `CostTrackerEditor.handleExpenseAdded` must compose updates from the latest `setCostData(prev => ...)` state, not the captured `costData` prop; otherwise sequential cash updates in one flow (for example refund-to-base followed by exchange-loss fee) can overwrite source-balance deductions and leave stale local cash on hand.
- Derived cash conversion source events are editable in place for metadata like date/title/notes, but date changes must remain between the latest funding source date and the first dependent allocation/conversion/refund date; reuse `getCashSourceDateEditConflict` in `src/app/lib/cashTransactions.ts` when enforcing that rule.
- Cost dashboard trend cards and daily drilldown views should apply `excludedCountries` to actual trip expenses before calculating history/averages; using the raw summary history makes exclusion-aware pacing cards drift from the headline metrics.
- For admin select controls with visible helper text, keep the on-screen label stable and wire state through `aria-pressed`/stateful `aria-label` or `aria-describedby` instead of changing the visible control text, so accessibility cues stay explicit without breaking predictable names.
- Cost dashboard exclusion-aware daily averages now derive from the canonical trip-day window minus the union of excluded-country itinerary coverage days, not from summing per-country `days`; `General`/`Unassigned` can change spend totals but never shrink itinerary-day denominators.
- Period-based country day totals should use unique-union semantics rather than raw summed period lengths so overlapping country periods do not inflate dashboard or country breakdown day counts.
- Editing an existing country budget in `CountryBudgetManager` must preserve non-form fields such as `periods`; clearing `amount` should only unset the amount, not replace the whole budget object and drop visit periods.
- In `CountryBudgetManager.addBudgetItem`, when editing an existing budget and clearing amount, build the edited object from a copy with `amount` explicitly removed before conditional re-add; otherwise spread-merging the existing budget preserves the stale amount even when the input is empty.
- In `EmbeddableMap`, spiderfy connector legs live in a dedicated Leaflet layer; when the Locations overlay is toggled off via layer control, also remove/re-add that spiderfy legs layer so gray connector traces never remain visible without pins.
- With `eslint-config-next@16`, consume Next's exported flat configs directly in `eslint.config.js` instead of wrapping `next/core-web-vitals` through `FlatCompat`; React Compiler diagnostics from `eslint-plugin-react-hooks@7` may need explicit severity choices, and the stack expects `zod` to expose `zod/v4` (use `zod@3.25+` or 4.x).
- Public `/api/travel-data` responses must treat top-level accommodations as private by default: only include `isAccommodationPublic` records after `serverPrivacyUtils` strips privacy flags/cost links, and never expose private accommodation IDs through public locations.
- YNAB split subtransactions should keep per-split import IDs (derived from parent import ID + subtransaction identity) and duplicate parent transaction responses from category endpoints should merge subtransaction arrays before flattening, otherwise split siblings can be skipped as duplicates.
- Host-sensitive map/calendar pages (`/map/[id]`, `/calendars/[tripId]`) must not use shared public CDN cache headers because admin hosts render planning/shadow data; keep these routes `Cache-Control: no-store` unless cache keys explicitly partition by host/admin mode.
- Route editor saves should normalize manual `routePoints` to the final saved endpoints, so public map rendering cannot silently prefer stale manual geometry after endpoint edits; valid endpoint-matched manual geometry should remain unchanged.
- OSRM routing remains enabled by default via `https://router.project-osrm.org`; operators can set `OSRM_BASE_URL` for a private backend, and `/api/routing/osrm` responses should stay `private, no-store` because route payloads can contain admin itinerary coordinates.
- Local sync scripts such as `sync-main.sh`, `sync-github.sh`, and `sync-from-github.sh` are ignored tooling; GitHub-to-Forgejo sync should replay GitHub-only commits onto local `main` with `git cherry-pick -S` and push the signed local `main`, never direct-push `github/main:main`, because direct ref pushes preserve GitHub-created commit objects and signatures.
- Root production TypeScript config now targets `es2022` under Next.js 16/SWC and no longer needs `ignoreDeprecations: "5.0"`; broad test typechecking should be staged separately because including all Jest files currently exposes existing fixture/type drift instead of a clean CI-ready check.
- Wikipedia batch refresh configuration must be validated before metadata/trip access: integer `batchSize` 1–20, `delayBetweenRequests` 0–30000 ms, `maxRetries` 0–3, and `timeoutMs` 1–30000 ms. Bodyless POSTs from `useWikipediaRefresh` retain defaults; malformed supplied JSON/configuration returns 400.

- Private API service-worker exclusion must precede document navigation and warmup branches; use the same classification for activation eviction and reject private redirect destinations during app-shell install precaching. Accommodation and expense-link GET responses must remain `private, no-store`.
- Weather fan-out oracle: `src/app/__tests__/unit/weather-fanout.benchmark.test.ts` drives the real weather route handlers against a simulated Open-Meteo (`__tests__/utils/openMeteoSimulator.ts`) on Jest fake timers. `driveUntil` only advances the virtual clock when `process.getActiveResourcesInfo()` shows no pending fs work (including `CloseReq` from FileHandle closes); otherwise the clock jumps past cache I/O and fakes timeouts. Default runs measure both the shipped `batch-today` strategy (which drives the real `createTodayWeatherStore` and waits on its `whenIdle()`) with GOAL targets enforced, and the per-marker baseline with sanity checks only; `WEATHER_BENCH_STRATEGY` selects one strategy and `WEATHER_BENCH_ENFORCE=1` then enforces the targets on it too. Jest typings come from `@jest/globals` (no `@types/jest`).
- Open-Meteo pacing is weight-aware: `weatherService` keeps a process-wide ledger of weighted calls (locations × max(1, days/14) × max(1, variables/10)) and stays ≤ 250/min (delays), ≤ 2,000/h and ≤ 4,000/day per process (fails fast with `UpstreamQuotaExhaustedError`, callers degrade). Production runs two containers (admin + embed) behind one public IP sharing one weather file cache, so defaults keep both together under the free tier; override with `WEATHER_UPSTREAM_MAX_WEIGHT_PER_MINUTE/HOUR/DAY` (positive integers, otherwise default). Compose files set `DISABLE_MAP_PREFETCH=true` on the admin service so only embed warms the shared cache. Background requests may use at most `BACKGROUND_MINUTE_BUDGET_SHARE` (70%) of the minute budget; the pump picks the first request (interactive first) that fits now, and its minute-quota wait wakes on enqueue or priority promotion. Interactive cold batch points are limited per rolling minute (`MAX_INTERACTIVE_COLD_BATCH_POINTS_PER_MINUTE`), not by in-flight count. The simulator enforces 600/min, 5,000/h and 10,000/day. Batch responses with `pending` points carry `retryAfterMs` (when the cold-point budget frees, at least 5 s); `createTodayWeatherStore` retries pending points with exponential backoff honouring that hint for up to ~70 s from the first response (bounded attempts, timers cleared on dispose), so the storm benchmark bound is 2 × batch deadline + that window. Quota exhaustion on single weather routes is a `503` + `Retry-After` + `no-store` (stale cached rows are served when available); empty weather results are never public-cached. With `preferCache`, expired historical-average rows for days beyond the forecast window are reused (climatology).
- Weather stale fallbacks are never public-cached: an expired row served because a fresh fetch was refused carries `servedStale` (range summaries; `/date` uses `getWeatherForDateWithFreshness`) or appears in the batch result's `stale` list, and the routes then answer `no-store`. Multi-location forecast chunks are sized by `forecastChunkSize` so one request never weighs more than its priority's per-minute budget or the hour/day caps; a failed batch point resolves its stale row on its own (it stays `pending` until then), and rate-limit headers are recorded when they arrive, before the body can time out; only a single location whose own weight exceeds the budget is clipped. The startup preloader runs Wikipedia warm-up concurrently with weather (today batch first, then stay ranges) so Open-Meteo pacing never delays article refreshes.
- Route handlers are public by default: `src/app/__tests__/api/admin-route-guard.test.ts` discovers every `route.ts`, calls each exported handler as a non-admin visitor and fails unless it answers 403/405 or is listed in `PUBLIC_HANDLERS` with a reason. Guard new admin handlers with `requireAdminDomain({ message?, headers? })` from `@/app/lib/adminRouteGuard`; ESLint forbids redefining it elsewhere.

- Expense link removal must be persisted: an empty link list is a real state, not "nothing to save". `ExpenseInlineEditor` sends `links: []` when the server had links on load (`useLoadExpenseLinks().hadLinks`) and the user cleared them, but sends nothing for an expense that had none and still has none, and never while links are still loading.
- Expense link removal in `ExpenseInlineEditor` requires an explicit user action (selector clear via `TravelItemSelector.onUserClear`, removing the last multi-route link, or switching link mode): `TravelItemSelector` also emits `onReferenceChange(undefined)` on load failure and that must never delete saved links or the legacy `travelReference`. An explicit removal also clears `travelReference` in the saved expense, because `removeLink` only touches `costTrackingLinks` and the GET endpoint rebuilds links from `travelReference`.
- Collection delta `updated` entries carry removed optional fields as `null` and `applyCollectionDelta` deletes them: JSON drops `undefined`, so a field cleared in the editor (for example an expense's `travelReference`) would otherwise survive the merge. In `ExpenseInlineEditor`, `userClearedLinksRef` resets when the user selects a link again, so a later selector load-failure reset cannot send a removal.
- Integration tests must not use `train`/`metro`/`bus` routes with `generateRoutePoints`: those call live Overpass/OSRM (429s, 10-30 s timeouts). Use `plane` (deterministic great-circle) or manual `routePoints`. Route `type`/`transportType` must be a real `TransportationType` (`plane`, not `flight`) since route validation (54ee298) rejects unknown values with 400.
- `instrumentation.ts` must live in `src/` (next to `src/app`). A root-level file still compiles into `.next/server`, but Next leaves it out of the standalone output the Docker image runs, so the startup map preloader silently never ran in production until 7 Dec 2026. The build workflow fails if `.next/standalone/.next/server/instrumentation.js` is missing.
- Production deploys run `deploy/docker-compose.prod.yml` with Docker Compose v2 through `deploy/remote-deploy.sh`, pinned to an image digest recorded in `DEPLOY_PATH/.deployed-image` (previous in `.deployed-image.previous`, used by `deploy.sh --rollback`; the target waits in the per-run `.deploy.lock` until `start` succeeds, and the lock refuses overlapping deploys and restore stop/restart). Never force a Compose project name: the `travel-data` volume is prefixed with it, so a renamed project starts on an empty volume. `restore.sh` uses `remote-deploy.sh stop`/`restart`. RS1 is a shared host: never `docker image prune` (it deletes other projects' untagged rollback images); `start` removes only `IMAGE_REPO` images by exact ID, keeping the deployed and `.deployed-image.previous` images. RS1's `docker-compose` v1 (1.29.2) fails with "Not supported URL scheme http+docker", and host-local compose edits drift from the repo: keep host settings (5-minute healthcheck, `INSTAGRAM_APP_ID` on both services, `unless-stopped`) in the repo file.
- Public map pages (`/map/[id]`, `/embed/[id]`) render from a derived, allow-listed view model (`src/app/lib/publicMapModel.ts`), never from the full trip: leaf route segments only, Douglas-Peucker simplified, 5-decimal encoded polylines (`src/app/lib/polyline.ts`), a coarse overview inline and finer levels (`DETAIL_LEVEL_SPECS`) from `GET /api/map/<id>/geometry?v=<version>&lod=<n>` when the map zooms in (`createDetailLevelLoader` in `src/app/lib/mapDetailLevelLoader.ts`: a level counts as loaded only once applied, and a failed or non-OK request is asked again on the next zoom, never in a loop). `publicMapModelStore.ts` caches the page JSON and geometry JSON under `<dataDir>/.derived/map/<tripId>/<public|admin>/<stat key>/` (build identity + trip file size+mtime+ctime, plus `shadowTravelData.json` for admin), builds single-flight, stats the sources before and after loading and stores only when both keys match (otherwise one rebuild, then serve uncached: content read before a save must never be filed under the saved file's key), fsyncs files before the temp-dir rename, and replaces an unreadable `page.json` instead of rebuilding on every request; nothing is kept in process memory. Superseded keys are retired (`.retired` marker), not deleted, for `RETIRED_GRACE_MS` (25 h, far beyond the public page's 20-minute edge lifetime, for pages left open in a browser; route geometry only) and at most 4, because edge-cached and open pages request their own version's geometry. The geometry route picks the variant from the request Host (admin host: admin model, `private, no-store`; otherwise public, `immutable` under a matching or retired `v`, 307 to the current version otherwise); `variant=public` (the embed) selects the public model on any host. Next 16 strips `Content-Encoding`/`Content-Length` from App Router route handler responses (`next/dist/server/send-response.js` FORBIDDEN_HEADERS) and gzips them itself, so precompressed bodies cannot be served from a route handler (they arrive double-encoded); store and return plain JSON. Add new map client fields to the model allow-list and its privacy test, not by passing trip objects through. `/embed` must not render `<html>`/`<body>` (the root layout owns them); its styles live in `embed.module.css`.
- Trip index sidecars (`src/app/lib/tripIndex.ts`) live in `<dataDir>/.derived/trip-index/<trip file name>` and are keyed by the trip file's mtime, size and inode (saves rename a new file into place). They are rebuilt single-flight from a reviver-free parse when stale and written by temp file + rename; nothing caches parsed trips in process memory (the Bun heap never shrinks). `listAllTrips`, `/maps`, `/api/travel-data/list`, the startup preloader and the RSS feed read them; add fields there (and bump `TRIP_INDEX_VERSION`) instead of parsing whole trips for listings.
- Server components share one trip parse per request through React `cache()` (`loadUnifiedTripDataForRender`) and map pages one derived page (`loadMapPageData`). Never use them in route handlers (a handler that saves and reloads would see the cached copy) and never mutate their results. The map model store must read sources through the uncached `loadMapTravelData` on every build attempt: it files the result under the trip's stat key, and a request-memoised copy loaded before a save would be stored under the saved file's key.
- `/api/travel-data` GET, the admin items endpoint and the RSS feed answer `If-None-Match` (RSS also `If-Modified-Since`) with 304 from the trip file's stat before reading it. `buildTripEtag` always salts with the build identity (`src/app/lib/buildIdentity.ts`: `.next/BUILD_ID`, which the standalone output ships; `TRAVEL_TRACKER_BUILD_ID` overrides it in tests), and so do the map model keys and trip-index records (`b`): derived caches on the data volume and edge validators must not outlive a deploy that changes privacy filtering or model shape. The travel-data ETag is also salted with the host mode and `TRAVEL_DATA_ETAG_VERSION`; bump the format constants only for changes within one build. Admin responses stay `no-store`.
- Calendar pages pass view models without route geometry (`buildPublicCalendarTrip`, `buildAdminCalendarTrip` in `calendarPrivacy.ts`); the admin one also leaves out cost data and the rest of the stored trip.
- Wikipedia warm-up happens at save time: `updateTravelData` queues new or changed locations (name, coordinates, reference; direct and legacy `days[].locations`) in `wikipediaSaveRefresh.ts` (background, sequential, 1 s apart, off under tests or `DISABLE_WIKIPEDIA_SAVE_REFRESH=true`). A failed or empty fetch is retried twice (2 and 8 min later, before an idle scale-down), since in scale-to-zero nothing else fills the cache for public visitors; retries are in memory only. Public `/api/wikipedia/*` reads accept expired cache entries, so popups keep content when the startup preloader is disabled (`DISABLE_MAP_PREFETCH=true`).
- `next.config.js` sets `images.unoptimized`: the app has no `next/image` usage, and `/_next/image` must not act as a public remote-image transcoding proxy.
- The service worker and offline editing UI exist only on the admin host. The root layout must stay free of request APIs (`headers()` there makes every route dynamic, including `/admin` and 404s): `src/app/admin/layout.tsx` renders `AdminOfflineClient` unconditionally (on a public host `/sw.js` is the kill switch), and the host-aware `/maps`, `/map/[id]` and `/calendars/[tripId]` layouts render `AdminOfflineShell` (server component, `isAdminDomain()`). `AdminOfflineClient` loads the components through `next/dynamic`: client components imported statically by a layout land in its pages' entry scripts even when not rendered. Public pages and embeds ship none of that JS. `src/proxy.ts` decides delivery per request Host via `src/app/lib/hostDeliveryPolicy.ts`: on public hosts `/sw.js` is rewritten to `public/sw-unregister.js` (a kill switch that deletes the old worker's caches and unregisters, never reloads), and `/maps`, `/map/<id>`, `/embed/<id>`, `/calendars/<id>` documents get `public, max-age=0, s-maxage=600, stale-while-revalidate=600` (RSC requests `private, no-store`; keep the stale window short: these pages hold content gated only by privacy flags, calendar HTML includes accommodation details, so a privacy change must reach a rarely visited page within minutes, not after a day of stale-while-revalidate); on the admin host detail pages stay `no-store` and the admin shell is `private, no-cache` so the admin worker can store it. Proxy-set Cache-Control survives dynamic rendering (verified on the standalone build), except on rewrites to `public/` files, where Next's static server sets `public, max-age=0`; keep these paths out of next.config `headers()`, which is fixed at build time. Admin warmup fetches only app-shell routes the worker can store, and update checks/warmup pause while the tab is hidden. `/robots.txt` is a host-aware route handler.
- Admin autosave snapshots (`snapshotTravelData`) deep-copy everything except `routePoints` arrays, which they share with the live state; `serializesEqual` compares shared geometry by reference before serialising. Editors must replace a `routePoints` array to change geometry, never edit it in place. Build last-saved snapshots in lazy `useState` initialisers, never as a `useRef(...)` argument (that runs every render). `serialize` is a plain `JSON.stringify` (Date#toJSON already yields ISO strings).
- Admin travel-item pickers read `GET /api/travel-data/<id>/items` (admin-only, `private, no-store`, ETag/304; ids, names, dates, transport types, no geometry or cost links) through `loadTravelItems` in `src/app/lib/travelItemsCache.ts`, which shares one request per trip across instances, reuses it for 30 s and is invalidated by `setCachedTravelData`. Tests that render `TravelItemSelector` should call `invalidateTravelItems()` between cases.
- Client-imported libs must not import Node `crypto` (the bundler ships a ~141 KB gzip polyfill): YNAB transaction hashing lives in server-only `ynabTransactionHash.ts`, and browser-safe Wikipedia reference helpers in `wikipediaReference.ts`. `clientBundleCrypto.test.ts` guards both and pins the stored hash digest.
- Scale to zero (`DEPLOY_MODE=scale-to-zero` in `deploy/.env`, see `deploy/SCALE-TO-ZERO.md`): systemd `--user` socket units of the deploy user (lingering on RS1, no sudo) hold `ADMIN_PORT`/`EMBED_PORT`, each starting a `systemd-socket-proxyd --exit-idle-time` proxy that `BindsTo=` one container unit (`docker start` + `docker wait`, readiness gate on `/api/health`, `StopWhenUnneeded=yes`). One container serves both hostnames: production's admin and embed containers had the same `ADMIN_DOMAIN`, so the split never isolated admin (Host routing at Cloudflare plus Access does). Keep `FlushPending=yes` on the sockets (otherwise one failed wake trips the trigger limit and closes the port for good) and `SuccessExitStatus=143` on the container unit. The compose service uses `restart: "no"`, no Docker healthcheck and its own `travel-s2z-network` with an explicit subnet (`TT_NETWORK_SUBNET`, default `10.203.93.0/28`; explicit subnets take nothing from RS1's exhausted default pools) and ICC off: never Docker's default bridge, where co-tenant containers could reach the container IP and send the admin Host header past Cloudflare Access. The unit's `ExecStartPre` is `remote-deploy.sh wake`, which recreates the stopped container from `.deployed-image` when a host-wide prune removed it. Before reverting to (or deploying) a commit older than scale-to-zero, switch to `always-on` with the current scripts first: older scripts know nothing of the units, and the enabled sockets keep 3028/3029. Edit `deploy/systemd/*.in`; deploys re-render the installed units. `always-on` stays the default and the fallback; switching modes runs `compose down` across both profiles.
- `next.config.js` sets `skipProxyUrlNormalize: true`: otherwise Next strips the flight headers (`RSC`, `Next-Router-*`) and the `_rsc` query before `src/proxy.ts` runs, so RSC requests to public pages got the HTML's `s-maxage` (a bare `RSC: 1` request to `/map/<id>` returns a 307 that an edge cache keyed by URL would replay to every visitor). Verify proxy header decisions against the built server with curl, not only by calling `proxy()` in unit tests. Three on-disk derived caches coexist under `<dataDir>/.derived/`: `map/` (public map model, keyed by build identity+size+mtime+ctime), `trip-index/` (summaries, keyed by size+mtime+inode, checked against the build identity) and `responses/` (stored GET bodies, see below); all are regenerable.
- Whole-trip GET bodies are stored per trip file version (`src/app/lib/tripResponseStore.ts`): `/api/travel-data?id=` (admin and public variants), `/api/cost-tracking?id=` and `/api/travel-data/<id>/expense-links` serve `<dataDir>/.derived/responses/<tripId>/<kind>/<key>.json` (key: format version, build identity, trip file size+mtime+ctime+inode) as a stream from the open file, so a request neither parses the trip nor holds the body in memory. One miss builds every kind of its group (admin: all three; public: travel data) from one `loadUnifiedTripData` parse, single-flight per key, with the builders in `tripResponses.ts` and `JSON.stringify` (what `Response.json` does); bodies are fsynced before the rename, stored only when the trip file's key is unchanged after loading, superseded keys are deleted, a failed write serves the built body, and a failed load is never stored (`null` marks a kind the readable trip has nothing for, such as no cost data). Responses keep the runtime's `Response.json` Content-Type (`getJsonContentType()`; Bun adds `;charset=utf-8`), and the travel-data 304 check still runs first. Saves need no hook: the new file stat selects a new key on the next GET (building from the in-memory save result would not match the reviver path byte for byte). A new field or filter in these responses goes into the builders, never into the handlers; `trip-response-store.test.ts` compares every kind byte for byte with the pre-store code path on perf fixture trips. Serving the 7 MB admin travel data from a 256 KiB-chunk stream keeps RSS flat across requests (a whole-file Buffer grew it ~30 MB per request under Bun) while gzip output stays within 0.3% of a single buffer.
