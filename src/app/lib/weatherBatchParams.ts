import { MAX_COORDINATE_LENGTH, parseCoordinate } from '@/app/lib/coordinateValidation';

export const MAX_WEATHER_BATCH_POINTS = 200;
/** Batch responses return partial results (with `pending`) after this budget; well under Cloudflare's 100 s. */
export const WEATHER_BATCH_DEADLINE_MS = 20_000;
/** Single-location weather routes answer 503 + Retry-After after this budget instead of hanging. */
export const WEATHER_SINGLE_DEADLINE_MS = 25_000;
export const WEATHER_RETRY_AFTER_SECONDS = 10;
const MAX_POINTS_PARAM_LENGTH = MAX_WEATHER_BATCH_POINTS * (MAX_COORDINATE_LENGTH * 2 + 2);

export type ParsedWeatherBatchPoints = { points: Array<[number, number]> } | { error: string };

export function parseWeatherBatchPoints(raw: string | null): ParsedWeatherBatchPoints {
  if (!raw) return { error: 'points is required' };
  if (raw.length > MAX_POINTS_PARAM_LENGTH) return { error: `points cannot exceed ${MAX_WEATHER_BATCH_POINTS} coordinates` };
  const parts = raw.split(';');
  if (parts.length > MAX_WEATHER_BATCH_POINTS) {
    return { error: `points cannot exceed ${MAX_WEATHER_BATCH_POINTS} coordinates` };
  }
  const points: Array<[number, number]> = [];
  for (const part of parts) {
    const pair = part.split(',');
    if (pair.length !== 2) return { error: 'points must use lat,lon pairs separated by ;' };
    const lat = parseCoordinate(pair[0], -90, 90);
    const lon = parseCoordinate(pair[1], -180, 180);
    if (lat == null || lon == null) return { error: 'points must contain finite coordinates in valid ranges' };
    points.push([lat, lon]);
  }
  return { points };
}

/** Batch weather is for "today" popups: UTC today ±1 day covers every client time zone. */
export const WEATHER_BATCH_DATE_WINDOW_DAYS = 1;

function utcDayISO(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function isAllowedWeatherBatchDate(dateISO: string, now: Date = new Date()): boolean {
  const dayMs = 24 * 60 * 60 * 1000;
  const first = utcDayISO(now.getTime() - WEATHER_BATCH_DATE_WINDOW_DAYS * dayMs);
  const last = utcDayISO(now.getTime() + WEATHER_BATCH_DATE_WINDOW_DAYS * dayMs);
  return dateISO >= first && dateISO <= last;
}
