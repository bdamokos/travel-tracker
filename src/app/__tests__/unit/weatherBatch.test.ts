/**
 * @jest-environment node
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { formatISO } from 'date-fns';

type WeatherModule = typeof import('@/app/services/weatherService');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weather-batch-test-'));
const originalTestDataDir = process.env.TEST_DATA_DIR;
process.env.TEST_DATA_DIR = tempDir;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const weatherModule: WeatherModule = require('@/app/services/weatherService');
const { weatherService, weatherServiceTestUtils } = weatherModule;

const todayISO = formatISO(new Date(), { representation: 'date' });

function dailyPayload(dayISO: string, tmax: number, tmin: number, code = 0): Record<string, unknown> {
  return {
    daily: {
      time: [dayISO],
      temperature_2m_max: [tmax],
      temperature_2m_min: [tmin],
      precipitation_sum: [0.4],
      precipitation_probability_mean: [20],
      windspeed_10m_max: [11],
      winddirection_10m_dominant: [180],
      weathercode: [code],
      cloudcover_mean: [40]
    }
  };
}

function urlCoordinates(url: string): { latitudes: string[]; longitudes: string[] } {
  const params = new URL(url).searchParams;
  return {
    latitudes: (params.get('latitude') ?? '').split(','),
    longitudes: (params.get('longitude') ?? '').split(',')
  };
}

/** Simulated Open-Meteo: answers single-location requests with an object, multi-location with an array. */
function installOpenMeteoMock(options: { status?: number } = {}): jest.Mock {
  const mock = jest.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    if (options.status && options.status !== 200) {
      return new Response('{}', { status: options.status });
    }
    const params = new URL(url).searchParams;
    const day = params.get('start_date') ?? todayISO;
    const { latitudes } = urlCoordinates(url);
    const payloads = latitudes.map((lat, idx) => dailyPayload(day, Number(lat) + 10, Number(lat), idx % 3));
    const body = payloads.length === 1 ? payloads[0] : payloads;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  global.fetch = mock as unknown as typeof fetch;
  return mock;
}

function clearWeatherCache(): void {
  fs.rmSync(path.join(tempDir, 'weather'), { recursive: true, force: true });
}

const originalFetch = global.fetch;

beforeEach(() => {
  clearWeatherCache();
  weatherServiceTestUtils.resetRateLimitStateForTests();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalTestDataDir === undefined) {
    delete process.env.TEST_DATA_DIR;
  } else {
    process.env.TEST_DATA_DIR = originalTestDataDir;
  }
});

describe('Open-Meteo row mapping', () => {
  it('maps a daily payload into WeatherData', () => {
    const now = new Date();
    const rows = weatherServiceTestUtils.mapOpenMeteoDailyRows(dailyPayload(todayISO, 20, 10, 3), [47.5, 19.04], 'forecast', now);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: `47.5000_19.0400_${todayISO}`,
      date: todayISO,
      coordinates: [47.5, 19.04],
      temperature: { min: 10, max: 20, average: 15 },
      precipitation: { total: 0.4, probability: 20 },
      wind: { speed: 11, direction: 180 },
      conditions: { description: 'Overcast', code: 3, cloudCover: 40, humidity: null },
      isForecast: true,
      isHistorical: false,
      dataSource: 'open-meteo',
      fetchedAt: now.toISOString()
    });
    expect(rows[0].expiresAt).toBe(new Date(now.getTime() + 3600 * 1000).toISOString());
  });

  it('returns no rows for malformed payloads and nulls non-numeric values', () => {
    expect(weatherServiceTestUtils.mapOpenMeteoDailyRows(null, [0, 0], 'forecast')).toEqual([]);
    expect(weatherServiceTestUtils.mapOpenMeteoDailyRows({ daily: 'x' }, [0, 0], 'forecast')).toEqual([]);
    const rows = weatherServiceTestUtils.mapOpenMeteoDailyRows(
      { daily: { time: [todayISO], temperature_2m_max: ['hot'], temperature_2m_min: [5] } },
      [0, 0],
      'forecast'
    );
    expect(rows[0].temperature).toEqual({ min: 5, max: null, average: 5 });
  });

  it('splits multi-location arrays and wraps single-location objects', () => {
    const a = dailyPayload(todayISO, 1, 0);
    const b = dailyPayload(todayISO, 2, 0);
    expect(weatherServiceTestUtils.splitOpenMeteoLocationPayloads([a, b], 2)).toEqual([a, b]);
    expect(weatherServiceTestUtils.splitOpenMeteoLocationPayloads(a, 1)).toEqual([a]);
    expect(weatherServiceTestUtils.splitOpenMeteoLocationPayloads([a], 2)).toBeNull();
    expect(weatherServiceTestUtils.splitOpenMeteoLocationPayloads(a, 2)).toBeNull();
  });

  it('builds multi-location forecast URLs', () => {
    const url = weatherServiceTestUtils.buildOpenMeteoDailyUrl([1.5, -2], [3, 4.25], todayISO, todayISO, 'forecast');
    expect(url.startsWith('https://api.open-meteo.com/v1/forecast?')).toBe(true);
    expect(urlCoordinates(url)).toEqual({ latitudes: ['1.5', '-2'], longitudes: ['3', '4.25'] });
  });
});

