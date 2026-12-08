/**
 * Route geometry helpers shared by the server-side map view model and the map client:
 * Douglas-Peucker simplification and the encoded polyline format (precision 5, the format
 * Google Maps and OSRM use: 1e-5 degrees, about 1 m).
 */

export type LatLngTuple = [number, number];

const POLYLINE_FACTOR = 1e5;

/** Rounds to 5 decimals, the precision an encoded polyline keeps. */
export const roundCoordinate = (value: number): number => Math.round(value * POLYLINE_FACTOR) / POLYLINE_FACTOR;

const squaredSegmentDistance = (point: LatLngTuple, start: LatLngTuple, end: LatLngTuple): number => {
  let x = start[0];
  let y = start[1];
  let dx = end[0] - x;
  let dy = end[1] - y;

  if (dx !== 0 || dy !== 0) {
    const t = ((point[0] - x) * dx + (point[1] - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = end[0];
      y = end[1];
    } else if (t > 0) {
      x += dx * t;
      y += dy * t;
    }
  }

  dx = point[0] - x;
  dy = point[1] - y;
  return dx * dx + dy * dy;
};

/**
 * Douglas-Peucker simplification in degree space. Keeps the first and last point; every dropped
 * point lies within `tolerance` degrees of the simplified line. Iterative, so 60k-point routes
 * cannot overflow the stack.
 */
export const simplifyDouglasPeucker = (points: LatLngTuple[], tolerance: number): LatLngTuple[] => {
  if (points.length <= 2 || tolerance <= 0) return points.slice();

  const sqTolerance = tolerance * tolerance;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];

  while (stack.length > 0) {
    const [first, last] = stack.pop() as [number, number];
    let maxSqDistance = 0;
    let index = -1;

    for (let i = first + 1; i < last; i++) {
      const sqDistance = squaredSegmentDistance(points[i], points[first], points[last]);
      if (sqDistance > maxSqDistance) {
        index = i;
        maxSqDistance = sqDistance;
      }
    }

    if (index !== -1 && maxSqDistance > sqTolerance) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }

  const result: LatLngTuple[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) result.push(points[i]);
  }
  return result;
};

/** Rounds to 5 decimals and drops consecutive duplicates (keeps at least the two endpoints). */
export const roundAndDedupe = (points: LatLngTuple[]): LatLngTuple[] => {
  const result: LatLngTuple[] = [];
  for (const point of points) {
    const rounded: LatLngTuple = [roundCoordinate(point[0]), roundCoordinate(point[1])];
    const previous = result[result.length - 1];
    if (previous && previous[0] === rounded[0] && previous[1] === rounded[1]) continue;
    result.push(rounded);
  }
  if (result.length === 1 && points.length > 1) {
    result.push([result[0][0], result[0][1]]);
  }
  return result;
};

const encodeSignedValue = (value: number): string => {
  let shifted = value < 0 ? ~(value << 1) : value << 1;
  let encoded = '';
  while (shifted >= 0x20) {
    encoded += String.fromCharCode((0x20 | (shifted & 0x1f)) + 63);
    shifted >>= 5;
  }
  encoded += String.fromCharCode(shifted + 63);
  return encoded;
};

/** Encodes [lat, lng] pairs as an encoded polyline string (precision 5). */
export const encodePolyline = (points: LatLngTuple[]): string => {
  let previousLat = 0;
  let previousLng = 0;
  let encoded = '';

  for (const [lat, lng] of points) {
    const scaledLat = Math.round(lat * POLYLINE_FACTOR);
    const scaledLng = Math.round(lng * POLYLINE_FACTOR);
    encoded += encodeSignedValue(scaledLat - previousLat);
    encoded += encodeSignedValue(scaledLng - previousLng);
    previousLat = scaledLat;
    previousLng = scaledLng;
  }

  return encoded;
};

/** Decodes an encoded polyline string (precision 5) to [lat, lng] pairs. */
export const decodePolyline = (encoded: string): LatLngTuple[] => {
  const points: LatLngTuple[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  const readValue = (): number | null => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      if (index >= encoded.length) return null;
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };

  while (index < encoded.length) {
    const deltaLat = readValue();
    const deltaLng = readValue();
    if (deltaLat === null || deltaLng === null) break;
    lat += deltaLat;
    lng += deltaLng;
    points.push([lat / POLYLINE_FACTOR, lng / POLYLINE_FACTOR]);
  }

  return points;
};
