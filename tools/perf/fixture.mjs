#!/usr/bin/env node
// Deterministic synthetic data directory for the performance harness.
//
// Mirrors the *shape* of the production data (aggregate counts, size distribution, number precision),
// never its values: every name, coordinate, amount and text is generated from a seeded PRNG.
//
// Usage: node tools/perf/fixture.mjs [--out <dir>] [--seed <n>] [--scale <factor>]
// Output: <out>/data/... (a data directory the app can use) and <out>/manifest.json (expected counts).

import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

export const DEFAULT_FIXTURE_DIR = '/Volumes/LEXAR-SSD/scratch/2026-12-07-travel-perf/fixture';
export const BIG_TRIP_ID = 'perfsouthamerica';
export const SMALL_TRIP_IDS = ['perfsmalltripone', 'perfsmalltriptwo'];
const FIXTURE_VERSION = 1;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(seed) {
  const next = mulberry32(seed);
  const rng = {
    next,
    range: (min, max) => min + (max - min) * next(),
    int: (min, max) => Math.floor(min + (max - min + 1) * next()),
    pick: arr => arr[Math.floor(next() * arr.length)],
    chance: p => next() < p,
    normal: () => {
      let u = 0;
      while (u === 0) u = next();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
    },
    id: (prefix = '') => {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
      let out = prefix;
      for (let i = 0; i < 20; i++) out += alphabet[Math.floor(next() * alphabet.length)];
      return out;
    }
  };
  return rng;
}

const SYLLABLES = ['sa', 'lo', 'ver', 'ma', 'ri', 'ta', 'qui', 'pa', 'ca', 'nor', 'el', 'mi', 'ra', 'tu', 'bal', 'cor', 'den', 'go', 'lan', 'su'];
const PREFIXES = ['San ', 'Santa ', 'Puerto ', 'Villa ', 'Río ', 'Lago ', '', '', '', ''];
const WORDS = ['market', 'hike', 'bus', 'sunset', 'museum', 'old town', 'ferry', 'café', 'viewpoint', 'hostel', 'lagoon', 'canyon', 'glacier', 'valley', 'plaza', 'beach', 'night bus', 'border', 'colonial', 'tour'];

function placeName(rng) {
  const n = rng.int(2, 3);
  let core = '';
  for (let i = 0; i < n; i++) core += rng.pick(SYLLABLES);
  return `${rng.pick(PREFIXES)}${core[0].toUpperCase()}${core.slice(1)}`;
}

function sentence(rng, minWords, maxWords) {
  const n = rng.int(minWords, maxWords);
  const words = [];
  for (let i = 0; i < n; i++) words.push(rng.pick(WORDS));
  const text = words.join(' ');
  return `${text[0].toUpperCase()}${text.slice(1)}.`;
}

const DAY_MS = 86_400_000;
const iso = ms => new Date(ms).toISOString();
const isoDay = ms => iso(ms).slice(0, 10);

// Number precision mix observed in production route points: most points carry 6 decimals (road
// routing output), a large minority full double precision (interpolated arcs), some 8 or 5.
function precisionFor(rng, transportType) {
  if (transportType === 'plane') return 'full';
  const r = rng.next();
  if (r < 0.7) return 6;
  if (r < 0.85) return 'full';
  if (r < 0.97) return 8;
  return 5;
}

function roundTo(value, precision) {
  if (precision === 'full') return value;
  const f = 10 ** precision;
  return Math.round(value * f) / f;
}

