/** @jest-environment node */
/**
 * Open-Meteo free-tier quota: multi-location batching must pace by weighted calls
 * (locations × days/14 × variables/10), not by HTTP requests.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createOpenMeteoSimulator } from '../utils/openMeteoSimulator';
import { driveUntil } from '../utils/weatherFanoutHarness';

type WeatherModule = typeof import('@/app/services/weatherService');

jest.mock('server-only', () => ({}));

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weather-quota-test-'));
const originalTestDataDir = process.env.TEST_DATA_DIR;
process.env.TEST_DATA_DIR = tempDir;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const weatherModule: WeatherModule = require('@/app/services/weatherService');
const { weatherService, weatherServiceTestUtils, UpstreamQuotaExhaustedError } = weatherModule;

const NOW_MS = Date.parse('2026-12-06T11:00:00.000Z');
const TODAY = '2026-12-06';
const originalFetch = global.fetch;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW_MS, doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] });
  fs.rmSync(path.join(tempDir, 'weather'), { recursive: true, force: true });
  weatherServiceTestUtils.resetRateLimitStateForTests();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  weatherServiceTestUtils.resetRateLimitStateForTests();
  jest.useRealTimers();
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalTestDataDir === undefined) delete process.env.TEST_DATA_DIR;
  else process.env.TEST_DATA_DIR = originalTestDataDir;
});

/** 200 distinct cold points, unique per `batch` index. */
function coldBatch(batch: number): Array<[number, number]> {
  return Array.from({ length: 200 }, (_, i) => [-80 + batch * 0.37 + (i % 20) * 0.01, -170 + Math.floor(i / 20) * 0.01 + batch * 0.003]);
}

function fiftyLocationUrl(): string {
  const lats = Array.from({ length: 50 }, (_, i) => -40 + i * 0.5);
  return weatherServiceTestUtils.buildOpenMeteoDailyUrl(lats, lats.map(n => n + 100), TODAY, TODAY, 'forecast');
}

describe('weighted upstream quota', () => {
  it('weighs requests like Open-Meteo: locations × max(1, days/14) × max(1, variables/10)', () => {
    const { upstreamRequestWeight, buildOpenMeteoDailyUrl } = weatherServiceTestUtils;
    expect(upstreamRequestWeight(fiftyLocationUrl())).toBe(50);
    expect(upstreamRequestWeight(buildOpenMeteoDailyUrl([1], [2], '2026-01-01', '2026-01-28', 'archive'))).toBe(2);
    expect(upstreamRequestWeight('https://upstream.test/no-params')).toBe(1);
  });

  it('serves a normal 200-point cold map at once with four multi-location requests', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    let done = false;
    let outcome: Awaited<ReturnType<typeof weatherService.getTodayWeatherBatch>> | null = null;
    void weatherService.getTodayWeatherBatch(coldBatch(0)).then(result => {
      outcome = result;
      done = true;
    });
    await driveUntil(() => done, 60_000, 'single map');
    expect(Object.keys(outcome!.results)).toHaveLength(200);
    expect(sim.stats()).toMatchObject({ httpRequests: 4, weightedCalls: 200, rateLimited: 0 });
    // 1 req/s spacing only; no quota wait.
    expect(Date.now() - NOW_MS).toBeLessThanOrEqual(4_000);
  });

  it('keeps sustained concurrent 200-point cold batches under the per-minute limit (no 429)', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    const runs: Array<Promise<unknown>> = [];
    let settled = 0;
    let batch = 0;
    // Three concurrent cold 200-point maps every 15 s for a minute (2,400 cold points).
    for (let wave = 0; wave < 4; wave++) {
      jest.setSystemTime(NOW_MS + wave * 15_000);
      for (let i = 0; i < 3; i++) {
        runs.push(weatherService.getTodayWeatherBatch(coldBatch(batch++)).finally(() => {
          settled++;
        }));
      }
      if (wave < 3) await driveUntil(() => Date.now() >= NOW_MS + (wave + 1) * 15_000 || settled === runs.length, 60_000, `wave ${wave}`);
    }
    await driveUntil(() => settled === runs.length, 10 * 60_000, 'all waves');
    await Promise.all(runs);

    expect(sim.stats().rateLimited).toBe(0);
    expect(sim.maxWeightedInWindow(60_000)).toBeLessThanOrEqual(weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_MINUTE);
    expect(sim.stats().weightedCalls).toBeLessThanOrEqual(weatherModule.MAX_INTERACTIVE_COLD_BATCH_POINTS_PER_MINUTE * 2);
  }, 60_000);

  it('stays under the hourly and daily caps and fails fast once the process budget is spent', async () => {
    const sim = createOpenMeteoSimulator({ latencyMs: 50 });
    sim.install();
    const outcomes: string[] = [];
    const enqueue = (count: number): Array<Promise<void>> => Array.from({ length: count }, () =>
      weatherServiceTestUtils.rateLimitedFetch(fiftyLocationUrl(), 'background').then(
        response => {
          outcomes.push(String(response.status));
        },
        (error: unknown) => {
          outcomes.push(error instanceof UpstreamQuotaExhaustedError ? 'quota' : `error:${String(error)}`);
        }
      ));

    // 120 × 50 locations = 6,000 weighted calls requested at once.
    await driveUntilSettled(enqueue(120));
    expect(outcomes.filter(o => o === '200')).toHaveLength(weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_HOUR / 50);
    expect(outcomes.filter(o => o === 'quota')).toHaveLength(120 - weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_HOUR / 50);

    // Next hour: the hourly window frees, the daily budget allows one more hour's worth.
    jest.setSystemTime(NOW_MS + 61 * 60_000);
    outcomes.length = 0;
    await driveUntilSettled(enqueue(120));
    expect(outcomes.filter(o => o === '200')).toHaveLength(
      (weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_DAY - weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_HOUR) / 50
    );

    // Later the same day: the daily budget is spent, nothing reaches upstream.
    jest.setSystemTime(NOW_MS + 4 * 60 * 60_000);
    const before = sim.mark();
    outcomes.length = 0;
    await driveUntilSettled(enqueue(10));
    expect(outcomes).toEqual(Array(10).fill('quota'));
    expect(sim.statsSince(before).httpRequests).toBe(0);

    expect(sim.stats().rateLimited).toBe(0);
    expect(sim.maxWeightedInWindow(60_000)).toBeLessThanOrEqual(600);
    expect(sim.maxWeightedInWindow(60 * 60_000)).toBeLessThanOrEqual(5_000);
    expect(sim.maxWeightedInWindow(24 * 60 * 60_000)).toBeLessThanOrEqual(10_000);
  }, 60_000);
});

