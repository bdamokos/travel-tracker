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

const weatherRow = { date: '2026-06-01', temperature: { average: 12 }, conditions: { icon: '☀️' } };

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
    ['missing points', 'date=2026-06-01'],
    ['empty points', 'date=2026-06-01&points='],
    ['incomplete pair', 'date=2026-06-01&points=1'],
    ['extra component', 'date=2026-06-01&points=1,2,3'],
    ['trailing separator', 'date=2026-06-01&points=1,2;'],
    ['latitude out of range', 'date=2026-06-01&points=91,2'],
    ['longitude out of range', 'date=2026-06-01&points=1,181'],
    ['non-numeric coordinate', 'date=2026-06-01&points=1,abc'],
    ['exponent notation', 'date=2026-06-01&points=1e1,2'],
    ['whitespace', 'date=2026-06-01&points=1, 2'],
  ])('rejects %s with 400', async (_label, query) => {
    const response = await GET(buildRequest(query));
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mockWeatherService.getTodayWeatherBatch).not.toHaveBeenCalled();
  });

  it('rejects more than 200 points', async () => {
    const points = Array.from({ length: 201 }, (_, i) => `${i % 90},${i % 180}`).join(';');
    const response = await GET(buildRequest(`date=2026-06-01&points=${encodeURIComponent(points)}`));
    expect(response.status).toBe(400);
    expect(mockWeatherService.getTodayWeatherBatch).not.toHaveBeenCalled();
  });

  it('accepts 200 points and returns a CDN-cacheable complete response', async () => {
    mockWeatherService.getTodayWeatherBatch.mockResolvedValue({
      date: '2026-06-01',
      results: { '1.0000,2.0000': weatherRow },
      pending: [],
      unavailable: [],
    });
    const points = Array.from({ length: 200 }, (_, i) => `${i % 90},${i % 180}`).join(';');
    const response = await GET(buildRequest(`date=2026-06-01&points=${encodeURIComponent(points)}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=1800, stale-while-revalidate=3600');
    const body = await response.json();
    expect(body).toEqual({
      success: true,
      data: { date: '2026-06-01', results: { '1.0000,2.0000': weatherRow }, pending: [], unavailable: [] },
    });
    const [passedPoints, options] = mockWeatherService.getTodayWeatherBatch.mock.calls[0];
    expect(passedPoints).toHaveLength(200);
    expect(passedPoints[1]).toEqual([1, 1]);
    expect(options.date).toBeInstanceOf(Date);
    expect(options.deadlineMs).toBe(20_000);
  });

  it('marks partial responses as no-store', async () => {
    mockWeatherService.getTodayWeatherBatch.mockResolvedValue({
      date: '2026-06-01',
      results: {},
      pending: ['1.0000,2.0000'],
      unavailable: [],
    });
    const response = await GET(buildRequest('date=2026-06-01&points=1,2'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('marks responses with unavailable points as no-store', async () => {
    mockWeatherService.getTodayWeatherBatch.mockResolvedValue({
      date: '2026-06-01',
      results: {},
      pending: [],
      unavailable: ['1.0000,2.0000'],
    });
    const response = await GET(buildRequest('date=2026-06-01&points=1,2'));
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('returns 500 without caching when the service throws', async () => {
    mockWeatherService.getTodayWeatherBatch.mockRejectedValue(new Error('boom'));
    const response = await GET(buildRequest('date=2026-06-01&points=1,2'));
    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
});
