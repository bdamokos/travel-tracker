/**
 * Save-time Wikipedia warm-up: when a trip is saved, fetch Wikipedia data in the background for
 * locations that are new or whose name, coordinates or Wikipedia reference changed, so public map
 * popups find a warm cache without a startup preloader. Never blocks the save.
 */

import type { Location } from '@/app/types';
import { generateWikipediaFilename } from './wikipediaUtils';

const DELAY_BETWEEN_LOCATIONS_MS = 1000;
const MAX_QUEUED_LOCATIONS = 500;

type RefreshTarget = Pick<Location, 'id' | 'name' | 'coordinates' | 'wikipediaRef'> & { date: Date };

const queue: RefreshTarget[] = [];
const queuedKeys = new Set<string>();
let draining: Promise<void> | null = null;

const isCoordinatePair = (value: unknown): value is [number, number] =>
  Array.isArray(value) &&
  value.length === 2 &&
  Number.isFinite(value[0]) &&
  Number.isFinite(value[1]);

function locationKey(location: Pick<Location, 'name' | 'coordinates' | 'wikipediaRef'>): string | null {
  if (typeof location?.name !== 'string' || location.name.trim().length === 0) return null;
  if (!isCoordinatePair(location.coordinates)) return null;
  const ref = typeof location.wikipediaRef === 'string' ? location.wikipediaRef.trim() : '';
  return `${generateWikipediaFilename(location.name, location.coordinates)}|${ref}`;
}

/** Locations in `next` whose Wikipedia identity (name, coordinates, reference) is not in `previous`. */
export function findLocationsNeedingWikipedia(
  previous: ReadonlyArray<Location> | undefined,
  next: ReadonlyArray<Location> | undefined
): RefreshTarget[] {
  const previousKeys = new Set(
    (previous ?? []).map(locationKey).filter((key): key is string => key !== null)
  );
  const seen = new Set<string>();
  const targets: RefreshTarget[] = [];
  for (const location of next ?? []) {
    const key = locationKey(location);
    if (!key || previousKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    targets.push({
      id: location.id,
      name: location.name,
      coordinates: location.coordinates,
      wikipediaRef: typeof location.wikipediaRef === 'string' ? location.wikipediaRef.trim() || undefined : undefined,
      date: new Date(),
    });
  }
  return targets;
}

function isDisabled(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.DISABLE_WIKIPEDIA_SAVE_REFRESH === 'true';
}

async function drain(): Promise<void> {
  const { wikipediaService } = await import('@/app/services/wikipediaService');
  while (queue.length > 0) {
    const target = queue.shift() as RefreshTarget;
    const key = locationKey(target);
    try {
      // Cache-first: fetches only when the article is missing, expired or its reference changed.
      await wikipediaService.getLocationData(target as Location);
    } catch (error) {
      console.warn('[WikipediaSaveRefresh] Failed for location %s:', target.name, error);
    } finally {
      if (key) queuedKeys.delete(key);
    }
    if (queue.length > 0) {
      await new Promise(resolve => setTimeout(resolve, DELAY_BETWEEN_LOCATIONS_MS));
    }
  }
}

/**
 * Queues background Wikipedia fetches for new or changed locations of a saved trip. Returns the
 * number of locations queued. Processing is sequential and rate-limited; one drain runs at a time.
 */
export function scheduleWikipediaRefreshForSavedLocations(
  previous: ReadonlyArray<Location> | undefined,
  next: ReadonlyArray<Location> | undefined
): number {
  if (isDisabled()) return 0;

  let queued = 0;
  for (const target of findLocationsNeedingWikipedia(previous, next)) {
    const key = locationKey(target);
    if (!key || queuedKeys.has(key) || queue.length >= MAX_QUEUED_LOCATIONS) continue;
    queuedKeys.add(key);
    queue.push(target);
    queued += 1;
  }

  if (queued > 0 && !draining) {
    // drain() re-checks the queue after every item, and its settlement runs in microtasks, so a
    // save handled in a later task either joins this drain or starts the next one.
    draining = drain()
      .catch(error => {
        console.warn('[WikipediaSaveRefresh] Background refresh failed:', error);
      })
      .finally(() => {
        draining = null;
      });
  }

  return queued;
}
