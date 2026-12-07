export const WEATHER_POINT_DECIMALS = 4;

export function roundWeatherCoordinate(value: number): number {
  // Number() collapses "-0.0000" to 0 so client and server keys always agree.
  return Number(Number(value.toFixed(WEATHER_POINT_DECIMALS)).toFixed(WEATHER_POINT_DECIMALS));
}

export function toWeatherPointKey(coords: readonly [number, number]): string {
  const [lat, lon] = coords;
  return `${roundWeatherCoordinate(lat).toFixed(WEATHER_POINT_DECIMALS)},${roundWeatherCoordinate(lon).toFixed(WEATHER_POINT_DECIMALS)}`;
}

/** True for finite coordinates inside the ranges the weather service and batch route accept. */
export function isValidWeatherPoint(coords: readonly [number, number]): boolean {
  const [lat, lon] = coords;
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

const POINT_KEY_RE = /^-?\d+\.\d{4},-?\d+\.\d{4}$/;

/** True for keys produced by `toWeatherPointKey` from a valid point (so the batch route accepts them). */
export function isValidWeatherPointKey(key: string): boolean {
  if (!POINT_KEY_RE.test(key)) return false;
  const [lat, lon] = key.split(',').map(Number);
  return isValidWeatherPoint([lat, lon]);
}
