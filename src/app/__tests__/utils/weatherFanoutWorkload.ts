/**
 * Deterministic synthetic trips for the weather fan-out benchmark.
 * Coordinates are generated from a seeded PRNG inside coarse South American land boxes;
 * nothing here is derived from real trip data.
 */

export type SyntheticStay = {
  id: string;
  name: string;
  coordinates: [number, number];
  date: Date;
  endDate: Date;
};

export type SyntheticMarker = {
  name: string;
  coordinates: [number, number];
  visits: number;
};

export type SyntheticTrip = {
  id: string;
  stays: SyntheticStay[];
  /** One marker per unique coordinate, as EmbeddableMap merges repeat visits. */
  markers: SyntheticMarker[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

// Coarse boxes that lie (almost) entirely on land: [latMin, latMax, lonMin, lonMax].
const LAND_BOXES: Array<[number, number, number, number]> = [
  [-15, -5, -62, -45],   // Brazilian interior
  [-30, -20, -60, -50],  // Paraguay / southern Brazil
  [-40, -31, -68, -62],  // Argentine pampas
  [-18, -10, -70, -64],  // Bolivian lowlands / Peru south
  [-8, 3, -74, -66]      // Amazon west
];

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateCoordinates(count: number, seed: number): Array<[number, number]> {
  const rand = mulberry32(seed);
  const seen = new Set<string>();
  const coords: Array<[number, number]> = [];
  while (coords.length < count) {
    const [latMin, latMax, lonMin, lonMax] = LAND_BOXES[Math.floor(rand() * LAND_BOXES.length)];
    const lat = Number((latMin + rand() * (latMax - latMin)).toFixed(4));
    const lon = Number((lonMin + rand() * (lonMax - lonMin)).toFixed(4));
    const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    coords.push([lat, lon]);
  }
  return coords;
}

function utcDay(nowMs: number, offsetDays: number): Date {
  const today = Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), new Date(nowMs).getUTCDate());
  return new Date(today + offsetDays * DAY_MS);
}

function buildTrip(
  id: string,
  coords: Array<[number, number]>,
  visitOrder: number[],
  futureStays: number,
  nowMs: number,
  seed: number
): SyntheticTrip {
  const rand = mulberry32(seed ^ 0x9e3779b9);
  const stays: SyntheticStay[] = [];
  const pastCount = visitOrder.length - futureStays;
  // Past multi-month trip: consecutive stays of 1–4 nights. Durations are drawn first so the
  // sequence can be placed to end before today; it starts ~200 days ago unless it needs more room.
  const durations = Array.from({ length: pastCount }, () => 1 + Math.floor(rand() * 4));
  const totalNights = durations.reduce((sum, nights) => sum + nights, 0);
  let cursor = Math.min(-200, -1 - totalNights);
  for (let i = 0; i < pastCount; i++) {
    const nights = durations[i];
    const coordIndex = visitOrder[i];
    stays.push({
      id: `${id}-stay-${i + 1}`,
      name: `Place ${coordIndex + 1}`,
      coordinates: coords[coordIndex],
      date: utcDay(nowMs, cursor),
      endDate: utcDay(nowMs, cursor + nights)
    });
    cursor += nights;
  }
  // Future stays: half inside the 16-day forecast horizon, half beyond it.
  for (let j = 0; j < futureStays; j++) {
    const coordIndex = visitOrder[pastCount + j];
    const start = j < Math.ceil(futureStays / 2) ? 3 + j * 3 : 40 + j * 5;
    stays.push({
      id: `${id}-stay-${pastCount + j + 1}`,
      name: `Place ${coordIndex + 1}`,
      coordinates: coords[coordIndex],
      date: utcDay(nowMs, start),
      endDate: utcDay(nowMs, start + 2)
    });
  }

  const markerMap = new Map<string, SyntheticMarker>();
  for (const stay of stays) {
    const key = `${stay.name}|${stay.coordinates.join(',')}`;
    const existing = markerMap.get(key);
    if (existing) existing.visits++;
    else markerMap.set(key, { name: stay.name, coordinates: stay.coordinates, visits: 1 });
  }
  return { id, stays, markers: Array.from(markerMap.values()) };
}

/**
 * Shaped like the largest local trip: 49 stays over 40 unique coordinates,
 * a past multi-month trip plus 4 future stays (2 within forecast range, 2 beyond).
 */
export function buildLargeTrip(nowMs: number): SyntheticTrip {
  const coords = generateCoordinates(40, 40_49);
  const rand = mulberry32(7);
  const revisits = Array.from({ length: 9 }, () => Math.floor(rand() * 36));
  // 40 first visits; 9 revisits of earlier places sprinkled through the past trip.
  const order: number[] = [];
  let revisitIdx = 0;
  for (let i = 0; i < 36; i++) {
    order.push(i);
    if (i % 4 === 3 && revisitIdx < revisits.length) {
      order.push(Math.min(i, revisits[revisitIdx++]));
    }
  }
  while (revisitIdx < revisits.length) order.push(revisits[revisitIdx++] % 36);
  order.push(36, 37, 38, 39);
  return buildTrip('bench-large', coords, order, 4, nowMs, 40_49);
}

/** 150 unique coordinates, one stay each, with 4 future stays. */
export function buildStressTrip(nowMs: number, markerCount = 150): SyntheticTrip {
  const coords = generateCoordinates(markerCount, 150);
  const order = Array.from({ length: markerCount }, (_, i) => i);
  return buildTrip(`bench-stress-${markerCount}`, coords, order, 4, nowMs, 150);
}

export function buildTripWithMarkers(nowMs: number, markerCount: number): SyntheticTrip {
  return markerCount === 40 ? buildLargeTrip(nowMs) : buildStressTrip(nowMs, markerCount);
}
