import { dateReviver } from '@/app/lib/jsonDateReviver';
import { buildTravelItemsSummary } from '@/app/lib/travelItemsSummary';

describe('buildTravelItemsSummary route dates', () => {
  it('keeps legacy departure times that dateReviver turned into Dates', () => {
    // Stored the way legacy trips are, then parsed the way loadUnifiedTripData parses them.
    const stored = JSON.stringify({
      id: 'trip-1',
      title: 'Trip',
      routes: [
        {
          id: 'route-1',
          from: 'Paris',
          to: 'Lyon',
          type: 'train',
          departureTime: '2024-01-05T08:30:00.000Z',
          subRoutes: [
            { id: 'route-1-a', from: 'Paris', to: 'Dijon', type: 'train', departureTime: '2024-01-05T08:30:00.000Z' },
          ],
        },
      ],
    });
    const trip = JSON.parse(stored, dateReviver);
    expect(trip.routes[0].departureTime).toBeInstanceOf(Date);

    const summary = buildTravelItemsSummary(trip);
    const roundTripped = JSON.parse(JSON.stringify(summary));

    expect(summary.routes[0].departureTime).toBe('2024-01-05T08:30:00.000Z');
    expect(summary.routes[0].subRoutes?.[0].departureTime).toBe('2024-01-05T08:30:00.000Z');
    expect(roundTripped.routes[0].departureTime).toBe('2024-01-05T08:30:00.000Z');
  });

  it('serialises route dates to ISO strings, keeps strings and null, and drops invalid dates', () => {
    const summary = buildTravelItemsSummary({
      id: 'trip-1',
      title: 'Trip',
      routes: [
        { id: 'a', from: 'A', to: 'B', date: new Date('2024-02-01T00:00:00.000Z') },
        { id: 'b', from: 'B', to: 'C', date: '2024-02-02', departureTime: '09:15' },
        { id: 'c', from: 'C', to: 'D', date: null, departureTime: null },
        { id: 'd', from: 'D', to: 'E', date: new Date('invalid'), departureTime: new Date('invalid') },
      ],
    });

    expect(summary.routes.map(route => [route.date, route.departureTime])).toEqual([
      ['2024-02-01T00:00:00.000Z', undefined],
      ['2024-02-02', '09:15'],
      [null, null],
      [undefined, undefined],
    ]);
    expect(summary.routes[3]).not.toHaveProperty('date');
    expect(summary.routes[3]).not.toHaveProperty('departureTime');
  });
});
