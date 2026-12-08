/**
 * Save-time Wikipedia warm-up: when a trip is saved, fetch Wikipedia data in the background for
 * locations that are new or whose name, coordinates or Wikipedia reference changed, so public map
 * popups find a warm cache without a startup preloader. Never blocks the save.
 *
 * With scale-to-zero nothing else fills the cache for public visitors (no preloader, and public
 * reads are cache-only), so a location whose fetch fails or finds nothing is retried a bounded
 * number of times (RETRY_DELAYS_MS) instead of waiting for the location to be edited again.
 */

import type { Location } from '@/app/types';
import { generateWikipediaFilename } from './wikipediaUtils';

const DEFAULT_DELAY_BETWEEN_LOCATIONS_MS = 1000;
/** Waits before the 2nd and 3rd attempt; short enough to run before an idle scale-down (10-30 min). */
const DEFAULT_RETRY_DELAYS_MS = [2 * 60 * 1000, 8 * 60 * 1000];
const MAX_QUEUED_LOCATIONS = 500;

type RefreshTarget = Pick<Location, 'id' | 'name' | 'coordinates' | 'wikipediaRef'> & {
  date: Date;
  /** Attempts already made for this target. */
  attempts?: number;
};

type FetchLocation = (location: Location) => Promise<unknown>;

type RefreshSettings = {
  enabled?: boolean;
  fetchLocation?: FetchLocation;
  delayBetweenLocationsMs: number;
  retryDelaysMs: number[];
};

const defaultSettings = (): RefreshSettings => ({
  delayBetweenLocationsMs: DEFAULT_DELAY_BETWEEN_LOCATIONS_MS,
  retryDelaysMs: DEFAULT_RETRY_DELAYS_MS,
});

let settings: RefreshSettings = defaultSettings();

const queue: RefreshTarget[] = [];
/** Keys queued, being fetched or waiting for a retry. */
const queuedKeys = new Set<string>();
let draining: Promise<void> | null = null;

/** Test hook: enables the refresh under Jest with a stub fetcher and short delays; call with no argument to reset. */
export function configureWikipediaSaveRefreshForTests(overrides?: Partial<RefreshSettings>): void {
  settings = { ...defaultSettings(), ...(overrides ?? {}) };
  queue.length = 0;
  queuedKeys.clear();
}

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

/** Direct locations plus those of legacy day-based trips, as the startup preloader collected them. */
export function collectTripLocations(
  travelData: { locations?: ReadonlyArray<Location>; days?: ReadonlyArray<{ locations?: ReadonlyArray<Location> }> } | undefined
): Location[] {
  if (!travelData) return [];
  const days = Array.isArray(travelData.days) ? travelData.days : [];
  return [
    ...(Array.isArray(travelData.locations) ? travelData.locations : []),
    ...days.flatMap(day => (Array.isArray(day?.locations) ? day.locations : [])),
  ];
}

function isDisabled(): boolean {
  if (settings.enabled !== undefined) return !settings.enabled;
  return process.env.NODE_ENV === 'test' || process.env.DISABLE_WIKIPEDIA_SAVE_REFRESH === 'true';
}

async function getFetcher(): Promise<FetchLocation> {
  if (settings.fetchLocation) return settings.fetchLocation;
  const { wikipediaService } = await import('@/app/services/wikipediaService');
  // Cache-first: fetches only when the article is missing, expired or its reference changed.
  return location => wikipediaService.getLocationData(location);
}

function startDrain(): void {
  if (draining) return;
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

/** Queues another attempt after a delay, keeping the key reserved meanwhile; false when out of attempts. */
function scheduleRetry(target: RefreshTarget, key: string): boolean {
  const attempts = target.attempts ?? 1;
  const delay = settings.retryDelaysMs[attempts - 1];
  if (delay === undefined) return false;
  const timer = setTimeout(() => {
    queue.push({ ...target, attempts });
    startDrain();
  }, delay);
  // A pending retry must not keep the process alive on shutdown.
  (timer as { unref?: () => void }).unref?.();
  queuedKeys.add(key);
  return true;
}

async function drain(): Promise<void> {
  const fetchLocation = await getFetcher();
  while (queue.length > 0) {
    const target = queue.shift() as RefreshTarget;
    const key = locationKey(target);
    const attempt = (target.attempts ?? 0) + 1;
    let succeeded = false;
    try {
      // Failures inside the service resolve to null, the same as "no article found"; both retry.
      succeeded = (await fetchLocation(target as Location)) != null;
    } catch (error) {
      console.warn('[WikipediaSaveRefresh] Failed for location %s:', target.name, error);
    }
    if (key) {
      queuedKeys.delete(key);
      if (!succeeded) scheduleRetry({ ...target, attempts: attempt }, key);
    }
    if (queue.length > 0) {
      await new Promise(resolve => setTimeout(resolve, settings.delayBetweenLocationsMs));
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

  if (queued > 0) {
    startDrain();
  }

  return queued;
}