function haversineKm([lat1, lon1], [lat2, lon2]) {
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

// Plausible continuous ground path: straight line plus a few low-frequency meanders (zero at both
// ends) and small correlated jitter. Endpoints are exact.
function groundPath(rng, from, to, n, precision) {
  if (n <= 0) return [];
  if (n === 1) return [[...from]];
  const dLat = to[0] - from[0];
  const dLon = to[1] - from[1];
  const len = Math.hypot(dLat, dLon) || 1e-6;
  const perp = [-dLon / len, dLat / len];
  const waves = Array.from({ length: 4 }, (_, k) => ({ k: k + 1, amp: rng.normal() * len * 0.06 / (k + 1) }));
  const fine = Array.from({ length: 3 }, () => ({ k: rng.int(20, 200), amp: rng.normal() * len * 0.004 }));
  const jitterScale = Math.min(len / n, 0.0004) * 0.3;
  let jLat = 0;
  let jLon = 0;
  const points = new Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    let off = 0;
    for (const w of waves) off += w.amp * Math.sin(w.k * Math.PI * t);
    for (const w of fine) off += w.amp * Math.sin(w.k * Math.PI * t);
    jLat = jLat * 0.8 + rng.normal() * jitterScale;
    jLon = jLon * 0.8 + rng.normal() * jitterScale;
    const edge = Math.min(1, 20 * Math.min(t, 1 - t));
    const lat = from[0] + dLat * t + perp[0] * off + jLat * edge;
    const lon = from[1] + dLon * t + perp[1] * off + jLon * edge;
    points[i] = [roundTo(lat, precision), roundTo(lon, precision)];
  }
  points[0] = [...from];
  points[n - 1] = [...to];
  return points;
}

// Great-circle arc, as the app generates for flights.
function arcPath(from, to, n) {
  if (n <= 1) return n === 1 ? [[...from]] : [];
  const toRad = d => (d * Math.PI) / 180;
  const toDeg = r => (r * 180) / Math.PI;
  const [lat1, lon1] = from.map(toRad);
  const [lat2, lon2] = to.map(toRad);
  const d = 2 * Math.asin(Math.sqrt(Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2)) || 1e-9;
  const points = [];
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1);
    const A = Math.sin((1 - f) * d) / Math.sin(d);
    const B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
    const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
    const z = A * Math.sin(lat1) + B * Math.sin(lat2);
    points.push([toDeg(Math.atan2(z, Math.sqrt(x * x + y * y))), toDeg(Math.atan2(y, x))]);
  }
  points[0] = [...from];
  points[n - 1] = [...to];
  return points;
}

function pathFor(rng, transportType, from, to, n, precision) {
  return transportType === 'plane' ? arcPath(from, to, n) : groundPath(rng, from, to, n, precision);
}

// Heavy-tailed point-count plan (aggregate shape of production: ~241k parent-route points,
// max ~66k in one route, 6 composite parents without own points, 18 sub-routes with ~25k points).
const SIMPLE_ROUTE_PLAN = [
  { type: 'boat', points: [65800] },
  { type: 'bus', points: [39400, 36000, 30100, 7000, 6800, 6650, 6000, 5500, 4900, 3650, 3500, 2400, 2380, 2050, 1450, 600] },
  { type: 'car', points: [6000, 5500, 300] },
  { type: 'ferry', points: [15, 15] },
  { type: 'shuttle', points: [1440] },
  { type: 'plane', points: [430, 350, 330, 270, 200, 195, 190, 175, 170, 125, 85, 50, 50, 50, 50, 50, 50] }
];
const COMPOSITE_ROUTE_PLAN = [
  { parentPoints: 980, subs: [['bus', 70], ['plane', 840]] },
  { parentPoints: 50, subs: [['shuttle', 870], ['bus', 135]] },
  { parentPoints: 0, subs: [['train', 1690], ['shuttle', 150]] },
  { parentPoints: 0, subs: [['plane', 160], ['bus', 1590]] },
  { parentPoints: 0, subs: [['plane', 30], ['boat', 3640], ['car', 3330]] },
  { parentPoints: 0, subs: [['bus', 3700], ['train', 3360], ['shuttle', 40]] },
  { parentPoints: 0, subs: [['plane', 50], ['plane', 50]] },
  { parentPoints: 0, subs: [['plane', 50], ['boat', 5780]] }
];

const CATEGORIES = ['Accommodation', 'Food', 'Transport', 'Activities', 'Groceries', 'Shopping', 'Health', 'Communication', 'Fees', 'Gifts', 'Laundry', 'Other'];

