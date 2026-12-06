/** @jest-environment node */
/**
 * Weather marker fan-out benchmark (oracle for the public-map weather fix).
 *
 * Default run: harness self-checks, then every scenario for the shipped client (`batch-today`,
 * GOAL.md targets always enforced) and for the old per-marker baseline (sanity checks only).
 * WEATHER_BENCH_STRATEGY=<name> → measure only that registered strategy.
 * WEATHER_BENCH_ENFORCE=1 with WEATHER_BENCH_STRATEGY → also enforce the GOAL.md targets on that strategy
 *   (the baseline is expected to fail); without a selected strategy it changes nothing.
 * WEATHER_BENCH_OUT=<file> → write all scenario results as JSON.
 * WEATHER_BENCH_NOW=<ISO timestamp> → virtual start time (default 2026-12-06T11:00Z); self-checks assume the default.
 */
import fs from 'fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { WEATHER_BATCH_DEADLINE_MS } from '@/app/lib/weatherBatchParams';
import { TODAY_WEATHER_PENDING_RETRY_WINDOW_MS } from '@/app/lib/todayWeatherClient';
import { createOpenMeteoSimulator } from '../utils/openMeteoSimulator';
import { buildLargeTrip, buildTripWithMarkers, SyntheticTrip } from '../utils/weatherFanoutWorkload';
import {
  CLOUDFLARE_ORIGIN_TIMEOUT_MS,
  batchTodayStrategy,
  driveUntil,
  formatResultsTable,
  perMarkerDateStrategy,
  runScenario,
  ScenarioKind,
  ScenarioResult,
  WeatherClientStrategy
} from '../utils/weatherFanoutHarness';

jest.mock('server-only', () => ({}));
jest.mock('@/app/services/wikipediaService', () => ({
  wikipediaService: { getLocationData: jest.fn(async () => null) }
}));
jest.mock('@/app/lib/unifiedDataService', () => ({
  listAllTrips: jest.fn(async () => []),
  loadUnifiedTripData: jest.fn(async () => null)
}));

const SLOW_ROUTE_MODULE = 'weather-bench-slow-origin-route';
jest.mock(
  'weather-bench-slow-origin-route',
  () => ({
    GET: () => new Promise<Response>(resolve => setTimeout(() => resolve(new Response('late', { status: 200 })), 150_000))
  }),
  { virtual: true }
);

// 12:00 local in Brussels, mid-day UTC: browser (UTC) and server (local) agree on "today".
// WEATHER_BENCH_NOW=<ISO> overrides it (e.g. near midnight to probe the UTC/server-local date split).
const NOW_MS = Date.parse(process.env.WEATHER_BENCH_NOW ?? '2026-12-06T11:00:00.000Z');

/** Client strategies the benchmark can measure; the fix registers its own here. */
const STRATEGIES: Record<string, WeatherClientStrategy> = {
  [perMarkerDateStrategy.name]: perMarkerDateStrategy,
  [batchTodayStrategy.name]: batchTodayStrategy
};

const SHIPPED_STRATEGY = batchTodayStrategy.name;
const selectedStrategies: WeatherClientStrategy[] = process.env.WEATHER_BENCH_STRATEGY
  ? [STRATEGIES[process.env.WEATHER_BENCH_STRATEGY]]
  : [batchTodayStrategy, perMarkerDateStrategy];
const ENFORCE = process.env.WEATHER_BENCH_ENFORCE === '1';
const results: ScenarioResult[] = [];
const realConsoleLog = console.log;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  if (!results.length) return;
  realConsoleLog(`\nWeather fan-out benchmark\n${formatResultsTable(results)}\n`);
  const out = process.env.WEATHER_BENCH_OUT;
  if (out) {
    fs.writeFileSync(out, JSON.stringify({ strategies: selectedStrategies.map(s => s?.name), nowISO: new Date(NOW_MS).toISOString(), results }, null, 2));
  }
});

