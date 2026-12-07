/**
 * @jest-environment node
 */

import { NextRequest } from 'next/server';

import { GET } from '@/app/api/weather/[...params]/route';

jest.mock('@/app/services/weatherService', () => {
  const actual = jest.requireActual('@/app/services/weatherService');
  return {
    ...actual,
    weatherService: {
      getWeatherForLocation: jest.fn(),
      getWeatherForDate: jest.fn(),
      getWeatherForDateWithFreshness: jest.fn(),
      getWeatherForecast: jest.fn(),
    },
  };
});

const { weatherService: mockWeatherService } = jest.requireMock('@/app/services/weatherService');

const call = (path: string, query: string) =>
  GET(new NextRequest(`http://localhost/api/weather/${path}?${query}`), {
    params: Promise.resolve({ params: [path] }),
  });

describe('weather route deadlines', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['date', 'lat=1&lon=2&date=2026-06-01', 'getWeatherForDateWithFreshness'],
    ['location', 'lat=1&lon=2&start=2026-06-01&end=2026-06-03', 'getWeatherForLocation'],
  ])('answers /%s with 503 + Retry-After when the service exceeds 25 s', async (path, query, method) => {
    mockWeatherService[method].mockReturnValue(new Promise(() => {}));
    const responsePromise = call(path, query);
    await jest.advanceTimersByTimeAsync(25_000);
    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('10');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('keeps the successful /date response unchanged when the service is fast', async () => {
    const weather = { date: '2026-06-01' };
    mockWeatherService.getWeatherForDateWithFreshness.mockResolvedValue({ weather, servedStale: false });
    const response = await call('date', 'lat=1&lon=2&date=2026-06-01');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=21600, stale-while-revalidate=86400');
    await expect(response.json()).resolves.toEqual({ success: true, data: { dailyWeather: [weather] } });
  });

  it('keeps 500 for service errors before the deadline', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockWeatherService.getWeatherForDateWithFreshness.mockRejectedValue(new Error('No weather data available'));
    const response = await call('date', 'lat=1&lon=2&date=2026-06-01');
    expect(response.status).toBe(500);
  });
});
