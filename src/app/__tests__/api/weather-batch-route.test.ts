/**
 * @jest-environment node
 */

import { NextRequest } from 'next/server';

import { GET } from '@/app/api/weather/batch/route';

jest.mock('@/app/services/weatherService', () => {
  const actual = jest.requireActual('@/app/services/weatherService');
  return {
    ...actual,
    weatherService: {
      getTodayWeatherBatch: jest.fn(),
    },
  };
});

const { weatherService: mockWeatherService } = jest.requireMock('@/app/services/weatherService');

const buildRequest = (query: string): NextRequest =>
  new NextRequest(`http://localhost/api/weather/batch?${query}`);

const TODAY = new Date().toISOString().slice(0, 10);
const DAY_MS = 24 * 60 * 60 * 1000;
const utcDay = (offsetDays: number): string => new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);

const weatherRow = { date: TODAY, temperature: { average: 12 }, conditions: { icon: '☀️' } };

describe('GET /api/weather/batch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['missing date', 'points=1,2'],
    ['invalid date', 'date=2026-02-30&points=1,2'],
    ['missing points', `date=${TODAY}`],
    ['empty points', `date=${TODAY}&points=`],
    ['incomplete pair', `date=${TODAY}&points=1`],
    ['extra component', `date=${TODAY}&points=1,2,3`],
    ['trailing separator', `date=${TODAY}&points=1,2;`],
    ['latitude out of range', `date=${TODAY}&points=91,2`],
    ['longitude out of range', `date=${TODAY}&points=1,181`],
    ['non-numeric coordinate', `date=${TODAY}&points=1,abc`],
    ['exponent notation', `date=${TODAY}&points=1e1,2`],
    ['whitespace', `date=${TODAY}&points=1, 2`],
  ])('rejects %s with 400', async (_label, query) => {
    const response = await GET(buildRequest(query));
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mockWeatherService.getTodayWeatherBatch).not.toHaveBeenCalled();
  });

  it.each([
    ['ten years ahead', utcDay(3650)],
    ['two days ahead', utcDay(2)],
    ['two days ago', utcDay(-2)],
    ['far past', '2000-01-01'],
  ])('rejects a date %s with 400 before any weather work', async (_label, date) => {
    const response = await GET(buildRequest(`date=${date}&points=1,2`));
    expect(response.status).toBe(400);
    expect(mockWeatherService.getTodayWeatherBatch).not.toHaveBeenCalled();
  });

  it.each([-1, 0, 1])('accepts UTC today %+d day', async offset => {
    mockWeatherService.getTodayWeatherBatch.mockResolvedValue({ date: utcDay(offset), results: {}, pending: [], unavailable: [] });
    const response = await GET(buildRequest(`date=${utcDay(offset)}&points=1,2`));
    expect(response.status).toBe(200);
  });

  it('rejects more than 200 points', async () => {
    const points = Array.from({ length: 201 }, (_, i) => `${i % 90},${i % 180}`).join(';');
    const response = await GET(buildRequest(`date=${TODAY}&points=${encodeURIComponent(points)}`));
    expect(response.status).toBe(400);
    expect(mockWeatherService.getTodayWeatherBatch).not.toHaveBeenCalled();
  });

  it('accepts 200 points and returns a CDN-cacheable complete response', async () => {
    mockWeatherService.getTodayWeatherBatch.mockResolvedValue({
      date: TODAY,
      results: { '1.0000,2.0000': weatherRow },
      pending: [],
      unavailable: [],
    });
    const points = Array.from({ length: 200 }, (_, i) => `${i % 90},${i % 180}`).join(';');
    const response = await GET(buildRequest(`date=${TODAY}&points=${encodeURIComponent(points)}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=1800, stale-while-revalidate=3600');
    const body = await response.json();
    expect(body).toEqual({
      success: true,
      data: { date: TODAY, results: { '1.0000,2.0000': weatherRow }, pending: [], unavailable: [] },
    });
    const [passedPoints, options] = mockWeatherService.getTodayWeatherBatch.mock.calls[0];
    expect(passedPoints).toHaveLength(200);
    expect(passedPoints[1]).toEqual([1, 1]);
    expect(options.date).toBeInstanceOf(Date);
    expect(options.deadlineMs).toBe(20_000);
  });

  it('marks partial responses as no-store', async () => {
    mockWeatherService.getTodayWeatherBatch.mockResolvedValue({
      date: TODAY,
      results: {},
      pending: ['1.0000,2.0000'],
      unavailable: [],
    });
    const response = await GET(buildRequest(`date=${TODAY}&points=1,2`));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('marks responses with unavailable points as no-store', async () => {
    mockWeatherService.getTodayWeatherBatch.mockResolvedValue({
      date: TODAY,
      results: {},
      pending: [],
      unavailable: ['1.0000,2.0000'],
    });
    const response = await GET(buildRequest(`date=${TODAY}&points=1,2`));
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('marks responses that include stale rows as no-store', async () => {
    mockWeatherService.getTodayWeatherBatch.mockResolvedValue({
      date: TODAY,
      results: { '1.0000,2.0000': weatherRow },
      pending: [],
      unavailable: [],
      stale: ['1.0000,2.0000'],
    });
    const response = await GET(buildRequest(`date=${TODAY}&points=1,2`));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('returns 500 without caching when the service throws', async () => {
    mockWeatherService.getTodayWeatherBatch.mockRejectedValue(new Error('boom'));
    const response = await GET(buildRequest(`date=${TODAY}&points=1,2`));
    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
});