function buildItinerary(rng, count, uniquePlaces, startMs, endMs) {
  // Random walk through a South America bounding box with mostly short hops.
  const places = [];
  let cur = [rng.range(-16, -8), rng.range(-78, -70)];
  for (let i = 0; i < uniquePlaces; i++) {
    const step = [rng.normal() * 3.2, rng.normal() * 2.6];
    cur = [Math.min(4, Math.max(-54, cur[0] + step[0] - 0.4)), Math.min(-36, Math.max(-80, cur[1] + step[1]))];
    places.push({ name: placeName(rng), coordinates: [cur[0] + rng.normal() * 0.01, cur[1] + rng.normal() * 0.01] });
  }
  // Fill visits: walk the places in order, revisiting an earlier place `count - uniquePlaces` times.
  const visits = places.map(p => p);
  const repeats = count - uniquePlaces;
  for (let i = 0; i < repeats; i++) {
    const pos = rng.int(5, visits.length - 1);
    visits.splice(pos, 0, visits[Math.max(0, pos - rng.int(2, 4))]);
  }
  const span = endMs - startMs;
  const weights = visits.map(() => rng.range(0.5, 2));
  const total = weights.reduce((a, b) => a + b, 0);
  let t = startMs;
  return visits.map((place, i) => {
    const days = Math.max(1, Math.round((weights[i] / total) * (span / DAY_MS)));
    const date = t;
    const end = i === visits.length - 1 ? endMs : Math.min(endMs, t + days * DAY_MS);
    t = end;
    return { ...place, date, endDate: end, duration: Math.max(1, Math.round((end - date) / DAY_MS)) };
  });
}

