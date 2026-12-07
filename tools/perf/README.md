# Performance harness

Reproducible benchmarks for the three goals of the performance work: resource use on the Pi
(CPU, memory, idle footprint, scale-to-zero), speed in the browser, and bytes sent to the user.
Every optimisation is judged by comparing a candidate run against the baseline with `compare.mjs`.

Plain Node ESM (Node 20+). The only dependency is Playwright (already a devDependency), and only for
`bench-browser.mjs`. None of these files are part of the Next build, ESLint (`src` only) or Jest.

| File | Purpose |
|---|---|
| `fixture.mjs` | Deterministic synthetic data directory shaped like production (seeded PRNG) |
| `net-shim.mjs` | Preloaded into the server: stubs Open-Meteo and Wikipedia, blocks every other external host |
| `bench-server.mjs` | Production standalone server (or a docker image): cold start, CPU, RSS, idle, request latency/bytes |
| `bench-browser.mjs` | Headless Chromium with CPU throttling and a shaped, byte-counting proxy: LCP, TBT, map-ready, bytes |
| `compare.mjs` | Baseline vs candidate table, per-dimension scores, PASS/FAIL against the 40% target |
| `run-all.mjs` | Build, fixture, lock, prime caches, server + browser benches, one results file |
| `lib.mjs` | Shared helpers (HTTP client, process-tree sampler, lock, statistics) |
| `baselines/baseline-mac.json` | Committed summary (medians and ranges only) of the Mac baseline |

Scratch output defaults to `/Volumes/LEXAR-SSD/scratch/2026-12-07-travel-perf` (override with
`PERF_SCRATCH`): `fixture/`, `apps/` (copied standalone builds), `runs/` (logs, data copies),
`results/` (JSON), `ms-playwright/` (optional pinned Chromium).

## Running locally (Mac)

```bash
cd .worktrees/perf
bun run perf:bench -- --label baseline --runs 3            # builds first
bun run perf:bench -- --label candidate --runs 3 --no-build  # reuse the current .next build
node tools/perf/compare.mjs <baseline.json> <candidate.json>          # scored metrics
node tools/perf/compare.mjs <baseline.json> <candidate.json> --all    # plus diagnostics
node tools/perf/compare.mjs tools/perf/baselines/baseline-mac.json <candidate.json>
```

`run-all.mjs` options: `--runs N` (browser runs and server lifecycles, default 3), `--server-runs N`,
`--visits N` (default 10), `--modes embed,admin`, `--scenarios embed,map,maps,admin`, `--skip-server`,
`--skip-browser`, `--quick` (short idle windows, 2 visits: for checking the harness, never for
decisions), `--channel chrome` (use installed Chrome), `--compare <baseline>` (print the comparison).
`--reuse-server <results.json>` copies the server section of an earlier run of the same build (for
re-measuring only the browser part; recorded as `serverReusedFrom`).
Results land in `results/<label>-<timestamp>.json`. `compare.mjs --summarize <results> --out <file>`
writes a small summary that can serve as a baseline.

Each bench also runs on its own: `node tools/perf/bench-server.mjs --label x --runs 3` and
`node tools/perf/bench-browser.mjs --label x --runs 3 [--url http://127.0.0.1:3000]`.

**Lock.** Measuring parts take `bench.lock` (a directory under the scratch root with `owner.json`:
pid, label, heartbeat). Other benches wait up to 30 min; a lock whose owner died, or that has had no
heartbeat for 45 min, is removed. Builds run outside the lock. Never run two benches at once; the
lock covers only this harness, so check the machine load (`uptime`) before trusting a run.

**Chromium.** `bench-browser.mjs` uses Playwright's bundled Chromium when
`PLAYWRIGHT_BROWSERS_PATH=<scratch>/ms-playwright npx playwright install chromium` has been run, and
otherwise falls back to installed Google Chrome (`browserChannel`/`browserVersion` are recorded in
results). Compare runs made with the same browser build.

## Running on the Pi (docker mode)

The Pi has Docker but no Playwright, so only the server bench runs there. It needs Node 20+ or Bun
(no other packages) and the `tools/perf` folder.

```bash
# on the Pi, with a candidate image built by deploy/build-and-push.sh (or the production image)
node tools/perf/fixture.mjs --out ~/perf/fixture
PERF_SCRATCH=~/perf node tools/perf/bench-server.mjs --label pi-baseline --runs 3 \
  --docker <registry>/travel-tracker:<tag> --docker-cpus 4 --docker-memory 2g --fixture ~/perf/fixture
```

