import { buildAdminCalendarTrip, buildPublicCalendarTrip } from '@/app/lib/calendarPrivacy';
import type { Trip } from '@/app/types';

const buildTrip = (): Trip =>
  ({
    id: 'trip-1',
    title: 'Calendar trip',
    description: 'Description',
    startDate: '2026-01-01',
    endDate: '2026-01-05',
    isArchived: false,
    costData: { expenses: [{ id: 'SENTINEL_COST' }] },
    travelData: { routes: 'SENTINEL_FULL_TRAVEL_DATA' },
    locations: [{ id: 'loc-1', name: 'Paris', coordinates: [48.85, 2.35], date: '2026-01-01' }],
    routes: [
      {
        id: 'route-1',
        type: 'train',
        transportType: 'train',
        from: 'Paris',
        to: 'Lyon',
        date: '2026-01-02',
        departureTime: '2026-01-02T08:00:00.000Z',
        arrivalTime: '2026-01-02T10:00:00.000Z',
        useManualRoutePoints: true,
        routePoints: [[48.85, 2.35], [45.76, 4.83]],
        costTrackingLinks: [{ expenseId: 'SENTINEL_ROUTE_COST_LINK' }],
        subRoutes: [
          {
            id: 'segment-1',
            type: 'train',
            from: 'Paris',
            to: 'Lyon',
            routePoints: [[48.85, 2.35], [45.76, 4.83]],
            costTrackingLinks: [{ expenseId: 'SENTINEL_SEGMENT_COST_LINK' }],
          },
        ],
      },
    ],
    accommodations: [],
  }) as unknown as Trip;

describe('calendar view models', () => {
  it('never passes route geometry to the public calendar', () => {
    const result = buildPublicCalendarTrip(buildTrip());
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain('routePoints');
    expect(serialized).not.toContain('useManualRoutePoints');
    expect(result.routes[0]).toMatchObject({ id: 'route-1', from: 'Paris', to: 'Lyon' });
    expect(result.routes[0].subRoutes?.[0]).toMatchObject({ id: 'segment-1', from: 'Paris', to: 'Lyon' });
  });

  it('keeps route timing for planning mode but drops geometry, cost links and stored trip extras', () => {
    const result = buildAdminCalendarTrip(buildTrip());
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain('routePoints');
    expect(serialized).not.toContain('SENTINEL');
    expect(Object.keys(result).sort()).toEqual(
      ['accommodations', 'description', 'endDate', 'id', 'isArchived', 'locations', 'routes', 'startDate', 'title'].sort()
    );
    expect(result.routes[0]).toEqual({
      id: 'route-1',
      type: 'train',
      transportType: 'train',
      from: 'Paris',
      to: 'Lyon',
      date: '2026-01-02',
      departureTime: '2026-01-02T08:00:00.000Z',
      arrivalTime: '2026-01-02T10:00:00.000Z',
      subRoutes: [{ id: 'segment-1', type: 'train', from: 'Paris', to: 'Lyon' }],
    });
    expect(result.locations).toEqual(buildTrip().locations);
  });
});
