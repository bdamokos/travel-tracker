import {
  cloneSerializable,
  createCollectionDelta,
  serialize,
  serializesEqual,
  snapshotSharingGeometry
} from '@/app/lib/collectionDelta';
import { createTravelDataDelta, snapshotTravelData } from '@/app/lib/travelDataDelta';
import { TravelData, TravelRoute } from '@/app/types';

// The implementation before the serialization rewrite, kept as an oracle: full
// cloneSerializable snapshots and a date replacer on every compared value.
const legacySerialize = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (v instanceof Date ? v.toISOString() : v)) ?? 'null';

type Entity = { id: string } & Record<string, unknown>;

const legacyCreateCollectionDelta = (previous: Entity[], current: Entity[]) => {
  const previousMap = new Map(previous.map((item) => [item.id, item]));
  const currentMap = new Map(current.map((item) => [item.id, item]));
  const added = current.filter((item) => !previousMap.has(item.id));
  const updated = current.filter((item) => {
    const previousItem = previousMap.get(item.id);
    if (!previousItem) return false;
    return legacySerialize(previousItem) !== legacySerialize(item);
  });
  const removedIds = previous.filter((item) => !currentMap.has(item.id)).map((item) => item.id);
  const previousOrder = previous.map((item) => item.id);
  const currentOrder = current.map((item) => item.id);
  const orderChanged =
    previousOrder.length !== currentOrder.length ||
    previousOrder.some((id, index) => id !== currentOrder[index]);
  const delta: Record<string, unknown> = {};
  if (added.length > 0) delta.added = cloneSerializable(added);
  if (updated.length > 0) {
    delta.updated = cloneSerializable(updated).map((item) => {
      const previousItem = previousMap.get(item.id) as Record<string, unknown>;
      const next: Record<string, unknown> = { ...item };
      for (const key of Object.keys(previousItem)) {
        if (previousItem[key] !== undefined && previousItem[key] !== null && next[key] === undefined) {
          next[key] = null;
        } else if (previousItem[key] === null && next[key] === null) {
          delete next[key];
        }
      }
      return next;
    });
  }
  if (removedIds.length > 0) delta.removedIds = removedIds;
  if (orderChanged) delta.order = currentOrder;
  return Object.keys(delta).length > 0 ? delta : undefined;
};

const makePoints = (seed: number, count: number): [number, number][] =>
  Array.from({ length: count }, (_, index) => [seed + 1 + index * 0.001, -seed - 1 - index * 0.002]);

const makeRoute = (index: number): TravelRoute => ({
  id: `route-${index}`,
  from: `From ${index}`,
  to: `To ${index}`,
  fromCoords: [index, index + 1],
  toCoords: [index + 2, index + 3],
  transportType: index % 2 === 0 ? 'train' : 'plane',
  date: new Date(Date.UTC(2026, 0, index + 1)),
  notes: index % 3 === 0 ? null as unknown as string : `notes ${index}`,
  privateNotes: undefined,
  costTrackingLinks: [{ expenseId: `exp-${index}`, description: 'Ticket' }],
  routePoints: makePoints(index, 500),
  subRoutes: index % 4 === 0
    ? [
        {
          id: `route-${index}-a`,
          from: 'A',
          to: 'B',
          fromCoords: [0, 0],
          toCoords: [1, 1],
          transportType: 'bus',
          date: new Date(Date.UTC(2026, 0, index + 1)),
          routePoints: makePoints(index + 100, 200)
        }
      ]
    : undefined
} as TravelRoute);

const makeTrip = (): TravelData => ({
  id: 'trip-1',
  title: 'Trip',
  description: 'Description',
  startDate: new Date(Date.UTC(2026, 0, 1)),
  endDate: new Date(Date.UTC(2026, 1, 1)),
  instagramUsername: 'traveller',
  locations: Array.from({ length: 12 }, (_, index) => ({
    id: `loc-${index}`,
    name: `Place ${index}`,
    coordinates: [index, -index] as [number, number],
    date: new Date(Date.UTC(2026, 0, index + 1)),
    endDate: index % 2 === 0 ? new Date(Date.UTC(2026, 0, index + 2)) : undefined,
    notes: index % 5 === 0 ? (null as unknown as string) : `note ${index}`,
    instagramPosts: [{ id: `ig-${index}`, url: `https://instagram.com/p/${index}`, caption: '' }],
    costTrackingLinks: []
  })),
  routes: Array.from({ length: 10 }, (_, index) => makeRoute(index)),
  accommodations: []
});

