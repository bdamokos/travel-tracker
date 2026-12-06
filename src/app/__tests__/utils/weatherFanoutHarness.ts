/**
 * Weather fan-out benchmark harness.
 *
 * Drives the real Next.js route handlers and weatherService on a Jest fake (virtual) clock
 * against the Open-Meteo simulator. Callers must have enabled fake timers with
 * `doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask']` so real
 * file-system I/O can settle between virtual clock jumps.
 *
 * Client behaviour is pluggable through `WeatherClientStrategy`: the baseline strategy
 * reproduces EmbeddableMap's current per-marker `/api/weather/date` fan-out; a fix can add its
 * own strategy (e.g. a batched endpoint) with its own route bindings.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { NextRequest } from 'next/server';
import { createOpenMeteoSimulator, OpenMeteoSimulator, OpenMeteoSimulatorOptions, OpenMeteoSimulatorStats } from './openMeteoSimulator';
import type { SyntheticMarker, SyntheticTrip } from './weatherFanoutWorkload';
import { TODAY_WEATHER_BATCH_MAX_POINTS, TODAY_WEATHER_PENDING_RETRY_MS } from '@/app/lib/todayWeatherClient';
import { toWeatherPointKey } from '@/app/lib/weatherPointKey';

export const CLOUDFLARE_ORIGIN_TIMEOUT_MS = 100_000;

type RouteHandler = (request: NextRequest, context: { params: Promise<Record<string, unknown>> }) => Promise<Response>;
type RouteModule = Partial<Record<'GET' | 'POST', RouteHandler>>;

export type RouteBinding = {
  /** Matched against the request pathname; return route params, or null when not matching. */
  match: (pathname: string) => Record<string, unknown> | null;
  /** Module id resolvable by Jest (e.g. '@/app/api/weather/[...params]/route'). */
  modulePath: string;
};

export type MarkerWeather = { icon: string; temp: number | null; description?: string };

export type WeatherClientContext = {
  markers: SyntheticMarker[];
  /** Today's date as the browser computes it (`new Date().toISOString().slice(0, 10)`). */
  todayISO: string;
  /** Browser-side fetch to same-origin API routes, routed to the real handlers through Cloudflare's 100 s cutoff. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Report the outcome for marker `index` (null = no weather shown). */
  report: (index: number, weather: MarkerWeather | null) => void;
};

export type WeatherClientStrategy = {
  name: string;
  routes: RouteBinding[];
  load: (ctx: WeatherClientContext) => Promise<void>;
};

export const weatherParamsRoute: RouteBinding = {
  modulePath: '@/app/api/weather/[...params]/route',
  match: pathname => {
    const m = /^\/api\/weather\/(.+)$/.exec(pathname);
    return m ? { params: m[1].split('/') } : null;
  }
};

type DateRouteJson = {
  data?: { dailyWeather?: Array<{ conditions?: { icon?: string; description?: string }; temperature?: { average?: number | null } }> };
};

/** Current EmbeddableMap behaviour: one concurrent `/api/weather/date` per marker with today's UTC date. */
export const perMarkerDateStrategy: WeatherClientStrategy = {
  name: 'baseline-per-marker-date',
  routes: [weatherParamsRoute],
  load: async ctx => {
    await Promise.all(ctx.markers.map(async (marker, index) => {
      try {
        const [lat, lon] = marker.coordinates;
        const res = await ctx.fetch(`/api/weather/date?lat=${lat}&lon=${lon}&date=${ctx.todayISO}`);
        if (!res.ok) {
          ctx.report(index, null);
          return;
        }
        const json = (await res.json()) as DateRouteJson;
        const today = json?.data?.dailyWeather?.[0];
        ctx.report(index, today
          ? { icon: today.conditions?.icon || '⛅', temp: today.temperature?.average ?? null, description: today.conditions?.description }
          : null);
      } catch {
        ctx.report(index, null);
      }
    }));
  }
};

export const weatherBatchRoute: RouteBinding = {
  modulePath: '@/app/api/weather/batch/route',
  match: pathname => (pathname === '/api/weather/batch' ? {} : null)
};

