# Travel Tracker – Agents Guide

Next.js 16 (App Router) + React 19 + TypeScript (strict) + Tailwind CSS 4, run with Bun. Maps use Leaflet/react-leaflet, data fetching SWR, charts Recharts. One app serves an admin host (editing, private cost tracker with YNAB import, backups) and public hosts (maps, embeds, calendars). `@/` maps to `src/`. Match the surrounding code's conventions and comment density.

## Commands

- Install: `bun install` (CI uses `bun install --frozen-lockfile`; dependency bumps must regenerate `bun.lock`)
- Dev: `bun run dev` (port 3000; `NEXT_PUBLIC_APP_MODE=admin` or `embed` for role-specific UIs)
- Build: `bun run build` · Lint: `bun run lint`
- Unit: `bun run test:unit [-- path/to/file.test.ts] [--testNamePattern="…"]`
- Integration: `JEST_INTEGRATION_TESTS=true bun run test:integration [-- path/to/file.integration.test.ts]`
- Accessibility: `bun run test:accessibility`
- Restore harness: `python3 tools/tests/test_restore_auth.py` (synthetic only; never real credentials or hosts)
- Sample data for a fresh server: `TEST-DATA-SETUP.md`

Before finishing: build, lint, and the unit/integration/accessibility tests relevant to the change. The GitHub `Validate tests` workflow runs all of these plus the restore harness on every PR; a PR that conflicts with `main` gets no `pull_request` runs, so rebase before judging CI. `deploy/build-and-push.sh` builds inside Docker with a stricter production type check than ad-hoc local runs; reproduce failures there before changing the wrapper.

## Layout

- Pages and API routes under `src/app/` (App Router); components in `src/app/components/` and `src/app/admin/components/`; shared logic in `src/app/lib/`; services (weather, Wikipedia) in `src/app/services/`.
- Core types in `src/app/types/index.ts`, including the shared map types `MapTravelData`/`MapTravelLocation`; don't redefine ad-hoc `TravelData` shapes.
- Tests in `src/app/__tests__/` (`unit/`, `integration/`, `accessibility/`, `api/`, `lib/`); `*.test.ts(x)` and `*.integration.test.ts`.
- Topic docs (read before changing that subsystem): `docs/caching-and-derived-data.md` (host-aware delivery, public map model, `.derived/` caches, ETags), `docs/service-worker-and-offline.md` (service worker, autosave deltas, offline queue), `docs/weather-and-enrichment.md` (Open-Meteo pacing, preloader, Wikipedia), `deploy/README.md` and `deploy/SCALE-TO-ZERO.md` (deployment).

## Data safety

- `data/` (resolved via `getDataDir()` in `src/app/lib/dataDirectory.ts`) is real user data. Tests set `TEST_DATA_DIR`; never point a test at the real directory.
- Trip saves are serialized per file and committed by temp-file rename; `loadUnifiedTripData` recovers a file holding a complete trip followed by trailing garbage (NUL padding, stale tail bytes) after backing up the original; JSON cut off mid-trip is not recoverable. Keep both when touching `unifiedDataService.ts`.
- Autosave PATCH deltas apply only explicit operations: omitted fields are never deletions, cleared optional fields travel as `null`. Details in `docs/service-worker-and-offline.md`.
- Expense link removal requires an explicit user action (selector clear via `TravelItemSelector.onUserClear`, removing the last multi-route link, switching link mode). `TravelItemSelector` also emits `onReferenceChange(undefined)` on load failure, which must never delete saved links. An explicit removal sends `links: []` (only if the server had links and they have finished loading) and also clears the legacy `travelReference`, because the GET endpoint rebuilds links from it.
- Cost-tracker state updates that can chain (cash refunds, fees, conversions) compose from `setCostData(prev => …)`, never the captured prop. Derived cash-conversion dates stay between the latest funding source and the first dependent event (`getCashSourceDateEditConflict` in `cashTransactions.ts`).
- Editing an existing country budget preserves fields not on the form (such as `periods`); clearing the amount removes only `amount`.
- Route editor saves normalize manual `routePoints` to the saved endpoints. Geometry arrays are shared between autosave snapshots and live state: replace a `routePoints` array, never mutate it in place.

## Privacy and security

- Route handlers are public by default. `src/app/__tests__/api/admin-route-guard.test.ts` calls every exported handler as a non-admin and fails unless it answers 403/405 or is listed in `PUBLIC_HANDLERS` with a reason. Guard admin handlers with `requireAdminDomain()` from `@/app/lib/adminRouteGuard` (ESLint forbids redefining it).
- Public data goes through `serverPrivacyUtils`/allow-listed view models (`publicMapModel.ts`, `calendarPrivacy.ts`), never whole trips. Top-level accommodations are private unless `isAccommodationPublic`; private accommodation IDs never reach public locations. New public fields go into the model allow-list and its privacy test.
- Private API responses (shadow trips, backups, accommodations, expense links, admin travel data, `/api/routing/osrm`) are `private, no-store` and network-only in the service worker. Public page cache windows stay short because privacy changes must propagate within minutes.
- Browser route generation calls the same-origin `/api/routing/osrm` proxy (default upstream `router.project-osrm.org`, override with `OSRM_BASE_URL`), since payloads contain admin itinerary coordinates.
- Client-imported libs must not import Node `crypto` (ships a ~141 KB polyfill); `clientBundleCrypto.test.ts` guards this. Server-only hashing lives in `ynabTransactionHash.ts`.
- `next.config.js` keeps `images.unoptimized` (no `/_next/image` remote-transcoding proxy) and `skipProxyUrlNormalize: true` (otherwise flight requests get public HTML cache headers). Verify `src/proxy.ts` header decisions with curl against the built server, not only unit tests.
- Instagram import: usernames are normalized in `instagramImportUtils.ts` against an exact hostname allowlist; optional session env vars are `INSTAGRAM_SESSIONID`, `INSTAGRAM_CSRFTOKEN`, `INSTAGRAM_DS_USER_ID` (app id defaults to `936619743392459`).
- CSV export sanitizes formula prefixes and quotes on `"`, `,`, LF and bare CR; its tests roundtrip through Python's `csv` module, so `python3` must be available.

