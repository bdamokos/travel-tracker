/**
 * @jest-environment node
 */

import { buildAdminMapTravelData, buildPublicMapTravelData } from '@/app/lib/mapShadowData';
import {
  buildMapArtifacts,
  DETAIL_LEVEL_SPECS,
  OVERVIEW_TOLERANCE,
  type MapGeometryPayload,
} from '@/app/lib/publicMapModel';
import {
  decodePolyline,
  encodePolyline,
  roundAndDedupe,
  simplifyDouglasPeucker,
  type LatLngTuple,
} from '@/app/lib/polyline';
import { SHADOW_LOCATION_PREFIX } from '@/app/lib/shadowConstants';
import type { UnifiedTripData } from '@/app/lib/dataMigration';
import type { ShadowTrip } from '@/app/types';

/** A wiggly line of `count` points, deterministic. */
const wigglyLine = (count: number, start: LatLngTuple = [-20, -60]): LatLngTuple[] =>
  Array.from({ length: count }, (_, i) => [
    start[0] + i * 0.0003 + Math.sin(i / 7) * 0.002 + 0.0000012345,
    start[1] + i * 0.0004 + Math.cos(i / 5) * 0.0015 + 0.0000067891,
  ]);

const parentPoints = wigglyLine(400, [-10, -70]);
const subRoutePointsA = wigglyLine(1200, [-20, -60]);
const subRoutePointsB = wigglyLine(500, [-19, -58.8]);

const trip: UnifiedTripData = {
  schemaVersion: 9,
  id: 'tripmodel',
  title: 'Model Trip',
  description: 'Trip used to test the map view model',
  startDate: '2026-06-01',
  endDate: '2026-06-20',
  createdAt: '2026-05-01T00:00:00.000Z',
  updatedAt: '2026-05-02T00:00:00.000Z',
  publicUpdates: [
    { id: 'u1', createdAt: '2026-06-02T10:00:00.000Z', message: 'Arrived in Public Town', kind: 'auto' },
    { id: 'u2', createdAt: '2026-06-03T10:00:00.000Z', message: 'Checked into Secret Spot', kind: 'auto' },
    { id: 'u3', createdAt: '2026-06-04T10:00:00.000Z', message: 'Manual note', kind: 'manual' },
  ],
  travelData: {
    instagramUsername: 'private-handle',
    locations: [
      {
        id: 'loc-1',
        name: 'Public Town',
        coordinates: [-20.1234567, -60.7654321],
        date: new Date('2026-06-01T00:00:00.000Z'),
        endDate: new Date('2026-06-03T00:00:00.000Z'),
        notes: 'Nice place',
        wikipediaRef: 'Q42',
        arrivalTime: '14:00',
        duration: 2,
        accommodationIds: ['acc-private'],
        accommodationData: 'PRIVATE-BOOKING-CODE',
        isAccommodationPublic: false,
        costTrackingLinks: [{ expenseId: 'expense-secret-1' }],
        instagramPosts: [
          { id: 'ig-1', url: 'https://www.instagram.com/p/abc/', caption: 'A post' },
          { id: 'ig-2', url: 'javascript:alert(1)', caption: 'Bad link' },
        ],
        blogPosts: [{ id: 'b-1', title: 'Blog', url: 'https://blog.example/post', excerpt: 'Excerpt' }],
      },
      {
        id: 'loc-2',
        name: 'Second Town',
        coordinates: [-18.5, -58.2],
        date: new Date('2026-06-05T00:00:00.000Z'),
        accommodationData: 'PUBLIC-ACCOMMODATION-TEXT',
        isAccommodationPublic: true,
      },
    ],
    routes: [
      {
        id: 'route-composite',
        type: 'multimodal',
        from: 'Public Town',
        to: 'Second Town',
        fromCoordinates: [-20, -60],
        toCoordinates: [-18.5, -58.2],
        departureTime: '2026-06-03T08:00:00.000Z',
        routePoints: parentPoints,
        privateNotes: 'PRIVATE-ROUTE-NOTE',
        costTrackingLinks: [{ expenseId: 'expense-secret-2' }],
        subRoutes: [
          {
            id: 'sub-a',
            type: 'bus',
            from: 'Public Town',
            to: 'Midway',
            fromCoordinates: [-20, -60],
            toCoordinates: subRoutePointsA[subRoutePointsA.length - 1],
            departureTime: '2026-06-03T08:00:00.000Z',
            routePoints: subRoutePointsA,
            privateNotes: 'PRIVATE-SUB-NOTE',
            costTrackingLinks: [{ expenseId: 'expense-secret-3' }],
          },
          {
            id: 'sub-b',
            type: 'train',
            from: 'Midway',
            to: 'Second Town',
            fromCoordinates: [-19, -58.8],
            toCoordinates: [-18.5, -58.2],
            departureTime: '2026-06-04T08:00:00.000Z',
            routePoints: subRoutePointsB,
          },
        ],
      },
      {
        id: 'route-plain',
        type: 'plane',
        from: 'Second Town',
        to: 'Far Away',
        fromCoordinates: [-18.5, -58.2],
        toCoordinates: [-12, -77],
        departureTime: '2026-06-06T08:00:00.000Z',
      },
    ],
  },
  accommodations: [
    {
      id: 'acc-private',
      name: 'Private Hotel',
      locationId: 'loc-1',
      accommodationData: 'PRIVATE-ACCOMMODATION-YAML',
      isAccommodationPublic: false,
      costTrackingLinks: [{ expenseId: 'expense-secret-4' }],
      createdAt: '2026-05-01T00:00:00.000Z',
    },
  ],
};

