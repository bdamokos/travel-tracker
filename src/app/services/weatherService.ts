import fs from 'fs/promises';
import path from 'path';
import { addDays, differenceInCalendarDays, formatISO, isAfter, isBefore, isValid, parseISO } from 'date-fns';
import { Location } from '@/app/types';
import { WeatherData, WeatherSummary } from '@/app/types/weather';
import { getDataDir } from '@/app/lib/dataDirectory';
import { roundWeatherCoordinate, toWeatherPointKey } from '@/app/lib/weatherPointKey';
import { withDeadline } from '@/app/lib/promiseDeadline';

type CacheSources = {
  hasHistoricalAverage: boolean;
  hasForecast: boolean;
  hasRecorded: boolean;
};

type CacheEntry = {
  key: string;
  summary: WeatherSummary;
  fetchedAt: string;
  sources: CacheSources;
};

const LEGACY_FETCHED_AT = '1970-01-01T00:00:00.000Z';

const DATA_DIR = path.join(getDataDir(), 'weather');

const RATE_LIMIT_MS = 1000; // 1 req/sec conservative
const RATE_LIMIT_BASE_BACKOFF_MS = 2000;
const RATE_LIMIT_MAX_BACKOFF_MS = 60_000;
const RATE_LIMIT_MAX_RETRIES = 4;
const HISTORICAL_AVERAGE_FORECAST_REFRESH_MS = 6 * 60 * 60 * 1000;
let lastRequestTime = 0;
let rateLimitBackoffUntil = 0;

const OPEN_METEO_ARCHIVE_MIN_DATE = new Date(Date.UTC(2016, 0, 1));
export const MAX_LOCATION_WEATHER_SPAN_DAYS = 370;
/** Last day the Open-Meteo forecast endpoint accepts, as an offset from today (today+16 is rejected). */
export const OPEN_METEO_FORECAST_LAST_DAY_OFFSET = 15;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Ensure the local data directory exists by creating it and any missing parent directories.
 */
async function ensureDir(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

function log(...args: unknown[]) {
  // Centralized server-side logging for weather

  console.log('[Weather]', ...args);
}

function toISODate(date: Date): string {
  return formatISO(date, { representation: 'date' });
}

function parseStrictISODate(value: string): Date | null {
  if (!ISO_DATE_RE.test(value)) return null;
  const parsed = parseISO(value);
  if (!isValid(parsed) || toISODate(parsed) !== value) return null;
  return parsed;
}

function validateCoordinates(coords: [number, number]): void {
  const [lat, lon] = coords;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw new Error('Invalid coordinates');
  }
}

function validateDateRange(start: Date, end: Date): { startISO: string; endISO: string } {
  if (!isValid(start) || !isValid(end)) {
    throw new Error('Invalid weather date range');
  }

  const startISO = toISODate(start);
  const endISO = toISODate(end);
  const spanDays = daysBetweenInclusive(start, end);

  if (spanDays < 1) {
    throw new Error('Weather start date must be before or equal to end date');
  }
  if (spanDays > MAX_LOCATION_WEATHER_SPAN_DAYS) {
    throw new Error(`Weather date range cannot exceed ${MAX_LOCATION_WEATHER_SPAN_DAYS} days`);
  }

  return { startISO, endISO };
}

export function parseWeatherDateInput(value: string): Date | null {
  return parseStrictISODate(value);
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });
}

function parseRetryAfterMs(raw: string | null, nowMs: number): number | null {
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.ceil(seconds * 1000));
  }
  const retryAt = Date.parse(raw);
  if (Number.isFinite(retryAt)) {
    return Math.max(0, retryAt - nowMs);
  }
  return null;
}

function parseRateLimitResetMs(raw: string | null, nowMs: number): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  if (parsed > 1_000_000_000_000) {
    return Math.max(0, Math.ceil(parsed - nowMs));
  }
  if (parsed > 1_000_000_000) {
    return Math.max(0, Math.ceil(parsed * 1000 - nowMs));
  }
  return Math.max(0, Math.ceil(parsed * 1000));
}

function getRateLimitHeaderDelayMs(headers: Headers, status: number, nowMs: number): { waitMs: number; source: string } | null {
  const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'), nowMs);
  if (retryAfterMs != null) {
    return { waitMs: retryAfterMs, source: 'retry-after' };
  }

  const remainingRaw = headers.get('ratelimit-remaining') ?? headers.get('x-ratelimit-remaining');
  const remaining = remainingRaw == null ? null : Number(remainingRaw);
  const shouldUseReset = status === 429 || (Number.isFinite(remaining) && (remaining as number) <= 0);
  if (!shouldUseReset) return null;

  const rateLimitResetRaw = headers.get('ratelimit-reset');
  const xRateLimitResetRaw = headers.get('x-ratelimit-reset');
  const resetRaw = rateLimitResetRaw ?? xRateLimitResetRaw;
  const resetMs = parseRateLimitResetMs(resetRaw, nowMs);
  if (resetMs == null) return null;

  return {
    waitMs: resetMs,
    source: rateLimitResetRaw != null ? 'ratelimit-reset' : 'x-ratelimit-reset'
  };
}

function calculateFallbackBackoffMs(attempt: number): number {
  const exponential = Math.min(RATE_LIMIT_MAX_BACKOFF_MS, RATE_LIMIT_BASE_BACKOFF_MS * (2 ** attempt));
  const jitter = Math.floor(Math.random() * 250);
  return exponential + jitter;
}

// intentionally unused for now; keep helper ready for future range clamping

function buildCacheKey(coords: [number, number], startISO: string, endISO: string): string {
  const [lat, lon] = coords.map(n => Number(n).toFixed(4));
  return `${lat}_${lon}_${startISO}_${endISO}`;
}

function expirationForDate(target: Date, today: Date): number {
  const diff = differenceInCalendarDays(target, today);
  if (diff < -5) return Infinity; // historical far past: never expire
  if (diff <= 0) return 60 * 60; // current/near past: 1h
  if (diff <= 3) return 6 * 60 * 60; // short-term forecast: 6h
  return 12 * 60 * 60; // long-term: 12h
}

function openMeteoIconAndDesc(code: number | null): { icon: string; description: string } {
  // Basic mapping. Could be replaced with richer icon set.
  const map: Record<number, { icon: string; description: string }> = {
    0: { icon: '☀️', description: 'Clear sky' },
    1: { icon: '🌤️', description: 'Mainly clear' },
    2: { icon: '⛅', description: 'Partly cloudy' },
    3: { icon: '☁️', description: 'Overcast' },
    45: { icon: '🌫️', description: 'Fog' },
    48: { icon: '🌫️', description: 'Depositing rime fog' },
    51: { icon: '🌦️', description: 'Light drizzle' },
    53: { icon: '🌦️', description: 'Moderate drizzle' },
    55: { icon: '🌧️', description: 'Dense drizzle' },
    61: { icon: '🌦️', description: 'Slight rain' },
    63: { icon: '🌧️', description: 'Moderate rain' },
    65: { icon: '🌧️', description: 'Heavy rain' },
    71: { icon: '🌨️', description: 'Slight snow' },
    73: { icon: '🌨️', description: 'Moderate snow' },
    75: { icon: '❄️', description: 'Heavy snow' },
    80: { icon: '🌦️', description: 'Rain showers' },
    81: { icon: '🌧️', description: 'Rain showers' },
    82: { icon: '🌧️', description: 'Violent rain showers' },
    95: { icon: '⛈️', description: 'Thunderstorm' },
  };
  if (code != null && map[code]) return map[code];
  return { icon: '❓', description: 'Unknown' };
}

export type WeatherFetchPriority = 'interactive' | 'background';

/**
 * Mutable priority shared by every upstream request of one logical fetch, so an interactive caller
 * that joins in-flight background work (single-flight) can promote its queued requests.
 */
export type WeatherPriorityRef = { priority: WeatherFetchPriority };

type QueuedUpstreamRequest = {
  url: string;
  priorityRef: WeatherPriorityRef;
  /** 429 responses already received for this request. */
  attempt: number;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
};

function toPriorityRef(priority?: WeatherFetchPriority | WeatherPriorityRef): WeatherPriorityRef {
  if (priority && typeof priority === 'object') return priority;
  return { priority: priority ?? 'interactive' };
}

/** A hung upstream call must not stall the queue or pin its single-flight entry. */
export const UPSTREAM_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Open-Meteo free tier: 600 calls/min, 5,000/hour, 10,000/day, where a request counts
 * locations × max(1, days/14) × max(1, variables/10) calls. The process stays below each cap with
 * headroom; the minute cap delays requests, the hour/day caps fail them fast (callers degrade to
 * pending/unavailable) instead of queueing work for hours.
 */
