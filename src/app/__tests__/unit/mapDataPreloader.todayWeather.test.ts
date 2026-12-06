/**
 * @jest-environment node
 */

jest.mock('server-only', () => ({}));
jest.mock('@/app/services/wikipediaService', () => ({
  wikipediaService: { getLocationData: jest.fn(async () => null) }
}));
jest.mock('@/app/services/weatherService', () => ({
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
import { weatherService } from '@/app/services/weatherService';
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
});
