/**
 * @jest-environment node
 */

import { NextRequest } from 'next/server';

import { GET } from '@/app/api/weather/[...params]/route';
import { UpstreamQuotaExhaustedError } from '@/app/services/weatherService';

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

describe('weather routes under upstream quota exhaustion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['date', 'lat=1&lon=2&date=2026-06-01', 'getWeatherForDateWithFreshness'],
    ['location', 'lat=1&lon=2&start=2026-06-01&end=2026-06-03', 'getWeatherForLocation'],
    ['forecast', 'lat=1&lon=2&days=7', 'getWeatherForecast'],
  ])('answers /%s with an uncached 503 + Retry-After', async (path, query, method) => {
    mockWeatherService[method].mockRejectedValue(new UpstreamQuotaExhaustedError('hour'));
    const response = await call(path, query);
    expect(response.status).toBe(503);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('never shares an empty /location result through the CDN', async () => {
    mockWeatherService.getWeatherForLocation.mockResolvedValue({
      locationId: 'x', startDate: '2026-06-01', endDate: '2026-06-03', dailyWeather: [], summary: {},
    });
    const response = await call('location', 'lat=1&lon=2&start=2026-06-01&end=2026-06-03');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('never shares an empty /forecast result through the CDN', async () => {
    mockWeatherService.getWeatherForecast.mockResolvedValue([]);
    const response = await call('forecast', 'lat=1&lon=2&days=7');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('never shares a stale /location fallback through the CDN', async () => {
    mockWeatherService.getWeatherForLocation.mockResolvedValue({
      locationId: 'x', startDate: '2026-06-01', endDate: '2026-06-01', dailyWeather: [{ date: '2026-06-01' }], summary: {}, servedStale: true,
    });
    const response = await call('location', 'lat=1&lon=2&start=2026-06-01&end=2026-06-01');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('never shares a stale /date fallback through the CDN', async () => {
    mockWeatherService.getWeatherForDateWithFreshness.mockResolvedValue({ weather: { date: '2026-06-01' }, servedStale: true });
    const response = await call('date', 'lat=1&lon=2&date=2026-06-01');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ success: true, data: { dailyWeather: [{ date: '2026-06-01' }] } });
  });

  it('keeps public caching for non-empty /location results', async () => {
    mockWeatherService.getWeatherForLocation.mockResolvedValue({
      locationId: 'x', startDate: '2026-06-01', endDate: '2026-06-01', dailyWeather: [{ date: '2026-06-01' }], summary: {},
    });
    const response = await call('location', 'lat=1&lon=2&start=2026-06-01&end=2026-06-01');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=7200, stale-while-revalidate=86400');
  });
});