/**
 * Reads a positive-integer budget from the environment, falling back to `fallback` for missing,
 * non-integer or non-positive values.
 */
export function parseUpstreamBudgetEnv(value: string | undefined, fallback: number): number {
  if (value == null || !/^\s*\d+\s*$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Defaults keep two processes (admin + embed share one public IP) together under the free tier.
export const UPSTREAM_WEIGHTED_CALLS_PER_MINUTE = parseUpstreamBudgetEnv(process.env.WEATHER_UPSTREAM_MAX_WEIGHT_PER_MINUTE, 250);
export const UPSTREAM_WEIGHTED_CALLS_PER_HOUR = parseUpstreamBudgetEnv(process.env.WEATHER_UPSTREAM_MAX_WEIGHT_PER_HOUR, 2_000);
export const UPSTREAM_WEIGHTED_CALLS_PER_DAY = parseUpstreamBudgetEnv(process.env.WEATHER_UPSTREAM_MAX_WEIGHT_PER_DAY, 4_000);
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export class UpstreamQuotaExhaustedError extends Error {
  constructor(window: 'hour' | 'day') {
    super(`Open-Meteo ${window} quota budget exhausted`);
    this.name = 'UpstreamQuotaExhaustedError';
  }
}

/** Weighted calls sent upstream (oldest first), pruned after a day. */
let upstreamCallLedger: Array<{ at: number; weight: number }> = [];

function weightedCallsSince(sinceMs: number): number {
  let total = 0;
  for (let i = upstreamCallLedger.length - 1; i >= 0 && upstreamCallLedger[i].at > sinceMs; i--) {
    total += upstreamCallLedger[i].weight;
  }
  return total;
}

function pruneUpstreamCallLedger(now: number): void {
  let drop = 0;
  while (drop < upstreamCallLedger.length && upstreamCallLedger[drop].at <= now - DAY_MS) drop++;
  if (drop > 0) upstreamCallLedger = upstreamCallLedger.slice(drop);
}

/** Open-Meteo's weighted call count for a request URL (1 for anything it cannot parse). */
function upstreamRequestWeight(url: string): number {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return 1;
  }
  const locations = Math.max(1, (params.get('latitude') ?? '').split(',').filter(Boolean).length);
  const variables = (params.get('daily') ?? '').split(',').filter(Boolean).length
    + (params.get('hourly') ?? '').split(',').filter(Boolean).length;
  let days = 1;
  const start = params.get('start_date');
  const end = params.get('end_date');
  if (start && end) {
    const span = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
    if (Number.isFinite(span) && span >= 0) days = Math.round(span / DAY_MS) + 1;
  } else if (params.get('forecast_days')) {
    const forecastDays = Number(params.get('forecast_days'));
    if (Number.isFinite(forecastDays) && forecastDays > 0) days = forecastDays;
  } else {
    days = 7;
  }
  return locations * Math.max(1, days / 14) * Math.max(1, variables / 10);
}

/**
 * Checks the hour/day caps (throwing when exhausted) and returns how long to wait until the
 * per-minute window has room for `weight`.
 */
function upstreamQuotaWaitMs(weight: number, now: number, minuteLimit: number = UPSTREAM_WEIGHTED_CALLS_PER_MINUTE): number {
  pruneUpstreamCallLedger(now);
  if (weightedCallsSince(now - DAY_MS) + weight > UPSTREAM_WEIGHTED_CALLS_PER_DAY) throw new UpstreamQuotaExhaustedError('day');
  if (weightedCallsSince(now - HOUR_MS) + weight > UPSTREAM_WEIGHTED_CALLS_PER_HOUR) throw new UpstreamQuotaExhaustedError('hour');
  const effective = Math.min(weight, minuteLimit);
  let used = weightedCallsSince(now - MINUTE_MS);
  if (used + effective <= minuteLimit) return 0;
  for (const entry of upstreamCallLedger) {
    if (entry.at <= now - MINUTE_MS) continue;
    used -= entry.weight;
    if (used + effective <= minuteLimit) return Math.max(1, entry.at + MINUTE_MS - now + 1);
  }
  return MINUTE_MS;
}

/**
 * Share of the per-minute budget background work may use, so interactive requests always find
 * headroom instead of waiting behind preloader traffic.
 */
export const BACKGROUND_MINUTE_BUDGET_SHARE = 0.7;

function minuteLimitFor(priority: WeatherFetchPriority): number {
  return priority === 'interactive'
    ? UPSTREAM_WEIGHTED_CALLS_PER_MINUTE
    : Math.max(1, Math.floor(UPSTREAM_WEIGHTED_CALLS_PER_MINUTE * BACKGROUND_MINUTE_BUDGET_SHARE));
}

/** Resolves the pump's current interruptible wait (a new request or a priority promotion). */
let wakeUpstreamPump: (() => void) | null = null;

function notifyUpstreamPump(): void {
  const wake = wakeUpstreamPump;
  wakeUpstreamPump = null;
  wake?.();
}

async function interruptibleSleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>(resolve => {
    wakeUpstreamPump = resolve;
    timer = setTimeout(resolve, ms);
  });
  if (timer !== undefined) clearTimeout(timer);
  wakeUpstreamPump = null;
}

let upstreamQueue: QueuedUpstreamRequest[] = [];
let upstreamPumpRunning = false;

/**
 * Queues an Open-Meteo request. One pump serves requests with 1 req/s spacing and shared 429
 * backoff; interactive requests always go before background ones (FIFO within each class).
 * A request answered with 429 goes back to the front of the queue and the next request is
 * picked by priority once the backoff window ends.
 */
function rateLimitedFetch(url: string, priority?: WeatherFetchPriority | WeatherPriorityRef): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    upstreamQueue.push({ url, priorityRef: toPriorityRef(priority), attempt: 0, resolve, reject });
    notifyUpstreamPump();
    void runUpstreamPump();
  });
}

/**
 * Picks the first request (interactive before background, FIFO within each class) whose weight
 * fits its minute budget now. Requests over the hour/day caps are rejected on the way. Returns
 * the shortest wait until something fits when nothing does.
 */
function takeNextUpstreamRequest(now: number): { next: QueuedUpstreamRequest; weight: number } | { waitMs: number } | null {
  const ordered = [
    ...upstreamQueue.filter(item => item.priorityRef.priority === 'interactive'),
    ...upstreamQueue.filter(item => item.priorityRef.priority !== 'interactive')
  ];
  if (ordered.length === 0) return null;
  let minWait = Number.POSITIVE_INFINITY;
  for (const item of ordered) {
    const weight = upstreamRequestWeight(item.url);
    let waitMs: number;
    try {
      waitMs = upstreamQuotaWaitMs(weight, now, minuteLimitFor(item.priorityRef.priority));
    } catch (error) {
      log('rateLimitedFetch:quota-exhausted', { url: item.url, weight, error: (error as Error).message });
      upstreamQueue.splice(upstreamQueue.indexOf(item), 1);
      item.reject(error);
      continue;
    }
    if (waitMs === 0) {
      upstreamQueue.splice(upstreamQueue.indexOf(item), 1);
      return { next: item, weight };
    }
    minWait = Math.min(minWait, waitMs);
  }
  return Number.isFinite(minWait) ? { waitMs: minWait } : null;
}

async function waitForUpstreamSlot(): Promise<void> {
  const now = Date.now();
  const waitForSpacing = Math.max(0, RATE_LIMIT_MS - (now - lastRequestTime));
  const waitForBackoff = Math.max(0, rateLimitBackoffUntil - now);
  await sleep(Math.max(waitForSpacing, waitForBackoff));
}