const shadowTrip: ShadowTrip = {
  id: 'shadow-1',
  basedOn: 'tripmodel',
  createdAt: '2026-05-03T00:00:00.000Z',
  shadowLocations: [
    {
      id: 'shadow-loc',
      name: 'Planned Place',
      coordinates: [-15, -65],
      date: new Date('2026-07-01T00:00:00.000Z'),
    },
  ],
  shadowRoutes: [],
  shadowAccommodations: [],
};

const maxDistanceToLine = (point: LatLngTuple, line: LatLngTuple[]): number => {
  let best = Infinity;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, ay] = line[i];
    const [bx, by] = line[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((point[0] - ax) * dx + (point[1] - ay) * dy) / lengthSq));
    const px = ax + t * dx - point[0];
    const py = ay + t * dy - point[1];
    best = Math.min(best, Math.sqrt(px * px + py * py));
  }
  return best;
};

describe('polyline helpers', () => {
  it('encodes the reference polyline and decodes it back', () => {
    const points: LatLngTuple[] = [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]];
    const encoded = encodePolyline(points);
    expect(encoded).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(decodePolyline(encoded)).toEqual(points);
  });

  it('round-trips arbitrary coordinates at 5-decimal precision', () => {
    const points = wigglyLine(200);
    const decoded = decodePolyline(encodePolyline(points));
    expect(decoded).toHaveLength(points.length);
    decoded.forEach((point, index) => {
      expect(Math.abs(point[0] - points[index][0])).toBeLessThanOrEqual(0.000005 + 1e-12);
      expect(Math.abs(point[1] - points[index][1])).toBeLessThanOrEqual(0.000005 + 1e-12);
    });
  });

  it('keeps every dropped point within the Douglas-Peucker tolerance and keeps the endpoints', () => {
    const points = wigglyLine(1500);
    [0.005, 0.0006, 0.0001].forEach(tolerance => {
      const simplified = simplifyDouglasPeucker(points, tolerance);
      expect(simplified.length).toBeLessThan(points.length);
      expect(simplified[0]).toEqual(points[0]);
      expect(simplified[simplified.length - 1]).toEqual(points[points.length - 1]);
      points.forEach(point => {
        expect(maxDistanceToLine(point, simplified)).toBeLessThanOrEqual(tolerance + 1e-12);
      });
    });
  });

  it('rounds to 5 decimals and drops consecutive duplicates', () => {
    expect(roundAndDedupe([[1.000001, 2.000001], [1.000002, 2.000002], [1.5, 2.5]])).toEqual([[1, 2], [1.5, 2.5]]);
    expect(roundAndDedupe([[1.000001, 2], [1.000002, 2]])).toEqual([[1, 2], [1, 2]]);
  });
});

