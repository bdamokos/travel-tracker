/**
 * Simulated Open-Meteo upstream for weather benchmarks.
 *
 * Replaces `global.fetch` for api.open-meteo.com and historical-forecast-api.open-meteo.com.
 * Uses `Date.now()`/`setTimeout`, so under Jest fake timers all latency and rate-limit
 * windows run on the virtual clock.
 *
 * Modelled behaviour:
 * - fixed response latency (default 200 ms);
 * - real query parsing: comma-separated `latitude`/`longitude` lists (multi-location →
 *   JSON array of per-location objects, single location → one object), `daily` variable list,
 *   `start_date`/`end_date` (or `forecast_days`);
 * - free-tier limit: 600 weighted calls per rolling 60 s. Weight per location is
 *   max(1, days / 14) × max(1, variables / 10) (Open-Meteo's fractional call counting);
 *   a request that would exceed the window is answered 429 with `Retry-After` (seconds
 *   until enough budget frees up) and is not counted as a weighted call;
 * - hourly (5,000) and daily (10,000) weighted caps over rolling windows, answered the same way;
 * - optional "429 storm": the first `stormCount` requests are answered 429 with
 *   `Retry-After: stormRetryAfterSeconds` regardless of budget;
 * - date bounds: forecast host accepts today-92 … today+15, historical host 2016-01-01 … today+16;
 *   anything outside → 400 `{ error: true, reason }` like the real API.
 */

export const OPEN_METEO_HOSTS = ['api.open-meteo.com', 'historical-forecast-api.open-meteo.com'] as const;

export type OpenMeteoSimulatorOptions = {
  latencyMs?: number;
  weightedLimitPerWindow?: number;
  windowMs?: number;
  weightedLimitPerHour?: number;
  weightedLimitPerDay?: number;
  stormCount?: number;
  stormRetryAfterSeconds?: number;
};

export type SimulatedRequestRecord = {
  url: string;
  host: string;
  receivedAt: number;
  respondedAt: number | null;
  status: number;
  locations: number;
  weight: number;
};

export type OpenMeteoSimulatorStats = {
  httpRequests: number;
  weightedCalls: number;
  rateLimited: number;
  badRequests: number;
  byHost: Record<string, number>;
};

export type OpenMeteoSimulator = {
  /** Largest weighted total accepted inside any rolling window of `windowMs`. */
  maxWeightedInWindow: (windowMs: number) => number;
  fetch: typeof fetch;
  install: () => void;
  restore: () => void;
  stats: () => OpenMeteoSimulatorStats;
  requests: SimulatedRequestRecord[];
  /** Counts accumulated since `mark()` (or since creation). */
  statsSince: (sinceIndex: number) => OpenMeteoSimulatorStats;
  mark: () => number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseIsoDay(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) && isoDay(ms) === value ? ms : null;
}