async function runUpstreamPump(): Promise<void> {
  if (upstreamPumpRunning) return;
  upstreamPumpRunning = true;
  const queueAtStart = upstreamQueue;
  try {
    for (;;) {
      if (upstreamQueue !== queueAtStart || upstreamQueue.length === 0) return;
      // Pick only after spacing/backoff so requests queued meanwhile compete by priority.
      await waitForUpstreamSlot();
      if (upstreamQueue !== queueAtStart) return; // reset by tests
      const picked = takeNextUpstreamRequest(Date.now());
      if (!picked) continue; // everything left was over the hour/day caps
      if ('waitMs' in picked) {
        // Wake early when a request arrives or is promoted: it may fit where the queued ones do not.
        log('rateLimitedFetch:minute-quota-wait', { waitMs: picked.waitMs });
        await interruptibleSleep(picked.waitMs);
        continue;
      }
      const { next, weight } = picked;
      upstreamCallLedger.push({ at: Date.now(), weight });
      try {
        const response = await performUpstreamAttempt(next.url, next.attempt);
        if (response === 'retry') {
          next.attempt++;
          upstreamQueue.unshift(next);
          continue;
        }
        next.resolve(response);
      } catch (error) {
        next.reject(error);
      }
    }
  } finally {
    if (upstreamQueue === queueAtStart) upstreamPumpRunning = false;
  }
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Fetches and buffers the whole response body under one timeout, so a peer that sends headers and
 * then stalls the body cannot pin the queue, single-flight entries or budgets beyond the timeout.
 */
async function fetchWithTimeout(url: string, onHeaders?: (response: Response) => void): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Open-Meteo request timed out after ${UPSTREAM_REQUEST_TIMEOUT_MS} ms`));
    }, UPSTREAM_REQUEST_TIMEOUT_MS);
  });
  timedOut.catch(() => {});
  try {
    const buffered = (async (): Promise<Response> => {
      const response = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: controller.signal });
      onHeaders?.(response);
      const body = NULL_BODY_STATUSES.has(response.status) ? null : await response.arrayBuffer();
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    })();
    buffered.catch(() => {});
    return await Promise.race([buffered, timedOut]);
  } catch (error) {
    if (controller.signal.aborted) {
      log('rateLimitedFetch:timeout', { url, timeoutMs: UPSTREAM_REQUEST_TIMEOUT_MS });
      throw new Error(`Open-Meteo request timed out after ${UPSTREAM_REQUEST_TIMEOUT_MS} ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** One upstream attempt; returns 'retry' after a 429 that still has retries left. */
async function performUpstreamAttempt(url: string, attempt: number): Promise<Response | 'retry'> {
  lastRequestTime = Date.now();
  log('HTTP GET', url);
  // Honour rate-limit headers as soon as they arrive, even if the body then times out.
  const response = await fetchWithTimeout(url, headersOnly => {
    const at = Date.now();
    const hint = getRateLimitHeaderDelayMs(headersOnly.headers, headersOnly.status, at);
    const waitMs = headersOnly.status === 429 ? Math.max(RATE_LIMIT_MS, hint?.waitMs ?? 0) : (hint?.waitMs ?? 0);
    if (waitMs > 0) rateLimitBackoffUntil = Math.max(rateLimitBackoffUntil, at + waitMs);
  });
  const responseTime = Date.now();
  const headerHint = getRateLimitHeaderDelayMs(response.headers, response.status, responseTime);

  if (response.status !== 429) {
    if (headerHint && headerHint.waitMs > 0) {
      rateLimitBackoffUntil = Math.max(rateLimitBackoffUntil, responseTime + headerHint.waitMs);
      log('rateLimitedFetch:header-backoff', {
        status: response.status,
        waitMs: headerHint.waitMs,
        source: headerHint.source
      });
    }
    return response;
  }

  const fallbackMs = calculateFallbackBackoffMs(attempt);
  const waitOn429Ms = Math.max(RATE_LIMIT_MS, headerHint?.waitMs ?? 0, fallbackMs);
  rateLimitBackoffUntil = Math.max(rateLimitBackoffUntil, responseTime + waitOn429Ms);
  log('rateLimitedFetch:429-backoff', {
    status: response.status,
    attempt: attempt + 1,
    maxAttempts: RATE_LIMIT_MAX_RETRIES + 1,
    waitMs: waitOn429Ms,
    source: headerHint?.source ?? 'fallback',
    retryAfter: response.headers.get('retry-after') ?? undefined,
    rateLimitReset: response.headers.get('ratelimit-reset') ?? response.headers.get('x-ratelimit-reset') ?? undefined
  });

  return attempt >= RATE_LIMIT_MAX_RETRIES ? response : 'retry';
}

type InFlightFetch = {
  promise: Promise<WeatherData[]>;
  /** True when the promise already includes historical-average fallbacks (full getWeatherForLocation work). */
  includesFallbacks: boolean;
  priorityRef: WeatherPriorityRef;
};

/**
 * An interactive caller joining background work promotes that work's queued upstream requests.
 * Batch entries never reject (failed points resolve empty); errors from full single-location
 * fetches propagate so joiners do not serve an empty result as success.
 */
function joinInFlight(entry: InFlightFetch, priority: WeatherFetchPriority): Promise<WeatherData[]> {
  if (priority === 'interactive' && entry.priorityRef.priority !== 'interactive') {
    entry.priorityRef.priority = 'interactive';
    notifyUpstreamPump();
  }
  return entry.includesFallbacks ? entry.promise : entry.promise.catch((): WeatherData[] => []);
}

/** Bounds how many failed batch entries a single-location caller re-joins before fetching itself. */
const MAX_SINGLEFLIGHT_REJOINS = 3;

/** Single-flight registry: cache key → in-flight upstream work, so identical concurrent misses share one fetch. */
const inFlightFetches = new Map<string, InFlightFetch>();

function trackInFlight(
  key: string,
  promise: Promise<WeatherData[]>,
  includesFallbacks: boolean,
  priorityRef: WeatherPriorityRef
): Promise<WeatherData[]> {
  const entry: InFlightFetch = { promise, includesFallbacks, priorityRef };
  inFlightFetches.set(key, entry);
  promise
    .finally(() => {
      if (inFlightFetches.get(key) === entry) inFlightFetches.delete(key);
    })
    .catch(() => {});
  return promise;
}

/**
 * Cold (uncached) batch points interactive requests may send upstream per rolling minute: two
 * 200-marker maps per minute fit inside the weighted per-minute budget with room for popups and
 * the preloader; excess cold points stay `pending` instead of queueing behind the quota.
 */
export const MAX_INTERACTIVE_COLD_BATCH_POINTS_PER_MINUTE = Math.max(1, Math.floor(UPSTREAM_WEIGHTED_CALLS_PER_MINUTE * 0.8));
let interactiveColdPointLedger: Array<{ at: number; points: number }> = [];

/** Milliseconds until the rolling cold-point budget has room for `points` (0 when it has now). */
function interactiveColdBudgetRetryMs(points: number, now: number): number {
  let budget = interactiveColdPointBudget(now);
  if (budget >= points) return 0;
  for (const entry of interactiveColdPointLedger) {
    budget += entry.points;
    if (budget >= points) return Math.max(0, entry.at + MINUTE_MS - now + 1);
  }
  return MINUTE_MS;
}

function interactiveColdPointBudget(now: number): number {
  interactiveColdPointLedger = interactiveColdPointLedger.filter(entry => entry.at > now - MINUTE_MS);
  const used = interactiveColdPointLedger.reduce((sum, entry) => sum + entry.points, 0);
  return Math.max(0, MAX_INTERACTIVE_COLD_BATCH_POINTS_PER_MINUTE - used);
}

function resetRateLimitStateForTests(): void {
  interactiveColdPointLedger = [];
  upstreamCallLedger = [];
  lastRequestTime = 0;
  rateLimitBackoffUntil = 0;
  upstreamQueue = [];
  upstreamPumpRunning = false;
  notifyUpstreamPump();
  inFlightFetches.clear();
}

async function readCache(key: string, options?: { includeExpired?: boolean }): Promise<CacheEntry | null> {
  try {
    await ensureDir();
    const file = path.join(DATA_DIR, `${key}.json`);
    const raw = await fs.readFile(file, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<CacheEntry> & { summary: WeatherSummary };
    if (!parsed.summary) return null;
    // Filter out expired per-day entries
    const today = new Date();
    const filtered = parsed.summary.dailyWeather.filter(d => {
      if (!d.expiresAt || options?.includeExpired) return true;
      const exp = parseISO(d.expiresAt);
      return isValid(exp) && isAfter(exp, today);
    });
    const summary = normalizeCachedWeatherSummary({ ...parsed.summary, dailyWeather: filtered });
    const fetchedAt = typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : LEGACY_FETCHED_AT;
    const entry: CacheEntry = {
      key: parsed.key || key,
      summary,
      fetchedAt,
      sources: computeSources(summary.dailyWeather)
    };
    return entry;
  } catch {
    return null;
  }
}

async function writeCache(key: string, summary: WeatherSummary): Promise<void> {
  await ensureDir();
  const file = path.join(DATA_DIR, `${key}.json`);
  const entry: CacheEntry = {
    key,
    summary,
    fetchedAt: new Date().toISOString(),
    sources: computeSources(summary.dailyWeather)
  };
  await fs.writeFile(file, JSON.stringify(entry, null, 2), 'utf-8');
}

function summarize(daily: WeatherData[]): WeatherSummary['summary'] {
  const temps = daily.map(d => d.temperature.average).filter((v): v is number => v != null);
  const precs = daily.map(d => d.precipitation.total).filter((v): v is number => v != null);
  const avg = temps.length ? Number((temps.reduce((a, b) => a + b, 0) / temps.length).toFixed(1)) : null;
  const total = precs.length ? Number(precs.reduce((a, b) => a + b, 0).toFixed(1)) : null;
  // Predominant icon by code frequency
  const codeCount = new Map<number, number>();
  daily.forEach(d => {
    if (d.conditions.code != null) codeCount.set(d.conditions.code, (codeCount.get(d.conditions.code) || 0) + 1);
  });
  let predominant = 'Mixed';
  if (codeCount.size > 0) {
    const best = Array.from(codeCount.entries()).sort((a, b) => b[1] - a[1])[0][0];
    predominant = openMeteoIconAndDesc(best).description;
  }
  return { averageTemp: avg, totalPrecipitation: total, predominantCondition: predominant };
}

function computeSources(daily: WeatherData[]): CacheSources {
  const result: CacheSources = {
    hasHistoricalAverage: false,
    hasForecast: false,
    hasRecorded: false
  };
  daily.forEach(d => {
    if (d.dataSource === 'historical-average') {
      result.hasHistoricalAverage = true;
    }
    if (d.isForecast || (d.dataSource === 'open-meteo' && !d.isHistorical)) {
      result.hasForecast = true;
    }
    if (d.isHistorical && d.dataSource === 'open-meteo') {
      result.hasRecorded = true;
    }
  });
  return result;
}

function isKnownWeatherDataSource(value: unknown): value is WeatherData['dataSource'] {
  return value === 'open-meteo' || value === 'cache' || value === 'historical-average';
}

function normalizeCachedWeatherSummary(summary: WeatherSummary, today: Date = new Date()): WeatherSummary {
  const todayISO = toISODate(today);
  const hasExplicitSourceMetadata = summary.dailyWeather.some(day => {
    const rawDay = day as Partial<WeatherData>;
    return (
      isKnownWeatherDataSource(rawDay.dataSource) ||
      typeof rawDay.isForecast === 'boolean' ||
      typeof rawDay.isHistorical === 'boolean'
    );
  });
  const legacyAllFuture = !hasExplicitSourceMetadata && summary.dailyWeather.every(day => day.date > todayISO);

  return {
    ...summary,
    dailyWeather: summary.dailyWeather.map(day => {
      const rawDay = day as Partial<WeatherData>;
      const dataSource = isKnownWeatherDataSource(rawDay.dataSource)
        ? rawDay.dataSource
        : legacyAllFuture
          ? 'historical-average'
          : 'open-meteo';
      const isHistorical = typeof rawDay.isHistorical === 'boolean'
        ? rawDay.isHistorical
        : dataSource === 'historical-average' || day.date <= todayISO;
      const isForecast = typeof rawDay.isForecast === 'boolean'
        ? rawDay.isForecast
        : dataSource === 'open-meteo' && !isHistorical;

      return {
        ...day,
        dataSource,
        isHistorical,
        isForecast,
      };
    }),
  };
}

function enumerateDateStrings(startISO: string, endISO: string): string[] {
  const start = parseISO(startISO);
  const end = parseISO(endISO);
  if (!isValid(start) || !isValid(end) || isAfter(start, end)) return [];
  validateDateRange(start, end);
  const dates: string[] = [];
  let cursor = start;
  while (!isAfter(cursor, end)) {
    if (dates.length >= MAX_LOCATION_WEATHER_SPAN_DAYS) {
      throw new Error(`Weather date range cannot exceed ${MAX_LOCATION_WEATHER_SPAN_DAYS} days`);
    }
    dates.push(toISODate(cursor));
    cursor = addDays(cursor, 1);
  }
  return dates;
}

function findMissingDates(summary: WeatherSummary): string[] {
  return findMissingDatesForRange(summary.dailyWeather, summary.startDate, summary.endDate);
}

function findMissingDatesForRange(daily: WeatherData[], startISO: string, endISO: string): string[] {
  const want = enumerateDateStrings(startISO, endISO);
  if (want.length === 0) return [];
  const set = new Set(daily.map(d => d.date));
  return want.filter(date => !set.has(date));
}

function needsForecastRefresh(summary: WeatherSummary): boolean {
  const today = new Date();
  const todayISO = toISODate(today);
  const horizonISO = toISODate(addDays(new Date(today.getFullYear(), today.getMonth(), today.getDate()), OPEN_METEO_FORECAST_LAST_DAY_OFFSET));
  return summary.dailyWeather.some(d => {
    if (d.dataSource !== 'historical-average') return false;
    if (d.date < todayISO || d.date > horizonISO) return false;

    if (d.expiresAt) {
      const expires = parseISO(d.expiresAt);
      if (isValid(expires) && !isAfter(expires, today)) return true;
    }

    if (!d.fetchedAt) return true;
    const fetchedAt = parseISO(d.fetchedAt);
    if (!isValid(fetchedAt)) return true;
    return today.getTime() - fetchedAt.getTime() >= HISTORICAL_AVERAGE_FORECAST_REFRESH_MS;
  });
}

function getCacheSkipReasons(cached: CacheEntry, now: Date): string[] {
  const todayISO = toISODate(now);
  const reasons: string[] = [];
  if (cached.fetchedAt === LEGACY_FETCHED_AT) reasons.push('legacy-entry');
  if (cached.summary.dailyWeather.length === 0) reasons.push('empty');
  const todayEntry = cached.summary.dailyWeather.find(d => d.date === todayISO);
  const isTodayValid = todayEntry ? (!todayEntry.expiresAt || isAfter(parseISO(todayEntry.expiresAt), now)) : true;
  if (!isTodayValid) reasons.push('expired-today');
  if (findMissingDates(cached.summary).length > 0) reasons.push('missing-dates');
  if (needsForecastRefresh(cached.summary)) reasons.push('needs-forecast');
  return reasons;
}

function isFreshEmptyCacheEntry(_cached: CacheEntry, _now: Date): boolean {
  // Negative caching for empty weather lookups is disabled.
  void _cached;
  void _now;
  return false;
}

const OPEN_METEO_DAILY_FIELDS = [
  'temperature_2m_max',
  'temperature_2m_min',
  'precipitation_sum',
  'precipitation_probability_mean',
  'windspeed_10m_max',
  'winddirection_10m_dominant',
  'weathercode',
  'cloudcover_mean'
] as const;

export const OPEN_METEO_MAX_LOCATIONS_PER_REQUEST = 50;

function buildOpenMeteoDailyUrl(
  latitudes: number[],
  longitudes: number[],
  startISO: string,
  endISO: string,
  endpoint: 'forecast' | 'archive'
): string {
  const params = new URLSearchParams({
    latitude: latitudes.map(n => n.toString()).join(','),
    longitude: longitudes.map(n => n.toString()).join(','),
    daily: OPEN_METEO_DAILY_FIELDS.join(','),
    timezone: 'UTC',
    start_date: startISO,
    end_date: endISO
  });
  const base = endpoint === 'archive'
    ? 'https://historical-forecast-api.open-meteo.com/v1/forecast'
    : 'https://api.open-meteo.com/v1/forecast';
  return `${base}?${params.toString()}`;
}

function readNullableNumberArray(daily: Record<string, unknown>, field: string): Array<number | null> {
  const value = daily[field];
  if (!Array.isArray(value)) return [];
  return value.map(item => (typeof item === 'number' && Number.isFinite(item) ? item : null));
}

/**
 * Maps one Open-Meteo location payload (`{ daily: { time: [...], ... } }`) to WeatherData rows.
 * Shared by the single-location and multi-location request paths so they cannot drift.
 */
function mapOpenMeteoDailyRows(
  payload: unknown,
  coords: [number, number],
  endpoint: 'forecast' | 'archive',
  now: Date = new Date()
): WeatherData[] {
  const [lat, lon] = coords;
  const dailyRaw = payload && typeof payload === 'object' ? (payload as { daily?: unknown }).daily : undefined;
  if (!dailyRaw || typeof dailyRaw !== 'object') return [];
  const daily = dailyRaw as Record<string, unknown>;
  const dates: string[] = Array.isArray(daily.time)
    ? daily.time.filter((d): d is string => typeof d === 'string')
    : [];
  const tmax = readNullableNumberArray(daily, 'temperature_2m_max');
  const tmin = readNullableNumberArray(daily, 'temperature_2m_min');
  const prec = readNullableNumberArray(daily, 'precipitation_sum');
  const precProb = readNullableNumberArray(daily, 'precipitation_probability_mean');
  const wind = readNullableNumberArray(daily, 'windspeed_10m_max');
  const windDir = readNullableNumberArray(daily, 'winddirection_10m_dominant');
  const weatherCode = readNullableNumberArray(daily, 'weathercode');
  const cloud = readNullableNumberArray(daily, 'cloudcover_mean');

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const nowMs = now.getTime();
  const fetchedAt = now.toISOString();
  return dates.map((d, idx) => {
    const code = weatherCode[idx] ?? null;
    const { icon, description } = openMeteoIconAndDesc(code);
    const dateObj = parseISO(d);
    const expSecs = expirationForDate(dateObj, now);
    const max = tmax[idx] ?? null;
    const min = tmin[idx] ?? null;
    const w: WeatherData = {
      id: `${lat.toFixed(4)}_${lon.toFixed(4)}_${d}`,
      date: d,
      coordinates: [lat, lon],
      temperature: {
        min,
        max,
        average: max != null && min != null ? Number(((max + min) / 2).toFixed(1)) : (max ?? min ?? null)
      },
      precipitation: {
        total: prec[idx] ?? null,
        probability: precProb[idx] ?? null
      },
      wind: {
        speed: wind[idx] ?? null,
        direction: windDir[idx] ?? null
      },
      conditions: {
        description,
        icon,
        code,
        cloudCover: cloud[idx] ?? null,
        humidity: null
      },
      isHistorical: endpoint === 'archive' || isBefore(dateObj, todayStart),
      isForecast: endpoint === 'forecast' && !isBefore(dateObj, todayStart),
      dataSource: 'open-meteo',
      fetchedAt,
      expiresAt: expSecs === Infinity ? undefined : new Date(nowMs + expSecs * 1000).toISOString()
    };
    return w;
  });
}

/**
 * Splits an Open-Meteo multi-location response into per-location payloads.
 * Open-Meteo returns a JSON array for several locations and a single object for one.
 * Returns null when the shape does not match the requested location count.
 */
function splitOpenMeteoLocationPayloads(payload: unknown, expectedCount: number): unknown[] | null {
  const list = Array.isArray(payload) ? payload : [payload];
  if (list.length !== expectedCount) return null;
  return list;
}

/**
 * Fetches daily weather data from Open-Meteo for the given coordinates and ISO date range.
 *
 * Queries either the Open-Meteo forecast or historical archive endpoint and returns an array of daily WeatherData entries covering the requested inclusive date range. When using the archive endpoint, the requested range is validated and clamped to the supported archive window; invalid or out-of-bounds archive ranges result in an empty array.
 *
 * @param coords - Tuple of `[latitude, longitude]` in decimal degrees
 * @param startISO - Start date in `YYYY-MM-DD` ISO format (inclusive)
 * @param endISO - End date in `YYYY-MM-DD` ISO format (inclusive)
 * @param endpoint - Selects the source: `'forecast'` for the live forecast endpoint or `'archive'` for the historical archive endpoint (archive queries are validated and may be clamped to the service's minimum archive date)
 * @returns An array of `WeatherData` objects for each date in the effective range; returns an empty array on invalid input, out-of-bounds archive ranges, or on fetch/parsing failure.
 */
async function fetchOpenMeteoDaily(
  coords: [number, number],
  startISO: string,
  endISO: string,
  endpoint: 'forecast' | 'archive',
  priority?: WeatherPriorityRef
): Promise<WeatherData[]> {
  const [lat, lon] = coords;
  let effectiveStartISO = startISO;
  let effectiveEndISO = endISO;
  if (endpoint === 'archive') {
    const startDate = parseISO(startISO);
    const endDate = parseISO(endISO);
    if (!isValid(startDate) || !isValid(endDate)) return [];
    if (isBefore(endDate, OPEN_METEO_ARCHIVE_MIN_DATE)) {
      log('fetchOpenMeteoDaily:archive-range-out-of-bounds', { lat, lon, startISO, endISO });
      return [];
    }
    effectiveStartISO = toISODate(isBefore(startDate, OPEN_METEO_ARCHIVE_MIN_DATE) ? OPEN_METEO_ARCHIVE_MIN_DATE : startDate);
    effectiveEndISO = toISODate(endDate);
  }
  log('fetchOpenMeteoDaily:start', { endpoint, lat, lon, startISO: effectiveStartISO, endISO: effectiveEndISO });
  const url = buildOpenMeteoDailyUrl([lat], [lon], effectiveStartISO, effectiveEndISO, endpoint);
  try {
    const res = await rateLimitedFetch(url, priority);
    if (!res.ok) {
      log('fetchOpenMeteoDaily:non-ok', { status: res.status, statusText: res.statusText, endpoint, lat, lon, startISO, endISO });
      return [];
    }
    const json: unknown = await res.json();
    const result = mapOpenMeteoDailyRows(json, coords, endpoint);
    log('fetchOpenMeteoDaily:success', { endpoint, count: result.length, lat, lon, startISO, endISO });
    return result;
  } catch (error) {
    // Quota exhaustion is not "no data": callers must not cache or serve an empty result for it.
    if (error instanceof UpstreamQuotaExhaustedError) throw error;
    log('fetchOpenMeteoDaily:error', { endpoint, lat, lon, startISO, endISO });
    return [];
  }
}

async function fetchOpenMeteoRangeSmart(
  coords: [number, number],
  startISO: string,
  endISO: string,
  priority?: WeatherPriorityRef
): Promise<WeatherData[]> {
  log('rangeSmart:start', { coords, startISO, endISO });
  const start = parseISO(startISO);
  const end = parseISO(endISO);
  if (!isValid(start) || !isValid(end) || isAfter(start, end)) return [];

  const today = new Date();
  const archiveEnd = addDays(new Date(today.getFullYear(), today.getMonth(), today.getDate()), -5);
  const forecastStart = addDays(archiveEnd, 1);
  const forecastMaxEnd = addDays(new Date(today.getFullYear(), today.getMonth(), today.getDate()), OPEN_METEO_FORECAST_LAST_DAY_OFFSET);

  const parts: WeatherData[] = [];

  // Archive segment
  if (!isAfter(start, archiveEnd)) {
    const aStart = start;
    const aEnd = isAfter(end, archiveEnd) ? archiveEnd : end;
    log('rangeSmart:archive-segment', { start: toISODate(aStart), end: toISODate(aEnd) });
    const list = await fetchOpenMeteoDaily(coords, toISODate(aStart), toISODate(aEnd), 'archive', priority);
    parts.push(...list);
  }

  // Forecast segment
  const fStartCandidate = isAfter(start, forecastStart) ? start : forecastStart;
  if (!isAfter(fStartCandidate, end)) {
    const fStart = fStartCandidate;
    const fEnd = isAfter(end, forecastMaxEnd) ? forecastMaxEnd : end;
    if (!isAfter(fStart, fEnd)) {
      log('rangeSmart:forecast-segment', { start: toISODate(fStart), end: toISODate(fEnd) });
      const list = await fetchOpenMeteoDaily(coords, toISODate(fStart), toISODate(fEnd), 'forecast', priority);
      parts.push(...list);
    }
  }

  const seen = new Set<string>();
  const sorted = parts
    .sort((a, b) => a.date.localeCompare(b.date))
    .filter(d => (seen.has(d.date) ? false : (seen.add(d.date), true)));
  log('rangeSmart:done', { total: sorted.length });
  return sorted;
}

function safeDate(year: number, month: number, day: number): Date {
  // month is 0-based
  const d = new Date(Date.UTC(year, month, day));
  // If invalid (e.g., Feb 29 non-leap), fallback to Feb 28
  if (isNaN(d.getTime())) {
    return new Date(Date.UTC(year, month, Math.max(1, day - 1)));
  }
  return d;
}

export function daysBetweenInclusive(start: Date, end: Date): number {
  // Set all calendar fields together so year-zero leap days never normalize through 1900.
  const startDay = new Date(0);
  startDay.setUTCFullYear(start.getFullYear(), start.getMonth(), start.getDate());
  const endDay = new Date(0);
  endDay.setUTCFullYear(end.getFullYear(), end.getMonth(), end.getDate());
  return (endDay.getTime() - startDay.getTime()) / (24 * 60 * 60 * 1000) + 1;
}

/**
 * Builds a historical-average daily weather series for the given date range by aggregating archive data from past years.
 *
 * Aggregates matching calendar dates from up to `yearsBack` previous years and produces one WeatherData entry per day in the range.
 * Each result is marked as historical, uses `dataSource: 'historical-average'`, includes a `fetchedAt` timestamp, and may include an `expiresAt` for future dates.
 *
 * @param coords - Tuple [latitude, longitude] used to fetch archive data
 * @param startISO - Inclusive start date in `YYYY-MM-DD` format
 * @param endISO - Inclusive end date in `YYYY-MM-DD` format
 * @param yearsBack - Number of past years to include when computing the average (defaults to 10)
 * @returns An array of averaged `WeatherData` entries for each date in the range, or an empty array if no historical data could be used
 */
async function computeHistoricalAverage(
  coords: [number, number],
  startISO: string,
  endISO: string,
  yearsBack = 10,
  priority?: WeatherPriorityRef
): Promise<WeatherData[]> {
  log('histAvg:start', { coords, startISO, endISO, yearsBack });
  const start = parseISO(startISO);
  const end = parseISO(endISO);
  if (!isValid(start) || !isValid(end) || isAfter(start, end)) return [];

  validateDateRange(start, end);
  const numDays = daysBetweenInclusive(start, end);
  const accum: Array<{
    temps: number[];
    tmax: number[];
    tmin: number[];
    prec: number[];
    precProb: number[];
    wind: number[];
    windDir: number[];
    codes: number[];
    cloud: number[];
  }> = Array.from({ length: numDays }, () => ({
    temps: [], tmax: [], tmin: [], prec: [], precProb: [], wind: [], windDir: [], codes: [], cloud: []
  }));

  const targetDates: Date[] = Array.from({ length: numDays }, (_, i) => addDays(start, i));

  const today = new Date();
  const baseYear = today.getUTCFullYear();
  let usedYears = 0;

  for (let y = 1; y <= yearsBack; y++) {
    const year = baseYear - y;
    // Map range to this year, handling year-crossing by reconstructing dates per offset
    const yStart = safeDate(year, start.getUTCMonth(), start.getUTCDate());
    const yEnd = safeDate(year, end.getUTCMonth(), end.getUTCDate());
    if (isBefore(yEnd, OPEN_METEO_ARCHIVE_MIN_DATE)) {
      log('histAvg:skip-year-before-archive-range', { year, start: toISODate(yStart), end: toISODate(yEnd) });
      continue;
    }
    const list = await fetchOpenMeteoDaily(coords, toISODate(yStart), toISODate(yEnd), 'archive', priority);
    if (list.length === 0) continue;
    usedYears++;
    log('histAvg:year-usable', { year, count: list.length });
    // Align by offset from start
    const mapByDate = new Map<string, WeatherData>();
    list.forEach(d => mapByDate.set(d.date, d));
    targetDates.forEach((td, idx) => {
      const d = safeDate(year, td.getUTCMonth(), td.getUTCDate());
      const key = toISODate(d);
      const w = mapByDate.get(key);
      if (!w) return;
      if (w.temperature.average != null) accum[idx].temps.push(w.temperature.average);
      if (w.temperature.max != null) accum[idx].tmax.push(w.temperature.max);
      if (w.temperature.min != null) accum[idx].tmin.push(w.temperature.min);
      if (w.precipitation.total != null) accum[idx].prec.push(w.precipitation.total);
      if (w.precipitation.probability != null) accum[idx].precProb.push(w.precipitation.probability);
      if (w.wind.speed != null) accum[idx].wind.push(w.wind.speed);
      if (w.wind.direction != null) accum[idx].windDir.push(w.wind.direction);
      if (w.conditions.code != null) accum[idx].codes.push(w.conditions.code);
      if (w.conditions.cloudCover != null) accum[idx].cloud.push(w.conditions.cloudCover);
    });
  }

  if (usedYears === 0) return [];

  const [lat, lon] = coords;
  const result = targetDates.map((td, idx) => {
    const bucket = accum[idx];
    const avg = (arr: number[]) => arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1)) : null;
    // predominant weather code
    let code: number | null = null;
    if (bucket.codes.length) {
      const m = new Map<number, number>();
      bucket.codes.forEach(c => m.set(c, (m.get(c) || 0) + 1));
      code = Array.from(m.entries()).sort((a, b) => b[1] - a[1])[0][0];
    }
    const { icon, description } = openMeteoIconAndDesc(code);
    const dateStr = toISODate(td);
    const isFuture = isAfter(td, today);
    let expiresAt: string | undefined;
    if (isFuture) {
      const expSecs = expirationForDate(td, today);
      if (expSecs !== Infinity) {
        expiresAt = new Date(Date.now() + expSecs * 1000).toISOString();
      }
    }
    const w: WeatherData = {
      id: `${lat.toFixed(4)}_${lon.toFixed(4)}_${dateStr}`,
      date: dateStr,
      coordinates: [lat, lon],
      temperature: {
        min: avg(bucket.tmin),
        max: avg(bucket.tmax),
        average: avg(bucket.temps) ?? avg(bucket.tmax.length && bucket.tmin.length ? [avg(bucket.tmax)!, avg(bucket.tmin)!] : [])
      },
      precipitation: {
        total: avg(bucket.prec),
        probability: avg(bucket.precProb)
      },
      wind: { speed: avg(bucket.wind), direction: avg(bucket.windDir) },
      conditions: { description, icon, code, cloudCover: avg(bucket.cloud), humidity: null },
      isHistorical: true,
      isForecast: false,
      dataSource: 'historical-average',
      fetchedAt: new Date().toISOString(),
      expiresAt
    };
    return w;
  });
  log('histAvg:done', { usedYears, produced: result.length });
  return result;
}

