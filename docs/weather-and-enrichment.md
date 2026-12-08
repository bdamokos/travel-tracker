# Weather and Wikipedia enrichment

Read this before changing `src/app/services/weatherService.ts`, weather routes under `src/app/api/weather/`, `todayWeatherClient.ts`, `mapDataPreloader.ts`, `wikipediaSaveRefresh.ts` or Wikipedia routes.

## Open-Meteo pacing

- All upstream calls go through one process-wide queue in `weatherService`: at most one request per `RATE_LIMIT_MS`, plus a ledger of weighted calls (locations × max(1, days/14) × max(1, variables/10)). Limits per process: ≤ 250/min (delays), ≤ 2,000/h and ≤ 4,000/day (fail fast with `UpstreamQuotaExhaustedError`; callers degrade). Override with `WEATHER_UPSTREAM_MAX_WEIGHT_PER_MINUTE/HOUR/DAY`. Defaults assume two processes behind one public IP sharing one weather file cache, within the free tier.
- `429`s honour `Retry-After` and `RateLimit-Reset`/`X-RateLimit-Reset`, with exponential fallback; rate-limit headers are recorded as soon as they arrive, before the body can time out.
- Background requests may use at most `BACKGROUND_MINUTE_BUDGET_SHARE` of the minute budget; the pump picks the first request (interactive first) that fits now. Interactive cold batch points are limited per rolling minute (`MAX_INTERACTIVE_COLD_BATCH_POINTS_PER_MINUTE`). Multi-location forecast chunks are sized by `forecastChunkSize` so no request exceeds its priority's minute budget or the hour/day caps.

## Serving and caching

- Map popups fetch today's weather through the batch endpoint via `createTodayWeatherStore` (`todayWeatherClient.ts`), not one request per marker. Pending batch points carry `retryAfterMs` (≥ 5 s); the store retries with bounded exponential backoff for ~70 s and clears timers on dispose. A failed batch point resolves to its stale row on its own.
- `getWeatherForDate` goes through `getWeatherForLocation` for single-day ranges first so `/api/weather/date` reuses the file cache.
- Stale fallbacks and empty results are never public-cached: rows served because a fresh fetch was refused carry `servedStale` (or appear in the batch `stale` list) and the route answers `no-store`. Quota exhaustion on single routes is `503` + `Retry-After` + `no-store`, serving stale rows when available.
- Near-future `historical-average` entries refresh on a ~6 h staleness window with forecast-style TTL (`expirationForDate`), not on every restart. With `preferCache`, expired historical averages beyond the forecast window are reused (climatology).
- Weather range limits count the same local calendar days that `formatISO`/`addDays` consume; build day ordinals with `setUTCFullYear(year, month, day)` (both `Date.UTC` and date-fns normalise year-zero leap days through 1900) and bound enumeration independently.

## Startup preloader and save-time refresh

- `mapDataPreloader` (started from `src/instrumentation.ts`) warms Wikipedia concurrently with weather (today batch first, then stay ranges with `preferCache: true`), deduping Wikipedia by name+coords and weather by coords+date range. `DISABLE_MAP_PREFETCH=true` turns it off (set on the admin service so only one process warms the shared cache).
- Wikipedia warm-up also happens at save time: `updateTravelData` queues new or changed locations in `wikipediaSaveRefresh.ts` (sequential, 1 s apart, retried twice at 2 and 8 min, memory only; off under tests or with `DISABLE_WIKIPEDIA_SAVE_REFRESH=true`). Public `/api/wikipedia/*` reads accept expired cache entries.

## Benchmark oracle

`src/app/__tests__/unit/weather-fanout.benchmark.test.ts` drives the real weather routes against a simulated Open-Meteo (`__tests__/utils/openMeteoSimulator.ts`, enforcing 600/min, 5,000/h, 10,000/day) on Jest fake timers. `driveUntil` advances the clock only when `process.getActiveResourcesInfo()` shows no pending fs work. `WEATHER_BENCH_STRATEGY` selects one strategy; `WEATHER_BENCH_ENFORCE=1` enforces GOAL targets on it. Run it when changing pacing, batching or the today-weather store.