function hash(...parts: Array<string | number>): number {
  let h = 2166136261;
  const text = parts.join('|');
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

const WEATHER_CODES = [0, 1, 2, 3, 45, 51, 61, 63, 71, 80, 95];

function dailyValue(variable: string, lat: number, lon: number, day: string): number {
  const r = hash(variable, lat.toFixed(4), lon.toFixed(4), day);
  const base = 25 - Math.abs(lat) * 0.4;
  switch (variable) {
    case 'temperature_2m_max': return Number((base + 4 + r * 6).toFixed(1));
    case 'temperature_2m_min': return Number((base - 6 + r * 4).toFixed(1));
    case 'precipitation_sum': return Number((r < 0.6 ? 0 : r * 20).toFixed(1));
    case 'precipitation_probability_mean': return Math.round(r * 100);
    case 'windspeed_10m_max': return Number((5 + r * 30).toFixed(1));
    case 'winddirection_10m_dominant': return Math.round(r * 359);
    case 'weathercode': return WEATHER_CODES[Math.floor(r * WEATHER_CODES.length) % WEATHER_CODES.length];
    case 'cloudcover_mean': return Math.round(r * 100);
    default: return Number((r * 100).toFixed(1));
  }
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function summarizeRecords(records: SimulatedRequestRecord[]): OpenMeteoSimulatorStats {
  const stats: OpenMeteoSimulatorStats = { httpRequests: 0, weightedCalls: 0, rateLimited: 0, badRequests: 0, byHost: {} };
  for (const record of records) {
    stats.httpRequests++;
    stats.byHost[record.host] = (stats.byHost[record.host] ?? 0) + 1;
    if (record.status === 429) stats.rateLimited++;
    else if (record.status === 400) stats.badRequests++;
    else stats.weightedCalls += record.weight;
  }
  stats.weightedCalls = Number(stats.weightedCalls.toFixed(3));
  return stats;
}

export function createOpenMeteoSimulator(options: OpenMeteoSimulatorOptions = {}): OpenMeteoSimulator {
  const latencyMs = options.latencyMs ?? 200;
  const limit = options.weightedLimitPerWindow ?? 600;
  const windowMs = options.windowMs ?? 60_000;
  const stormCount = options.stormCount ?? 0;
  const stormRetryAfterSeconds = options.stormRetryAfterSeconds ?? 60;

  const requests: SimulatedRequestRecord[] = [];
  const accepted: Array<{ at: number; weight: number }> = [];
  let originalFetch: typeof fetch | null = null;

  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

  const caps = [
    { windowMs, limit, reason: 'Minutely API request limit exceeded. Please try again in one minute.' },
    { windowMs: 60 * 60_000, limit: options.weightedLimitPerHour ?? 5_000, reason: 'Hourly API request limit exceeded. Please try again in the next hour.' },
    { windowMs: DAY_MS, limit: options.weightedLimitPerDay ?? 10_000, reason: 'Daily API request limit exceeded. Please try again tomorrow.' }
  ];

  function usedSince(sinceMs: number): number {
    return accepted.reduce((sum, entry) => (entry.at > sinceMs ? sum + entry.weight : sum), 0);
  }

  function secondsUntilBudget(now: number, weight: number, cap: { windowMs: number; limit: number }): number {
    let used = usedSince(now - cap.windowMs);
    for (const entry of accepted) {
      if (entry.at <= now - cap.windowMs) continue;
      used -= entry.weight;
      if (used + weight <= cap.limit) {
        return Math.max(1, Math.ceil((entry.at + cap.windowMs - now) / 1000));
      }
    }
    return Math.ceil(cap.windowMs / 1000);
  }

  function maxWeightedInWindow(window: number): number {
    let max = 0;
    let lo = 0;
    let sum = 0;
    for (const entry of accepted) {
      sum += entry.weight;
      while (accepted[lo].at <= entry.at - window) sum -= accepted[lo++].weight;
      max = Math.max(max, sum);
    }
    return Number(max.toFixed(3));
  }

  function handle(url: URL, record: SimulatedRequestRecord): Response {
    const now = record.receivedAt;
    const sp = url.searchParams;
    const lats = (sp.get('latitude') ?? '').split(',').filter(Boolean).map(Number);
    const lons = (sp.get('longitude') ?? '').split(',').filter(Boolean).map(Number);
    if (!lats.length || lats.length !== lons.length || [...lats, ...lons].some(n => !Number.isFinite(n))) {
      return jsonResponse({ error: true, reason: 'Invalid latitude/longitude' }, 400);
    }
    const variables = (sp.get('daily') ?? '').split(',').filter(Boolean);
    const todayMs = parseIsoDay(isoDay(now)) as number;
    let startMs: number | null;
    let endMs: number | null;
    if (sp.get('start_date') || sp.get('end_date')) {
      startMs = parseIsoDay(sp.get('start_date') ?? '');
      endMs = parseIsoDay(sp.get('end_date') ?? '');
    } else {
      const forecastDays = Number(sp.get('forecast_days') ?? 7);
      startMs = todayMs;
      endMs = todayMs + (forecastDays - 1) * DAY_MS;
    }
    if (startMs == null || endMs == null || endMs < startMs) {
      return jsonResponse({ error: true, reason: 'Invalid start_date/end_date' }, 400);
    }
    const minMs = record.host === 'historical-forecast-api.open-meteo.com'
      ? Date.parse('2016-01-01T00:00:00.000Z')
      : todayMs - 92 * DAY_MS;
    const maxMs = todayMs + (record.host === 'historical-forecast-api.open-meteo.com' ? 16 : 15) * DAY_MS;
    if (startMs < minMs || endMs > maxMs) {
      return jsonResponse({ error: true, reason: `Parameter 'start_date'/'end_date' is out of allowed range from ${isoDay(minMs)} to ${isoDay(maxMs)}` }, 400);
    }

    const days = Math.round((endMs - startMs) / DAY_MS) + 1;
    const perLocationWeight = Math.max(1, days / 14) * Math.max(1, variables.length / 10);
    const weight = perLocationWeight * lats.length;
    record.locations = lats.length;
    record.weight = weight;

    for (const cap of caps) {
      if (usedSince(now - cap.windowMs) + weight > cap.limit) {
        return jsonResponse(
          { error: true, reason: cap.reason },
          429,
          { 'Retry-After': String(secondsUntilBudget(now, weight, cap)) }
        );
      }
    }
    accepted.push({ at: now, weight });

    const time = Array.from({ length: days }, (_, i) => isoDay(startMs + i * DAY_MS));
    const bodies = lats.map((lat, idx) => {
      const lon = lons[idx];
      const daily: Record<string, Array<string | number>> = { time };
      for (const variable of variables) {
        daily[variable] = time.map(day => dailyValue(variable, lat, lon, day));
      }
      return {
        latitude: lat,
        longitude: lon,
        generationtime_ms: 0.1,
        utc_offset_seconds: 0,
        timezone: sp.get('timezone') ?? 'GMT',
        timezone_abbreviation: 'GMT',
        elevation: 100,
        daily_units: Object.fromEntries([['time', 'iso8601'], ...variables.map(v => [v, ''])]),
        daily
      };
    });
    return jsonResponse(bodies.length === 1 ? bodies[0] : bodies, 200);
  }

  const simulatedFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (!(OPEN_METEO_HOSTS as readonly string[]).includes(url.hostname)) {
      if (originalFetch) return originalFetch(input, init);
      throw new Error(`OpenMeteoSimulator: unexpected fetch to ${url.hostname}`);
    }
    const record: SimulatedRequestRecord = {
      url: rawUrl,
      host: url.hostname,
      receivedAt: Date.now(),
      respondedAt: null,
      status: 0,
      locations: 0,
      weight: 0
    };
    requests.push(record);

    let response: Response;
    if (requests.length <= stormCount) {
      response = jsonResponse(
        { error: true, reason: 'Minutely API request limit exceeded. Please try again in one minute.' },
        429,
        { 'Retry-After': String(stormRetryAfterSeconds) }
      );
    } else {
      response = handle(url, record);
    }
    record.status = response.status;
    await delay(latencyMs);
    record.respondedAt = Date.now();
    return response;
  }) as typeof fetch;

  return {
    fetch: simulatedFetch,
    install: () => {
      originalFetch = global.fetch;
      global.fetch = simulatedFetch;
    },
    restore: () => {
      if (originalFetch) global.fetch = originalFetch;
      originalFetch = null;
    },
    stats: () => summarizeRecords(requests),
    maxWeightedInWindow,
    statsSince: (sinceIndex: number) => summarizeRecords(requests.slice(sinceIndex)),
    mark: () => requests.length,
    requests
  };
}