export type WeatherBatchResult = {
  date: string;
  /** Weather keyed by `toWeatherPointKey` ("lat,lon" at 4 dp). */
  results: Record<string, WeatherData>;
  /** Points still being fetched when the response was produced; retry later. */
  pending: string[];
  /** Points for which no weather could be obtained. */
  unavailable: string[];
  /**
   * Points whose result is an expired cached row, served because a fresh fetch failed (for example
   * the upstream allowance is spent). Present only when non-empty; such responses are not public-cached.
   */
  stale?: string[];
  /** Present when `pending` is non-empty: when asking again is likely to make progress. */
  retryAfterMs?: number;
};

/** Default retry hint for points still pending because the response deadline passed. */
export const BATCH_PENDING_RETRY_AFTER_MS = 5_000;

export type WeatherBatchOptions = {
  date?: Date;
  /** Upstream queue class; defaults to interactive. The startup preloader uses background. */
  priority?: WeatherFetchPriority;
  /**
   * Answer after this many milliseconds with whatever is ready; unfinished points are reported as
   * `pending` while their upstream work continues in the background and fills the cache.
   */
  deadlineMs?: number;
};

type BatchPoint = { key: string; coords: [number, number] };

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function isWithinForecastWindow(dayISO: string, now: Date): boolean {
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const firstISO = toISODate(addDays(todayStart, -4));
  const lastISO = toISODate(addDays(todayStart, OPEN_METEO_FORECAST_LAST_DAY_OFFSET));
  return dayISO >= firstISO && dayISO <= lastISO;
}