type BatchRouteJson = {
  data?: {
    results?: Record<string, { conditions?: { icon?: string; description?: string }; temperature?: { average?: number | null } }>;
    pending?: string[];
    unavailable?: string[];
  };
};

/**
 * Batched EmbeddableMap behaviour (mirrors `createTodayWeatherStore` in `todayWeatherClient`):
 * one `/api/weather/batch` GET per ≤200 unique 4 dp point keys (chunks sequential), points listed
 * as `pending` retried once after `TODAY_WEATHER_PENDING_RETRY_MS`; `unavailable`, failed or
 * still-pending points end without weather. The store's own retry is fire-and-forget, so the
 * strategy mirrors its request loop instead of calling it, to know when the page has settled.
 */
export const batchTodayStrategy: WeatherClientStrategy = {
  name: 'batch-today',
  routes: [weatherBatchRoute, weatherParamsRoute],
  load: async ctx => {
    const keysByMarker = ctx.markers.map(marker => toWeatherPointKey(marker.coordinates));
    const resolved = new Map<string, MarkerWeather>();

    const request = async (pointKeys: string[]): Promise<string[]> => {
      const pending: string[] = [];
      for (let i = 0; i < pointKeys.length; i += TODAY_WEATHER_BATCH_MAX_POINTS) {
        const chunk = pointKeys.slice(i, i + TODAY_WEATHER_BATCH_MAX_POINTS);
        try {
          const params = new URLSearchParams({ date: ctx.todayISO, points: chunk.join(';') });
          const response = await ctx.fetch(`/api/weather/batch?${params.toString()}`);
          if (!response.ok) continue;
          const json = (await response.json()) as BatchRouteJson;
          Object.entries(json.data?.results ?? {}).forEach(([key, weather]) => {
            const block = { icon: weather.conditions?.icon || '⛅', temp: weather.temperature?.average ?? null, description: weather.conditions?.description };
            resolved.set(key, block);
            keysByMarker.forEach((markerKey, index) => {
              if (markerKey === key) ctx.report(index, block);
            });
          });
          if (Array.isArray(json.data?.pending)) pending.push(...json.data.pending);
        } catch {
          // Mirrors the client: a failed chunk leaves its markers without weather.
        }
      }
      return pending;
    };

    const pending = await request(Array.from(new Set(keysByMarker)));
    if (pending.length > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, TODAY_WEATHER_PENDING_RETRY_MS));
      await request(pending);
    }
    keysByMarker.forEach((key, index) => {
      if (!resolved.has(key)) ctx.report(index, null);
    });
  }
};

// ---------------------------------------------------------------------------
// Virtual clock driver

const IO_RESOURCE_TYPES = new Set(['FSReqPromise', 'FSReqCallback', 'FileHandle', 'FileHandleCloseReq', 'CloseReq', 'FSEventWrap', 'GetAddrInfoReqWrap']);

