/**
 * @jest-environment node
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NextRequest, NextResponse } from 'next/server';

jest.mock('@/app/lib/server-domains', () => ({
  __esModule: true,
  isAdminDomain: jest.fn(async () => true),
  isAdminHost: jest.fn((host: string | null) => host === 'admin.example.test'),
}));

jest.mock('@/app/lib/unifiedDataService', () => {
  const actual = jest.requireActual('@/app/lib/unifiedDataService') as typeof import('@/app/lib/unifiedDataService');
  return { __esModule: true, ...actual, loadUnifiedTripData: jest.fn(actual.loadUnifiedTripData) };
});

const ADMIN_HOST = 'admin.example.test';
const PUBLIC_HOST = 'public.example.test';
const FIXTURE_TRIPS = ['perfsouthamerica', 'perfsmalltripone', 'perfsmalltriptwo'];
const EDGE_TRIP = 'edgecases';
const NO_COST_TRIP = 'nocost';

/** Plain YYYY-MM-DD dates (not revived), ISO dates (revived to Date and back), privacy and YNAB fields. */
const edgeTrip = {
  schemaVersion: 9,
  id: EDGE_TRIP,
  title: 'Edge cases',
  description: 'Dates: 2025-01-01 and 2025-01-01T00:00:00.000Z',
  startDate: '2025-01-01',
  endDate: '2025-02-01T00:00:00.000Z',
  createdAt: '2024-12-01T10:11:12.123Z',
  updatedAt: '2024-12-02',
  publicUpdates: [{ id: 'u1', date: '2025-01-03T00:00:00.000Z', message: 'Hello é ✈ "quoted" \\ backslash' }],
  travelData: {
    instagramUsername: 'SENTINEL_INSTAGRAM',
    locations: [
      {
        id: 'l1',
        name: 'Ünïcode City',
        coordinates: [-12.0464, -77.0428],
        date: '2025-01-01',
        endDate: '2025-01-02T00:00:00.000Z',
        notes: 'SENTINEL_LOCATION_NOTE',
        accommodationData: 'SENTINEL_ACCOMMODATION_TEXT',
        isAccommodationPublic: false,
        costTrackingLinks: [{ expenseId: 'e1', description: 'stay' }, { expenseId: 'gone' }],
      },
    ],
    routes: [
      {
        id: 'r1',
        from: 'Ünïcode City',
        to: 'B',
        fromCoords: [-12.0464, -77.0428],
        toCoords: [-13.5, -71.9],
        transportType: 'plane',
        date: '2025-01-02T00:00:00.000Z',
        privateNotes: 'SENTINEL_ROUTE_PRIVATE',
        routePoints: [[-12.0464, -77.0428], [-12.9, -74.1], [-13.5, -71.9]],
        costTrackingLinks: [{ expenseId: 'e2', splitMode: 'percentage', splitValue: 100 }],
        subRoutes: [
          { id: 's1', from: 'Ünïcode City', to: 'B', transportType: 'plane', privateNotes: 'SENTINEL_SEGMENT_PRIVATE', costTrackingLinks: [{ expenseId: 'e3' }] },
        ],
      },
    ],
    days: [
      { id: 'd1', date: '2025-01-01', locations: [{ id: 'dl1', name: 'Day place', coordinates: [1, 2], date: '2025-01-01', notes: 'SENTINEL_DAY_NOTE' }] },
    ],
  },
  accommodations: [
    { id: 'a1', name: 'Public inn', locationId: 'l1', accommodationData: 'SENTINEL_PUBLIC_INN', isAccommodationPublic: true, costTrackingLinks: [{ expenseId: 'e4' }] },
    { id: 'a2', name: 'Private flat', locationId: 'l1', accommodationData: 'SENTINEL_PRIVATE_FLAT', isAccommodationPublic: false },
  ],
  costData: {
    overallBudget: 1000,
    currency: 'EUR',
    countryBudgets: [],
    expenses: [
      { id: 'e1', date: '2025-01-01T00:00:00.000Z', amount: 10.5, currency: 'EUR', category: 'Food', country: 'Peru', description: 'a', expenseType: 'actual' },
      { id: 'e2', date: '2025-01-02', amount: 99, currency: 'USD', category: 'Transport', country: 'Peru', description: 'b', expenseType: 'actual' },
      { id: 'e3', date: '2025-01-02T00:00:00.000Z', amount: 1, currency: 'EUR', category: 'Transport', country: 'Peru', description: 'c', expenseType: 'actual' },
      { id: 'e4', date: '2025-01-02T00:00:00.000Z', amount: 2, currency: 'EUR', category: 'Stay', country: 'Peru', description: 'd', expenseType: 'actual' },
      { id: 'e5', date: '2025-01-02T00:00:00.000Z', amount: 3, currency: 'EUR', category: 'Stay', country: 'Peru', description: 'legacy', expenseType: 'actual', travelReference: { type: 'accommodation', accommodationId: 'a2', description: 'legacy link' } },
    ],
    ynabConfig: { apiKey: 'SENTINEL_YNAB_KEY', budgetId: 'b1' },
  },
};