/**
 * Historical averages for days past the forecast window are climatology: they do not get better
 * by refetching, so warm-up callers may keep using them after their expiry. Returns the cached
 * summary only when every row is such a row.
 */
async function readExpiredFarFutureClimatology(key: string, now: Date): Promise<WeatherSummary | null> {
  const stale = await readCache(key, { includeExpired: true });
  if (!stale || stale.summary.dailyWeather.length === 0) return null;
  const todayISO = toISODate(now);
  const allClimatology = stale.summary.dailyWeather.every(d =>
    d.dataSource === 'historical-average' && d.date > todayISO && !isWithinForecastWindow(d.date, now)
  );
  return allClimatology ? stale.summary : null;
}

function buildSingleDaySummary(key: string, dayISO: string, row: WeatherData): WeatherSummary {
  return {
    locationId: key,
    startDate: dayISO,
    endDate: dayISO,
    dailyWeather: [row],
    summary: summarize([row])
  };
}

async function readFreshSingleDay(coords: [number, number], dayISO: string, now: Date): Promise<WeatherData | null> {
  const cached = await readCache(buildCacheKey(coords, dayISO, dayISO));
  if (!cached || getCacheSkipReasons(cached, now).length > 0) return null;
  return cached.summary.dailyWeather.find(d => d.date === dayISO) ?? null;
}