## Repo gotchas

- `instrumentation.ts` must live in `src/` (a root-level file is left out of the standalone output; the build workflow checks `.next/standalone/.next/server/instrumentation.js`). Import Node-only modules dynamically inside `register()`.
- Jest may hit haste-map collisions from `.worktrees/` and `.next/standalone`; pass `--modulePathIgnorePatterns="<rootDir>/.worktrees" --modulePathIgnorePatterns="<rootDir>/.next"`.
- Integration setup starts `next dev`, which can rewrite `tsconfig.json`; don't commit that churn.
- Integration tests must not use `train`/`metro`/`bus` routes with `generateRoutePoints` (live Overpass/OSRM calls). Use `plane` or manual `routePoints`; transport types must be real `TransportationType` values (`plane`, not `flight`).
- Tests rendering `TravelItemSelector` call `invalidateTravelItems()` between cases. YNAB import rows pass `loadExistingLink={false}`, and hydration effects must not depend on live `expenseLinks` in that mode.
- Legacy and modern route fields coexist: prefer `transportType`/`fromCoords`/`toCoords`/`route.date` over `type`/`fromCoordinates`/`toCoordinates`/`departureTime` (map views normalize through `normalizeMapTravelData`).
- New transport types need both `transportationConfig` styling and `TRANSPORT_LEGEND_ORDER` in `src/app/map/[id]/components/EmbeddableMap.tsx`. `/map/<id>?debug=1` logs route point counts and adds segment debug popups.
- Rail routing tries Overpass rail graphs before OSRM; endpoints via `NEXT_PUBLIC_RAIL_OVERPASS_ENDPOINTS`/`RAIL_OVERPASS_ENDPOINTS` (CORS-capable first).
- Editor date handling uses browser-local calendar days via `src/app/lib/localDateUtils.ts` and `calculateDurationInDays`; avoid `new Date('YYYY-MM-DD')` and `toISOString().split('T')[0]`.
- Form components that receive same-value callbacks from `AccessibleDatePicker`/`AriaComboBox` treat them as no-ops (otherwise render loops). Shared input behavior (date picker closing on select, typed day entry) belongs in the shared component.
- Cost dashboard averages apply `excludedCountries` before calculating, use the trip-day window minus excluded itinerary days as the denominator, and count country days as a union of periods.
- `zod` is pinned in both `dependencies` and `overrides`; bump them together. ESLint consumes Next's flat configs directly (no `FlatCompat`).
- Turbopack can fail `next/font/google` fetches with TLS errors in sandboxed environments; don't re-add `experimental.turbopackUseSystemTlsCerts` (Next 16.2+ rejects it).
- Docker installs and serves with Bun 1.3.14; Node is installed only in the builder stage because Bun-native Next builds crash on Alpine.

## Accessibility

WCAG AA minimum: use React Aria (`@react-aria/*`) primitives, label controls, keep keyboard navigation working, never use colour alone, and cover components with jest-axe. Keep visible labels stable and expose state through `aria-pressed`, a stateful `aria-label` or `aria-describedby`.

## Git and deployment

- Remotes: `origin` is Forgejo, `github` is public GitHub (PR target). Create feature worktrees with `deploy/start-worktree.sh` (in `.worktrees/`); it must never read, copy or modify the main checkout's `deploy/.env`.
- GitHub-to-Forgejo sync replays GitHub-only commits onto local `main` with `git cherry-pick -S` and pushes the signed `main`; never push `github/main:main` directly.
- Production runs `deploy/docker-compose.prod.yml` through `deploy/remote-deploy.sh` with Compose v2, pinned to the digest in `DEPLOY_PATH/.deployed-image` (`deploy.sh --rollback` uses `.deployed-image.previous`). Never force a Compose project name (the `travel-data` volume is prefixed with it), never `docker image prune` on the shared RS1 host, and keep host settings in the repo compose file rather than editing on the host.
- Scale-to-zero (`DEPLOY_MODE=scale-to-zero`): edit `deploy/systemd/*.in`, keep `FlushPending=yes` and `SuccessExitStatus=143`, keep the container on its own ICC-off network (never Docker's default bridge), and switch back to `always-on` before deploying a commit older than scale-to-zero. See `deploy/SCALE-TO-ZERO.md`.
- Restore SSH/SCP enforce `StrictHostKeyChecking=yes` with no bypasses and keep passwords out of argv, environment and remote command text (`sshpass -d` over a pipe, sudo input via stdin).

## Maintaining this file

Update the relevant section in place instead of appending a log. Put algorithm, edge-case and invariant details in a comment or test beside the code, or in the topic doc for a cross-cutting subsystem; keep this file to commands, guardrails and gotchas an agent cannot infer from the code. Delete entries that become obsolete.
