import { createHash } from 'crypto';
import { filterUpdatesForPublic } from '@/app/lib/updateFilters';
import { getLeafMapRouteSegments, resolveMapRouteSegmentPoints } from '@/app/lib/mapRouteDisplay';
import { encodePolyline, roundAndDedupe, simplifyDouglasPeucker, type LatLngTuple } from '@/app/lib/polyline';
import type {
  BlogPost,
  InstagramPost,
  MapTravelData,
  MapTravelLocation,
  TikTokPost,
  TripUpdate,
} from '@/app/types';

/**
 * Slim, allow-listed view model for the map pages (/map/[id], /embed/[id]) and EmbeddableMap.
 *
 * It is built from data that has already been privacy-filtered and normalized
 * (`loadMapTravelDataForServer`), and copies only the fields the map client, the location list
 * and TripUpdates read. Route geometry is reduced to leaf segments, simplified with
 * Douglas-Peucker, rounded to 5 decimals and shipped as encoded polylines: a coarse overview
 * inline in the page, finer levels from /api/map/<id>/geometry when the user zooms in.
 */

export type MapViewVariant = 'public' | 'admin';

export type MapViewLocation = {
  id: string;
  name: string;
  coordinates: [number, number];
  date: string;
  endDate?: string;
  notes?: string;
  wikipediaRef?: string;
  instagramPosts?: InstagramPost[];
  tikTokPosts?: TikTokPost[];
  blogPosts?: BlogPost[];
};

export type MapViewSegment = {
  id: string;
  routeId: string;
  routeTransportType: string;
  transportType: string;
  from: string;
  to: string;
  date?: string;
  fromCoords: [number, number];
  toCoords: [number, number];
  /** Whether the stored geometry came from routePoints or the from/to fallback (debug popup). */
  pointSource: 'segment-routePoints' | 'endpoint-fallback';
  /** Number of stored points before simplification (debug popup). */
  sourcePointCount: number;
};

export type MapGeometryLevel = {
  lod: number;
  /** Fetch this level once the map zoom reaches minZoom. */
  minZoom: number;
};

export type MapInitialView =
  | { kind: 'bounds'; bounds: [[number, number], [number, number]] }
  | { kind: 'center'; center: [number, number]; zoom: number };

export type MapViewModel = {
  id: string;
  title: string;
  /** Content hash of the model and every geometry level; part of the immutable geometry URL. */
  version: string;
  locations: MapViewLocation[];
  segments: MapViewSegment[];
  /** Encoded overview polylines, aligned with `segments`. */
  overview: string[];
  detailLevels: MapGeometryLevel[];
  initialView: MapInitialView;
};

export type MapRouteTiming = {
  from: string;
  to: string;
  date?: string;
};

export type MapLocationTiming = {
  name: string;
  date: string;
  endDate?: string;
  notes?: string;
};

/** Everything the map pages need; stored as one small JSON file per trip version. */
export type MapPageData = {
  variant: MapViewVariant;
  description: string;
  startDate: string;
  endDate: string;
  updates: TripUpdate[];
  locationTimings: MapLocationTiming[];
  routeTimings: MapRouteTiming[];
  map: MapViewModel;
};

/** One detail level as served by the geometry endpoint; `null` lines equal the overview line. */
export type MapGeometryPayload = {
  v: string;
  lod: number;
  lines: Array<string | null>;
};

export type MapGeometryLevelSpec = MapGeometryLevel & { tolerance: number };

/** ~0.005° is below one pixel up to zoom 8. */
export const OVERVIEW_TOLERANCE = 0.005;
export const DETAIL_LEVEL_SPECS: MapGeometryLevelSpec[] = [
  { lod: 1, minZoom: 9, tolerance: 0.0006 },
  { lod: 2, minZoom: 12, tolerance: 0.0001 },
];

export type MapArtifacts = {
  page: MapPageData;
  /** Serialized detail levels keyed by lod (JSON of MapGeometryPayload). */
  geometry: Map<number, string>;
};

const SINGLE_POINT_ZOOM = 10;

const pickString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const pickInstagramPosts = (posts: InstagramPost[] | undefined): InstagramPost[] | undefined => {
  if (!posts?.length) return undefined;
  return posts.map(post => ({
    id: post.id,
    url: post.url,
    ...(pickString(post.caption) !== undefined ? { caption: post.caption } : {}),
  }));
};

const pickTikTokPosts = (posts: TikTokPost[] | undefined): TikTokPost[] | undefined => {
  if (!posts?.length) return undefined;
  return posts.map(post => ({
    id: post.id,
    url: post.url,
    ...(pickString(post.caption) !== undefined ? { caption: post.caption } : {}),
  }));
};

const pickBlogPosts = (posts: BlogPost[] | undefined): BlogPost[] | undefined => {
  if (!posts?.length) return undefined;
  return posts.map(post => ({
    id: post.id,
    title: post.title,
    url: post.url,
    ...(pickString(post.excerpt) !== undefined ? { excerpt: post.excerpt } : {}),
  }));
};

const withoutUndefined = <T extends Record<string, unknown>>(value: T): T => {
  const result = {} as T;
  (Object.keys(value) as Array<keyof T>).forEach(key => {
    if (value[key] !== undefined) result[key] = value[key];
  });
  return result;
};

export const toMapViewLocation = (location: MapTravelLocation): MapViewLocation =>
  withoutUndefined({
    id: location.id,
    name: location.name,
    coordinates: [location.coordinates[0], location.coordinates[1]] as [number, number],
    date: location.date,
    endDate: location.endDate,
    notes: pickString(location.notes) || undefined,
    wikipediaRef: pickString(location.wikipediaRef) || undefined,
    instagramPosts: pickInstagramPosts(location.instagramPosts),
    tikTokPosts: pickTikTokPosts(location.tikTokPosts),
    blogPosts: pickBlogPosts(location.blogPosts),
  });

