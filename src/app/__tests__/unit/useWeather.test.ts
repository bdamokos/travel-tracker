import { act, renderHook } from '@testing-library/react';
import { useWeather, WEATHER_UNAVAILABLE_MAX_RETRIES } from '@/app/hooks/useWeather';
import { Location } from '@/app/types';

type FakeResponse = { status: number; headers: Headers; json: () => Promise<unknown> };

function response(status: number, body: unknown, headers: Record<string, string> = {}): FakeResponse {
  return { status, headers: new Headers(headers), json: async () => body };
}

const todayISO = new Date().toISOString().slice(0, 10);
const location = {
  id: 'loc-1',
  name: 'Paris',
  coordinates: [48.8566, 2.3522],
  date: new Date(`${todayISO}T12:00:00.000Z`),
  endDate: new Date(`${todayISO}T12:00:00.000Z`)
} as unknown as Location;

const rangeSummary = {
  locationId: 'loc-1',
  startDate: todayISO,
  endDate: todayISO,
  dailyWeather: [{ date: todayISO }],
  summary: { averageTemp: 12, totalPrecipitation: 0, predominantCondition: 'Clear sky' }
};
const stillWorking = (): FakeResponse =>
  response(503, { success: false, error: 'Weather data is still being fetched; retry shortly' }, { 'Retry-After': '10' });

const originalFetch = global.fetch;

function calledUrls(mock: jest.Mock): string[] {
  return mock.mock.calls.map(call => String(call[0]));
}

describe('useWeather', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;
  });

  it('retries the range after Retry-After on 503 and keeps loading meanwhile', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(stillWorking())
      .mockResolvedValueOnce(response(200, { success: true, data: rangeSummary }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const { result } = renderHook(() => useWeather(location));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(100);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBeNull();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    expect(calledUrls(fetchMock).every(url => url.startsWith('/api/weather/location?'))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.data).toEqual(rangeSummary);
  });

  it('reports an error after bounded retries and never substitutes today\'s weather for the range', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/weather/date')) {
        return response(200, { success: true, data: { dailyWeather: [{ date: todayISO }] } });
      }
      return stillWorking();
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { result } = renderHook(() => useWeather(location));
    for (let step = 0; step < 10; step++) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(WEATHER_UNAVAILABLE_MAX_RETRIES + 1);
    expect(calledUrls(fetchMock).some(url => url.startsWith('/api/weather/date'))).toBe(false);
    expect(result.current.data).toBeNull();
    expect(result.current.error).toBe('Weather data is still being fetched; retry shortly');
    expect(result.current.loading).toBe(false);
  });

  it('stops retrying and reports unavailable when the server asks to wait longer than a popup should', async () => {
    const quotaSpent = (): FakeResponse =>
      response(503, { success: false, error: 'Weather is temporarily unavailable' }, { 'Retry-After': '300' });
    const fetchMock = jest.fn(async () => quotaSpent());
    global.fetch = fetchMock as unknown as typeof fetch;

    const { result } = renderHook(() => useWeather(location));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(100);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBe('Weather is temporarily unavailable');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(120_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never starts a request queued before an immediate unmount', async () => {
    const fetchMock = jest.fn(async () => stillWorking());
    global.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = renderHook(() => useWeather(location));
    unmount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops retrying when unmounted during the Retry-After wait', async () => {
    const fetchMock = jest.fn(async () => stillWorking());
    global.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = renderHook(() => useWeather(location));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(100);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shows the stay weather before today\'s extra request finishes, then merges today in', async () => {
    const pastLocation = {
      ...location,
      date: new Date('2025-03-01T12:00:00.000Z'),
      endDate: new Date('2025-03-03T12:00:00.000Z')
    } as unknown as Location;
    const pastSummary = { ...rangeSummary, startDate: '2025-03-01', endDate: '2025-03-03', dailyWeather: [{ date: '2025-03-01' }] };
    let releaseToday: () => void = () => {};
    const todayGate = new Promise<void>(resolve => {
      releaseToday = resolve;
    });
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/weather/date')) {
        await todayGate;
        return response(200, { success: true, data: { dailyWeather: [{ date: todayISO }] } });
      }
      return response(200, { success: true, data: pastSummary });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { result } = renderHook(() => useWeather(pastLocation));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(100);
    });
    expect(calledUrls(fetchMock).some(url => url.startsWith('/api/weather/date'))).toBe(true);
    expect(result.current.data).toEqual(pastSummary);
    expect(result.current.loading).toBe(false);

    await act(async () => {
      releaseToday();
      await jest.advanceTimersByTimeAsync(100);
    });
    expect(result.current.data?.dailyWeather.map(d => d.date)).toEqual(['2025-03-01', todayISO]);
  });
});