async function driveUntilSettled(promises: Array<Promise<void>>): Promise<void> {
  let settled = false;
  void Promise.all(promises).then(() => {
    settled = true;
  });
  await driveUntil(() => settled, 3 * 60 * 60_000, 'quota drive');
}

describe('quota exhaustion reaches callers', () => {
  const location = {
    id: 'quota-loc',
    name: 'Quota',
    coordinates: [10, 20] as [number, number],
    date: new Date('2026-12-06T12:00:00Z'),
    endDate: new Date('2026-12-08T12:00:00Z')
  };

  it('rejects a cold range with UpstreamQuotaExhaustedError instead of resolving empty', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    weatherServiceTestUtils.recordUpstreamWeightForTests(weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_DAY);
    let outcome: unknown = 'unsettled';
    void weatherService.getWeatherForLocation(location as never).then(value => {
      outcome = value;
    }, (error: unknown) => {
      outcome = error;
    });
    await driveUntil(() => outcome !== 'unsettled', 60_000, 'quota range');
    expect(outcome).toBeInstanceOf(UpstreamQuotaExhaustedError);
    expect(fs.existsSync(path.join(tempDir, 'weather'))
      ? fs.readdirSync(path.join(tempDir, 'weather')).filter(f => f.endsWith('.json'))
      : []).toEqual([]);
  });

  it('serves expired cached rows when the budget is exhausted', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    let first: Awaited<ReturnType<typeof weatherService.getWeatherForLocation>> | null = null;
    void weatherService.getWeatherForLocation(location as never).then(value => {
      first = value;
    });
    await driveUntil(() => first !== null, 60_000, 'warm range');
    expect(first!.dailyWeather.length).toBeGreaterThan(0);

    jest.setSystemTime(NOW_MS + 3 * 24 * 60 * 60_000);
    weatherServiceTestUtils.recordUpstreamWeightForTests(weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_DAY);
    let outcome: unknown = 'unsettled';
    void weatherService.getWeatherForLocation(location as never).then(value => {
      outcome = value;
    }, (error: unknown) => {
      outcome = error;
    });
    await driveUntil(() => outcome !== 'unsettled', 60_000, 'stale range');
    expect(outcome).not.toBeInstanceOf(Error);
    expect((outcome as typeof first)!.dailyWeather.map(d => d.date)).toEqual(first!.dailyWeather.map(d => d.date));
    expect((outcome as typeof first)!.servedStale).toBe(true);
    expect(first!.servedStale).toBeUndefined();
  });
});

