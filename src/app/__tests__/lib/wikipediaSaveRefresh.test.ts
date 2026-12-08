import {
  collectTripLocations,
  configureWikipediaSaveRefreshForTests,
  findLocationsNeedingWikipedia,
  scheduleWikipediaRefreshForSavedLocations,
} from '@/app/lib/wikipediaSaveRefresh';
import type { Location } from '@/app/types';

const location = (overrides: Partial<Location>): Location =>
  ({ id: 'id', name: 'Paris', coordinates: [48.85, 2.35], date: new Date('2026-01-01'), ...overrides }) as Location;

describe('save-time Wikipedia refresh', () => {
  it('selects only new or changed locations', () => {
    const previous = [location({ id: 'a' }), location({ id: 'b', name: 'Lyon', coordinates: [45.76, 4.83] })];
    const next = [
      location({ id: 'a' }),
      location({ id: 'b', name: 'Lyon', coordinates: [45.76, 4.83], wikipediaRef: 'Lyon' }),
      location({ id: 'c', name: 'Nice', coordinates: [43.7, 7.26] }),
      location({ id: 'd', name: 'Nice', coordinates: [43.7, 7.26] }),
      location({ id: 'e', name: '', coordinates: [1, 2] }),
      location({ id: 'f', name: 'No coords', coordinates: undefined as unknown as [number, number] }),
    ];

    const targets = findLocationsNeedingWikipedia(previous, next);

    expect(targets.map(target => target.id)).toEqual(['b', 'c']);
    expect(targets[0].wikipediaRef).toBe('Lyon');
  });

  it('does nothing under tests so saves never reach Wikipedia', () => {
    expect(scheduleWikipediaRefreshForSavedLocations([], [location({ id: 'new' })])).toBe(0);
  });

  describe('when enabled', () => {
    const waitFor = async (condition: () => boolean): Promise<void> => {
      for (let i = 0; i < 200 && !condition(); i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(condition()).toBe(true);
    };

    afterEach(() => {
      configureWikipediaSaveRefreshForTests();
    });

    it('retries a failed or empty fetch a bounded number of times', async () => {
      const calls: string[] = [];
      const results: Array<unknown> = [null, new Error('429'), { title: 'Paris' }];
      const fetchLocation = jest.fn(async (target: Location) => {
        calls.push(target.name);
        const result = results.shift();
        if (result instanceof Error) throw result;
        return result;
      });
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      configureWikipediaSaveRefreshForTests({ enabled: true, fetchLocation, delayBetweenLocationsMs: 0, retryDelaysMs: [40, 1] });

      expect(scheduleWikipediaRefreshForSavedLocations([], [location({ id: 'p' })])).toBe(1);
      await waitFor(() => calls.length === 1);
      // While the retry is pending, another save does not queue a duplicate.
      expect(scheduleWikipediaRefreshForSavedLocations([], [location({ id: 'p' })])).toBe(0);
      await waitFor(() => calls.length === 3);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(calls).toHaveLength(3);
    });

    it('gives up after the last retry', async () => {
      const fetchLocation = jest.fn(async () => null);
      configureWikipediaSaveRefreshForTests({ enabled: true, fetchLocation, delayBetweenLocationsMs: 0, retryDelaysMs: [1, 1] });

      scheduleWikipediaRefreshForSavedLocations([], [location({ id: 'p' })]);
      await waitFor(() => fetchLocation.mock.calls.length === 3);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(fetchLocation).toHaveBeenCalledTimes(3);
    });
  });

  it('collects direct and legacy day locations', () => {
    const collected = collectTripLocations({
      locations: [location({ id: 'a' })],
      days: [{ locations: [location({ id: 'b', name: 'Lyon' })] }, {}],
    });
    expect(collected.map(item => item.id)).toEqual(['a', 'b']);
    expect(collectTripLocations(undefined)).toEqual([]);
  });
});