function hasPendingIo(): boolean {
  const info = (process as NodeJS.Process & { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo?.() ?? [];
  return info.some(type => IO_RESOURCE_TYPES.has(type));
}

const realImmediate = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * Advance the virtual clock only when real I/O has settled, jumping straight to the next
 * fake timer. Cache reads/writes therefore cost 0 virtual ms; all virtual time comes from
 * simulated upstream latency, rate-limit sleeps and backoffs.
 */
export async function driveUntil(done: () => boolean, maxVirtualMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (!done()) {
    let quiet = 0;
    while (quiet < 3) {
      await realImmediate();
      if (done()) return;
      quiet = hasPendingIo() ? 0 : quiet + 1;
    }
    if (jest.getTimerCount() === 0) {
      throw new Error(`${label}: stalled with no pending timers or I/O at +${Date.now() - start} ms`);
    }
    await jest.advanceTimersToNextTimerAsync(1);
    if (Date.now() - start > maxVirtualMs) {
      throw new Error(`${label}: exceeded ${maxVirtualMs} virtual ms`);
    }
  }
}

/** Drive until `done()` holds and no fake timers or real I/O remain (background work outliving its handler). */
async function driveUntilIdle(done: () => boolean, maxVirtualMs: number, label: string): Promise<void> {
  for (;;) {
    await driveUntil(() => done() && jest.getTimerCount() === 0, maxVirtualMs, label);
    let quiet = 0;
    while (quiet < 5 && jest.getTimerCount() === 0) {
      await realImmediate();
      quiet = hasPendingIo() ? 0 : quiet + 1;
    }
    if (jest.getTimerCount() === 0 && done()) return;
  }
}

// ---------------------------------------------------------------------------
// Scenarios

export type ScenarioKind = 'cold' | 'warm' | 'cold+preloader' | 'storm';

export type ClientRequestRecord = {
  url: string;
  startedAt: number;
  finishedAt: number | null;
  serverFinishedAt: number | null;
  status: number;
};

export type ScenarioResult = {
  strategy: string;
  scenario: ScenarioKind;
  markers: number;
  stays: number;
  clientRequests: number;
  /** Max browser-observed latency (capped at the 100 s Cloudflare cutoff). */
  maxClientLatencyMs: number;
  /** Max origin handler latency, uncapped (shows how far past 524 the origin keeps working). */
  maxServerLatencyMs: number;
  cloudflare524s: number;
  /** Time from page load until every marker has weather; null if some never get it. */
  allMarkersWeatherMs: number | null;
  /** Time from page load until every client request has settled (success or failure). */
  pageSettledMs: number;
  markersWithoutWeather: number;
  upstreamDuringLoad: OpenMeteoSimulatorStats;
  upstreamTotal: OpenMeteoSimulatorStats;
  /** Virtual ms from page load until server-side work (handlers, preloader, abandoned upstream fetches) drained. */
  drainMs: number;
  maxWeightedInAnyWindow: number;
  /** Upstream requests (from page load on) whose exact URL had already been answered 200 earlier: missing coalescing/caching. */
  duplicateUpstreamRequests: number;
  /** Upstream HTTP requests from page load on, by kind (see `classifyUpstreamRequest`). */
  upstreamByKind: Record<string, number>;
};

/**
 * forecast-single / forecast-multi: forecast host, one or several locations.
 * archive-recent: historical host for dates within ~300 days (past stays, recent days).
 * archive-prior-years: historical host for older dates (historical-average fallbacks).
 */
export function classifyUpstreamRequest(url: string, nowMs: number): string {
  const parsed = new URL(url);
  if (parsed.hostname === 'api.open-meteo.com') {
    return (parsed.searchParams.get('latitude') ?? '').includes(',') ? 'forecast-multi' : 'forecast-single';
  }
  const start = Date.parse(`${parsed.searchParams.get('start_date')}T00:00:00Z`);
  return Number.isFinite(start) && nowMs - start > 300 * 24 * 60 * 60 * 1000 ? 'archive-prior-years' : 'archive-recent';
}

function countByKind(sim: OpenMeteoSimulator, sinceIndex: number, nowMs: number): Record<string, number> {
  const counts: Record<string, number> = {};
  sim.requests.slice(sinceIndex).forEach(record => {
    const kind = `${classifyUpstreamRequest(record.url, nowMs)}${record.status === 429 ? ':429' : ''}`;
    counts[kind] = (counts[kind] ?? 0) + 1;
  });
  return counts;
}

export type ScenarioOptions = {
  strategy: WeatherClientStrategy;
  trip: SyntheticTrip;
  scenario: ScenarioKind;
  nowMs: number;
  simulator?: OpenMeteoSimulatorOptions;
  /** Storm mode: number of initial upstream requests answered 429 Retry-After: 60. */
  stormCount?: number;
  /** Virtual time between priming and measured load in the warm scenario. */
  warmGapMs?: number;
  maxVirtualMs?: number;
};

type LoadedModules = {
  routes: Array<{ binding: RouteBinding; mod: RouteModule }>;
  precalculateMapDynamicData: (targets?: unknown[]) => Promise<void>;
};

async function loadServerModules(strategy: WeatherClientStrategy): Promise<LoadedModules> {
  let loaded: LoadedModules | null = null;
  await jest.isolateModulesAsync(async () => {
    const routes: LoadedModules['routes'] = [];
    for (const binding of strategy.routes) {
      routes.push({ binding, mod: (await import(binding.modulePath)) as RouteModule });
    }
    const preloader = await import('@/app/lib/mapDataPreloader');
    loaded = { routes, precalculateMapDynamicData: preloader.precalculateMapDynamicData as LoadedModules['precalculateMapDynamicData'] };
  });
  if (!loaded) throw new Error('module load failed');
  return loaded;
}

function countDuplicateRequests(sim: OpenMeteoSimulator, sinceIndex: number): number {
  const seen = new Set<string>();
  let duplicates = 0;
  sim.requests.forEach((record, index) => {
    if (index >= sinceIndex && seen.has(record.url)) duplicates++;
    if (record.status === 200) seen.add(record.url);
  });
  return duplicates;
}

function maxWeightedInWindow(sim: OpenMeteoSimulator, windowMs = 60_000): number {
  const accepted = sim.requests.filter(r => r.status !== 429 && r.status !== 400);
  let max = 0;
  let head = 0;
  let sum = 0;
  for (let i = 0; i < accepted.length; i++) {
    sum += accepted[i].weight;
    while (accepted[head].receivedAt <= accepted[i].receivedAt - windowMs) {
      sum -= accepted[head].weight;
      head++;
    }
    max = Math.max(max, sum);
  }
  return Number(max.toFixed(3));
}

type PageLoad = {
  done: () => boolean;
  promise: Promise<void>;
  records: ClientRequestRecord[];
  serverPending: Set<Promise<unknown>>;
  outcomes: Array<{ at: number; weather: MarkerWeather | null } | undefined>;
};

function startPageLoad(strategy: WeatherClientStrategy, modules: LoadedModules, trip: SyntheticTrip): PageLoad {
  const records: ClientRequestRecord[] = [];
  const serverPending = new Set<Promise<unknown>>();
  const outcomes: PageLoad['outcomes'] = new Array(trip.markers.length).fill(undefined);
  let finished = false;

  const clientFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const target = new URL(url, 'http://localhost');
    const route = modules.routes
      .map(entry => ({ entry, params: entry.binding.match(target.pathname) }))
      .find(candidate => candidate.params);
    const method = (init?.method ?? 'GET').toUpperCase() as 'GET' | 'POST';
    const handler = route?.entry.mod[method];
    if (!route || !handler) return new Response('not found', { status: 404 });

    const record: ClientRequestRecord = { url, startedAt: Date.now(), finishedAt: null, serverFinishedAt: null, status: 0 };
    records.push(record);
    const request = new NextRequest(target, init as ConstructorParameters<typeof NextRequest>[1]);
    const serverPromise = handler(request, { params: Promise.resolve(route.params as Record<string, unknown>) })
      .catch(error => new Response(String(error), { status: 500 }))
      .then(res => {
        record.serverFinishedAt = Date.now();
        return res;
      });
    serverPending.add(serverPromise);
    void serverPromise.finally(() => serverPending.delete(serverPromise));

    let timer: ReturnType<typeof setTimeout> | undefined;
    const cutoff = new Promise<Response>(resolve => {
      timer = setTimeout(() => resolve(new Response('origin timeout', { status: 524 })), CLOUDFLARE_ORIGIN_TIMEOUT_MS);
    });
    const response = await Promise.race([serverPromise, cutoff]);
    clearTimeout(timer);
    record.finishedAt = Date.now();
    record.status = response.status;
    return response;
  };

  const ctx: WeatherClientContext = {
    markers: trip.markers,
    todayISO: new Date().toISOString().slice(0, 10),
    fetch: clientFetch,
    report: (index, weather) => {
      if (outcomes[index] === undefined) outcomes[index] = { at: Date.now(), weather };
    }
  };
  const promise = strategy.load(ctx).finally(() => {
    finished = true;
  });
  return { done: () => finished, promise, records, serverPending, outcomes };
}

export async function runScenario(options: ScenarioOptions): Promise<ScenarioResult> {
  const { strategy, trip, scenario, nowMs } = options;
  const maxVirtualMs = options.maxVirtualMs ?? 3 * 60 * 60 * 1000;
  const previousDataDir = process.env.TEST_DATA_DIR;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weather-bench-'));
  process.env.TEST_DATA_DIR = dataDir;

  jest.useFakeTimers({ now: nowMs, doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] });
  const sim = createOpenMeteoSimulator({
    ...options.simulator,
    stormCount: scenario === 'storm' ? options.stormCount ?? options.simulator?.stormCount ?? 5 : 0
  });
  sim.install();

  try {
    const modules = await loadServerModules(strategy);

    if (scenario === 'warm') {
      const prime = startPageLoad(strategy, modules, trip);
      // Wait for abandoned background work too (server deadlines answer before upstream fetches finish).
      await driveUntilIdle(() => prime.done() && prime.serverPending.size === 0, maxVirtualMs, 'warm-prime');
      jest.setSystemTime(Date.now() + (options.warmGapMs ?? 10 * 60 * 1000));
    }

    const mark = sim.mark();
    const t0 = Date.now();
    let preloaderDone = true;
    if (scenario === 'cold+preloader') {
      preloaderDone = false;
      const targets = trip.stays.map(stay => ({ tripId: trip.id, location: { ...stay } }));
      void modules.precalculateMapDynamicData(targets).finally(() => {
        preloaderDone = true;
      });
    }

    const page = startPageLoad(strategy, modules, trip);
    await driveUntil(page.done, maxVirtualMs, `${scenario}-load`);
    await page.promise;
    const pageSettledMs = Date.now() - t0;
    const upstreamDuringLoad = sim.statsSince(mark);

    // Drain includes upstream work that outlives its handler (deadline responses, background warm-up).
    await driveUntilIdle(() => preloaderDone && page.serverPending.size === 0, maxVirtualMs, `${scenario}-drain`);
    const drainMs = Date.now() - t0;

    const withWeather = page.outcomes.filter(o => o?.weather);
    const allMarkersWeatherMs = withWeather.length === trip.markers.length
      ? Math.max(0, ...withWeather.map(o => (o as { at: number }).at - t0))
      : null;

    return {
      strategy: strategy.name,
      scenario,
      markers: trip.markers.length,
      stays: trip.stays.length,
      clientRequests: page.records.length,
      maxClientLatencyMs: Math.max(0, ...page.records.map(r => (r.finishedAt ?? Infinity) - r.startedAt)),
      maxServerLatencyMs: Math.max(0, ...page.records.map(r => (r.serverFinishedAt ?? Infinity) - r.startedAt)),
      cloudflare524s: page.records.filter(r => r.status === 524).length,
      allMarkersWeatherMs,
      pageSettledMs,
      markersWithoutWeather: trip.markers.length - withWeather.length,
      upstreamDuringLoad,
      upstreamTotal: sim.statsSince(mark),
      drainMs,
      maxWeightedInAnyWindow: maxWeightedInWindow(sim),
      duplicateUpstreamRequests: countDuplicateRequests(sim, mark),
      upstreamByKind: countByKind(sim, mark, nowMs)
    };
  } finally {
    sim.restore();
    jest.useRealTimers();
    if (previousDataDir === undefined) delete process.env.TEST_DATA_DIR;
    else process.env.TEST_DATA_DIR = previousDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

export function formatResultsTable(results: ScenarioResult[]): string {
  const s = (ms: number | null) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`);
  const header = ['strategy', 'scenario', 'mk', 'maxLat', 'srvMax', '524', 'allWx', 'settled', 'noWx', 'upHTTP', 'upW', 'up429', 'totHTTP', 'dupHTTP', 'drain'];
  const rows = results.map(r => [
    r.strategy,
    r.scenario,
    String(r.markers),
    s(r.maxClientLatencyMs),
    s(r.maxServerLatencyMs),
    String(r.cloudflare524s),
    s(r.allMarkersWeatherMs),
    s(r.pageSettledMs),
    String(r.markersWithoutWeather),
    String(r.upstreamDuringLoad.httpRequests),
    String(r.upstreamDuringLoad.weightedCalls),
    String(r.upstreamDuringLoad.rateLimited),
    String(r.upstreamTotal.httpRequests),
    String(r.duplicateUpstreamRequests),
    s(r.drainMs)
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map(row => row[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join(' | ');
  return [line(header), widths.map(w => '-'.repeat(w)).join('-|-'), ...rows.map(line)].join('\n');
}