function buildBigTrip(rng, scale) {
  const startMs = Date.parse('2025-10-01T00:00:00.000Z');
  const endMs = Date.parse('2026-04-10T00:00:00.000Z');
  const visits = buildItinerary(rng, 49, 40, startMs, endMs);
  const tripCreated = iso(startMs - 40 * DAY_MS);

  const accommodations = [];
  const locations = visits.map((visit, i) => {
    const id = rng.id('loc');
    const accCount = i < 44 ? 1 : 0;
    const accommodationIds = [];
    for (let a = 0; a < accCount; a++) {
      const accId = rng.id('acc');
      accommodationIds.push(accId);
      const yamlLines = [
        '---',
        `name: ${visit.name} ${rng.pick(['Hostel', 'Guesthouse', 'Hotel', 'Apartment'])}`,
        `address: ${rng.int(1, 999)} ${placeName(rng)} street`,
        `check_in: ${isoDay(visit.date)} 15:00`,
        `check_out: ${isoDay(visit.endDate)} 10:00`,
        `booking_ref: ${rng.id('').slice(0, 10).toUpperCase()}`,
        `price: ${rng.int(15, 140)} EUR per night`,
        `phone: +${rng.int(10, 99)} ${rng.int(100, 999)} ${rng.int(100000, 999999)}`,
        `website: https://example.invalid/${rng.id('').slice(0, 8)}`,
        `notes: ${sentence(rng, 8, 20)}`,
        '---',
        sentence(rng, 10, 30)
      ];
      accommodations.push({
        id: accId,
        name: `${visit.name} stay`,
        locationId: id,
        accommodationData: yamlLines.join('\n'),
        isAccommodationPublic: false,
        costTrackingLinks: [],
        createdAt: iso(visit.date - 20 * DAY_MS),
        updatedAt: iso(visit.date - 5 * DAY_MS),
        ...(a === 0 && i % 4 === 0 ? { tripId: BIG_TRIP_ID } : {})
      });
    }
    return {
      id,
      name: visit.name,
      coordinates: visit.coordinates,
      date: iso(visit.date),
      endDate: iso(visit.endDate),
      duration: visit.duration,
      ...(i % 10 === 3 ? { departureTime: `${String(rng.int(6, 22)).padStart(2, '0')}:${rng.pick(['00', '15', '30', '45'])}` } : {}),
      notes: rng.chance(0.1) ? sentence(rng, 2, 6) : '',
      instagramPosts: [],
      blogPosts: [],
      ...(i < 45 ? { accommodationData: rng.chance(0.3) ? sentence(rng, 1, 3) : '' } : {}),
      isAccommodationPublic: false,
      accommodationIds,
      costTrackingLinks: [],
      tikTokPosts: [],
      ...(i % 8 === 2 ? { wikipediaRef: `${visit.name} (synthetic)` } : {})
    };
  });

  // 36 Instagram posts, 6 blog posts, 1 TikTok across locations (public links, safe URLs).
  for (let i = 0; i < 36; i++) {
    const loc = locations[rng.int(0, locations.length - 1)];
    const code = rng.id('').slice(0, 11);
    loc.instagramPosts.push({ id: rng.id('ig'), url: `https://www.instagram.com/p/${code}/`, caption: sentence(rng, 3, 9) });
  }
  for (let i = 0; i < 6; i++) {
    const loc = locations[rng.int(0, locations.length - 1)];
    loc.blogPosts.push({ id: rng.id('blog'), title: sentence(rng, 3, 7), url: `https://blog.example.org/${rng.id('').slice(0, 12)}`, excerpt: sentence(rng, 15, 30) });
  }
  locations[rng.int(0, locations.length - 1)].tikTokPosts.push({ id: rng.id('tt'), url: `https://www.tiktok.com/@synthetic/video/${rng.int(1e9, 9e9)}`, caption: sentence(rng, 3, 8) });

  // Routes between consecutive visits: 40 simple + 8 composite, shuffled deterministically.
  const plans = [];
  for (const group of SIMPLE_ROUTE_PLAN) for (const points of group.points) plans.push({ kind: 'simple', type: group.type, points });
  for (const composite of COMPOSITE_ROUTE_PLAN) plans.push({ kind: 'composite', ...composite });
  for (let i = plans.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [plans[i], plans[j]] = [plans[j], plans[i]];
  }
  const scalePoints = n => (n <= 2 ? n : Math.max(2, Math.round(n * scale)));

  let parentPointTotal = 0;
  let subPointTotal = 0;
  let leafSegments = 0;
  const routes = plans.map((plan, i) => {
    const fromLoc = locations[i];
    const toLoc = locations[i + 1];
    const date = fromLoc.endDate;
    const base = {
      id: rng.id('route'),
      from: fromLoc.name,
      to: toLoc.name,
      fromCoords: fromLoc.coordinates,
      toCoords: toLoc.coordinates
    };
    if (plan.kind === 'simple') {
      leafSegments += 1;
      const n = scalePoints(plan.points);
      parentPointTotal += n;
      const precision = precisionFor(rng, plan.type);
      return {
        ...base,
        transportType: plan.type,
        date,
        ...(rng.chance(0.85) ? { duration: `${rng.int(1, 30)}h ${rng.int(0, 59)}m` } : {}),
        notes: rng.chance(0.2) ? sentence(rng, 2, 8) : '',
        costTrackingLinks: [],
        routePoints: pathFor(rng, plan.type, base.fromCoords, base.toCoords, n, precision),
        useManualRoutePoints: plan.type !== 'plane' && rng.chance(0.4),
        ...(rng.chance(0.9) ? { privateNotes: sentence(rng, 3, 10) } : {}),
        ...(rng.chance(0.6) ? { isReturn: false } : {}),
        ...(rng.chance(0.3) ? { doubleDistance: false } : {})
      };
    }
    // Composite: intermediate waypoints between from and to.
    const waypoints = [base.fromCoords];
    for (let s = 1; s < plan.subs.length; s++) {
      const f = s / plan.subs.length;
      waypoints.push([
        base.fromCoords[0] + (base.toCoords[0] - base.fromCoords[0]) * f + rng.normal() * 0.3,
        base.fromCoords[1] + (base.toCoords[1] - base.fromCoords[1]) * f + rng.normal() * 0.3
      ]);
    }
    waypoints.push(base.toCoords);
    const subRoutes = plan.subs.map(([type, points], s) => {
      leafSegments += 1;
      const n = scalePoints(points);
      subPointTotal += n;
      const from = waypoints[s];
      const to = waypoints[s + 1];
      return {
        id: rng.id('seg'),
        from: s === 0 ? base.from : `${placeName(rng)} junction`,
        to: s === plan.subs.length - 1 ? base.to : `${placeName(rng)} junction`,
        fromCoords: from,
        toCoords: to,
        transportType: type,
        date,
        duration: `${rng.int(1, 20)}h`,
        notes: '',
        privateNotes: sentence(rng, 2, 6),
        useManualRoutePoints: type !== 'plane',
        isReturn: false,
        costTrackingLinks: [],
        routePoints: pathFor(rng, type, from, to, n, precisionFor(rng, type)),
        ...(rng.chance(0.55) ? { doubleDistance: false } : {})
      };
    });
    const parentN = scalePoints(plan.parentPoints);
    parentPointTotal += parentN;
    return {
      ...base,
      transportType: 'multimodal',
      date,
      duration: `${rng.int(5, 40)}h`,
      notes: '',
      costTrackingLinks: [],
      ...(parentN > 0 ? { routePoints: pathFor(rng, 'bus', base.fromCoords, base.toCoords, parentN, 6) } : {}),
      useManualRoutePoints: false,
      privateNotes: sentence(rng, 3, 8),
      subRoutes
    };
  });

  // Countries / budgets.
  const countries = Array.from({ length: 10 }, (_, i) => `Country ${String.fromCharCode(65 + i)}`);
  const countryBudgets = countries.map((country, i) => {
    const periods = Array.from({ length: i % 3 === 1 ? 2 : 1 }, (_, p) => {
      const s = startMs + (i * 19 + p * 7) * DAY_MS;
      return { id: rng.id('period'), startDate: iso(s), endDate: iso(s + rng.int(4, 18) * DAY_MS), notes: '' };
    });
    return {
      id: rng.id('budget'),
      country,
      ...(i < 6 ? { amount: rng.int(800, 4000) } : {}),
      currency: 'EUR',
      notes: '',
      periods
    };
  });

  // 1009 expenses; 20 cash sources with 238 allocations among them.
  const expenses = [];
  const allIds = Array.from({ length: 1009 }, () => rng.id('exp'));
  const sourceIdx = new Set();
  while (sourceIdx.size < 20) sourceIdx.add(rng.int(0, 1008));
  const sourceIds = [...sourceIdx].map(i => allIds[i]);
  const allocations = new Map(sourceIds.map(id => [id, []]));
  const nonSource = allIds.map((_, i) => i).filter(i => !sourceIdx.has(i));
  const allocationIdx = new Set();
  while (allocationIdx.size < 238) allocationIdx.add(rng.pick(nonSource));
  const refTypes = [];
  for (let i = 0; i < 846; i++) refTypes.push('location');
  for (let i = 0; i < 64; i++) refTypes.push('accommodation');
  for (let i = 0; i < 44; i++) refTypes.push('route');
  for (let i = 0; i < 55; i++) refTypes.push('none');
  for (let i = refTypes.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [refTypes[i], refTypes[j]] = [refTypes[j], refTypes[i]];
  }
  for (let i = 0; i < 1009; i++) {
    const id = allIds[i];
    const dateMs = startMs - 30 * DAY_MS + Math.floor(rng.next() * ((endMs - startMs) / DAY_MS + 30)) * DAY_MS;
    const amount = Number(Math.exp(rng.normal() * 1.1 + 2.6).toFixed(2));
    const country = rng.chance(0.08) ? 'General' : rng.pick(countries);
    const expense = {
      id,
      date: iso(dateMs),
      amount,
      currency: 'EUR',
      category: rng.pick(CATEGORIES),
      country,
      description: `${rng.pick(WORDS)} ${rng.int(1, 99)}`,
      isGeneralExpense: country === 'General',
      expenseType: 'actual'
    };
    const ref = refTypes[i];
    if (ref === 'location') {
      const loc = rng.pick(locations);
      expense.travelReference = { type: 'location', locationId: loc.id, description: loc.name };
      loc.costTrackingLinks.push({ expenseId: id, description: expense.description });
    } else if (ref === 'accommodation') {
      const acc = rng.pick(accommodations);
      expense.travelReference = { type: 'accommodation', accommodationId: acc.id, description: acc.name };
      acc.costTrackingLinks.push({ expenseId: id, description: expense.description });
    } else if (ref === 'route') {
      const route = rng.pick(routes);
      expense.travelReference = { type: 'route', routeId: route.id, description: `${route.from} → ${route.to}` };
      route.costTrackingLinks.push({ expenseId: id, description: expense.description });
    }
    if (rng.chance(0.75)) expense.notes = rng.chance(0.05) ? sentence(rng, 2, 6) : '';
    if (rng.chance(0.725)) {
      expense.source = rng.chance(0.6) ? 'ynab-api' : 'ynab-file';
      expense.hash = createHash('sha1').update(`${id}|${amount}`).digest('hex').slice(0, 16);
    }
    if (expense.source === 'ynab-api') {
      expense.ynabTransactionId = rng.id('').slice(0, 8) + '-' + rng.id('').slice(0, 4) + '-' + rng.id('').slice(0, 12);
      expense.ynabImportId = `YNAB:${Math.round(amount * -1000)}:${isoDay(dateMs)}:1`;
    }
    if (sourceIdx.has(i)) {
      const rate = Number(rng.range(800, 1400).toFixed(4));
      const base = Number(rng.range(100, 400).toFixed(2));
      expense.amount = base;
      expense.category = 'Cash';
      expense.cashTransaction = {
        kind: 'source',
        cashTransactionId: id,
        sourceType: 'exchange',
        localCurrency: 'XLC',
        originalLocalAmount: Number((base * rate).toFixed(2)),
        remainingLocalAmount: 0,
        originalBaseAmount: base,
        remainingBaseAmount: 0,
        exchangeRate: rate,
        allocationIds: []
      };
    } else if (allocationIdx.has(i)) {
      const srcId = rng.pick(sourceIds);
      const localAmount = Number(rng.range(1000, 60000).toFixed(2));
      const baseAmount = Number((localAmount / 1000).toFixed(2));
      expense.amount = baseAmount;
      expense.cashTransaction = {
        kind: 'allocation',
        cashTransactionId: srcId,
        parentExpenseId: srcId,
        localCurrency: 'XLC',
        localAmount,
        baseAmount,
        exchangeRate: 1000,
        segments: [{ sourceExpenseId: srcId, localAmount, baseAmount }]
      };
      allocations.get(srcId).push(id);
    }
    expenses.push(expense);
  }
  for (const e of expenses) {
    if (e.cashTransaction?.kind === 'source') e.cashTransaction.allocationIds = allocations.get(e.id);
  }
  expenses[rng.int(0, 1008)].isPendingYnabImport = true;

  const publicUpdates = Array.from({ length: 63 }, (_, i) => ({
    id: rng.id('upd'),
    createdAt: iso(startMs + i * 3 * DAY_MS + rng.int(0, 80000) * 1000),
    message: `${sentence(rng, 6, 12)}`,
    ...(i % 5 === 0 ? { links: [{ url: `https://blog.example.org/${rng.id('').slice(0, 10)}`, title: sentence(rng, 2, 4) }] } : {})
  }));

  const payeeCategoryDefaults = {};
  for (let i = 0; i < 347; i++) payeeCategoryDefaults[`Payee ${placeName(rng)} ${i}`] = rng.pick(CATEGORIES);

  const trip = {
    schemaVersion: 9,
    id: BIG_TRIP_ID,
    title: 'Synthetic South America Loop',
    description: 'Deterministic synthetic trip for performance benchmarks.',
    startDate: iso(startMs),
    endDate: iso(endMs),
    createdAt: tripCreated,
    updatedAt: iso(endMs + 2 * DAY_MS),
    travelData: { instagramUsername: 'synthetic.traveller', locations, routes },
    costData: {
      overallBudget: 18000,
      reservedBudget: 1500,
      currency: 'EUR',
      countryBudgets,
      expenses,
      customCategories: CATEGORIES,
      ynabImportData: {
        mappings: Array.from({ length: 110 }, (_, i) => ({
          ynabCategory: `Travel: ${placeName(rng)} ${i}`,
          mappingType: i % 9 === 0 ? 'none' : i % 4 === 0 ? 'general' : 'country',
          ...(i % 9 !== 0 && i % 4 !== 0 ? { countryName: rng.pick(countries) } : {})
        })),
        importedTransactionHashes: Array.from({ length: 6 }, () => rng.id('h')),
        lastImportDate: iso(endMs),
        lastImportedTransactionHashes: [],
        payeeCategoryDefaults
      },
      ynabConfig: {
        costTrackerId: BIG_TRIP_ID,
        selectedBudgetId: 'synthetic-budget',
        selectedBudgetName: 'Synthetic budget',
        currency: 'EUR'
      }
    },
    accommodations,
    publicUpdates
  };

  return { trip, stats: { parentPointTotal, subPointTotal, leafSegments, locations: locations.length, routes: routes.length, subRoutes: routes.reduce((a, r) => a + (r.subRoutes?.length || 0), 0) } };
}