describe('weather fan-out harness self-checks', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('simulator returns correctly shaped single- and multi-location daily data', async () => {
    jest.useFakeTimers({ now: NOW_MS, doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] });
    const sim = createOpenMeteoSimulator();
    const single = sim.fetch('https://api.open-meteo.com/v1/forecast?latitude=-10.5&longitude=-55.25&daily=temperature_2m_max,weathercode&start_date=2026-12-06&end_date=2026-12-08');
    await jest.advanceTimersByTimeAsync(199);
    expect(sim.requests[0].respondedAt).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    const singleJson = await (await single).json();
    expect(singleJson.daily.time).toEqual(['2026-12-06', '2026-12-07', '2026-12-08']);
    expect(singleJson.daily.temperature_2m_max).toHaveLength(3);
    expect(singleJson.daily.weathercode).toHaveLength(3);

    const multi = sim.fetch('https://api.open-meteo.com/v1/forecast?latitude=-10.5,-20,-30&longitude=-55.25,-55,-60&daily=temperature_2m_max&start_date=2026-12-06&end_date=2026-12-06');
    await jest.advanceTimersByTimeAsync(200);
    const multiJson = await (await multi).json();
    expect(Array.isArray(multiJson)).toBe(true);
    expect(multiJson.map((entry: { latitude: number }) => entry.latitude)).toEqual([-10.5, -20, -30]);
    expect(sim.stats()).toMatchObject({ httpRequests: 2, weightedCalls: 4, rateLimited: 0 });

    const outOfRange = sim.fetch('https://api.open-meteo.com/v1/forecast?latitude=1&longitude=1&daily=weathercode&start_date=2026-01-01&end_date=2026-01-02');
    await jest.advanceTimersByTimeAsync(200);
    expect((await outOfRange).status).toBe(400);
  });

  it('simulator enforces 600 weighted calls per rolling minute with Retry-After, and storm mode', async () => {
    jest.useFakeTimers({ now: NOW_MS, doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] });
    const sim = createOpenMeteoSimulator({ latencyMs: 0 });
    const lats = Array.from({ length: 300 }, (_, i) => (i / 10).toFixed(1)).join(',');
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lats}&daily=weathercode&start_date=2026-12-06&end_date=2026-12-06`;
    const first = sim.fetch(url);
    await jest.advanceTimersByTimeAsync(0);
    expect((await first).status).toBe(200);
    jest.setSystemTime(NOW_MS + 10_000);
    const second = sim.fetch(url);
    await jest.advanceTimersByTimeAsync(0);
    expect((await second).status).toBe(200);
    jest.setSystemTime(NOW_MS + 20_000);
    const third = sim.fetch('https://api.open-meteo.com/v1/forecast?latitude=1&longitude=1&daily=weathercode&start_date=2026-12-06&end_date=2026-12-06');
    await jest.advanceTimersByTimeAsync(0);
    const limited = await third;
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('40');
    jest.setSystemTime(NOW_MS + 60_001);
    const fourth = sim.fetch('https://api.open-meteo.com/v1/forecast?latitude=1&longitude=1&daily=weathercode&start_date=2026-12-06&end_date=2026-12-06');
    await jest.advanceTimersByTimeAsync(0);
    expect((await fourth).status).toBe(200);
    expect(sim.stats()).toMatchObject({ httpRequests: 4, weightedCalls: 601, rateLimited: 1 });

    const storm = createOpenMeteoSimulator({ latencyMs: 0, stormCount: 2 });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = storm.fetch('https://api.open-meteo.com/v1/forecast?latitude=1&longitude=1&daily=weathercode&start_date=2026-12-06&end_date=2026-12-06');
      await jest.advanceTimersByTimeAsync(0);
      const awaited = await res;
      statuses.push(awaited.status);
      if (i === 0) expect(awaited.headers.get('retry-after')).toBe('60');
    }
    expect(statuses).toEqual([429, 429, 200]);
  });

  it('driveUntil jumps the virtual clock between timers', async () => {
    jest.useFakeTimers({ now: NOW_MS, doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] });
    let fired = false;
    setTimeout(() => {
      fired = true;
    }, 90_000);
    await driveUntil(() => fired, 120_000, 'self-check');
    expect(Date.now() - NOW_MS).toBe(90_000);
  });

  it('3 cold markers → 3 upstream requests, last latency = 2 s spacing + 200 ms; warm → 0 upstream', async () => {
    const big = buildLargeTrip(NOW_MS);
    const trip: SyntheticTrip = { ...big, markers: big.markers.slice(0, 3) };
    const cold = await runScenario({ strategy: perMarkerDateStrategy, trip, scenario: 'cold', nowMs: NOW_MS });
    expect(cold.upstreamDuringLoad.httpRequests).toBe(3);
    expect(cold.upstreamDuringLoad.weightedCalls).toBe(3);
    expect(cold.maxClientLatencyMs).toBe(2200);
    expect(cold.allMarkersWeatherMs).toBe(2200);
    expect(cold.markersWithoutWeather).toBe(0);

    const warm = await runScenario({ strategy: perMarkerDateStrategy, trip, scenario: 'warm', nowMs: NOW_MS });
    expect(warm.upstreamDuringLoad.httpRequests).toBe(0);
    expect(warm.maxClientLatencyMs).toBe(0);
    expect(warm.markersWithoutWeather).toBe(0);
  });

  it('a request still running at 100 s is reported to the client as a Cloudflare 524', async () => {
    // A stub origin that answers after 150 s, independent of any server-side deadline in the weather routes.
    const slowStrategy: WeatherClientStrategy = {
      name: 'self-check-slow-origin',
      routes: [{ modulePath: SLOW_ROUTE_MODULE, match: pathname => (pathname === '/slow' ? {} : null) }],
      load: async ctx => {
        const res = await ctx.fetch('/slow');
        ctx.markers.forEach((_, index) => ctx.report(index, res.ok ? { icon: '☀️', temp: 20 } : null));
      }
    };
    const big = buildLargeTrip(NOW_MS);
    const trip: SyntheticTrip = { ...big, markers: big.markers.slice(0, 3) };
    const result = await runScenario({ strategy: slowStrategy, trip, scenario: 'cold', nowMs: NOW_MS });
    expect(result.maxClientLatencyMs).toBe(CLOUDFLARE_ORIGIN_TIMEOUT_MS);
    expect(result.cloudflare524s).toBe(1);
    expect(result.maxServerLatencyMs).toBe(150_000);
    expect(result.markersWithoutWeather).toBe(3);
  });
});

const SCENARIOS: ScenarioKind[] = ['cold', 'warm', 'cold+preloader', 'storm'];
const MARKER_COUNTS = [40, 150];

for (const strategy of selectedStrategies) {
  const enforceTargets = strategy?.name === SHIPPED_STRATEGY || (ENFORCE && Boolean(process.env.WEATHER_BENCH_STRATEGY));

  describe(`weather fan-out benchmark: ${strategy?.name ?? process.env.WEATHER_BENCH_STRATEGY}`, () => {
    it('has a registered strategy', () => {
      expect(strategy).toBeDefined();
    });

    for (const markers of MARKER_COUNTS) {
      for (const scenario of SCENARIOS) {
        it(`${scenario} · ${markers} markers`, async () => {
          const trip = buildTripWithMarkers(NOW_MS, markers);
          const result = await runScenario({ strategy, trip, scenario, nowMs: NOW_MS });
          results.push(result);

          // Sanity: the page settles, never exceeds the simulated free-tier minute limit, and no
          // request carries more than 50 locations.
          expect(result.markers).toBe(markers);
          expect(result.pageSettledMs).toBeLessThanOrEqual(CLOUDFLARE_ORIGIN_TIMEOUT_MS * 2);
          expect(result.upstreamTotal.weightedCalls).toBeLessThanOrEqual(result.upstreamTotal.httpRequests * 50);
          expect(result.maxWeightedInAnyWindow).toBeLessThanOrEqual(600);

          if (!enforceTargets) return;
          // GOAL.md targets.
          expect(result.cloudflare524s).toBe(0);
          expect(result.maxClientLatencyMs).toBeLessThanOrEqual(30_000);
          if (scenario !== 'storm') {
            expect(result.upstreamDuringLoad.rateLimited).toBe(0);
          }
          if (markers === 40 && scenario === 'cold') {
            expect(result.allMarkersWeatherMs).not.toBeNull();
            expect(result.allMarkersWeatherMs as number).toBeLessThanOrEqual(5_000);
            expect(result.upstreamDuringLoad.httpRequests).toBeLessThanOrEqual(2);
          }
          if (scenario === 'warm') {
            expect(result.allMarkersWeatherMs).not.toBeNull();
            expect(result.allMarkersWeatherMs as number).toBeLessThanOrEqual(1_000);
            expect(result.upstreamDuringLoad.httpRequests).toBe(0);
          }
          if (markers === 40 && scenario === 'cold+preloader') {
            expect(result.allMarkersWeatherMs).not.toBeNull();
            expect(result.allMarkersWeatherMs as number).toBeLessThanOrEqual(10_000);
          }
          if (markers === 150 && scenario === 'cold') {
            expect(result.allMarkersWeatherMs).not.toBeNull();
            expect(result.allMarkersWeatherMs as number).toBeLessThanOrEqual(10_000);
          }
          if (scenario === 'storm') {
            // The page degrades instead of hanging: a deadline-bounded first batch, pending retries
            // inside the client's bounded window, and one last deadline-bounded retry.
            expect(result.pageSettledMs).toBeLessThanOrEqual(
              2 * WEATHER_BATCH_DEADLINE_MS + TODAY_WEATHER_PENDING_RETRY_WINDOW_MS
            );
          }
        }, 120_000);
      }
    }
  });
}
