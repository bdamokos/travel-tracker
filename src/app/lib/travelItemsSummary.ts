import type { Accommodation, Location, Transportation } from '@/app/types';

/**
 * The fields admin travel-item pickers read from a trip: ids, names, dates and
 * transport types. No geometry, costs or post lists.
 */
export type TravelItemsSummaryLocation = Pick<Location, 'id' | 'name' | 'date'> & {
  endDate?: Location['endDate'];
  notes?: string;
};

export type TravelItemsSummaryRouteSegment = {
  id: string;
  from: string;
  to: string;
  date?: Date | string | null;
  departureTime?: string | null;
  transportType?: string | null;
  type?: string | null;
};

export type TravelItemsSummaryRoute = TravelItemsSummaryRouteSegment & {
  subRoutes?: TravelItemsSummaryRouteSegment[];
};

export type TravelItemsSummaryAccommodation = Pick<Accommodation, 'id' | 'name' | 'locationId'> & {
  accommodationData?: string;
};

export type TravelItemsSummary = {
  id: string;
  title: string;
  locations: TravelItemsSummaryLocation[];
  routes: TravelItemsSummaryRoute[];
  accommodations: TravelItemsSummaryAccommodation[];
};

/** Pickers show at most this much of an accommodation's free text. */
export const ACCOMMODATION_DESCRIPTION_LENGTH = 100;

type RouteSegmentSource = {
  id: string;
  from: string;
  to: string;
  date?: unknown;
  departureTime?: unknown;
  transportType?: unknown;
  type?: unknown;
};

type RouteSource = RouteSegmentSource & { subRoutes?: RouteSegmentSource[] };

const optionalString = (value: unknown): string | null | undefined =>
  typeof value === 'string' || value === null ? value : undefined;

const summarizeSegment = (segment: RouteSegmentSource): TravelItemsSummaryRouteSegment => {
  const summary: TravelItemsSummaryRouteSegment = {
    id: segment.id,
    from: segment.from,
    to: segment.to
  };
  if (segment.date instanceof Date || typeof segment.date === 'string' || segment.date === null) {
    summary.date = segment.date;
  }
  const departureTime = optionalString(segment.departureTime);
  if (departureTime !== undefined) summary.departureTime = departureTime;
  const transportType = optionalString(segment.transportType);
  if (transportType !== undefined) summary.transportType = transportType;
  const type = optionalString(segment.type);
  if (type !== undefined) summary.type = type;
  return summary;
};

export function buildTravelItemsSummary(trip: {
  id: string;
  title: string;
  locations?: Location[];
  routes?: Transportation[] | RouteSource[];
  accommodations?: Accommodation[];
}): TravelItemsSummary {
  return {
    id: trip.id,
    title: trip.title,
    locations: (trip.locations || []).map((location) => {
      const summary: TravelItemsSummaryLocation = {
        id: location.id,
        name: location.name,
        date: location.date
      };
      if (location.endDate !== undefined) summary.endDate = location.endDate;
      if (location.notes) summary.notes = location.notes;
      return summary;
    }),
    routes: ((trip.routes || []) as RouteSource[]).map((route) => {
      const summary: TravelItemsSummaryRoute = summarizeSegment(route);
      if (Array.isArray(route.subRoutes) && route.subRoutes.length > 0) {
        summary.subRoutes = route.subRoutes.map(summarizeSegment);
      }
      return summary;
    }),
    accommodations: (trip.accommodations || []).map((accommodation) => {
      const summary: TravelItemsSummaryAccommodation = {
        id: accommodation.id,
        name: accommodation.name,
        locationId: accommodation.locationId
      };
      if (accommodation.accommodationData) {
        summary.accommodationData = accommodation.accommodationData.substring(0, ACCOMMODATION_DESCRIPTION_LENGTH);
      }
      return summary;
    })
  };
}