function buildSmallTrip(rng, id, title, startIso, nLocations) {
  const startMs = Date.parse(startIso);
  const visits = buildItinerary(rng, nLocations, nLocations, startMs, startMs + nLocations * 3 * DAY_MS);
  const locations = visits.map(v => ({
    id: rng.id('loc'), name: v.name, coordinates: v.coordinates, date: iso(v.date), endDate: iso(v.endDate), duration: v.duration,
    notes: '', instagramPosts: [], blogPosts: [], tikTokPosts: [], accommodationIds: [], costTrackingLinks: [], isAccommodationPublic: false
  }));
  const routes = locations.slice(1).map((loc, i) => ({
    id: rng.id('route'), from: locations[i].name, to: loc.name, fromCoords: locations[i].coordinates, toCoords: loc.coordinates,
    transportType: i % 2 ? 'bus' : 'train', date: locations[i].endDate, notes: '', costTrackingLinks: [],
    routePoints: groundPath(rng, locations[i].coordinates, loc.coordinates, 200, 6), useManualRoutePoints: true
  }));
  return {
    schemaVersion: 9,
    id,
    title,
    description: 'Small synthetic trip.',
    startDate: iso(startMs),
    endDate: iso(startMs + nLocations * 3 * DAY_MS),
    createdAt: iso(startMs - 10 * DAY_MS),
    updatedAt: iso(startMs - 5 * DAY_MS),
    travelData: { locations, routes },
    costData: {
      overallBudget: 1000, currency: 'EUR', countryBudgets: [], customCategories: CATEGORIES.slice(0, 5),
      expenses: Array.from({ length: 12 }, () => ({
        id: rng.id('exp'), date: iso(startMs + rng.int(0, nLocations * 3) * DAY_MS), amount: Number(rng.range(3, 80).toFixed(2)),
        currency: 'EUR', category: rng.pick(CATEGORIES.slice(0, 5)), country: 'General', description: rng.pick(WORDS), isGeneralExpense: true, expenseType: 'actual'
      }))
    },
    accommodations: [],
    publicUpdates: []
  };
}