const noCostTrip = {
  ...edgeTrip,
  id: NO_COST_TRIP,
  costData: undefined,
};

type Kind = 'travel-data-admin' | 'travel-data-public' | 'cost-tracking' | 'expense-links';

describe('stored trip GET responses (tripResponseStore)', () => {
  let fixtureDir: string;
  let dataDir: string;

  beforeAll(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'travel-tracker-trip-response-fixture-'));
    execFileSync(process.execPath, [join(process.cwd(), 'tools/perf/fixture.mjs'), '--out', fixtureDir, '--scale', '0.02'], { stdio: 'ignore' });
  });

  afterAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'travel-tracker-trip-response-'));
    process.env.TEST_DATA_DIR = dataDir;
    process.env.TRAVEL_TRACKER_BUILD_ID = 'test-build';
    for (const id of FIXTURE_TRIPS) {
      copyFileSync(join(fixtureDir, 'data', `trip-${id}.json`), join(dataDir, `trip-${id}.json`));
    }
    writeFileSync(join(dataDir, `trip-${EDGE_TRIP}.json`), JSON.stringify(edgeTrip, null, 2));
    writeFileSync(join(dataDir, `trip-${NO_COST_TRIP}.json`), JSON.stringify(noCostTrip, null, 2));
    jest.resetModules();
    // The edge trip links a deleted expense on purpose (hasValidationWarnings), which the cost
    // builder reports with console.warn.
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const tripRequest = (url: string, host: string, headers: Record<string, string> = {}): NextRequest =>
    new NextRequest(`https://${host}${url}`, { headers: { host, ...headers } });

  const callKind = async (kind: Kind, id: string): Promise<Response> => {
    if (kind === 'travel-data-admin' || kind === 'travel-data-public') {
      const { GET } = await import('@/app/api/travel-data/route');
      return GET(tripRequest(`/api/travel-data?id=${id}`, kind === 'travel-data-admin' ? ADMIN_HOST : PUBLIC_HOST));
    }
    if (kind === 'cost-tracking') {
      const { GET } = await import('@/app/api/cost-tracking/route');
      return GET(tripRequest(`/api/cost-tracking?id=${id}`, ADMIN_HOST));
    }
    const { GET } = await import('@/app/api/travel-data/[tripId]/expense-links/route');
    return GET(tripRequest(`/api/travel-data/${id}/expense-links`, ADMIN_HOST), { params: Promise.resolve({ tripId: id }) });
  };

  /**
   * The handlers' code path before responses were stored (877e528), reproduced from the same
   * modules: load with the date reviver and migration, build the body, `NextResponse.json`.
   */
  const expectedBody = async (kind: Kind, id: string): Promise<string | null> => {
    const { loadUnifiedTripData } = await import('@/app/lib/unifiedDataService');
    const { filterTravelDataForServer } = await import('@/app/lib/serverPrivacyUtils');
    const { validateAllTripBoundaries } = await import('@/app/lib/tripBoundaryValidation');
    const { redactYnabConfig } = await import('@/app/lib/ynabConfigSecurity');
    const { buildExpenseLinksResponse } = await import('@/app/lib/tripResponses');
    const unifiedData = await loadUnifiedTripData(id);
    if (!unifiedData) return null;

    if (kind === 'travel-data-admin' || kind === 'travel-data-public') {
      const travelData = {
        id: unifiedData.id,
        title: unifiedData.title,
        description: unifiedData.description,
        startDate: unifiedData.startDate,
        endDate: unifiedData.endDate,
        instagramUsername: unifiedData.travelData?.instagramUsername,
        locations: unifiedData.travelData?.locations || [],
        routes: unifiedData.travelData?.routes || [],
        days: unifiedData.travelData?.days,
        accommodations: unifiedData.accommodations || [],
        publicUpdates: unifiedData.publicUpdates || []
      };
      const host = kind === 'travel-data-admin' ? ADMIN_HOST : PUBLIC_HOST;
      return NextResponse.json(filterTravelDataForServer(travelData, host)).text();
    }
    if (kind === 'cost-tracking') {
      if (!unifiedData.costData) return null;
      const validation = validateAllTripBoundaries(unifiedData);
      return NextResponse.json({
        id: `cost-${id}`,
        tripId: id,
        tripTitle: unifiedData.title,
        tripStartDate: unifiedData.startDate,
        tripEndDate: unifiedData.endDate,
        overallBudget: unifiedData.costData.overallBudget,
        reservedBudget: unifiedData.costData.reservedBudget,
        currency: unifiedData.costData.currency,
        customCategories: unifiedData.costData.customCategories,
        countryBudgets: unifiedData.costData.countryBudgets,
        expenses: unifiedData.costData.expenses,
        ynabImportData: unifiedData.costData.ynabImportData,
        ynabConfig: redactYnabConfig(unifiedData.costData.ynabConfig),
        createdAt: unifiedData.createdAt,
        updatedAt: unifiedData.updatedAt,
        hasValidationWarnings: !validation.isValid
      }).text();
    }
    // Moved verbatim from the expense-links handler into tripResponses.ts.
    return NextResponse.json(buildExpenseLinksResponse(unifiedData)).text();
  };

  const loadCalls = async (): Promise<number> => {
    const { loadUnifiedTripData } = await import('@/app/lib/unifiedDataService');
    return (loadUnifiedTripData as jest.MockedFunction<typeof loadUnifiedTripData>).mock.calls.length;
  };

  const kindDir = (id: string, kind: Kind): string => join(dataDir, '.derived', 'responses', id, kind);

  const storedFiles = (id: string, kind: Kind): string[] =>
    existsSync(kindDir(id, kind)) ? readdirSync(kindDir(id, kind)) : [];

  const KINDS: Kind[] = ['travel-data-admin', 'travel-data-public', 'cost-tracking', 'expense-links'];

  it.each(KINDS)('serves %s byte-identical to the unstored code path, built and then from disk', async kind => {
    for (const id of [...FIXTURE_TRIPS, EDGE_TRIP]) {
      const first = await callKind(kind, id);
      const firstText = await first.text();
      const expected = await expectedBody(kind, id);
      expect(first.status).toBe(200);
      expect(expected).not.toBeNull();
      expect(firstText).toBe(expected);
      expect(first.headers.get('content-type')).toBe(NextResponse.json(null).headers.get('content-type'));
      expect(storedFiles(id, kind)).toHaveLength(1);

      const second = await callKind(kind, id);
      expect(second.status).toBe(200);
      expect(await second.text()).toBe(expected);
    }
  });

  it('keeps revived ISO dates and plain dates exactly as the reviver path serializes them', async () => {
    const text = await (await callKind('travel-data-admin', EDGE_TRIP)).text();
    expect(text).toContain('"startDate":"2025-01-01"');
    expect(text).toContain('"endDate":"2025-02-01T00:00:00.000Z"');
    expect(text).toContain('"date":"2025-01-02T00:00:00.000Z"');
    expect(text).toContain('Ünïcode City');
  });

  it('serves later requests from the stored file without loading the trip', async () => {
    await callKind('travel-data-admin', EDGE_TRIP);
    const [file] = storedFiles(EDGE_TRIP, 'travel-data-admin');
    writeFileSync(join(kindDir(EDGE_TRIP, 'travel-data-admin'), file), '{"stored":true}');
    const callsBefore = await loadCalls();

    const response = await callKind('travel-data-admin', EDGE_TRIP);
    expect(await response.text()).toBe('{"stored":true}');
    expect(await loadCalls()).toBe(callsBefore);
  });

  it('builds all three admin responses from one load, also when they are requested together', async () => {
    const before = await loadCalls();
    const responses = await Promise.all([
      callKind('travel-data-admin', 'perfsouthamerica'),
      callKind('cost-tracking', 'perfsouthamerica'),
      callKind('expense-links', 'perfsouthamerica'),
    ]);
    expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
    expect(await loadCalls()).toBe(before + 1);
    for (const kind of ['travel-data-admin', 'cost-tracking', 'expense-links'] as Kind[]) {
      expect(storedFiles('perfsouthamerica', kind)).toHaveLength(1);
    }
    expect(storedFiles('perfsouthamerica', 'travel-data-public')).toHaveLength(0);
  });

  it('keeps privacy filtering and the admin/public split, with unchanged cache headers and validators', async () => {
    const admin = await callKind('travel-data-admin', EDGE_TRIP);
    const pub = await callKind('travel-data-public', EDGE_TRIP);
    const adminText = await admin.text();
    const publicText = await pub.text();

    for (const sentinel of ['SENTINEL_ROUTE_PRIVATE', 'SENTINEL_SEGMENT_PRIVATE', 'SENTINEL_PRIVATE_FLAT', 'SENTINEL_INSTAGRAM']) {
      expect(adminText).toContain(sentinel);
      expect(publicText).not.toContain(sentinel);
    }
    expect(publicText).toContain('SENTINEL_PUBLIC_INN');
    expect(admin.headers.get('cache-control')).toBe('no-store');
    expect(pub.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=86400, stale-while-revalidate=604800');
    expect(admin.headers.get('etag')).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(admin.headers.get('etag')).not.toBe(pub.headers.get('etag'));

    const cost = await callKind('cost-tracking', EDGE_TRIP);
    const costText = await cost.text();
    expect(cost.headers.get('cache-control')).toBe('no-store');
    expect(costText).not.toContain('SENTINEL_YNAB_KEY');
    expect(costText).toContain('"hasApiKey":true');
    const links = await callKind('expense-links', EDGE_TRIP);
    expect(links.headers.get('cache-control')).toBe('private, no-store');
  });

  it('answers 304 before reading or storing anything', async () => {
    const etag = (await callKind('travel-data-admin', EDGE_TRIP)).headers.get('etag') as string;
    rmSync(join(dataDir, '.derived'), { recursive: true, force: true });
    const callsBefore = await loadCalls();

    const { GET } = await import('@/app/api/travel-data/route');
    const response = await GET(tripRequest(`/api/travel-data?id=${EDGE_TRIP}`, ADMIN_HOST, { 'if-none-match': etag }));
    expect(response.status).toBe(304);
    expect(await loadCalls()).toBe(callsBefore);
    expect(existsSync(join(dataDir, '.derived'))).toBe(false);
  });

  it('reflects a save on the next request and removes the superseded key', async () => {
    await callKind('travel-data-admin', EDGE_TRIP);
    const [oldFile] = storedFiles(EDGE_TRIP, 'travel-data-admin');

    writeFileSync(join(dataDir, `trip-${EDGE_TRIP}.json`), JSON.stringify({ ...edgeTrip, title: 'Edited title' }, null, 2));
    const later = new Date(Date.now() + 10_000);
    utimesSync(join(dataDir, `trip-${EDGE_TRIP}.json`), later, later);

    const response = await callKind('travel-data-admin', EDGE_TRIP);
    const text = await response.text();
    expect(JSON.parse(text).title).toBe('Edited title');
    expect(text).toBe(await expectedBody('travel-data-admin', EDGE_TRIP));
    const files = storedFiles(EDGE_TRIP, 'travel-data-admin');
    expect(files).toHaveLength(1);
    expect(files[0]).not.toBe(oldFile);
  });

  it('reflects a save through the PUT handler', async () => {
    const before = JSON.parse(await (await callKind('travel-data-admin', EDGE_TRIP)).text());
    const { PUT } = await import('@/app/api/travel-data/route');
    const put = await PUT(new NextRequest(`https://${ADMIN_HOST}/api/travel-data?id=${EDGE_TRIP}`, {
      method: 'PUT',
      headers: { host: ADMIN_HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ ...before, title: 'Saved through PUT' }),
    }));
    expect(put.status).toBe(200);

    const text = await (await callKind('travel-data-admin', EDGE_TRIP)).text();
    expect(JSON.parse(text).title).toBe('Saved through PUT');
    expect(text).toBe(await expectedBody('travel-data-admin', EDGE_TRIP));
  });

  it('serves the built body when the store cannot be written', async () => {
    mkdirSync(join(dataDir, '.derived'), { recursive: true });
    writeFileSync(join(dataDir, '.derived', 'responses'), 'not a directory');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const kind of KINDS) {
      const response = await callKind(kind, EDGE_TRIP);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(await expectedBody(kind, EDGE_TRIP));
    }
    expect(errorSpy.mock.calls.some(([message]) => String(message).startsWith('Error storing'))).toBe(true);
  });

  it('replaces a damaged stored body instead of serving it', async () => {
    await callKind('cost-tracking', EDGE_TRIP);
    const [file] = storedFiles(EDGE_TRIP, 'cost-tracking');
    const path = join(kindDir(EDGE_TRIP, 'cost-tracking'), file);
    writeFileSync(path, readFileSync(path).subarray(0, 100));
    const response = await callKind('cost-tracking', EDGE_TRIP);
    expect(await response.text()).toBe(await expectedBody('cost-tracking', EDGE_TRIP));
    expect(readFileSync(path, 'utf-8')).toBe(await expectedBody('cost-tracking', EDGE_TRIP));
  });

  it('answers 404 as before for missing trips and trips without cost data, and stores no body for them', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect((await callKind('travel-data-admin', 'doesnotexist')).status).toBe(404);
      expect((await callKind('expense-links', 'doesnotexist')).status).toBe(404);
      expect((await callKind('cost-tracking', 'doesnotexist')).status).toBe(404);
      expect(existsSync(join(dataDir, '.derived', 'responses', 'doesnotexist'))).toBe(false);

      const noCost = await callKind('cost-tracking', NO_COST_TRIP);
      expect(noCost.status).toBe(404);
      expect(await noCost.json()).toEqual({ error: 'Cost tracking data not found' });
      // The marker stops later requests from loading the trip again.
      const callsBefore = await loadCalls();
      expect((await callKind('cost-tracking', NO_COST_TRIP)).status).toBe(404);
      expect(await loadCalls()).toBe(callsBefore);
      expect((await callKind('travel-data-admin', NO_COST_TRIP)).status).toBe(200);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('fails only the endpoint whose builder throws', async () => {
    jest.doMock('@/app/lib/tripResponses', () => ({
      __esModule: true,
      ...(jest.requireActual('@/app/lib/tripResponses') as object),
      buildCostTrackingResponse: () => {
        throw new Error('cost builder failed');
      },
    }));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const travel = await callKind('travel-data-admin', EDGE_TRIP);
    expect(travel.status).toBe(200);
    expect(await travel.text()).toBe(await expectedBody('travel-data-admin', EDGE_TRIP));
    expect(storedFiles(EDGE_TRIP, 'cost-tracking')).toHaveLength(0);
    expect((await callKind('cost-tracking', EDGE_TRIP)).status).toBe(404);
    expect(errorSpy).toHaveBeenCalledWith('Error loading cost tracking data:', expect.any(Error));
  });

  it('removes stored responses when the trip is deleted', async () => {
    await callKind('travel-data-admin', EDGE_TRIP);
    expect(existsSync(join(dataDir, '.derived', 'responses', EDGE_TRIP))).toBe(true);
    const { DELETE } = await import('@/app/api/travel-data/route');
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const response = await DELETE(tripRequest(`/api/travel-data?id=${EDGE_TRIP}`, ADMIN_HOST));
      expect(response.status).toBe(200);
    } finally {
      logSpy.mockRestore();
    }
    expect(existsSync(join(dataDir, '.derived', 'responses', EDGE_TRIP))).toBe(false);
  });
});