describe('batch on a spent allowance', () => {
  it('serves expired cached rows for today instead of marking the points unavailable', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    const points: Array<[number, number]> = [[10, 20], [11, 21]];
    let first: Awaited<ReturnType<typeof weatherService.getTodayWeatherBatch>> | null = null;
    void weatherService.getTodayWeatherBatch(points).then(value => {
      first = value;
    });
    await driveUntil(() => first !== null, 60_000, 'warm batch');
    expect(Object.keys(first!.results)).toHaveLength(2);
    expect(first!.stale).toBeUndefined();

    // Same day, after today's rows expired (1 h), with the daily allowance spent.
    jest.setSystemTime(NOW_MS + 2 * 60 * 60_000);
    weatherServiceTestUtils.recordUpstreamWeightForTests(weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_DAY);
    const requestsBefore = sim.mark();
    let second: Awaited<ReturnType<typeof weatherService.getTodayWeatherBatch>> | null = null;
    void weatherService.getTodayWeatherBatch([...points, [12, 22]]).then(value => {
      second = value;
    });
    await driveUntil(() => second !== null, 60_000, 'stale batch');
    expect(sim.requests.length).toBe(requestsBefore);
    expect(Object.keys(second!.results).sort()).toEqual(['10.0000,20.0000', '11.0000,21.0000']);
    expect(second!.results['10.0000,20.0000']).toEqual(first!.results['10.0000,20.0000']);
    expect(second!.stale?.sort()).toEqual(['10.0000,20.0000', '11.0000,21.0000']);
    expect(second!.unavailable).toEqual(['12.0000,22.0000']);
  });
});

describe('stale fallback timing', () => {
  it('serves a failed point\'s stale row before the deadline while another chunk is still running', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    const stalePoint: [number, number] = [-10, -10];
    let warm: unknown = null;
    void weatherService.getTodayWeatherBatch([stalePoint]).then(value => {
      warm = value;
    });
    await driveUntil(() => warm !== null, 60_000, 'warm stale point');

    jest.setSystemTime(NOW_MS + 2 * 60 * 60_000);
    weatherServiceTestUtils.resetRateLimitStateForTests();
    // First chunk (with the stale point) is refused at once; the second answers after 10 s.
    global.fetch = jest.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const latitudes = new URL(String(input)).searchParams.get('latitude') ?? '';
      if (latitudes.startsWith('-10')) return new Response('{}', { status: 400 });
      await new Promise(resolve => setTimeout(resolve, 10_000));
      return new Response('{}', { status: 500 });
    }) as unknown as typeof fetch;
    const others: Array<[number, number]> = Array.from({ length: 50 }, (_, i) => [20 + i * 0.1, 20]);
    let result: Awaited<ReturnType<typeof weatherService.getTodayWeatherBatch>> | null = null;
    void weatherService.getTodayWeatherBatch([stalePoint, ...others], { deadlineMs: 5_000 }).then(value => {
      result = value;
    });
    await driveUntil(() => result !== null, 60_000, 'deadline batch');
    expect(result!.results['-10.0000,-10.0000']).toBeDefined();
    expect(result!.stale).toEqual(['-10.0000,-10.0000']);
    expect(result!.unavailable).not.toContain('-10.0000,-10.0000');
    expect(result!.pending.length).toBeGreaterThan(0);
  });
});

describe('low configured hour budget', () => {
  it('splits a batch to fit WEATHER_UPSTREAM_MAX_WEIGHT_PER_HOUR instead of refusing all of it', async () => {
    const saved = { ...process.env };
    process.env.WEATHER_UPSTREAM_MAX_WEIGHT_PER_HOUR = '20';
    try {
      let fresh: WeatherModule | null = null;
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        fresh = require('@/app/services/weatherService');
      });
      fresh!.weatherServiceTestUtils.resetRateLimitStateForTests();
      const sim = createOpenMeteoSimulator();
      sim.install();
      const points: Array<[number, number]> = Array.from({ length: 30 }, (_, i) => [30 + i * 0.1, 30]);
      let done: Awaited<ReturnType<WeatherModule['weatherService']['getTodayWeatherBatch']>> | null = null;
      void fresh!.weatherService.getTodayWeatherBatch(points).then(value => {
        done = value;
      });
      await driveUntil(() => done !== null, 120_000, 'low hour cap batch');
      expect(Object.keys(done!.results)).toHaveLength(20);
      expect(done!.unavailable).toHaveLength(10);
      expect(sim.requests.map(r => r.locations)).toEqual([20]);
      fresh!.weatherServiceTestUtils.resetRateLimitStateForTests();
    } finally {
      process.env = saved;
    }
  });
});