function buildShadow(rng, bigTrip) {
  const anchor = bigTrip.travelData.locations[bigTrip.travelData.locations.length - 1];
  const shadowLocations = Array.from({ length: 5 }, (_, i) => {
    const date = Date.parse(bigTrip.endDate) + (i + 1) * 4 * DAY_MS;
    return {
      id: rng.id('shadowloc'), name: placeName(rng),
      coordinates: [anchor.coordinates[0] + rng.normal() * 2, anchor.coordinates[1] + rng.normal() * 2],
      date: iso(date), endDate: iso(date + 3 * DAY_MS), duration: 3, notes: sentence(rng, 3, 8),
      instagramPosts: [], blogPosts: [], tikTokPosts: [], accommodationIds: [], costTrackingLinks: []
    };
  });
  const shadowRoutes = shadowLocations.slice(1).map((loc, i) => ({
    id: rng.id('shadowroute'), from: shadowLocations[i].name, to: loc.name,
    fromCoords: shadowLocations[i].coordinates, toCoords: loc.coordinates,
    transportType: 'bus', date: shadowLocations[i].endDate, notes: '', costTrackingLinks: [],
    routePoints: groundPath(rng, shadowLocations[i].coordinates, loc.coordinates, 2000, 6), useManualRoutePoints: true
  }));
  return {
    [bigTrip.id]: {
      id: rng.id('shadow'), basedOn: bigTrip.id, shadowLocations, shadowRoutes, shadowAccommodations: [],
      createdAt: bigTrip.createdAt, updatedAt: bigTrip.updatedAt
    }
  };
}