describe('map view model', () => {
  const publicArtifacts = buildMapArtifacts(buildPublicMapTravelData(trip), 'public');
  const { page } = publicArtifacts;
  const serializedPage = JSON.stringify(page);
  const serializedGeometry = Array.from(publicArtifacts.geometry.values()).join('\n');

  it('never contains private or unused fields', () => {
    const everything = `${serializedPage}\n${serializedGeometry}`;
    [
      'PRIVATE-BOOKING-CODE',
      'PRIVATE-ROUTE-NOTE',
      'PRIVATE-SUB-NOTE',
      'PRIVATE-ACCOMMODATION-YAML',
      'PUBLIC-ACCOMMODATION-TEXT',
      'expense-secret',
      'private-handle',
      'costTrackingLinks',
      'accommodationIds',
      'accommodationData',
      'isAccommodationPublic',
      'privateNotes',
      'instagramUsername',
      '"routePoints"',
      'javascript:',
      'Private Hotel',
      'Checked into Secret Spot',
    ].forEach(fragment => {
      expect(everything).not.toContain(fragment);
    });
  });

  it('copies only allow-listed fields', () => {
    const allowedLocationKeys = new Set([
      'id', 'name', 'coordinates', 'date', 'endDate', 'notes', 'wikipediaRef',
      'instagramPosts', 'tikTokPosts', 'blogPosts',
    ]);
    page.map.locations.forEach(location => {
      Object.keys(location).forEach(key => expect(allowedLocationKeys.has(key)).toBe(true));
    });
    const allowedSegmentKeys = new Set([
      'id', 'routeId', 'routeTransportType', 'transportType', 'from', 'to', 'date',
      'fromCoords', 'toCoords', 'pointSource', 'sourcePointCount',
    ]);
    page.map.segments.forEach(segment => {
      Object.keys(segment).forEach(key => expect(allowedSegmentKeys.has(key)).toBe(true));
    });
    expect(Object.keys(page).sort()).toEqual(
      ['description', 'endDate', 'locationTimings', 'map', 'routeTimings', 'startDate', 'updates', 'variant'].sort()
    );
    expect(page.map.locations[0].instagramPosts).toEqual([
      { id: 'ig-1', url: 'https://www.instagram.com/p/abc/', caption: 'A post' },
    ]);
  });

  it('filters updates for the public page and keeps them all for admin', () => {
    expect(page.updates.map(update => update.id)).toEqual(['u1', 'u3']);
    const adminPage = buildMapArtifacts(buildAdminMapTravelData(trip, shadowTrip), 'admin').page;
    expect(adminPage.updates.map(update => update.id)).toEqual(['u1', 'u2', 'u3']);
    expect(adminPage.map.locations.map(location => location.name)).toContain(`${SHADOW_LOCATION_PREFIX} Planned Place`);
    expect(serializedPage).not.toContain(SHADOW_LOCATION_PREFIX);
  });

  it('draws leaf segments only, never the parent geometry of composite routes', () => {
    expect(page.map.segments.map(segment => `${segment.routeId}/${segment.id}`)).toEqual([
      'route-composite/sub-a',
      'route-composite/sub-b',
      'route-plain/route-plain',
    ]);
    expect(page.map.segments[2].pointSource).toBe('endpoint-fallback');
    expect(page.map.overview).toHaveLength(3);

    const parentStart = encodePolyline([parentPoints[0]]);
    const allLines = [
      ...page.map.overview,
      ...Array.from(publicArtifacts.geometry.values()).flatMap(json => (JSON.parse(json) as MapGeometryPayload).lines),
    ].filter((line): line is string => typeof line === 'string');
    allLines.forEach(line => expect(line.startsWith(parentStart)).toBe(false));
  });

  it('simplifies each level within its tolerance and gets finer with each level', () => {
    const overviewA = decodePolyline(page.map.overview[0]);
    expect(overviewA.length).toBeLessThan(subRoutePointsA.length / 10);
    subRoutePointsA.forEach(point => {
      expect(maxDistanceToLine(point, overviewA)).toBeLessThanOrEqual(OVERVIEW_TOLERANCE + 0.00001);
    });

    let previousCount = overviewA.length;
    DETAIL_LEVEL_SPECS.forEach(spec => {
      const payload = JSON.parse(publicArtifacts.geometry.get(spec.lod) as string) as MapGeometryPayload;
      expect(payload.v).toBe(page.map.version);
      expect(payload.lod).toBe(spec.lod);
      expect(payload.lines).toHaveLength(page.map.segments.length);
      // A two-point fallback line never changes between levels.
      expect(payload.lines[2]).toBeNull();

      const detailA = decodePolyline(payload.lines[0] as string);
      expect(detailA.length).toBeGreaterThan(previousCount);
      expect(detailA.length).toBeLessThan(subRoutePointsA.length);
      previousCount = detailA.length;
      subRoutePointsA.forEach(point => {
        expect(maxDistanceToLine(point, detailA)).toBeLessThanOrEqual(spec.tolerance + 0.00001);
      });
      detailA.forEach(([lat, lng]) => {
        expect(Math.round(lat * 1e5) / 1e5).toBe(lat);
        expect(Math.round(lng * 1e5) / 1e5).toBe(lng);
      });
    });
  });

  it('computes the initial view from locations and segment endpoints', () => {
    expect(page.map.initialView.kind).toBe('bounds');
    if (page.map.initialView.kind !== 'bounds') return;
    const [[south, west], [north, east]] = page.map.initialView.bounds;
    expect(south).toBeCloseTo(-20.1234567, 6);
    expect(west).toBeCloseTo(-77, 6);
    expect(north).toBeCloseTo(-12, 6);
    expect(east).toBeCloseTo(-58.2, 6);
  });

  it('changes the version when the content changes and keeps it stable otherwise', () => {
    const again = buildMapArtifacts(buildPublicMapTravelData(trip), 'public');
    expect(again.page.map.version).toBe(page.map.version);

    const moved = structuredClone(trip);
    const firstSub = moved.travelData?.routes?.[0].subRoutes?.[0];
    if (firstSub?.routePoints) {
      firstSub.routePoints[600] = [firstSub.routePoints[600][0] + 0.01, firstSub.routePoints[600][1]];
    }
    const changed = buildMapArtifacts(buildPublicMapTravelData(moved), 'public');
    expect(changed.page.map.version).not.toBe(page.map.version);
  });

  it('is much smaller than the full map data', () => {
    const full = JSON.stringify(buildPublicMapTravelData(trip));
    expect(serializedPage.length).toBeLessThan(full.length / 5);
  });
});