describe('low configured minute budget', () => {
  it('splits batches so no single request exceeds WEATHER_UPSTREAM_MAX_WEIGHT_PER_MINUTE', async () => {
    const saved = { ...process.env };
    process.env.WEATHER_UPSTREAM_MAX_WEIGHT_PER_MINUTE = '20';
    try {
      let fresh: WeatherModule | null = null;
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        fresh = require('@/app/services/weatherService');
      });
      const service = fresh!.weatherService;
      fresh!.weatherServiceTestUtils.resetRateLimitStateForTests();
      const sim = createOpenMeteoSimulator();
      sim.install();
      const points: Array<[number, number]> = Array.from({ length: 30 }, (_, i) => [5 + i * 0.1, 5]);
      let done: Awaited<ReturnType<typeof service.getTodayWeatherBatch>> | null = null;
      void service.getTodayWeatherBatch(points, { priority: 'background' }).then(value => {
        done = value;
      });
      await driveUntil(() => done !== null, 300_000, 'low-cap batch');
      expect(Object.keys(done!.results)).toHaveLength(30);
      // Background work gets 70% of 20 = 14 weighted calls per minute.
      expect(sim.requests.map(r => r.locations)).toEqual([14, 14, 2]);
      for (const request of sim.requests) {
        const windowWeight = sim.requests
          .filter(r => r.receivedAt > request.receivedAt - 60_000 && r.receivedAt <= request.receivedAt)
          .reduce((sum, r) => sum + r.weight, 0);
        expect(windowWeight).toBeLessThanOrEqual(20);
      }
      fresh!.weatherServiceTestUtils.resetRateLimitStateForTests();
    } finally {
      process.env = saved;
    }
  });
});

describe('rate-limit headers before a stalled body', () => {
  it('honours Retry-After from a 429 whose body then times out', async () => {
    const calls: Array<{ url: string; at: number }> = [];
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      calls.push({ url, at: Date.now() });
      if (url.endsWith('stall')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
          }
        });
        return Promise.resolve(new Response(body, { status: 429, headers: { 'Retry-After': '60' } }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as unknown as typeof fetch;

    let stalled: string | null = null;
    void weatherServiceTestUtils.rateLimitedFetch('https://upstream.test/stall', 'interactive')
      .then(() => 'resolved', (error: Error) => error.message)
      .then(value => {
        stalled = value;
      });
    let nextDone = false;
    void weatherServiceTestUtils.rateLimitedFetch('https://upstream.test/next', 'interactive').then(() => {
      nextDone = true;
    });
    await driveUntil(() => nextDone, 120_000, 'next after stalled 429');
    expect(stalled).toMatch(/timed out/);
    const stallAt = calls.find(c => c.url.endsWith('stall'))!.at;
    const nextAt = calls.find(c => c.url.endsWith('next'))!.at;
    expect(nextAt - stallAt).toBeGreaterThanOrEqual(60_000);
  });
});

describe('configurable per-process budgets', () => {
  it('defaults keep two processes together under the free tier (600/min, 5,000/h, 10,000/day)', () => {
    expect(2 * weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_MINUTE).toBeLessThan(600);
    expect(2 * weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_HOUR).toBeLessThan(5_000);
    expect(2 * weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_DAY).toBeLessThan(10_000);
  });

  it('accepts positive integers from the environment and falls back otherwise', () => {
    const { parseUpstreamBudgetEnv } = weatherModule;
    expect(parseUpstreamBudgetEnv('120', 250)).toBe(120);
    expect(parseUpstreamBudgetEnv(undefined, 250)).toBe(250);
    for (const bad of ['', '0', '-5', '1.5', 'abc', '1e3', '99999999999999999999']) {
      expect(parseUpstreamBudgetEnv(bad, 250)).toBe(250);
    }
  });

  it('reads WEATHER_UPSTREAM_MAX_WEIGHT_PER_* at module load', () => {
    const saved = { ...process.env };
    process.env.WEATHER_UPSTREAM_MAX_WEIGHT_PER_MINUTE = '100';
    process.env.WEATHER_UPSTREAM_MAX_WEIGHT_PER_HOUR = 'nope';
    process.env.WEATHER_UPSTREAM_MAX_WEIGHT_PER_DAY = '3000';
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fresh: WeatherModule = require('@/app/services/weatherService');
        expect(fresh.UPSTREAM_WEIGHTED_CALLS_PER_MINUTE).toBe(100);
        expect(fresh.UPSTREAM_WEIGHTED_CALLS_PER_HOUR).toBe(2_000);
        expect(fresh.UPSTREAM_WEIGHTED_CALLS_PER_DAY).toBe(3_000);
      });
    } finally {
      process.env = saved;
    }
  });
});