export function generateFixture({ out = DEFAULT_FIXTURE_DIR, seed = 20261207, scale = 1 } = {}) {
  const outDir = resolve(out);
  const dataDir = join(outDir, 'data');
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(join(dataDir, 'backups'), { recursive: true });
  const rng = makeRng(seed);

  const { trip: bigTrip, stats } = buildBigTrip(rng, scale);
  const small = [
    buildSmallTrip(rng, SMALL_TRIP_IDS[0], 'Synthetic Alpine Weekend', '2025-06-10T00:00:00.000Z', 4),
    buildSmallTrip(rng, SMALL_TRIP_IDS[1], 'Synthetic Coastal Rail', '2025-08-02T00:00:00.000Z', 6)
  ];
  const files = {};
  const write = (name, value) => {
    const content = JSON.stringify(value, null, 2);
    writeFileSync(join(dataDir, name), content);
    files[name] = Buffer.byteLength(content);
    return content;
  };
  write(`trip-${bigTrip.id}.json`, bigTrip);
  for (const t of small) write(`trip-${t.id}.json`, t);
  write('shadowTravelData.json', buildShadow(rng, bigTrip));
  const now = '2026-12-01T00:00:00.000Z';
  write('backup-metadata.json', {
    version: '1.0', lastUpdated: now,
    backups: Array.from({ length: 3 }, (_, i) => ({
      id: `backup-perf-${i}`, originalId: `perfdeleted${i}`, type: i % 2 ? 'cost' : 'trip', title: `Deleted synthetic ${i}`,
      deletedAt: now, filePath: `backups/deleted-trip-perfdeleted${i}.json`, fileSize: 2, checksum: 'synthetic', deletionReason: 'trip_deletion', backupVersion: '1.0'
    })),
    storageStats: { totalSize: 6, totalCount: 3, lastCalculated: now }
  });
  for (let i = 0; i < 3; i++) writeFileSync(join(dataDir, 'backups', `deleted-trip-perfdeleted${i}.json`), '{}');

  const compactBytes = Buffer.byteLength(JSON.stringify(bigTrip));
  // Unique public markers (name + coordinates, first visit first), as the public map merges repeat visits.
  const markerMap = new Map();
  for (const loc of [...bigTrip.travelData.locations].sort((a, b) => a.date.localeCompare(b.date))) {
    const key = `${loc.name.trim().toLowerCase()}|${loc.coordinates.join(',')}`;
    const existing = markerMap.get(key);
    if (!existing) markerMap.set(key, { name: loc.name, coordinates: loc.coordinates, ...(loc.wikipediaRef ? { wikipediaRef: loc.wikipediaRef } : {}) });
    else if (!existing.wikipediaRef && loc.wikipediaRef) existing.wikipediaRef = loc.wikipediaRef;
  }
  const manifest = {
    fixtureVersion: FIXTURE_VERSION,
    seed,
    scale,
    bigTripId: bigTrip.id,
    smallTripIds: SMALL_TRIP_IDS,
    expected: {
      locations: stats.locations,
      uniqueLocationCoordinates: new Set(bigTrip.travelData.locations.map(l => l.coordinates.join(','))).size,
      publicMarkers: markerMap.size,
      routes: stats.routes,
      subRoutes: stats.subRoutes,
      leafRouteSegments: stats.leafSegments,
      parentRoutePoints: stats.parentPointTotal,
      subRoutePoints: stats.subPointTotal,
      expenses: bigTrip.costData.expenses.length,
      countryBudgets: bigTrip.costData.countryBudgets.length,
      categories: bigTrip.costData.customCategories.length,
      accommodations: bigTrip.accommodations.length,
      publicUpdates: bigTrip.publicUpdates.length
    },
    publicMarkers: [...markerMap.values()],
    bytes: { bigTripPretty: files[`trip-${bigTrip.id}.json`], bigTripCompact: compactBytes, files }
  };
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { outDir, dataDir, manifest };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: DEFAULT_FIXTURE_DIR },
      seed: { type: 'string', default: '20261207' },
      scale: { type: 'string', default: '1' }
    }
  });
  const started = Date.now();
  const { outDir, manifest } = generateFixture({ out: values.out, seed: Number(values.seed), scale: Number(values.scale) });
  console.log(JSON.stringify({ outDir, ms: Date.now() - started, ...manifest.expected, bytes: manifest.bytes }, null, 2));
}
