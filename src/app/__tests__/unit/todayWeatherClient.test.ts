import { createTodayWeatherStore } from '@/app/lib/todayWeatherClient';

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

  it('splits more than 200 points into several requests', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { results: {}, pending: [] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    const keys = Array.from({ length: 450 }, (_, i) => `${i}.0000,0.0000`);
    await store.load(keys);
    const sizes = fetchImpl.mock.calls.map(call => pointsOf(String((call as unknown[])[0])).length);
    expect(sizes).toEqual([200, 200, 50]);
  });

  it('retries pending points exactly once after the retry delay', async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ data: { results: { a: weather(1) }, pending: ['b', 'c'] } }))
      .mockResolvedValueOnce(jsonResponse({ data: { results: { b: weather(2) }, pending: ['c'] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch, pendingRetryMs: 5000 });

    await store.load(['a', 'b', 'c']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(pointsOf(String(fetchImpl.mock.calls[1][0]))).toEqual(['b', 'c']);
    expect(store.get('b')?.temp).toBe(2);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(store.get('c')).toBeUndefined();
  });

  it('cancels the retry and stops notifying after dispose', async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ data: { results: {}, pending: ['a'] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    await store.load(['a']);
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
    await expect(store.load(['a', 'b'])).resolves.toBeUndefined();
    expect(store.get('a')).toBeUndefined();
    expect(debugSpy).toHaveBeenCalled();
    debugSpy.mockRestore();
  });

  it('unsubscribe stops a listener from being called', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { results: { a: weather(1) }, pending: [] } }));
    const store = createTodayWeatherStore({ date: '2026-12-06', fetchImpl: fetchImpl as unknown as typeof fetch });
    const listener = jest.fn();
    const unsubscribe = store.subscribe('a', listener);
    unsubscribe();
    await store.load(['a']);
    expect(listener).not.toHaveBeenCalled();
  });
});
