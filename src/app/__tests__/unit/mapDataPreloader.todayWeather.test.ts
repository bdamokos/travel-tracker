/**
 * @jest-environment node
 */

jest.mock('server-only', () => ({}));
jest.mock('@/app/services/wikipediaService', () => ({
  wikipediaService: { getLocationData: jest.fn(async () => null) }
}));
jest.mock('@/app/services/weatherService', () => ({
  UpstreamQuotaExhaustedError: jest.requireActual('@/app/services/weatherService').UpstreamQuotaExhaustedError,
  weatherService: {
    getTodayWeatherBatch: jest.fn(async () => ({ date: '', results: {}, pending: [], unavailable: [] })),
    getWeatherForLocation: jest.fn(async () => null)
  }
}));
jest.mock('@/app/lib/unifiedDataService', () => ({
  listAllTrips: jest.fn(async () => []),
  loadUnifiedTripData: jest.fn(async () => null)
}));

import { precalculateMapDynamicData } from '@/app/lib/mapDataPreloader';
import { UpstreamQuotaExhaustedError, weatherService } from '@/app/services/weatherService';
import { wikipediaService } from '@/app/services/wikipediaService';
import { Location } from '@/app/types';

function target(id: string, coordinates: [number, number]): { tripId: string; location: Location } {
  return {
    tripId: 'trip',
    location: { id, name: id, coordinates, date: new Date(), endDate: new Date() } as Location
  };
}

describe('precalculateMapDynamicData today weather warm-up', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('leaves out-of-range coordinates out of the batched warm-up', async () => {
    await precalculateMapDynamicData([
      target('ok', [47.5, 19.04]),
      target('bad-lat', [95, 10]),
      target('bad-lon', [10, 200]),
      target('also-ok', [-33.45, -70.66])
    ] as never);
    const batchMock = weatherService.getTodayWeatherBatch as jest.Mock;
    expect(batchMock).toHaveBeenCalledTimes(1);
    expect(batchMock.mock.calls[0][0]).toEqual([[47.5, 19.04], [-33.45, -70.66]]);
  });

  it('warms Wikipedia without waiting for the weather warm-up', async () => {
    const batchMock = weatherService.getTodayWeatherBatch as jest.Mock;
    let releaseWeather: () => void = () => {};
    batchMock.mockImplementationOnce(() => new Promise(resolve => {
      releaseWeather = () => resolve({ date: '', results: {}, pending: [], unavailable: [] });
    }));
    const wikiMock = wikipediaService.getLocationData as jest.Mock;
    wikiMock.mockClear();
    const run = precalculateMapDynamicData([
      target('a', [1, 1]),
      target('b', [2, 2]),
      target('c', [3, 3])
    ] as never);
    for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(wikiMock).toHaveBeenCalledTimes(3);
    expect(weatherService.getWeatherForLocation).not.toHaveBeenCalled();
    releaseWeather();
    await run;
  });

  it('stops the stay warm-up loop once the upstream budget is exhausted', async () => {
    const stayMock = weatherService.getWeatherForLocation as jest.Mock;
    stayMock.mockReset();
    stayMock.mockRejectedValueOnce(new UpstreamQuotaExhaustedError('day'));
    stayMock.mockResolvedValue(null);
    await precalculateMapDynamicData([
      target('a', [1, 1]),
      target('b', [2, 2]),
      target('c', [3, 3])
    ] as never);
    expect(stayMock).toHaveBeenCalledTimes(1);
  });
});
