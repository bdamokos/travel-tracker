import { bindPopupTodayWeather, createDailyTodayWeatherStores, createTodayWeatherStore, type PopupWeatherMarker } from '@/app/lib/todayWeatherClient';

type BatchBody = { data: { results: Record<string, unknown>; pending: string[] } };

function jsonResponse(body: BatchBody, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function weather(temp: number): Record<string, unknown> {
  return { conditions: { icon: '☀️', description: 'Clear sky' }, temperature: { average: temp } };
}

function pointsOf(url: string): string[] {
  const params = new URL(url, 'http://localhost').searchParams;
  return (params.get('points') ?? '').split(';');
}

const A = '1.0000,1.0000';
const B = '2.0000,2.0000';
const C = '3.0000,3.0000';

describe('createTodayWeatherStore', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('loads all unique points with one batch request and notifies subscribers', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({
      data: { results: { '1.0000,2.0000': weather(12.4), '3.0000,4.0000': weather(20) }, pending: [] }
    }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    const listener = jest.fn();
    store.subscribe('1.0000,2.0000', listener);

    await store.load(['1.0000,2.0000', '3.0000,4.0000', '1.0000,2.0000']);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = String((fetchImpl.mock.calls[0] as unknown[])[0]);
    expect(url.startsWith('/api/weather/batch?')).toBe(true);
    expect(new URL(url, 'http://localhost').searchParams.get('date')).toBe('2026-12-06');
    expect(pointsOf(url)).toEqual(['1.0000,2.0000', '3.0000,4.0000']);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get('1.0000,2.0000')).toEqual({ icon: '☀️', temp: 12.4, description: 'Clear sky' });
  });

  it('drops invalid point keys instead of sending a chunk the route would reject', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { results: {}, pending: [] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    await store.load(['1.0000,2.0000', 'NaN,NaN', '95.0000,0.0000', '0.0000,-181.0000', '-3.5000,4.2500']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(pointsOf(String((fetchImpl.mock.calls[0] as unknown[])[0]))).toEqual(['1.0000,2.0000', '-3.5000,4.2500']);

    fetchImpl.mockClear();
    await store.load(['NaN,NaN']);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('splits more than 200 points into several requests', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { results: {}, pending: [] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    const keys = Array.from({ length: 450 }, (_, i) => `${i % 90}.0000,${Math.floor(i / 90)}.0000`);
    await store.load(keys);
    const sizes = fetchImpl.mock.calls.map(call => pointsOf(String((call as unknown[])[0])).length);
    expect(sizes).toEqual([200, 200, 50]);
  });

  it('keeps retrying pending points with backoff, honouring the server hint, for about 70 s', async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ data: { results: { [A]: weather(1) }, pending: [B, C], retryAfterMs: 30_000 } }))
      .mockResolvedValueOnce(jsonResponse({ data: { results: { [B]: weather(2) }, pending: [C], retryAfterMs: 5_000 } }))
      .mockResolvedValue(jsonResponse({ data: { results: {}, pending: [C], retryAfterMs: 5_000 } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch, pendingRetryMs: 5000 });

    await store.load([A, B, C]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // The server's 30 s hint wins over the 5 s base delay.
    await jest.advanceTimersByTimeAsync(29_999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(pointsOf(String(fetchImpl.mock.calls[1][0]))).toEqual([B, C]);
    expect(store.get(B)?.temp).toBe(2);
    // Backoff (10 s, then 20 s) continues for C, capped by the ~70 s window.
    await jest.advanceTimersByTimeAsync(10_000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(pointsOf(String(fetchImpl.mock.calls[4][0]))).toEqual([C]);
    await expect(store.whenIdle()).resolves.toBeUndefined();
  });

  it('starts the retry window at the first chunk\'s response, not after the last chunk', async () => {
    jest.useFakeTimers();
    let call = 0;
    const fetchImpl = jest.fn(async (url: string) => {
      call++;
      // Second chunk answers 40 s after the first; A stays pending throughout.
      if (call === 2) await new Promise(resolve => setTimeout(resolve, 40_000));
      return jsonResponse({ data: { results: {}, pending: pointsOf(url).includes(A) ? [A] : [] } });
    });
    const store = createTodayWeatherStore({
      date: '2026-12-06',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      maxPointsPerRequest: 1,
      pendingRetryMs: 5_000,
      pendingRetryWindowMs: 70_000
    });
    void store.load([A, B]);
    await jest.advanceTimersByTimeAsync(200_000);
    const retryTimes = fetchImpl.mock.calls.length;
    // Retries at 45, 55 and 70 s: the window counted from the first response ends at 70 s. Counted
    // from the last chunk (40 s) it would allow a fourth retry, at 110 s.
    expect(retryTimes).toBe(2 + 3);
    await expect(store.whenIdle()).resolves.toBeUndefined();
  });

  it('cancels backoff retries on dispose', async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ data: { results: {}, pending: [A], retryAfterMs: 5_000 } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch, pendingRetryMs: 5000 });
    await store.load([A]);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    store.dispose();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('whenIdle resolves only after the pending retry has finished', async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ data: { results: { [A]: weather(1) }, pending: [B] } }))
      .mockResolvedValueOnce(jsonResponse({ data: { results: { [B]: weather(2) }, pending: [] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch, pendingRetryMs: 5000 });
    let idle = false;
    void store.load([A, B]);
    void store.whenIdle().then(() => {
      idle = true;
    });
    await jest.advanceTimersByTimeAsync(4_999);
    expect(idle).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(idle).toBe(true);
    expect(store.get(B)?.temp).toBe(2);
    await expect(store.whenIdle()).resolves.toBeUndefined();
  });

  it('cancels the retry and stops notifying after dispose', async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ data: { results: {}, pending: [A] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    await store.load([A]);
    store.dispose();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('degrades to no weather on failed responses and network errors', async () => {
    const debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => {});
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ data: { results: {}, pending: [] } }, 503))
      .mockRejectedValueOnce(new Error('offline'));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch, maxPointsPerRequest: 1 });
    await expect(store.load([A, B])).resolves.toBeUndefined();
    expect(store.get(A)).toBeUndefined();
    expect(debugSpy).toHaveBeenCalled();
    debugSpy.mockRestore();
  });

  it('unsubscribe stops a listener from being called', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { results: { [A]: weather(1) }, pending: [] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    const listener = jest.fn();
    const unsubscribe = store.subscribe(A, listener);
    unsubscribe();
    await store.load([A]);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('createDailyTodayWeatherStores', () => {
  it('switches to a new store for the new UTC day and loads the points for that date', async () => {
    const fetchImpl = jest.fn(async (url: string) => {
      const date = new URL(url, 'http://localhost').searchParams.get('date');
      return jsonResponse({ data: { results: { [A]: weather(date === '2026-12-07' ? 7 : 6) }, pending: [] } });
    });
    let nowISO = '2026-12-06T23:59:00.000Z';
    const stores = createDailyTodayWeatherStores([A], { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => new Date(nowISO) });
    const first = stores.current();
    await first.whenIdle();
    expect(first.get(A)?.temp).toBe(6);
    expect(stores.current()).toBe(first);

    nowISO = '2026-12-07T00:01:00.000Z';
    const second = stores.current();
    expect(second).not.toBe(first);
    await second.whenIdle();
    expect(second.get(A)?.temp).toBe(7);
    expect(fetchImpl.mock.calls.map(call => new URL(String(call[0]), 'http://localhost').searchParams.get('date')))
      .toEqual(['2026-12-06', '2026-12-07']);
    stores.dispose();
  });

  it('keeps delivering pending retries to markers bound to the previous day\'s store', async () => {
    jest.useFakeTimers();
    let calls = 0;
    const fetchImpl = jest.fn(async (url: string) => {
      calls++;
      const date = new URL(url, 'http://localhost').searchParams.get('date');
      if (date === '2026-12-06' && calls === 1) {
        return jsonResponse({ data: { results: {}, pending: [A], retryAfterMs: 5_000 } } as BatchBody);
      }
      return jsonResponse({ data: { results: { [A]: weather(date === '2026-12-07' ? 7 : 6) }, pending: [] } });
    });
    let nowISO = '2026-12-06T23:59:58.000Z';
    const stores = createDailyTodayWeatherStores([A], {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      pendingRetryMs: 5_000,
      now: () => new Date(nowISO)
    });
    const yesterday = stores.current();
    const listener = jest.fn();
    yesterday.subscribe(A, listener);
    await jest.advanceTimersByTimeAsync(100);
    expect(yesterday.get(A)).toBeUndefined();

    nowISO = '2026-12-07T00:00:01.000Z';
    expect(stores.current()).not.toBe(yesterday);
    await jest.advanceTimersByTimeAsync(6_000);
    expect(yesterday.get(A)?.temp).toBe(6);
    expect(listener).toHaveBeenCalled();
    stores.dispose();
    await expect(yesterday.whenIdle()).resolves.toBeUndefined();
  });
});

describe('bindPopupTodayWeather', () => {
  type FakeMarker = PopupWeatherMarker & { emit: (type: 'add' | 'remove') => void; contents: string[] };

  function fakeMarker(): FakeMarker {
    const handlers: Record<string, Array<() => void>> = {};
    const contents: string[] = [];
    return {
      contents,
      on: (type, fn) => {
        (handlers[type] ??= []).push(fn);
      },
      setPopupContent: content => {
        contents.push(content);
      },
      emit: type => {
        (handlers[type] ?? []).forEach(fn => fn());
      }
    };
  }

  it('keeps updating the popup after its layer is hidden and shown again', async () => {
    let call = 0;
    const fetchImpl = jest.fn(async () => jsonResponse({
      data: { results: { [A]: weather(++call === 1 ? 10 : 20) }, pending: [] }
    }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    const marker = fakeMarker();
    const render = (): string => `temp:${store.get(A)?.temp ?? 'none'}`;
    bindPopupTodayWeather(marker, store, A, render);

    marker.emit('remove');
    await store.load([A]);
    expect(marker.contents).toEqual([]);

    marker.emit('add');
    expect(marker.contents.at(-1)).toBe('temp:10');

    await store.load([A]);
    expect(marker.contents.at(-1)).toBe('temp:20');
  });

  it('does not subscribe twice when added while already subscribed', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { results: { [A]: weather(5) }, pending: [] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    const marker = fakeMarker();
    bindPopupTodayWeather(marker, store, A, () => 'x');
    marker.emit('add');
    marker.contents.length = 0;
    await store.load([A]);
    expect(marker.contents).toHaveLength(1);
  });
});