async function readExpiredSingleDay(coords: [number, number], dayISO: string): Promise<WeatherData | null> {
  const cached = await readCache(buildCacheKey(coords, dayISO, dayISO), { includeExpired: true });
  return cached?.summary.dailyWeather.find(d => d.date === dayISO) ?? null;
}

/**
 * Locations per multi-location forecast request: at most OPEN_METEO_MAX_LOCATIONS_PER_REQUEST, and
 * small enough that one request fits the priority's per-minute budget, so a low configured limit
 * splits batches instead of letting one request exceed it.
 */
function forecastChunkSize(dayISO: string, priority: WeatherFetchPriority): number {
  const perLocationWeight = upstreamRequestWeight(buildOpenMeteoDailyUrl([0], [0], dayISO, dayISO, 'forecast'));
  const fitting = Math.floor(minuteLimitFor(priority) / perLocationWeight);
  return Math.max(1, Math.min(OPEN_METEO_MAX_LOCATIONS_PER_REQUEST, fitting));
}

type ForecastChunkAttempt = { found: Map<string, WeatherData>; retryable: boolean };

async function attemptForecastDayChunk(
  points: BatchPoint[],
  dayISO: string,
  priority: WeatherPriorityRef
): Promise<ForecastChunkAttempt> {
  const found = new Map<string, WeatherData>();
  const url = buildOpenMeteoDailyUrl(
    points.map(p => p.coords[0]),
    points.map(p => p.coords[1]),
    dayISO,
    dayISO,
    'forecast'
  );
  try {
    const res = await rateLimitedFetch(url, priority);
    if (!res.ok) {
      log('batch:non-ok', { status: res.status, count: points.length, dayISO });
      // 4xx other than 429 is deterministic (bad request); retrying cannot help.
      return { found, retryable: res.status === 429 || res.status >= 500 };
    }
    const payloads = splitOpenMeteoLocationPayloads(await res.json(), points.length);
    if (!payloads) {
      log('batch:shape-mismatch', { count: points.length, dayISO });
      return { found, retryable: true };
    }
    const now = new Date();
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      const row = mapOpenMeteoDailyRows(payloads[i], point.coords, 'forecast', now).find(d => d.date === dayISO);
      if (!row) continue;
      found.set(point.key, row);
      try {
        await writeCache(buildCacheKey(point.coords, dayISO, dayISO), buildSingleDaySummary(point.key, dayISO, row));
      } catch (error) {
        log('batch:cache-write-failed', { key: point.key, error: error instanceof Error ? error.message : String(error) });
      }
    }
    log('batch:success', { requested: points.length, found: found.size, dayISO });
    return { found, retryable: false };
  } catch (error) {
    log('batch:error', { count: points.length, dayISO, error: error instanceof Error ? error.message : String(error) });
    return { found, retryable: !(error instanceof UpstreamQuotaExhaustedError) };
  }
}

