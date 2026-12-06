export const WEATHER_POINT_DECIMALS = 4;

export function roundWeatherCoordinate(value: number): number {
  // Number() collapses "-0.0000" to 0 so client and server keys always agree.
  return Number(Number(value.toFixed(WEATHER_POINT_DECIMALS)).toFixed(WEATHER_POINT_DECIMALS));
}

export function toWeatherPointKey(coords: readonly [number, number]): string {
  const [lat, lon] = coords;
  return `${roundWeatherCoordinate(lat).toFixed(WEATHER_POINT_DECIMALS)},${roundWeatherCoordinate(lon).toFixed(WEATHER_POINT_DECIMALS)}`;
}