type Edit = { name: string; apply: (trip: TravelData) => TravelData };

const edits: Edit[] = [
  { name: 'no change', apply: (trip) => ({ ...trip }) },
  { name: 'title change', apply: (trip) => ({ ...trip, title: 'New title' }) },
  { name: 'start date change', apply: (trip) => ({ ...trip, startDate: new Date(Date.UTC(2025, 11, 31)) }) },
  {
    name: 'route note edit (immutable)',
    apply: (trip) => ({
      ...trip,
      routes: trip.routes.map((route, index) => (index === 3 ? { ...route, notes: 'edited' } : route))
    })
  },
  {
    name: 'route field removed',
    apply: (trip) => ({
      ...trip,
      routes: trip.routes.map((route, index) => {
        if (index !== 1) return route;
        const next = { ...route } as Record<string, unknown>;
        delete next.notes;
        return next as unknown as TravelRoute;
      })
    })
  },
  {
    name: 'stored null left unchanged on a changed route',
    apply: (trip) => ({
      ...trip,
      routes: trip.routes.map((route, index) => (index === 0 ? { ...route, duration: '2h' } : route))
    })
  },
  {
    name: 'geometry replaced',
    apply: (trip) => ({
      ...trip,
      routes: trip.routes.map((route, index) =>
        index === 2 ? { ...route, routePoints: makePoints(999, 300) } : route
      )
    })
  },
  {
    name: 'geometry replaced with an equal copy',
    apply: (trip) => ({
      ...trip,
      routes: trip.routes.map((route) => ({ ...route, routePoints: route.routePoints?.map((p) => [...p] as [number, number]) }))
    })
  },
  {
    name: 'sub-route geometry replaced',
    apply: (trip) => ({
      ...trip,
      routes: trip.routes.map((route, index) =>
        index === 4 && route.subRoutes
          ? { ...route, subRoutes: route.subRoutes.map((sub) => ({ ...sub, routePoints: makePoints(7, 3) })) }
          : route
      )
    })
  },
  {
    name: 'geometry removed',
    apply: (trip) => ({
      ...trip,
      routes: trip.routes.map((route, index) => (index === 5 ? { ...route, routePoints: undefined } : route))
    })
  },
  {
    name: 'location in-place mutation of a post list',
    apply: (trip) => {
      // Legacy editor code mutated location objects in place; the snapshot must still see it.
      trip.locations[2].instagramPosts = [
        ...(trip.locations[2].instagramPosts || []),
        { id: 'ig-new', url: 'https://instagram.com/p/new', caption: 'new' }
      ];
      return { ...trip, locations: [...trip.locations] };
    }
  },
  {
    name: 'location date changed in place',
    apply: (trip) => {
      (trip.locations[1].date as Date).setUTCDate(20);
      return { ...trip };
    }
  },
  {
    name: 'added, removed and reordered',
    apply: (trip) => ({
      ...trip,
      locations: [
        ...trip.locations.slice(1).reverse(),
        { id: 'loc-new', name: 'New', coordinates: [5, 5], date: new Date(Date.UTC(2026, 3, 1)) }
      ],
      routes: [makeRoute(42), ...trip.routes.filter((route) => route.id !== 'route-7')]
    })
  }
];

