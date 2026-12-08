import { findLocationsNeedingWikipedia, scheduleWikipediaRefreshForSavedLocations } from '@/app/lib/wikipediaSaveRefresh';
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
});