describe('incomplete results are never cached', () => {
  function cacheFiles(): string[] {
    const dir = path.join(tempDir, 'weather');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')) : [];
  }

  async function settle(promise: Promise<unknown>): Promise<unknown> {
    let outcome: unknown = 'unsettled';
    void promise.then(value => {
      outcome = value;
    }, (error: unknown) => {
      outcome = error;
    });
    await driveUntil(() => outcome !== 'unsettled', 10 * 60_000, 'incomplete');
    return outcome;
  }

  it('aborts a historical average cut short by the quota (3 of 10 years) without caching it', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    // Far-future stay: no forecast coverage, so the range falls back to a 10-year average.
    const yearWeight = weatherServiceTestUtils.upstreamRequestWeight(
      weatherServiceTestUtils.buildOpenMeteoDailyUrl([10], [20], '2025-08-01', '2025-08-03', 'archive')
    );
    weatherServiceTestUtils.recordUpstreamWeightForTests(
      weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_DAY - 3 * yearWeight,
      NOW_MS - 2 * 60 * 60_000
    );
    const outcome = await settle(weatherService.getWeatherForLocation({
      id: 'far', name: 'Far', coordinates: [10, 20],
      date: new Date('2027-08-01T12:00:00Z'), endDate: new Date('2027-08-03T12:00:00Z')
    } as never));
    expect(sim.stats().httpRequests).toBe(3);
    expect(outcome).toBeInstanceOf(UpstreamQuotaExhaustedError);
    expect(cacheFiles()).toEqual([]);
  });

  it('does not persist a range whose forecast part was refused after the archive part succeeded', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    const archiveWeight = weatherServiceTestUtils.upstreamRequestWeight(
      weatherServiceTestUtils.buildOpenMeteoDailyUrl([10], [20], '2026-11-20', '2026-12-01', 'archive')
    );
    weatherServiceTestUtils.recordUpstreamWeightForTests(
      weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_DAY - archiveWeight,
      NOW_MS - 2 * 60 * 60_000
    );
    const outcome = await settle(weatherService.getWeatherForLocation({
      id: 'mixed', name: 'Mixed', coordinates: [10, 20],
      date: new Date('2026-11-20T12:00:00Z'), endDate: new Date('2026-12-08T12:00:00Z')
    } as never));
    expect(sim.stats().httpRequests).toBe(1);
    expect(outcome).toBeInstanceOf(UpstreamQuotaExhaustedError);
    expect(cacheFiles()).toEqual([]);
  });
});

describe('warm-up keeps far-future climatology', () => {
  it('reuses expired historical averages beyond the forecast window with preferCache', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    const farStay = {
      id: 'far-warm', name: 'Far', coordinates: [12, 22] as [number, number],
      date: new Date('2027-08-01T12:00:00Z'), endDate: new Date('2027-08-03T12:00:00Z')
    };
    let first: Awaited<ReturnType<typeof weatherService.getWeatherForLocation>> | null = null;
    void weatherService.getWeatherForLocation(farStay as never, { preferCache: true, priority: 'background' }).then(v => {
      first = v;
    });
    await driveUntil(() => first !== null, 10 * 60_000, 'far warm');
    expect(first!.dailyWeather.every(d => d.dataSource === 'historical-average')).toBe(true);

    // Next day's preloader run: the rows have expired (12 h) but are still climatology.
    jest.setSystemTime(Date.now() + 24 * 60 * 60_000);
    const before = sim.mark();
    let second: Awaited<ReturnType<typeof weatherService.getWeatherForLocation>> | null = null;
    void weatherService.getWeatherForLocation(farStay as never, { preferCache: true, priority: 'background' }).then(v => {
      second = v;
    });
    await driveUntil(() => second !== null, 10 * 60_000, 'far rewarm');
    expect(sim.statsSince(before).httpRequests).toBe(0);
    expect(second!.dailyWeather.map(d => d.date)).toEqual(first!.dailyWeather.map(d => d.date));
  });
});

