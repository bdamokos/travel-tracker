import { cache } from 'react';
import { getMapPageData } from '@/app/lib/publicMapModelStore';
import type { MapPageData, MapViewVariant } from '@/app/lib/publicMapModel';

/** Per-request dedupe so generateMetadata and the page share one read of the derived model. */
export const loadMapPageData = cache(
  (tripId: string, variant: MapViewVariant): Promise<MapPageData | null> => getMapPageData(tripId, variant)
);
