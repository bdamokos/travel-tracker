/**
 * @jest-environment node
 */

import { readFileSync, readdirSync } from 'fs';
import { rename, rm, writeFile } from 'fs/promises';
import { join } from 'path';

import { getDataDir } from '@/app/lib/dataDirectory';
import { getUnifiedTripFilePath } from '@/app/lib/dataFilePaths';
import { CURRENT_SCHEMA_VERSION, type UnifiedTripData } from '@/app/lib/dataMigration';
import { getMapPageData } from '@/app/lib/publicMapModelStore';
import { loadUnifiedTripData, loadUnifiedTripDataForRender } from '@/app/lib/unifiedDataService';

type LoadHook = (() => Promise<void>) | null;

// loadUnifiedTripData reads the real file; loadUnifiedTripDataForRender behaves like React cache()
// within one server request: the first result is returned for the rest of the request.
jest.mock('@/app/lib/unifiedDataService', () => {
  const actual = jest.requireActual('@/app/lib/unifiedDataService');
  const state: { afterRead: LoadHook; memo: Map<string, Promise<unknown>> } = { afterRead: null, memo: new Map() };
  const loadUnifiedTripData = jest.fn(async (tripId: string) => {
    const data = await actual.loadUnifiedTripData(tripId);
    const hook = state.afterRead;
    state.afterRead = null;
    if (hook) await hook();
    return data;
  });
  const loadUnifiedTripDataForRender = jest.fn((tripId: string) => {
    if (!state.memo.has(tripId)) state.memo.set(tripId, loadUnifiedTripData(tripId));
    return state.memo.get(tripId);
  });
  return { __esModule: true, ...actual, loadUnifiedTripData, loadUnifiedTripDataForRender, __state: state };
});

const mockState = (jest.requireMock('@/app/lib/unifiedDataService') as {
  __state: { afterRead: LoadHook; memo: Map<string, Promise<unknown>> };
}).__state;

const TRIP_ID = 'freshreadtrip';

const trip = (placeName: string): UnifiedTripData => ({
  schemaVersion: CURRENT_SCHEMA_VERSION,
  id: TRIP_ID,
  title: 'Fresh read trip',
  description: '',
  startDate: '2026-06-01',
  endDate: '2026-06-10',
  createdAt: '2026-05-01T00:00:00.000Z',
  updatedAt: '2026-05-01T00:00:00.000Z',
  travelData: {
    locations: [
      { id: 'l1', name: placeName, coordinates: [48.85, 2.35], date: new Date('2026-06-02T00:00:00.000Z') },
    ],
    routes: [],
  },
  accommodations: [],
  publicUpdates: [],
});

/** Saves the way the app does: a new file renamed into place. */
const saveTrip = async (data: UnifiedTripData): Promise<void> => {
  const path = getUnifiedTripFilePath(TRIP_ID);
  await writeFile(`${path}.tmp`, JSON.stringify(data));
  await rename(`${path}.tmp`, path);
};

const storedPages = (): string[] => {
  const dir = join(getDataDir(), '.derived', 'map', TRIP_ID, 'public');
  return readdirSync(dir)
    .filter(entry => !entry.startsWith('.'))
    .map(entry => readFileSync(join(dir, entry, 'page.json'), 'utf-8'));
};

describe('map model store reads sources fresh on every build attempt', () => {
  beforeEach(async () => {
    mockState.afterRead = null;
    mockState.memo.clear();
    await rm(join(getDataDir(), '.derived', 'map', TRIP_ID), { recursive: true, force: true });
    await saveTrip(trip('OLD-PLACE'));
  });

  afterAll(async () => {
    await rm(join(getDataDir(), '.derived', 'map', TRIP_ID), { recursive: true, force: true });
    await rm(getUnifiedTripFilePath(TRIP_ID), { force: true });
  });

  it('retries a build interrupted by a save with the saved trip, not the request-cached one', async () => {
    // Earlier in the same request (generateMetadata, layout) the trip was loaded and memoised.
    await loadUnifiedTripDataForRender(TRIP_ID);
    // The build's first read sees the old file; a save lands before the store re-stats it.
    mockState.afterRead = () => saveTrip(trip('NEW-PLACE'));

    const page = await getMapPageData(TRIP_ID, 'public');

    expect(JSON.stringify(page)).toContain('NEW-PLACE');
    expect(JSON.stringify(page)).not.toContain('OLD-PLACE');
    const stored = storedPages();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toContain('NEW-PLACE');
    expect(stored[0]).not.toContain('OLD-PLACE');
  });

  it('does not file a copy memoised before a save under the saved file key', async () => {
    await loadUnifiedTripDataForRender(TRIP_ID);
    await saveTrip(trip('NEW-PLACE'));

    const page = await getMapPageData(TRIP_ID, 'public');

    expect(JSON.stringify(page)).toContain('NEW-PLACE');
    const stored = storedPages();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toContain('NEW-PLACE');
    expect(stored[0]).not.toContain('OLD-PLACE');
    expect(loadUnifiedTripData).toHaveBeenCalledTimes(2);
  });
});