describe('minute budget priority', () => {
  function oneLocationUrl(lat: number): string {
    return weatherServiceTestUtils.buildOpenMeteoDailyUrl([lat], [lat + 1], TODAY, TODAY, 'forecast');
  }

  it('lets a weight-1 interactive request overtake a quota-blocked background request', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    const minuteCap = weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_MINUTE;
    // Spend most of this minute; the 50-location background request no longer fits.
    weatherServiceTestUtils.recordUpstreamWeightForTests(minuteCap - 10, NOW_MS - 1_000);
    let backgroundDoneAt = 0;
    void weatherServiceTestUtils.rateLimitedFetch(fiftyLocationUrl(), 'background').then(() => {
      backgroundDoneAt = Date.now();
    });
    // Let the pump start its quota wait before the interactive request arrives.
    for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
    await jest.advanceTimersByTimeAsync(2_000);
    expect(weatherServiceTestUtils.upstreamQueueLength()).toBe(1);
    const interactiveStart = Date.now();
    let interactiveDoneAt = 0;
    void weatherServiceTestUtils.rateLimitedFetch(oneLocationUrl(5), 'interactive').then(() => {
      interactiveDoneAt = Date.now();
    });
    await driveUntil(() => interactiveDoneAt > 0, 120_000, 'interactive');
    expect(interactiveDoneAt - interactiveStart).toBeLessThan(3_000);
    expect(backgroundDoneAt).toBe(0);
    await driveUntil(() => backgroundDoneAt > 0, 120_000, 'background');
  });

  it('reserves part of each minute for interactive work', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    const minuteCap = weatherModule.UPSTREAM_WEIGHTED_CALLS_PER_MINUTE;
    const backgroundCap = Math.floor(minuteCap * weatherModule.BACKGROUND_MINUTE_BUDGET_SHARE);
    expect(backgroundCap).toBeLessThan(minuteCap);
    weatherServiceTestUtils.recordUpstreamWeightForTests(backgroundCap, NOW_MS - 1_000);
    let backgroundDone = false;
    void weatherServiceTestUtils.rateLimitedFetch(oneLocationUrl(1), 'background').then(() => {
      backgroundDone = true;
    });
    let interactiveDone = false;
    void weatherServiceTestUtils.rateLimitedFetch(oneLocationUrl(2), 'interactive').then(() => {
      interactiveDone = true;
    });
    await driveUntil(() => interactiveDone, 10_000, 'interactive with headroom');
    expect(backgroundDone).toBe(false);
    await driveUntil(() => backgroundDone, 120_000, 'background after window');
    expect(Date.now()).toBeGreaterThanOrEqual(NOW_MS + 59_000);
  });
});

describe('batch retry hint', () => {
  it('tells clients when cold points over the per-minute limit are worth asking for again', async () => {
    const sim = createOpenMeteoSimulator();
    sim.install();
    const limit = weatherModule.MAX_INTERACTIVE_COLD_BATCH_POINTS_PER_MINUTE;
    const firstPoints = coldBatch(0).slice(0, Math.min(200, limit));
    let first: Awaited<ReturnType<typeof weatherService.getTodayWeatherBatch>> | null = null;
    void weatherService.getTodayWeatherBatch(firstPoints).then(result => {
      first = result;
    });
    await driveUntil(() => first !== null, 60_000, 'first batch');
    expect(first!.pending).toEqual([]);
    expect(first!.retryAfterMs).toBeUndefined();

    const startedAt = Date.now();
    const elapsedSinceFirst = startedAt - NOW_MS;
    let second: Awaited<ReturnType<typeof weatherService.getTodayWeatherBatch>> | null = null;
    void weatherService.getTodayWeatherBatch(coldBatch(1)).then(result => {
      second = result;
    });
    await driveUntil(() => second !== null, 60_000, 'second batch');
    expect(second!.pending.length).toBeGreaterThan(0);
    // The budget frees one minute after the first batch was admitted.
    expect(second!.retryAfterMs).toBeGreaterThanOrEqual(60_000 - elapsedSinceFirst - 1_000);
    expect(second!.retryAfterMs).toBeLessThanOrEqual(60_001);
  });
});