/** Transient chunk failures (network, timeout, 5xx, exhausted 429, malformed body) get one more attempt. */
const FORECAST_CHUNK_MAX_ATTEMPTS = 2;

/**
 * Fetches one day of forecast weather for up to OPEN_METEO_MAX_LOCATIONS_PER_REQUEST points in a
 * single upstream request and writes each location's single-day cache entry. A transient failure
 * is retried once with the same single request (never the per-point historical average).
 */
async function fetchForecastDayChunk(
  points: BatchPoint[],
  dayISO: string,
  priority: WeatherPriorityRef
): Promise<Map<string, WeatherData>> {
  if (points.length === 0) return new Map();
  let outcome = await attemptForecastDayChunk(points, dayISO, priority);
  for (let attempt = 1; attempt < FORECAST_CHUNK_MAX_ATTEMPTS && outcome.retryable; attempt++) {
    log('batch:retry', { count: points.length, dayISO, attempt: attempt + 1 });
    outcome = await attemptForecastDayChunk(points, dayISO, priority);
  }
  return outcome.found;
}

/**
 * Stale rows beat no rows: a point whose fresh fetch failed (spent allowance, upstream error) gets
 * its expired single-day row when one exists, as `getWeatherForLocation` does for ranges.
 */
async function fillUnavailableFromStaleRows(
  points: BatchPoint[],
  dayISO: string,
  results: Record<string, WeatherData>,
  unavailable: Set<string>,
  staleKeys: Set<string>
): Promise<void> {
  const candidates = points.filter(point => unavailable.has(point.key) && !results[point.key]);
  if (candidates.length === 0) return;
  const rows = await Promise.all(candidates.map(point => readExpiredSingleDay(point.coords, dayISO)));
  candidates.forEach((point, idx) => {
    const row = rows[idx];
    if (!row) return;
    results[point.key] = row;
    staleKeys.add(point.key);
    unavailable.delete(point.key);
  });
  if (staleKeys.size > 0) log('batch:stale-fallback', { dayISO, stale: staleKeys.size });
}

class WeatherService {
  async getWeatherForLocation(
    location: Location,
    options?: { preferCache?: boolean; priority?: WeatherFetchPriority }
  ): Promise<WeatherSummary> {
    validateCoordinates(location.coordinates);
    const start = location.date ? new Date(location.date) : new Date();
    const end = location.endDate ? new Date(location.endDate) : start;
    const { startISO, endISO } = validateDateRange(start, end);
    const key = buildCacheKey(location.coordinates, startISO, endISO);
    const preferCache = options?.preferCache === true;
    const priority: WeatherFetchPriority = options?.priority ?? 'interactive';

    const cached = await readCache(key);
    const now = new Date();
    if (cached) {
      const reasons = getCacheSkipReasons(cached, now);
      const hasData = cached.summary.dailyWeather.length > 0;

      if (preferCache && hasData) {
        log('cache:prefer-hit', { key, count: cached.summary.dailyWeather.length });
        return {
          ...cached.summary,
          summary: summarize(cached.summary.dailyWeather)
        };
      }

      if (reasons.length === 0) {
        log('cache:hit', { key, count: cached.summary.dailyWeather.length });
        return {
          ...cached.summary,
          summary: summarize(cached.summary.dailyWeather)
        };
      }
      log('cache:skip', { key, reasons });
    }

    if (preferCache) {
      const climatology = await readExpiredFarFutureClimatology(key, now);
      if (climatology) {
        log('cache:prefer-climatology', { key, count: climatology.dailyWeather.length });
        return { ...climatology, summary: summarize(climatology.dailyWeather) };
      }
    }

    let fetched: WeatherData[];
    try {
      fetched = await this.fetchOrJoin(location, startISO, endISO, key, priority);
    } catch (error) {
      if (!(error instanceof UpstreamQuotaExhaustedError)) throw error;
      // Out of upstream budget: stale rows beat no rows; otherwise let the route answer 503.
      const stale = await readCache(key, { includeExpired: true });
      if (stale && stale.summary.dailyWeather.length > 0) {
        log('cache:stale-on-quota', { key, count: stale.summary.dailyWeather.length });
        return { ...stale.summary, summary: summarize(stale.summary.dailyWeather), servedStale: true };
      }
      throw error;
    }

    return {
      locationId: location.id,
      startDate: startISO,
      endDate: endISO,
      dailyWeather: fetched,
      summary: summarize(fetched)
    };
  }

  private async fetchOrJoin(
    location: Location,
    startISO: string,
    endISO: string,
    key: string,
    priority: WeatherFetchPriority
  ): Promise<WeatherData[]> {
    let fetched: WeatherData[] | null = null;
    for (let joins = 0; fetched === null && joins <= MAX_SINGLEFLIGHT_REJOINS; joins++) {
      const existing = inFlightFetches.get(key);
      if (!existing) break;
      log('singleflight:join', { key, attempt: joins + 1 });
      const joined = await joinInFlight(existing, priority);
      // A failed batch fetch did not try historical averages. Re-check the registry: another
      // joiner of the same failed entry may already have started the full fetch we can share.
      if (joined.length > 0 || existing.includesFallbacks) {
        fetched = joined;
      }
    }
    if (fetched === null) {
      const priorityRef: WeatherPriorityRef = { priority };
      fetched = await trackInFlight(
        key,
        this.fetchRangeWithFallbacks(location, startISO, endISO, key, priorityRef),
        true,
        priorityRef
      );
    }
    return fetched;
  }

  private async fetchRangeWithFallbacks(
    location: Location,
    startISO: string,
    endISO: string,
    key: string,
    priority: WeatherPriorityRef
  ): Promise<WeatherData[]> {
    let fetched = await fetchOpenMeteoRangeSmart(location.coordinates, startISO, endISO, priority);
    if (fetched.length === 0) {
      // fallback to historical averages for far-future planning
      log('fallback:histAvg', { locationId: location.id, startISO, endISO });
      fetched = await computeHistoricalAverage(location.coordinates, startISO, endISO, 10, priority);
    }

    if (fetched.length > 0) {
      const missingDates = findMissingDatesForRange(fetched, startISO, endISO);
      if (missingDates.length > 0) {
        log('fill:histAvg-missing', { key, count: missingDates.length });
        const hist = await computeHistoricalAverage(location.coordinates, startISO, endISO, 10, priority);
        if (hist.length > 0) {
          const missingSet = new Set(missingDates);
          const map = new Map(fetched.map(d => [d.date, d] as const));
          hist.forEach(item => {
            if (missingSet.has(item.date) && !map.has(item.date)) {
              map.set(item.date, item);
            }
          });
          fetched = Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
        } else {
          log('fill:histAvg-missing-failed', { key, count: missingDates.length });
        }
      }
    }

    if (fetched.length > 0) {
      const summary: WeatherSummary = {
        locationId: location.id,
        startDate: startISO,
        endDate: endISO,
        dailyWeather: fetched,
        summary: summarize(fetched)
      };
      await writeCache(key, summary);
      log('cache:write', { key, count: fetched.length });
    } else {
      log('fetch:failed-no-data', { key });
    }
    return fetched;
  }

