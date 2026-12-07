import 'server-only';

import { formatISO, isAfter } from 'date-fns';
import { Location } from '@/app/types';
import { wikipediaService } from '@/app/services/wikipediaService';
import { UpstreamQuotaExhaustedError, weatherService } from '@/app/services/weatherService';
import { listAllTrips, loadUnifiedTripData } from '@/app/lib/unifiedDataService';
import { generateWikipediaFilename } from '@/app/lib/wikipediaUtils';
import { isValidWeatherPoint } from '@/app/lib/weatherPointKey';

type NormalizedLocation = Location & {
  date: Date;
  endDate: Date;
  coordinates: [number, number];
  name: string;
  id: string;
  wikipediaRef?: string;
};

type LocationEnrichmentTarget = {
  tripId: string;
  location: NormalizedLocation;
};

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function toValidDate(value?: Date | string | null): Date | undefined {
  if (!value) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function normalizeCoordinates(coords: unknown): [number, number] | null {
  if (!Array.isArray(coords) || coords.length !== 2) return null;
  const [latRaw, lonRaw] = coords;
  const lat = Number(latRaw);
  const lon = Number(lonRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return [lat, lon];
}

function isNormalizedLocation(location: Location): location is NormalizedLocation {
  return (
    location?.date instanceof Date &&
    location?.endDate instanceof Date &&
    Array.isArray(location.coordinates) &&
    location.coordinates.length === 2 &&
    Number.isFinite(location.coordinates[0]) &&
    Number.isFinite(location.coordinates[1]) &&
    typeof location.name === 'string' &&
    typeof location.id === 'string'
  );
}

function normalizeLocationForEnrichment(location: Location, fallbackDate?: Date): NormalizedLocation | null {
  const coords = normalizeCoordinates(location.coordinates);
  if (!coords) return null;

  const startDate = toValidDate(location.date) ?? fallbackDate ?? new Date();
  const endDate = toValidDate(location.endDate) ?? startDate;

  // Skip obviously invalid date ranges
  if (isAfter(startDate, endDate)) return null;

  const wikipediaRef = typeof location.wikipediaRef === 'string' ? location.wikipediaRef.trim() : undefined;

  return {
    ...location,
    id: location.id || `${location.name || 'location'}-${startDate.toISOString()}`,
    name: location.name || 'Unknown location',
    coordinates: coords,
    date: startDate,
    endDate,
    wikipediaRef: wikipediaRef || undefined
  };
}

function toISODate(date: Date): string {
  return formatISO(date, { representation: 'date' });
}

function buildWeatherKey(location: NormalizedLocation): string {
  const [lat, lon] = location.coordinates;
  const start = toISODate(location.date);
  const end = toISODate(location.endDate);
  return `${lat.toFixed(4)}_${lon.toFixed(4)}_${start}_${end}`;
}

function buildTodayWeatherKey(coords: [number, number], dayISO: string): string {
  const [lat, lon] = coords;
  return `${lat.toFixed(4)}_${lon.toFixed(4)}_${dayISO}_${dayISO}`;
}

export async function gatherMapLocationTargets(): Promise<LocationEnrichmentTarget[]> {
  try {
    const trips = await listAllTrips();
    const targets: LocationEnrichmentTarget[] = [];

    for (const trip of trips) {
      try {
        const unified = await loadUnifiedTripData(trip.id);
        if (!unified?.travelData) continue;

        const tripStartDate =
          toValidDate((unified as { startDate?: Date | string }).startDate) ||
          toValidDate((unified.travelData as { startDate?: Date | string }).startDate);
        const directLocations = Array.isArray(unified.travelData.locations) ? unified.travelData.locations : [];
        const dayLocations = Array.isArray(unified.travelData.days)
          ? unified.travelData.days.flatMap(day => {
              const locations = (day as { locations?: Location[] }).locations;
              return Array.isArray(locations) ? locations : [];
            })
          : [];

        for (const loc of [...directLocations, ...dayLocations]) {
          const normalized = normalizeLocationForEnrichment(loc, tripStartDate);
          if (normalized) {
            targets.push({ tripId: trip.id, location: normalized });
          }
        }
      } catch (error) {
        console.warn('[MapPrecalc] Failed to collect locations for trip %s:', trip.id, error);
      }
    }

    return targets;
  } catch (error) {
    console.error('[MapPrecalc] Failed to enumerate trips for precalculation:', error);
    return [];
  }
}

export async function precalculateMapDynamicData(targets?: LocationEnrichmentTarget[]): Promise<void> {
  const resolvedTargets = targets ?? await gatherMapLocationTargets();
  if (!resolvedTargets.length) return;

  const todayISO = new Date().toISOString().slice(0, 10);
  const todayDate = new Date(`${todayISO}T00:00:00.000Z`);

  console.log('[MapPrecalc] Pre-calculating dynamic map data for %d location stays', resolvedTargets.length);

  const normalizedTargets = resolvedTargets
    .map(target => (isNormalizedLocation(target.location)
      ? target.location
      : normalizeLocationForEnrichment(target.location)))
    .filter((location): location is NormalizedLocation => location !== null);

  // Wikipedia and weather warm up independently: weather waits on Open-Meteo pacing (backoff, minute
  // budget), which must not hold up article refreshes that visitors read from cache only.
  await Promise.all([
    warmWikipedia(normalizedTargets),
    warmTodayWeather(normalizedTargets, todayISO, todayDate)
      .then(() => warmStayWeather(normalizedTargets))
  ]);
}

async function warmWikipedia(targets: NormalizedLocation[]): Promise<void> {
  const seen = new Set<string>();
  for (const normalized of targets) {
    const wikiKey = generateWikipediaFilename(normalized.name, normalized.coordinates);
    if (seen.has(wikiKey)) continue;
    seen.add(wikiKey);
    try {
      await wikipediaService.getLocationData(normalized);
    } catch (error) {
      console.warn('[MapPrecalc] Failed to pre-calculate Wikipedia for location %s:', normalized.name, error);
    }
  }
}

/**
 * Warms today's popup weather for every unique coordinate in one batched call, before the per-stay
 * ranges. All weather warm-up runs at background priority so user requests overtake it upstream.
 */
async function warmTodayWeather(targets: NormalizedLocation[], todayISO: string, todayDate: Date): Promise<void> {
  const todayPoints = new Map<string, [number, number]>();
  for (const location of targets) {
    // One out-of-range stored coordinate must not fail the whole batched warm-up.
    if (!isValidWeatherPoint(location.coordinates)) continue;
    const key = buildTodayWeatherKey(location.coordinates, todayISO);
    if (!todayPoints.has(key)) todayPoints.set(key, location.coordinates);
  }
  if (todayPoints.size === 0) return;
  try {
    const batch = await weatherService.getTodayWeatherBatch(Array.from(todayPoints.values()), {
      date: todayDate,
      priority: 'background'
    });
    if (batch.unavailable.length > 0) {
      console.warn('[MapPrecalc] Today weather unavailable for %d of %d coordinates', batch.unavailable.length, todayPoints.size);
    }
  } catch (error) {
    console.warn('[MapPrecalc] Failed to pre-calculate today weather:', error);
  }
}

async function warmStayWeather(targets: NormalizedLocation[]): Promise<void> {
  const seen = new Set<string>();
  for (const normalized of targets) {
    const weatherKey = buildWeatherKey(normalized);
    if (seen.has(weatherKey)) continue;
    seen.add(weatherKey);
    try {
      await weatherService.getWeatherForLocation(normalized, { preferCache: true, priority: 'background' });
    } catch (error) {
      if (error instanceof UpstreamQuotaExhaustedError) {
        // Out of upstream budget: stop weather warm-up for this run so interactive work keeps it.
        console.warn('[MapPrecalc] Weather upstream budget exhausted; skipping remaining weather warm-up');
        return;
      }
      console.warn('[MapPrecalc] Failed to pre-calculate weather for location %s:', normalized.name, error);
    }
  }
}

class MapDataPreloader {
  private interval: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;

  start(): void {
    if (this.interval) return;
    setTimeout(() => this.run(), 100);
    this.interval = setInterval(() => this.run(), ONE_DAY_MS);
    if (typeof this.interval.unref === 'function') {
      this.interval.unref();
    }
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  private run(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = precalculateMapDynamicData()
      .catch(error => {
        console.error('[MapPrecalc] Background pre-calculation failed:', error);
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }
}

const globalState = globalThis as typeof globalThis & { __mapDataPreloader?: MapDataPreloader };

function isProductionBuildPhase(): boolean {
  const nextPhase = process.env.NEXT_PHASE;
  const lifecycleEvent = process.env.npm_lifecycle_event ?? process.env.BUN_LIFECYCLE_EVENT;
  return nextPhase === 'phase-production-build' || lifecycleEvent === 'build';
}

export function ensureMapDataPreloaderRunning(): void {
  if (typeof window !== 'undefined') return;
  if (process.env.NODE_ENV === 'test') return;
  if (isProductionBuildPhase()) return;
  if (process.env.DISABLE_MAP_PREFETCH === 'true') return;

  if (!globalState.__mapDataPreloader) {
    globalState.__mapDataPreloader = new MapDataPreloader();
  }

  globalState.__mapDataPreloader.start();
}