const simplifyLine = (points: LatLngTuple[], tolerance: number): string =>
  encodePolyline(roundAndDedupe(simplifyDouglasPeucker(points, tolerance)));

const computeInitialView = (
  locations: MapViewLocation[],
  segments: MapViewSegment[]
): MapInitialView => {
  // Same inputs as the map used before: every location plus every leaf segment endpoint,
  // and only when the trip has locations.
  if (locations.length === 0) {
    return { kind: 'center', center: [20, 0], zoom: 2 };
  }

  const coords: Array<[number, number]> = locations.map(location => location.coordinates);
  segments.forEach(segment => coords.push(segment.fromCoords, segment.toCoords));

  if (coords.length === 1) {
    return { kind: 'center', center: coords[0], zoom: SINGLE_POINT_ZOOM };
  }

  let minLat = Infinity;
  let minLng = Infinity;
  let maxLat = -Infinity;
  let maxLng = -Infinity;
  coords.forEach(([lat, lng]) => {
    minLat = Math.min(minLat, lat);
    minLng = Math.min(minLng, lng);
    maxLat = Math.max(maxLat, lat);
    maxLng = Math.max(maxLng, lng);
  });

  return { kind: 'bounds', bounds: [[minLat, minLng], [maxLat, maxLng]] };
};

const hashOf = (parts: string[]): string => {
  const hash = createHash('sha256');
  parts.forEach(part => {
    hash.update(part);
    hash.update('\u0000');
  });
  return hash.digest('hex').slice(0, 20);
};

/**
 * Builds the page data and every geometry detail level from already filtered map data.
 * `variant` only decides which updates are shown: public pages hide updates tied to places
 * the public data does not contain, exactly like the pages did before.
 */
export function buildMapArtifacts(travelData: MapTravelData, variant: MapViewVariant): MapArtifacts {
  const locations = travelData.locations.map(toMapViewLocation);
  const segments: MapViewSegment[] = [];
  const sourceLines: LatLngTuple[][] = [];

  travelData.routes.forEach(route => {
    getLeafMapRouteSegments(route).forEach(segment => {
      const ownPoints = segment.routePoints?.length || 0;
      const points = resolveMapRouteSegmentPoints(segment);
      if (points.length === 0) return;
      segments.push(withoutUndefined({
        id: segment.id,
        routeId: route.id,
        routeTransportType: route.transportType,
        transportType: segment.transportType,
        from: segment.from,
        to: segment.to,
        date: segment.date || undefined,
        fromCoords: [segment.fromCoords[0], segment.fromCoords[1]] as [number, number],
        toCoords: [segment.toCoords[0], segment.toCoords[1]] as [number, number],
        pointSource: ownPoints > 0 ? 'segment-routePoints' as const : 'endpoint-fallback' as const,
        sourcePointCount: points.length,
      }));
      sourceLines.push(points);
    });
  });

  const overview = sourceLines.map(points => simplifyLine(points, OVERVIEW_TOLERANCE));
  const levelLines = DETAIL_LEVEL_SPECS.map(spec =>
    sourceLines.map((points, index) => {
      const line = simplifyLine(points, spec.tolerance);
      return line === overview[index] ? null : line;
    })
  );

  const updates = variant === 'admin'
    ? travelData.publicUpdates || []
    : filterUpdatesForPublic(travelData.publicUpdates, travelData.locations, travelData.routes);

  const mapWithoutVersion = {
    id: travelData.id,
    title: travelData.title,
    locations,
    segments,
    overview,
    detailLevels: DETAIL_LEVEL_SPECS.map(({ lod, minZoom }) => ({ lod, minZoom })),
    initialView: computeInitialView(locations, segments),
  };

  const pageWithoutMap = {
    variant,
    description: travelData.description || '',
    startDate: travelData.startDate,
    endDate: travelData.endDate,
    updates: updates.map(update => withoutUndefined({
      id: update.id,
      createdAt: update.createdAt instanceof Date ? update.createdAt.toISOString() : update.createdAt,
      message: update.message,
      kind: update.kind,
      links: update.links?.map(link => withoutUndefined({ url: link.url, title: link.title })),
    })),
    locationTimings: locations.map(location => withoutUndefined({
      name: location.name,
      date: location.date,
      endDate: location.endDate,
      notes: location.notes,
    })),
    routeTimings: travelData.routes.map(route => withoutUndefined({
      from: route.from,
      to: route.to,
      date: route.date || undefined,
    })),
  };

  const version = hashOf([
    variant,
    JSON.stringify(mapWithoutVersion),
    JSON.stringify(pageWithoutMap),
    ...levelLines.map(lines => JSON.stringify(lines)),
  ]);

  const geometry = new Map<number, string>();
  DETAIL_LEVEL_SPECS.forEach((spec, index) => {
    const payload: MapGeometryPayload = { v: version, lod: spec.lod, lines: levelLines[index] };
    geometry.set(spec.lod, JSON.stringify(payload));
  });

  return {
    page: { ...pageWithoutMap, map: { ...mapWithoutVersion, version } },
    geometry,
  };
}

export const getMapGeometryUrl = (tripId: string, version: string, lod: number): string =>
  `/api/map/${encodeURIComponent(tripId)}/geometry?v=${encodeURIComponent(version)}&lod=${lod}`;