describe('getTodayWeatherBatch', () => {
  it('fetches all cold points in one upstream request and dedupes by rounded key', async () => {
    const fetchMock = installOpenMeteoMock();
    const result = await weatherService.getTodayWeatherBatch([
      [10.12341, 20.5],
      [10.12342, 20.50001],
      [-33.45, -70.66],
      [40, -3.7]
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlCoordinates(String(fetchMock.mock.calls[0][0])).latitudes).toEqual(['10.1234', '-33.45', '40']);
    expect(result.date).toBe(todayISO);
    expect(Object.keys(result.results).sort()).toEqual(['-33.4500,-70.6600', '10.1234,20.5000', '40.0000,-3.7000']);
    expect(result.results['-33.4500,-70.6600'].temperature.max).toBeCloseTo(-23.45);
    expect(result.pending).toEqual([]);
    expect(result.unavailable).toEqual([]);
  });

  it('shares the single-day cache with getWeatherForDate', async () => {
    const fetchMock = installOpenMeteoMock();
    await weatherService.getTodayWeatherBatch([[48.8566, 2.3522]]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const viaDate = await weatherService.getWeatherForDate([48.8566, 2.3522], new Date());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(viaDate.date).toBe(todayISO);
    expect(viaDate.temperature.max).toBeCloseTo(58.8566);

    const file = path.join(tempDir, 'weather', `48.8566_2.3522_${todayISO}_${todayISO}.json`);
    const entry = JSON.parse(fs.readFileSync(file, 'utf-8')) as { summary: { locationId: string; startDate: string; endDate: string } };
    expect(entry.summary).toMatchObject({ locationId: '48.8566,2.3522', startDate: todayISO, endDate: todayISO });
  });

  it('serves cache hits locally and requests only the misses', async () => {
    const fetchMock = installOpenMeteoMock();
    await weatherService.getTodayWeatherBatch([[1, 1]]);
    weatherServiceTestUtils.resetRateLimitStateForTests();
    fetchMock.mockClear();

    const result = await weatherService.getTodayWeatherBatch([[1, 1], [2, 2]]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlCoordinates(String(fetchMock.mock.calls[0][0])).latitudes).toEqual(['2']);
    expect(Object.keys(result.results).sort()).toEqual(['1.0000,1.0000', '2.0000,2.0000']);

    fetchMock.mockClear();
    const warm = await weatherService.getTodayWeatherBatch([[1, 1], [2, 2]]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(Object.keys(warm.results)).toHaveLength(2);
  });

  it('chunks misses into requests of at most 50 locations', async () => {
    const fetchMock = installOpenMeteoMock();
    const points: Array<[number, number]> = Array.from({ length: 60 }, (_, i) => [i, i]);
    const result = await weatherService.getTodayWeatherBatch(points);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const sizes = fetchMock.mock.calls.map(call => urlCoordinates(String(call[0])).latitudes.length);
    expect(sizes).toEqual([50, 10]);
    expect(Object.keys(result.results)).toHaveLength(60);
  });

  it('reports unavailable points when the upstream request fails', async () => {
    installOpenMeteoMock({ status: 500 });
    const result = await weatherService.getTodayWeatherBatch([[5, 5], [6, 6]]);
    expect(result.results).toEqual({});
    expect(result.unavailable.sort()).toEqual(['5.0000,5.0000', '6.0000,6.0000']);
    expect(fs.existsSync(path.join(tempDir, 'weather', `5.0000_5.0000_${todayISO}_${todayISO}.json`))).toBe(false);
  });

  it('rejects invalid coordinates', async () => {
    installOpenMeteoMock();
    await expect(weatherService.getTodayWeatherBatch([[91, 0]])).rejects.toThrow('Invalid coordinates');
  });
});

describe('getTodayWeatherBatch deadline', () => {
  it('returns ready points and marks the rest pending, then finishes filling the cache in the background', async () => {
    let releaseUpstream: () => void = () => {};
    const upstreamGate = new Promise<void>(resolve => {
      releaseUpstream = resolve;
    });
    const fetchMock = installOpenMeteoMock();
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      await upstreamGate;
      return answer!(input);
    });

    // Warm one point first so the deadline response contains a cache hit.
    fetchMock.mockImplementationOnce(answer!);
    await weatherService.getTodayWeatherBatch([[7, 7]]);
    weatherServiceTestUtils.resetRateLimitStateForTests();

    const result = await weatherService.getTodayWeatherBatch([[7, 7], [8, 8], [9, 9]], { deadlineMs: 50 });
    expect(Object.keys(result.results)).toEqual(['7.0000,7.0000']);
    expect(result.pending).toEqual(['8.0000,8.0000', '9.0000,9.0000']);
    expect(result.unavailable).toEqual([]);

    releaseUpstream();
    const cacheFile = path.join(tempDir, 'weather', `9.0000_9.0000_${todayISO}_${todayISO}.json`);
    for (let i = 0; i < 50 && !fs.existsSync(cacheFile); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(fs.existsSync(cacheFile)).toBe(true);

    fetchMock.mockClear();
    const later = await weatherService.getTodayWeatherBatch([[7, 7], [8, 8], [9, 9]], { deadlineMs: 50 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(later.pending).toEqual([]);
    expect(Object.keys(later.results)).toHaveLength(3);
  });

  it('returns complete results without waiting for the deadline when work finishes first', async () => {
    installOpenMeteoMock();
    const started = Date.now();
    const result = await weatherService.getTodayWeatherBatch([[3, 3]], { deadlineMs: 10_000 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.pending).toEqual([]);
    expect(Object.keys(result.results)).toEqual(['3.0000,3.0000']);
  });
});

describe('single-flight coalescing', () => {
  function gateFetch(fetchMock: jest.Mock): () => void {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      await gate;
      return answer!(input);
    });
    return release;
  }

  it('shares one upstream call between identical concurrent getWeatherForDate misses', async () => {
    const fetchMock = installOpenMeteoMock();
    const release = gateFetch(fetchMock);
    const first = weatherService.getWeatherForDate([12, 34], new Date());
    const second = weatherService.getWeatherForDate([12, 34], new Date());
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
  });

  it('keeps each caller\'s locationId when joining another caller\'s fetch', async () => {
    const fetchMock = installOpenMeteoMock();
    const release = gateFetch(fetchMock);
    const base = { name: 'X', coordinates: [12, 34] as [number, number], date: new Date(), endDate: new Date() };
    const first = weatherService.getWeatherForLocation({ ...base, id: 'first' } as never);
    const second = weatherService.getWeatherForLocation({ ...base, id: 'second' } as never, { preferCache: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.locationId).toBe('first');
    expect(b.locationId).toBe('second');
    expect(b.dailyWeather).toEqual(a.dailyWeather);
  });

  it('lets getWeatherForDate join an in-flight batch for the same point', async () => {
    const fetchMock = installOpenMeteoMock();
    const release = gateFetch(fetchMock);
    const batch = weatherService.getTodayWeatherBatch([[21, 22], [23, 24]]);
    await new Promise(resolve => setTimeout(resolve, 20));
    const single = weatherService.getWeatherForDate([23, 24], new Date());
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    const [batchResult, singleResult] = await Promise.all([batch, single]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(singleResult).toEqual(batchResult.results['23.0000,24.0000']);
  });

  it('only fetches points not already in flight when batches overlap', async () => {
    const fetchMock = installOpenMeteoMock();
    const release = gateFetch(fetchMock);
    const first = weatherService.getTodayWeatherBatch([[31, 1], [32, 2]]);
    await new Promise(resolve => setTimeout(resolve, 20));
    const second = weatherService.getTodayWeatherBatch([[32, 2], [33, 3]]);
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    const [a, b] = await Promise.all([first, second]);
    const requested = fetchMock.mock.calls.map(call => urlCoordinates(String(call[0])).latitudes);
    expect(requested).toEqual([['31', '32'], ['33']]);
    expect(Object.keys(a.results)).toHaveLength(2);
    expect(Object.keys(b.results).sort()).toEqual(['32.0000,2.0000', '33.0000,3.0000']);
  });

  it('does not reuse a failed batch result for a full single-location fetch', async () => {
    const fetchMock = installOpenMeteoMock();
    const answer = fetchMock.getMockImplementation();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    fetchMock.mockImplementationOnce(async () => {
      await gate;
      return new Response('{}', { status: 400 });
    });
    fetchMock.mockImplementation(answer!);
    const batch = weatherService.getTodayWeatherBatch([[41, 42]]);
    await new Promise(resolve => setTimeout(resolve, 20));
    const single = weatherService.getWeatherForDate([41, 42], new Date());
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    const [batchResult, singleResult] = await Promise.all([batch, single]);
    expect(batchResult.unavailable).toEqual(['41.0000,42.0000']);
    expect(singleResult.date).toBe(todayISO);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('priority with single-flight', () => {
  it('promotes background batch work that an interactive caller joins', async () => {
    const fetchMock = installOpenMeteoMock();
    const answer = fetchMock.getMockImplementation();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    fetchMock.mockImplementationOnce(async (input: RequestInfo | URL) => {
      await gate;
      return answer!(input);
    });
    const pause = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20));

    const first = weatherService.getTodayWeatherBatch([[51, 1]], { priority: 'background' });
    await pause();
    const second = weatherService.getTodayWeatherBatch([[52, 2]], { priority: 'background' });
    await pause();
    const third = weatherService.getTodayWeatherBatch([[53, 3]], { priority: 'background' });
    await pause();
    const interactive = weatherService.getWeatherForDate([53, 3], new Date());
    await pause();
    release();
    await Promise.all([first, second, third, interactive]);

    const requested = fetchMock.mock.calls.map(call => urlCoordinates(String(call[0])).latitudes[0]);
    expect(requested).toEqual(['51', '53', '52']);
  });
});

describe('batch upstream work bounds', () => {
  it('makes no upstream calls for dates outside the forecast window', async () => {
    const fetchMock = installOpenMeteoMock();
    const farFuture = new Date();
    farFuture.setFullYear(farFuture.getFullYear() + 10);
    const points: Array<[number, number]> = Array.from({ length: 200 }, (_, i) => [i % 90, i - 100]);
    const result = await weatherService.getTodayWeatherBatch(points, { date: farFuture });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.unavailable).toHaveLength(200);
    expect(result.results).toEqual({});
  });

  it('caps interactive cold points per rolling minute and leaves the excess pending', async () => {
    const fetchMock = installOpenMeteoMock();
    const answer = fetchMock.getMockImplementation();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      await gate;
      return answer!(input);
    });
    const batchOf = (offset: number): Array<[number, number]> =>
      Array.from({ length: 200 }, (_, i) => [((offset + i) % 170) - 85, Math.floor((offset + i) / 170)]);
    const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
    // Not awaited: the admitted points need several rate-limited requests; we inspect the queue instead.
    [0, 200, 400, 600].forEach(offset => {
      void weatherService.getTodayWeatherBatch(batchOf(offset));
    });
    for (let i = 0; i < 250 && (fetchMock.mock.calls.length === 0 || weatherServiceTestUtils.upstreamQueueLength() < 7); i++) {
      await pause(20);
    }
    await pause(200);
    // One chunk request is at the gated fetch; the rest wait in the upstream queue (50 points each).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const queuedChunks = weatherServiceTestUtils.upstreamQueueLength();
    expect((queuedChunks + 1) * 50).toBe(weatherModule.MAX_INTERACTIVE_COLD_BATCH_POINTS_PER_MINUTE);

    const overBudget = await weatherService.getTodayWeatherBatch([[89, 179]], { deadlineMs: 50 });
    expect(overBudget.pending).toEqual(['89.0000,179.0000']);
    expect(weatherServiceTestUtils.upstreamQueueLength()).toBe(queuedChunks);
    weatherServiceTestUtils.resetRateLimitStateForTests();
    release();
  }, 30_000);
});

describe('single-flight after failures', () => {
  it('lets several joiners of a failed batch share one replacement fetch', async () => {
    const fetchMock = installOpenMeteoMock();
    const answer = fetchMock.getMockImplementation();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    fetchMock.mockImplementationOnce(async () => {
      await gate;
      return new Response('{}', { status: 400 });
    });
    fetchMock.mockImplementation(answer!);
    const batch = weatherService.getTodayWeatherBatch([[61, 62]]);
    await new Promise(resolve => setTimeout(resolve, 20));
    const joiners = Array.from({ length: 5 }, () => weatherService.getWeatherForDate([61, 62], new Date()));
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    const [, ...singles] = await Promise.all([batch, ...joiners]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    singles.forEach(single => expect(single.date).toBe(todayISO));
  });

  it('propagates a failed full fetch to its joiners instead of an empty success', async () => {
    installOpenMeteoMock();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fsPromises: typeof import('fs/promises') = require('fs/promises');
    jest.spyOn(fsPromises, 'writeFile').mockRejectedValue(new Error('disk full'));
    const base = { name: 'X', coordinates: [63, 64] as [number, number], date: new Date(), endDate: new Date() };
    const first = weatherService.getWeatherForLocation({ ...base, id: 'first' } as never);
    const second = weatherService.getWeatherForLocation({ ...base, id: 'second' } as never);
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes.map(outcome => outcome.status)).toEqual(['rejected', 'rejected']);
  });
});

describe('forecast window and chunk retry', () => {
  it('treats today+15 as the last forecast day', () => {
    const now = new Date();
    const dayAt = (offset: number): string => {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
      return formatISO(day, { representation: 'date' });
    };
    expect(weatherServiceTestUtils.isWithinForecastWindow(dayAt(15), now)).toBe(true);
    expect(weatherServiceTestUtils.isWithinForecastWindow(dayAt(16), now)).toBe(false);
  });

  it('never asks the forecast endpoint for today+16 in range requests', async () => {
    const fetchMock = installOpenMeteoMock();
    const start = new Date();
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 20);
    await weatherService.getWeatherForLocation({ id: 'r', name: 'R', coordinates: [71, 72], date: start, endDate: end } as never);
    const forecastEnds = fetchMock.mock.calls
      .map(call => new URL(String(call[0])))
      .filter(url => url.hostname === 'api.open-meteo.com')
      .map(url => url.searchParams.get('end_date'));
    const lastValid = formatISO(new Date(start.getFullYear(), start.getMonth(), start.getDate() + 15), { representation: 'date' });
    expect(forecastEnds).toEqual([lastValid]);
  }, 30_000);

  it('retries a transiently failed chunk once with the same single request', async () => {
    const fetchMock = installOpenMeteoMock();
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementationOnce(async () => new Response('{}', { status: 503 }));
    fetchMock.mockImplementation(answer!);
    const result = await weatherService.getTodayWeatherBatch([[73, 1], [74, 2]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(urlCoordinates(String(fetchMock.mock.calls[1][0])).latitudes).toEqual(['73', '74']);
    expect(Object.keys(result.results)).toHaveLength(2);
    expect(result.unavailable).toEqual([]);
  }, 10_000);

  it('gives up after one retry and does not retry deterministic 4xx failures', async () => {
    const failing = installOpenMeteoMock({ status: 500 });
    const after500 = await weatherService.getTodayWeatherBatch([[75, 1]]);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(after500.unavailable).toEqual(['75.0000,1.0000']);

    weatherServiceTestUtils.resetRateLimitStateForTests();
    const rejected = installOpenMeteoMock({ status: 400 });
    const after400 = await weatherService.getTodayWeatherBatch([[76, 1]]);
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(after400.unavailable).toEqual(['76.0000,1.0000']);
  }, 10_000);
});