  async getWeatherForDate(
    coords: [number, number],
    date: Date,
    options?: { priority?: WeatherFetchPriority }
  ): Promise<WeatherData> {
    return (await this.getWeatherForDateWithFreshness(coords, date, options)).weather;
  }

  /** Like getWeatherForDate, also telling whether the row is an expired one served on a refused fetch. */
  async getWeatherForDateWithFreshness(
    coords: [number, number],
    date: Date,
    options?: { priority?: WeatherFetchPriority }
  ): Promise<{ weather: WeatherData; servedStale: boolean }> {
    validateCoordinates(coords);
    if (!isValid(date)) {
      throw new Error('Invalid weather date');
    }
    const dayISO = toISODate(date);
    const dayAsLocalDate = parseISO(dayISO);
    const [lat, lon] = coords;
    const location: Location = {
      id: `${lat.toFixed(4)},${lon.toFixed(4)}`,
      name: 'Location',
      coordinates: coords,
      date: dayAsLocalDate,
      endDate: dayAsLocalDate
    } as Location;

    // Reuse the same cache and refresh policy as range requests so prewarmed
    // data is available to the single-day endpoint.
    const summary = await this.getWeatherForLocation(location, { priority: options?.priority });
    const cached = summary.dailyWeather.find(item => item.date === dayISO) ?? summary.dailyWeather[0];
    if (cached) {
      return { weather: cached, servedStale: summary.servedStale === true };
    }

    throw new Error(`No weather data available for ${dayISO}`);
  }

  /**
   * Returns one day's weather (default: today) for many points with as few upstream requests as
   * possible. Shares cache files with getWeatherForDate (`lat_lon_day_day`).
   */
  async getTodayWeatherBatch(
    points: Array<[number, number]>,
    options: WeatherBatchOptions = {}
  ): Promise<WeatherBatchResult> {
    const date = options.date ?? new Date();
    if (!isValid(date)) {
      throw new Error('Invalid weather date');
    }
    const dayISO = toISODate(date);
    const unique = new Map<string, [number, number]>();
    for (const point of points) {
      validateCoordinates(point);
      const key = toWeatherPointKey(point);
      if (!unique.has(key)) {
        unique.set(key, [roundWeatherCoordinate(point[0]), roundWeatherCoordinate(point[1])]);
      }
    }
    const ordered: BatchPoint[] = Array.from(unique, ([key, coords]) => ({ key, coords }));
    const results: Record<string, WeatherData> = {};
    const unavailable = new Set<string>();

    const priority: WeatherFetchPriority = options.priority ?? 'interactive';
    const staleKeys = new Set<string>();
    const work = this.fillTodayWeatherBatch(ordered, dayISO, results, unavailable, priority)
      .then(() => fillUnavailableFromStaleRows(ordered, dayISO, results, unavailable, staleKeys));
    if (options.deadlineMs != null) {
      const outcome = await withDeadline(work, options.deadlineMs);
      if (outcome.status === 'timeout') {
        log('batch:deadline', { dayISO, deadlineMs: options.deadlineMs, ready: Object.keys(results).length, points: ordered.length });
      }
    } else {
      await work;
    }

    // Snapshot: the background work may keep mutating `results`/`unavailable` after a timeout.
    const snapshotResults: Record<string, WeatherData> = { ...results };
    const snapshotUnavailable = ordered.map(p => p.key).filter(key => unavailable.has(key) && !snapshotResults[key]);
    const snapshotStale = ordered.map(p => p.key).filter(key => staleKeys.has(key) && snapshotResults[key]);
    const pending = ordered
      .map(p => p.key)
      .filter(key => !snapshotResults[key] && !unavailable.has(key));
    const result: WeatherBatchResult = { date: dayISO, results: snapshotResults, pending, unavailable: snapshotUnavailable };
    if (snapshotStale.length > 0) result.stale = snapshotStale;
    if (pending.length > 0) {
      result.retryAfterMs = Math.max(BATCH_PENDING_RETRY_AFTER_MS, interactiveColdBudgetRetryMs(pending.length, Date.now()));
    }
    return result;
  }

  private async fillTodayWeatherBatch(
    ordered: BatchPoint[],
    dayISO: string,
    results: Record<string, WeatherData>,
    unavailable: Set<string>,
    priority: WeatherFetchPriority
  ): Promise<void> {
    const now = new Date();
    const cachedRows = await Promise.all(ordered.map(point => readFreshSingleDay(point.coords, dayISO, now)));
    const misses: BatchPoint[] = [];
    ordered.forEach((point, idx) => {
      const row = cachedRows[idx];
      if (row) {
        results[point.key] = row;
      } else {
        misses.push(point);
      }
    });
    log('batch:start', { dayISO, points: ordered.length, hits: ordered.length - misses.length, misses: misses.length });
    if (misses.length === 0) return;

    if (isWithinForecastWindow(dayISO, now)) {
      // Join identical in-flight work (another batch, the preloader or /api/weather/date) and
      // register our own per-point promises synchronously so later callers can join us.
      const settlePoint = (point: BatchPoint, rows: WeatherData[]): void => {
        const row = rows.find(d => d.date === dayISO);
        if (row) {
          results[point.key] = row;
        } else {
          unavailable.add(point.key);
        }
      };
      const waits: Array<Promise<void>> = [];
      const toFetch: BatchPoint[] = [];
      for (const point of misses) {
        const existing = inFlightFetches.get(buildCacheKey(point.coords, dayISO, dayISO));
        if (existing) {
          waits.push(joinInFlight(existing, priority)
            .catch((): WeatherData[] => [])
            .then(rows => settlePoint(point, rows)));
        } else {
          toFetch.push(point);
        }
      }
      if (waits.length > 0) {
        log('singleflight:batch-join', { dayISO, joined: waits.length });
      }
      // Interactive batches share a per-process budget of cold points so a burst of requests with
      // fresh coordinates cannot monopolise the upstream queue; the excess stays `pending`.
      let fetchable = toFetch;
      if (priority === 'interactive') {
        const nowMs = Date.now();
        const budget = interactiveColdPointBudget(nowMs);
        if (budget < toFetch.length) {
          log('batch:cold-budget-exceeded', { dayISO, requested: toFetch.length, budget });
          fetchable = toFetch.slice(0, budget);
        }
        if (fetchable.length > 0) interactiveColdPointLedger.push({ at: nowMs, points: fetchable.length });
      }
      for (const chunk of chunkArray(fetchable, forecastChunkSize(dayISO, priority))) {
        const priorityRef: WeatherPriorityRef = { priority };
        const chunkPromise = fetchForecastDayChunk(chunk, dayISO, priorityRef);
        for (const point of chunk) {
          const pointPromise = trackInFlight(
            buildCacheKey(point.coords, dayISO, dayISO),
            chunkPromise.then(found => {
              const row = found.get(point.key);
              return row ? [row] : [];
            }),
            false,
            priorityRef
          );
          waits.push(pointPromise.then(rows => settlePoint(point, rows)));
        }
      }
      await Promise.all(waits);
      return;
    }

    // Outside the forecast window a per-point fallback would cost ~10 archive calls per point
    // (historical average). Batches serve popups for today only, so such points are unavailable.
    log('batch:outside-forecast-window', { dayISO, misses: misses.length });
    misses.forEach(point => unavailable.add(point.key));
  }

  async getWeatherForecast(coords: [number, number], days: number): Promise<WeatherData[]> {
    validateCoordinates(coords);
    if (!Number.isFinite(days)) {
      throw new Error('Invalid forecast day count');
    }
    const start = new Date();
    const end = addDays(start, Math.max(1, Math.min(OPEN_METEO_FORECAST_LAST_DAY_OFFSET + 1, days)) - 1);
    return fetchOpenMeteoRangeSmart(coords, toISODate(start), toISODate(end));
  }
}

export const weatherServiceTestUtils = {
  rateLimitedFetch,
  parseRetryAfterMs,
  parseRateLimitResetMs,
  getRateLimitHeaderDelayMs,
  needsForecastRefresh,
  isFreshEmptyCacheEntry,
  normalizeCachedWeatherSummary,
  resetRateLimitStateForTests,
  upstreamQueueLength: (): number => upstreamQueue.length,
  upstreamRequestWeight,
  weightedCallsInLast: (windowMs: number): number => weightedCallsSince(Date.now() - windowMs),
  recordUpstreamWeightForTests: (weight: number, at: number = Date.now()): void => {
    upstreamCallLedger.push({ at, weight });
  },
  mapOpenMeteoDailyRows,
  splitOpenMeteoLocationPayloads,
  buildOpenMeteoDailyUrl,
  isWithinForecastWindow
};

export const weatherService = new WeatherService();