describe('collection delta serialization rewrite', () => {
  it('serialize matches the legacy date replacer byte for byte', () => {
    const trip = makeTrip();
    expect(serialize(trip)).toBe(legacySerialize(trip));
    expect(serialize(undefined)).toBe(legacySerialize(undefined));
    expect(serialize(new Date(0))).toBe(legacySerialize(new Date(0)));
  });

  it('serializesEqual agrees with comparing full serializations', () => {
    const trip = makeTrip();
    const snapshot = snapshotTravelData(trip);
    for (const edit of edits) {
      const current = edit.apply(snapshotTravelData(trip));
      for (const route of current.routes) {
        const previousRoute = snapshot.routes.find((candidate) => candidate.id === route.id);
        if (!previousRoute) continue;
        expect(serializesEqual(previousRoute, route)).toBe(
          legacySerialize(previousRoute) === legacySerialize(route)
        );
      }
    }
    expect(serializesEqual({ routePoints: '\u0000shared-array' }, { routePoints: [] })).toBe(false);
  });

  it('snapshot shares geometry arrays but copies everything else', () => {
    const trip = makeTrip();
    const snapshot = snapshotTravelData(trip);
    expect(snapshot).toEqual(trip);
    expect(snapshot.routes[0]).not.toBe(trip.routes[0]);
    expect(snapshot.routes[0].routePoints).toBe(trip.routes[0].routePoints);
    expect(snapshot.routes[0].subRoutes?.[0]).not.toBe(trip.routes[0].subRoutes?.[0]);
    expect(snapshot.routes[0].subRoutes?.[0].routePoints).toBe(trip.routes[0].subRoutes?.[0].routePoints);
    expect(snapshot.locations[0].date).toBeInstanceOf(Date);
    expect(snapshot.locations[0].date).not.toBe(trip.locations[0].date);
    expect(snapshot.locations[0].instagramPosts).not.toBe(trip.locations[0].instagramPosts);
    expect(snapshotSharingGeometry({ list: [1, [2]] })).toEqual({ list: [1, [2]] });
  });

  it.each(edits.map((edit) => [edit.name, edit] as const))(
    'produces the same delta as the legacy implementation: %s',
    (_name, edit) => {
      const base = makeTrip();
      // The editor works on live state; the last-saved snapshot comes from that state.
      const live = snapshotTravelData(base);
      const legacySnapshot = cloneSerializable(live);
      const snapshot = snapshotTravelData(live);
      const current = edit.apply(live);

      const routesDelta = createCollectionDelta(snapshot.routes, current.routes);
      const legacyRoutesDelta = legacyCreateCollectionDelta(
        legacySnapshot.routes as unknown as Entity[],
        current.routes as unknown as Entity[]
      );
      expect(routesDelta).toEqual(legacyRoutesDelta);

      const locationsDelta = createCollectionDelta(snapshot.locations, current.locations);
      const legacyLocationsDelta = legacyCreateCollectionDelta(
        legacySnapshot.locations as unknown as Entity[],
        current.locations as unknown as Entity[]
      );
      expect(locationsDelta).toEqual(legacyLocationsDelta);

      // Wire format is what the server sees.
      const delta = createTravelDataDelta(snapshot, current);
      expect(JSON.stringify(delta)).toBe(
        JSON.stringify(
          (() => {
            const legacy: Record<string, unknown> = {};
            for (const key of ['title', 'description', 'startDate', 'endDate', 'instagramUsername'] as const) {
              if (legacySerialize(legacySnapshot[key]) !== legacySerialize(current[key])) legacy[key] = current[key];
            }
            if (legacyLocationsDelta) legacy.locations = legacyLocationsDelta;
            if (legacyRoutesDelta) legacy.routes = legacyRoutesDelta;
            return Object.keys(legacy).length > 0 ? legacy : null;
          })()
        )
      );
    }
  );

  it('delta payload does not alias geometry of the live state', () => {
    const live = makeTrip();
    const snapshot = snapshotTravelData(live);
    const current = {
      ...live,
      routes: live.routes.map((route, index) => (index === 0 ? { ...route, notes: 'x' } : route))
    };
    const delta = createCollectionDelta(snapshot.routes, current.routes);
    expect(delta?.updated?.[0].routePoints).toEqual(current.routes[0].routePoints);
    expect(delta?.updated?.[0].routePoints).not.toBe(current.routes[0].routePoints);
  });
});