Each lifecycle creates a fresh container (`docker create`; cold start counts from `docker start`),
bind-mounts a fresh copy of the fixture at `/app/data` and `tools/perf` at `/perf`, and starts
`bun --preload /perf/net-shim.mjs server.js`, so the image's own entrypoint flags are bypassed in
the same way for every image. CPU and memory come from the container's cgroup v2 files read on the
host (`/sys/fs/cgroup/system.slice/docker-<id>.scope` or `/sys/fs/cgroup/docker/<id>`): CPU from
`cpu.stat usage_usec`, RSS as `anon + kernel` from `memory.stat`, plus `memory.current` and
`memory.peak` (the "cgroupPeakMB" figure is comparable to the production `memory.peak`). Where the
host cannot read them (Docker Desktop on a Mac) it falls back to `docker exec cat` once per second,
which adds a little CPU inside the container. Containers are removed afterwards (`docker rm -f`);
production containers and volumes are never touched. `--docker-mount-app` runs the locally prepared
standalone app inside a stock `oven/bun` image for harness testing only (native modules such as
Sharp are the host's).

## What is measured

### Fixture (`fixture.mjs`)

Seed 20261207, written pretty-printed (2-space) like production. One big trip
(`trip-perfsouthamerica.json`, ~21 MB pretty / ~7.8 MB compact; production 22 MB / 8.2 MB):
49 locations (40 unique places, so repeat visits merge on the map) with accommodations, Instagram,
blog and TikTok posts and cost links; 48 routes whose point counts follow production's heavy tail
(241k points in parent routes, largest 65.8k; 8 composite routes with 18 sub-routes and 25.5k
points; 6 composite parents carry no points of their own); continuous paths through a South America
bounding box with production's number-precision mix (mostly 6 decimals, a quarter full doubles);
costData with 1009 expenses (location/accommodation/route references, 20 cash sources with 238
allocations), 10 country budgets, 12 categories, YNAB mappings; 44 private accommodations;
63 public updates. Plus two small trips, `shadowTravelData.json` (one shadow plan for the big trip),
`backup-metadata.json` and three backup files. Only aggregate shape statistics were taken from real
data; every value is generated. `manifest.json` records expected counts (leaf route segments, public
markers) that the browser bench uses as its readiness thresholds.

### Offline upstreams (`net-shim.mjs`)

Upstream endpoints are hardcoded in the app (`weatherService`, `wikipediaService`, `railRouting`,
geocoding, OSRM proxy, Instagram, YNAB), so the server is started with a preload module
(`bun --preload` / `node --import`) that replaces `globalThis.fetch` and `http(s).request`:

- loopback passes through;
- `api.open-meteo.com` / `historical-forecast-api.open-meteo.com` are answered in-process with
  well-formed daily data for the requested coordinates and dates (ported from
  `src/app/__tests__/utils/openMeteoSimulator.ts`, without rate limits), after `--stub-latency`
  ms (default 100);
- `en.wikipedia.org` summaries/geosearch and `www.wikidata.org` entity lookups get synthetic answers;
- everything else fails like an offline network.

Every upstream attempt is logged (`runs/*/shim-*.jsonl`); results report `upstream` counts per
host, and any `blockedCalls` mean the app tried to reach the internet. The map preloader therefore
really runs (embed mode) and does its real parsing, file caching and pacing work. In the browser,
`--host-resolver-rules` maps every host except loopback to NOTFOUND, so OSM tiles and Wikipedia
thumbnails fail fast and identically for every build (tiles are third-party traffic in production
as well and do not count towards the data dimension).

### Server bench (`bench-server.mjs`)

Runs the standalone build the way the Dockerfile does (`.next/standalone` + `.next/static` +
`public` copied to `apps/<worktree>-<BUILD_ID>`, `NODE_ENV=production`, `bun server.js`;
`--runtime node` optional) on a free port, with `DATA_DIR`/`TRAVEL_TRACKER_DATA_DIR` on a fresh
copy of the data for every lifecycle. `ADMIN_DOMAIN=localhost`, `EMBED_DOMAIN=127.0.0.1`: requests
with `Host: localhost:<port>` are admin requests, `Host: 127.0.0.1:<port>` public ones (admin access
is decided only by the Host header; `NEXT_PUBLIC_APP_MODE` is not read by the code).

Modes mirror production's two containers: `embed` (map preloader on) and `admin`
(`DISABLE_MAP_PREFETCH=true`). `--prefetch off` disables the preloader in embed mode as well.

**Caches.** Production keeps `data/weather` and `data/wikipedia` between restarts, so by default
(`--cache warm`) the harness first starts the embed server once on the fixture, waits for the
preloader to finish and stops it ("priming"; reported under `priming` as the cold-cache startup
cost); measured lifecycles start from copies of that primed data. `--cache cold` measures every
lifecycle on an empty cache.

Per lifecycle, sampled every 50 ms with `ps` (Mac) or `/proc` (Linux) over the whole process tree
(or the container cgroup):

| Field | Meaning |
|---|---|
| `coldStart.healthMs` | spawn (or `docker start`) to first `200` from `/api/health` |
| `coldStart.firstPageMs` | spawn to the first full body of `/embed/<id>` (admin mode: the editor HTML), requested right after health |
| `startup.cpuSec` | CPU seconds (user+sys) from spawn until settled: first page plus all background warm-up. Settled = no upstream call for 10 s and < 3% of a core over 3 s |
| `startup.peakRssMB` | peak RSS of the tree until settled |
| `idle.rssAfterStartupMB` | mean RSS over the last 5 s of a 30 s idle period after settling |
| `idle.cpuSecPerMin` | CPU seconds used during a 60 s idle window, per minute |
| `scenario.*` | N visits (default 10), sequential visits, up to 6 parallel API requests like a browser. Embed: `/embed/<id>`, then the APIs the map makes; `/map/<id>`, then the same APIs; `/maps`. Admin: the editor HTML and its APIs. `cpuSec`, `wallMs`, `peakRssMB`, total encoded/decoded bytes, `non200`, and per request type `p50Ms`, `p95Ms`, `ttfbP50Ms`, encoded and decoded bytes, `Content-Encoding` and `Cache-Control` |
| `idle.rssAfterTrafficMB` | mean RSS over the last 5 s of a 30 s idle period after the scenario |
| `idle.footprintAfterStartupMB`, `idle.footprintAfterTrafficMB` | (harness 2+) memory held including pages the OS compressed or swapped: macOS `footprint -p` (phys_footprint), Linux VmRSS + VmSwap, docker anon + kernel + `memory.swap.current`; median of 3 readings. RSS alone falls when the host is under memory pressure (seen on the Mac: admin idle RSS 48–990 MB between runs, and in production: 60 MB RSS + 130 MB swapped), so the Pi score uses the footprint when both sides have it |
| `peakRssMB` | peak over the whole lifecycle |

All requests send `Accept-Encoding: gzip, deflate, br`; encoded bytes are body bytes on the wire,
decoded bytes after decompression.

Requests a browser makes (from the browser bench wire log, current code):

- `/embed/<id>` and `/map/<id>`: the HTML (RSC payload inline), `/_next/static/*` chunks, CSS and
  font, `/favicon.ico`, `/sw.js?version-check=…`, then `GET /api/weather/batch?date=<today>&points=…`
  (one request, all 40 marker points) and `GET /api/wikipedia/<name>?lat=…&lon=…[&wikipediaRef=…]`
  per marker (40). The service worker then fetches `/sw.js`, `/`, `/maps`, `/admin`, … and on later
  loads runs its offline warm-up (`/api/travel-data/list`, `/api/cost-tracking/list`, every trip's
  map/embed/calendar/admin pages and its `/api/travel-data?id=`, expense links, accommodations and
  cost data).
- `/maps`: HTML, static assets, RSC prefetches `/map/<id>?_rsc=…` for every listed trip.
- `/admin/edit/<id>?section=routes`: HTML, static assets, `/api/admin-check`,
  `/api/travel-data?id=<id>`, `/api/cost-tracking?id=<id>` (several times),
  `/api/travel-data/<id>/expense-links`, plus the service-worker warm-up above.

The server scenario contains the page HTML and the page's own API calls; static assets
(immutable, edge-cached by Cloudflare in production) and service-worker warm-up are left out.

### Browser bench (`bench-browser.mjs`)

Headless Chromium, viewport 1350×940. Every browser request (pages and service worker) goes through
a local TCP proxy that shapes traffic (default 20 Mbit/s down, 5 Mbit/s up, 40 ms RTT, shared by all
connections, plus one RTT per new connection) and counts the bytes. CPU is throttled 4× with
`Emulation.setCPUThrottlingRate` (page target only). Scenarios: `embed`, `map`, `maps` on the embed
server, `admin` (`/admin/edit/<id>?section=routes` via `localhost`) on the admin server. Each run uses
a fresh browser context: a **cold** load (empty cache, no service worker), then a **warm** load
(second navigation in the same tab: HTTP cache and service worker present). Results are medians with
min/max over `--runs` (default 3). Before measuring, each page is requested once server-side so
one-off first-render costs are not attributed to the first scenario.

| Metric | Definition |
|---|---|
| `readyMs` | **map ready**: first time (25 ms polling) that `.leaflet-container` exists, at least one `.leaflet-marker-icon` is present, and `.leaflet-overlay-pane` has at least as many `path` elements as the fixture has leaf route segments (58), or contains a `<canvas>` (canvas renderer). **Admin**: all 48 route toggles (`button[aria-controls^="route-panel-"]`) rendered. **/maps**: document complete and trip links present. Relative to navigation start |
| settled | ready, plus 500 ms without bytes on the proxy and no page request in flight (a request with no completion event for 5 s while the wire is quiet is listed in `settle.stuckRequests` and ignored). `wallMs` is navigation start to settled; timeout 180 s (`timedOut`) |
| `brokenPage` | the page was blank (no visible text) for 15 s after load without becoming ready |
| `fcpMs`, `lcpMs` | First / Largest Contentful Paint (PerformanceObserver) |
| `tbtMs` | sum of (duration − 50 ms) of long tasks overlapping FCP … ready (all long tasks when not ready) |
| `wire.downBytes` | bytes the browser received from the origin through the proxy, headers included, from navigation until the wire has been quiet for 5 s after settling (max 90 s; `drainTimedOut`). **This is the data metric.** It includes service-worker traffic (install precache, offline warm-up), which CDP misses. `wire.downBytesAtSettle` is the count at settled; it is bimodal because background traffic may or may not have paused at that moment |
| `page.byType`, `page.firstPartyEncodedBytes` | CDP `encodedDataLength` per resource type for page requests (diagnostic) |
| `wire.requests`, `wireRequests` | requests seen on the wire (list kept per load) |
| `jsHeapUsedMB` | `Runtime.getHeapUsage` after a forced GC, once settled |
| `adminToggleMs` | admin only: click on the first route toggle until `aria-expanded="true"` plus one frame |

### Scores (`compare.mjs`)

Ratios candidate/baseline of medians; dimension score = geometric mean of the ratios; improvement
= 1 − score; PASS when improvement ≥ `--target` (default 0.4).

- **Pi**: per server mode (embed, admin): scenario CPU-seconds, startup CPU-seconds, peak RSS, idle
  footprint after traffic (idle RSS when either side predates harness 2), cold start to first full
  page.
- **Browser**: per scenario and load (cold and warm; `--browser-loads cold` to score cold only):
  LCP, ready, TBT + 1 ms.
- **Data**: per scenario: cold and warm wire bytes (+1).

A metric whose run-to-run range (max − min, either side) is at least the observed change is marked
`NOISY` in the table: treat it as no evidence either way. Metrics missing on either side (for
example `readyMs` while a page is broken) are not scored and are listed.

## Scale to zero

When nobody visits, the deployment should cost nothing but disk. The harness gives the numbers to
judge that design:

- **Idle footprint** = `idle.rssAfterTrafficMB` and `idle.cpuSecPerMin` of a running container after
  traffic stops. With scale to zero the steady-state idle footprint is 0; the remaining cost is how
  often and how expensively it wakes.
- **Wake cost** = `coldStart.firstPageMs` (latency budget of the first visitor after a scale-down)
  and `startup.cpuSec` / `startup.peakRssMB` (what each wake costs the Pi, including background
  warm-up). Proposed budget: first full public page within 3 s on the Pi behind cloudflared
  (Cloudflare's own edge cache serves `/embed` and static assets for repeat visitors), and startup
  CPU small enough that waking for a single visitor is cheaper than an hour of idling.

## Noise and caveats

- The Mac is shared. Results record `os.loadavg()` before and after each bench (`host`), and
  `compare.mjs` prints them. Early on 7 Dec 2026 the load average was 60–250 on 8 cores (other
  agents' browser and build jobs), which inflated CPU-seconds 2–3× and spread every latency.
  Re-run baseline and candidate back to back under similar load, and prefer the Pi docker mode
  for Pi-dimension decisions.
- macOS RSS keeps clean and shared pages while there is no memory pressure and drops them under
  pressure; use the footprint metrics for idle memory.
- Docker Desktop on the Mac has 2 CPUs (`--docker-cpus` at most 2) and no host cgroup access, so
  the `docker exec` sampler (1 s) adds CPU to the container; on the Pi the host cgroup is read.
- CPU seconds and bytes are much more stable than latencies. Byte counts are deterministic given the
  same fixture and code (the `date` parameter of the weather batch changes daily).
- `ps` reports CPU with 10 ms resolution on macOS; `/proc` with 10 ms on Linux; cgroup in µs.
- CPU throttling and network shaping are emulations: they slow the page's main thread and the
  shared wire, not the service worker's own thread or the server.
- The fixture is synthetic: compression ratios and parse costs are close to production
  (same number formats and sizes) but not identical.
- The stub upstream answers in 100 ms with no rate limits; upstream pacing logic still runs.
- Results contain only synthetic data and paths under the scratch root; the host name is redacted.

## Mac baseline (7 Dec 2026, main b777def, harness server 2 / browser 2)

`baselines/baseline-mac.json`: Apple M3 (8 cores, 24 GB), Bun 1.3.14 standalone server, Chrome
158 headless, `--runs 3`, 10 visits; load average 4–21 during the run (other agents active).
Medians (min–max):

| Server | embed | admin |
|---|---|---|
| spawn → /api/health | 956 ms (586–1019) | 452 ms (253–481) |
| spawn → first full page | 5315 ms (2036–5698) | 542 ms (328–568) |
| startup CPU (to settled) | 5.40 s (2.26–5.47) | 0.40 s (0.37–0.40) |
| startup peak RSS | 865 MB | 113 MB |
| idle CPU | 0.01 s/min | 0.04 s/min |
| idle footprint after startup / after traffic | 90 / 169 MB | 79 / 103 MB |
| idle RSS after traffic (macOS keeps clean pages) | 1240 MB | 1171 MB |
| scenario CPU (10 visits) | 31.7 s (24.8–38.7) | 5.30 s (5.28–5.67) |
| scenario peak RSS | 1434 MB | 1171 MB |
| HTML `/embed`, `/map` | 2.32 MB gzip / 7.35–7.40 MB, p50 ~1.0–1.1 s | editor HTML 3.3 KB, 6 ms |
| `/maps` | 4.6 KB gzip, p50 309 ms | `/api/travel-data?id=` 2.35 MB gzip / 7.31 MB, p50 460 ms |

| Browser (4× CPU, 20/5 Mbit/s, 40 ms) | LCP | ready | TBT | wire bytes |
|---|---|---|---|---|
| embed cold / warm | 1116 / 100 ms | never (blank page) | 1004 / 950 ms | 2.60 / 9.19 MiB |
| map cold / warm | 1080 / 708 ms | 2945 / 2611 ms | 660 / 631 ms | 2.57 / 9.15 MiB |
| maps cold / warm | 484 / 56 ms | 595 / 159 ms | 23 / 38 ms | 0.26 / 6.91 MiB |
| admin cold / warm | 852 / 584 ms | 3100 / 2897 ms | 717 / 725 ms | 3.05 / 12.07 MiB |

Warm wire bytes are dominated by the service worker's offline warm-up (every trip's data and
admin pages), even on public pages. Map pages hold ~44.5 MB of JS heap after ready.

Noise observed today: the same code measured under load average 60–250 (first two runs) gave
2–3× higher CPU-seconds and latencies than under load 4–20; within one run, embed scenario CPU
ranged 24.8–38.7 s. Two browser runs of the same build differed by up to ±50% on single latency
metrics and by 15% on the browser score; byte counts were identical to within a few hundred
bytes. Treat a browser or Pi score below ~20% as noise on the Mac; re-run baseline and
candidate back to back, and prefer `--runs 5` for close calls.

## Known baseline issues (current main, 7 Dec 2026)

- `/embed/<id>` renders its own `<html>` inside the root layout; React reports hydration error
  #418 and the body is emptied, so the embed map never becomes ready in Chromium. The embed
  scenario's `readyMs` is therefore missing from the baseline (`brokenPage: true`) and only its LCP
  (the server-rendered header before it is removed), TBT and bytes are scored.
- Public Wikipedia lookups for the 6 fixture markers with a `wikipediaRef` return 404 even after
  the preloader ran: public requests are cache-only and `getCachedData` rejects the cached entry
  when its stored reference differs from the requested one (root cause not investigated here).
- The service worker's offline warm-up also runs on public pages and downloads every trip's full
  data and admin pages on the second visit.
