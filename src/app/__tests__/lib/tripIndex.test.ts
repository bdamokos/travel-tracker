/**
 * @jest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

type TripIndexModule = typeof import('../../lib/tripIndex');

const TRIP_ID = 'indexTrip';

const buildTrip = (title: string) => ({
  schemaVersion: 9,
  id: TRIP_ID,
  title,
  description: 'A description',
  startDate: '2026-06-01',
  endDate: '2026-06-10',
  createdAt: '2026-05-01T00:00:00.000Z',
  updatedAt: '2026-05-02T00:00:00.000Z',
  travelData: {
    locations: [
      { id: 'loc-1', name: 'Paris', coordinates: [48.85, 2.35], date: '2026-06-01', wikipediaRef: 'Paris' },
      { id: 'loc-2', name: 'Secret Base', coordinates: [1, 2], date: '2026-06-03', notes: 'SENTINEL_NOTES' },
    ],
    routes: [
      { id: 'route-1', from: 'Paris', to: 'Lyon', routePoints: [[48.85, 2.35], [45.76, 4.83]] },
    ],
  },
  accommodations: [
    { id: 'acc-1', name: 'Hotel', locationId: 'loc-1', isAccommodationPublic: true },
    { id: 'acc-2', name: 'Private', locationId: 'loc-1', isAccommodationPublic: false },
  ],
  costData: { expenses: [{ id: 'SENTINEL_EXPENSE' }] },
  publicUpdates: [
    { id: 'u-1', message: 'Arrived in Paris', createdAt: '2026-06-01T10:00:00.000Z', kind: 'location', locationName: 'Paris' },
    { id: 'u-2', message: 'Arrived in Nowhere', createdAt: '2026-06-02T10:00:00.000Z', kind: 'location', locationName: 'Nowhere' },
  ],
});

describe('trip index sidecars', () => {
  let dataDir: string;
  let tripFileReads: number;

  const tripPath = (): string => join(dataDir, `trip-${TRIP_ID}.json`);
  const indexDir = (): string => join(dataDir, '.derived', 'trip-index');

  const loadModule = async (): Promise<TripIndexModule> => {
    jest.doMock('fs/promises', () => {
      const actual = jest.requireActual('fs/promises') as typeof import('fs/promises');
      return {
        ...actual,
        readFile: (...args: Parameters<typeof actual.readFile>) => {
          if (String(args[0]) === tripPath()) tripFileReads += 1;
          return actual.readFile(...args);
        },
      };
    });
    return import('../../lib/tripIndex');
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'travel-tracker-trip-index-'));
    process.env.TEST_DATA_DIR = dataDir;
    tripFileReads = 0;
    jest.resetModules();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.dontMock('fs/promises');
    jest.resetModules();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('builds a slim summary, stores it atomically and reuses it without re-reading the trip', async () => {
    writeFileSync(tripPath(), JSON.stringify(buildTrip('First')));
    const { getTripSummary } = await loadModule();

    const summary = await getTripSummary(TRIP_ID);
    expect(summary).toMatchObject({
      id: TRIP_ID,
      title: 'First',
      description: 'A description',
      hasTravel: true,
      hasCost: true,
      locationCount: 2,
      travelLocationCount: 2,
      accommodationCount: 2,
      publicAccommodationCount: 1,
      routeCount: 1,
    });
    expect(summary?.locations[0]).toEqual({
      id: 'loc-1',
      name: 'Paris',
      coordinates: [48.85, 2.35],
      date: '2026-06-01',
      endDate: undefined,
      wikipediaRef: 'Paris',
    });
    expect(summary?.rssUpdates.map(update => update.id)).toEqual(['u-1']);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('routePoints');
    expect(serialized).not.toContain('SENTINEL');

    const files = readdirSync(indexDir());
    expect(files).toEqual([`trip-${TRIP_ID}.json`]);
    const record = JSON.parse(readFileSync(join(indexDir(), files[0]), 'utf-8'));
    const stats = statSync(tripPath());
    expect(record).toMatchObject({ v: 1, mtimeMs: stats.mtimeMs, size: stats.size, ino: stats.ino });

    expect(tripFileReads).toBe(1);
    await getTripSummary(TRIP_ID);
    expect(tripFileReads).toBe(1);
  });

  it('rebuilds when the trip file mtime changes, even at the same size', async () => {
    writeFileSync(tripPath(), JSON.stringify(buildTrip('AAAA')));
    const { getTripSummary } = await loadModule();
    expect((await getTripSummary(TRIP_ID))?.title).toBe('AAAA');

    const before = statSync(tripPath());
    writeFileSync(tripPath(), JSON.stringify(buildTrip('BBBB')));
    utimesSync(tripPath(), new Date(), new Date(before.mtimeMs + 5000));
    expect(statSync(tripPath()).size).toBe(before.size);

    expect((await getTripSummary(TRIP_ID))?.title).toBe('BBBB');
    expect(tripFileReads).toBe(2);
  });

  it('rebuilds when the build identity changes (a deploy), even if the trip did not', async () => {
    const previous = process.env.TRAVEL_TRACKER_BUILD_ID;
    try {
      writeFileSync(tripPath(), JSON.stringify(buildTrip('AAAA')));
      process.env.TRAVEL_TRACKER_BUILD_ID = 'build-a';
      const { getTripSummary, buildTripEtag } = await loadModule();
      const version = { mtimeMs: 1, size: 2, ino: 3 };
      const etagA = buildTripEtag(version, 'public');
      await getTripSummary(TRIP_ID);
      await getTripSummary(TRIP_ID);
      expect(tripFileReads).toBe(1);

      process.env.TRAVEL_TRACKER_BUILD_ID = 'build-b';
      await getTripSummary(TRIP_ID);
      expect(tripFileReads).toBe(2);
      expect(buildTripEtag(version, 'public')).not.toBe(etagA);
    } finally {
      if (previous === undefined) delete process.env.TRAVEL_TRACKER_BUILD_ID;
      else process.env.TRAVEL_TRACKER_BUILD_ID = previous;
    }
  });

  it('rebuilds when the trip file size changes', async () => {
    writeFileSync(tripPath(), JSON.stringify(buildTrip('Short')));
    const { getTripSummary } = await loadModule();
    expect((await getTripSummary(TRIP_ID))?.title).toBe('Short');

    const before = statSync(tripPath());
    writeFileSync(tripPath(), JSON.stringify(buildTrip('A much longer title')));
    utimesSync(tripPath(), before.atime, before.mtime);

    expect((await getTripSummary(TRIP_ID))?.title).toBe('A much longer title');
  });

  it('builds a stale summary once for concurrent readers (single flight)', async () => {
    writeFileSync(tripPath(), JSON.stringify(buildTrip('Concurrent')));
    const { getTripSummary } = await loadModule();

    const results = await Promise.all(Array.from({ length: 5 }, () => getTripSummary(TRIP_ID)));

    expect(results.every(result => result?.title === 'Concurrent')).toBe(true);
    expect(tripFileReads).toBe(1);
    expect(readdirSync(indexDir()).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('lists every readable trip and skips corrupt files without failing the list', async () => {
    writeFileSync(tripPath(), JSON.stringify(buildTrip('Good')));
    writeFileSync(join(dataDir, 'trip-broken.json'), '{"schemaVersion": 9, "id": "broken"');
    writeFileSync(join(dataDir, 'not-a-trip.json'), '{}');
    const { listTripSummaries } = await loadModule();

    const summaries = await listTripSummaries();

    expect(summaries.map(summary => summary.id)).toEqual([TRIP_ID]);
    expect(readdirSync(indexDir())).toEqual([`trip-${TRIP_ID}.json`]);
  });

  it('returns null for invalid or missing trip ids', async () => {
    const { getTripSummary, statTripFile } = await loadModule();
    expect(await getTripSummary('../etc')).toBeNull();
    expect(await getTripSummary('missing')).toBeNull();
    expect(await statTripFile('../etc')).toBeNull();
  });

  it('derives entity tags from the file version and salt and compares them weakly', async () => {
    const { buildTripEtag, ifNoneMatchSatisfied } = await loadModule();
    const version = { mtimeMs: 1, size: 2, ino: 3 };
    const etag = buildTripEtag(version, 'public');

    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(buildTripEtag(version, 'admin')).not.toBe(etag);
    expect(buildTripEtag({ ...version, size: 3 }, 'public')).not.toBe(etag);
    expect(ifNoneMatchSatisfied(etag, etag)).toBe(true);
    expect(ifNoneMatchSatisfied(`"other", W/${etag}`, etag)).toBe(true);
    expect(ifNoneMatchSatisfied('*', etag)).toBe(true);
    expect(ifNoneMatchSatisfied('"other"', etag)).toBe(false);
    expect(ifNoneMatchSatisfied(null, etag)).toBe(false);
  });
});
