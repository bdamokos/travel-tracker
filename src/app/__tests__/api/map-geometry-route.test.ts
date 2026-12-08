/**
 * @jest-environment node
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { rename, rm, utimes, writeFile } from 'fs/promises';
import { join } from 'path';
import { NextRequest } from 'next/server';

import { GET } from '@/app/api/map/[tripId]/geometry/route';
import { getDataDir } from '@/app/lib/dataDirectory';
import { getUnifiedTripFilePath } from '@/app/lib/dataFilePaths';
import { loadMapTravelDataForServer } from '@/app/lib/mapShadowData';
import { getMapPageData, RETIRED_GRACE_MS } from '@/app/lib/publicMapModelStore';
import { buildMapArtifacts, type MapGeometryPayload } from '@/app/lib/publicMapModel';
import type { MapTravelData } from '@/app/types';

jest.mock('@/app/lib/server-domains', () => ({
  __esModule: true,
  isAdminHost: jest.fn((host: string | null) => host === 'admin.example.test'),
}));

jest.mock('@/app/lib/mapShadowData', () => ({
  __esModule: true,
  loadMapTravelDataForServer: jest.fn(),
}));

const mockLoad = loadMapTravelDataForServer as jest.MockedFunction<typeof loadMapTravelDataForServer>;

const TRIP_ID = 'geotrip';

const line = (count: number, offset: number): [number, number][] =>
  Array.from({ length: count }, (_, i) => [
    -20 + offset + i * 0.0002 + Math.sin(i / 6) * 0.003,
    -60 + i * 0.0003 + Math.cos(i / 4) * 0.002,
  ]);

const buildMapData = (variant: 'public' | 'admin', offset = 0): MapTravelData => ({
  id: TRIP_ID,
  title: variant === 'admin' ? 'Admin view' : 'Public view',
  description: '',
  startDate: '2026-06-01',
  endDate: '2026-06-10',
  createdAt: '2026-05-01',
  locations: [
    { id: 'l1', name: 'Start', coordinates: [-20, -60], date: '2026-06-01' },
    ...(variant === 'admin'
      ? [{ id: 'shadow', name: 'PLANNED-SECRET', coordinates: [-15, -65] as [number, number], date: '2026-07-01' }]
      : []),
  ],
  routes: [
    {
      id: 'r1',
      from: 'Start',
      to: 'End',
      fromCoords: [-20, -60],
      toCoords: [-19, -59],
      transportType: 'bus',
      date: '2026-06-02',
      routePoints: variant === 'admin' ? line(800, offset + 1) : line(800, offset),
    },
  ],
  publicUpdates: [],
});

const request = (query: string, headers: Record<string, string> = {}): NextRequest =>
  new NextRequest(`http://public.example.test/api/map/${TRIP_ID}/geometry${query}`, {
    headers: { host: 'public.example.test', ...headers },
  });

const call = (req: NextRequest, tripId = TRIP_ID): Promise<Response> =>
  GET(req, { params: Promise.resolve({ tripId }) });

const writeTripFile = async (content: string): Promise<void> => {
  await writeFile(getUnifiedTripFilePath(TRIP_ID), content);
};

const derivedDir = (): string => join(getDataDir(), '.derived', 'map', TRIP_ID);

describe('GET /api/map/[tripId]/geometry', () => {
  beforeEach(async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockLoad.mockReset();
    mockLoad.mockImplementation(async (_tripId, isAdmin) => buildMapData(isAdmin ? 'admin' : 'public'));
    await rm(join(getDataDir(), '.derived'), { recursive: true, force: true });
    await writeTripFile('{"version":1}');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('redirects to the current version and serves it immutable, precompressed and validated', async () => {
    const page = await getMapPageData(TRIP_ID, 'public');
    expect(page).not.toBeNull();
    const version = page!.map.version;

    const redirect = await call(request('?lod=1&v=stale'));
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get('location')).toBe(`/api/map/${TRIP_ID}/geometry?v=${version}&lod=1`);
    expect(redirect.headers.get('cache-control')).toBe('public, max-age=60');

    const ok = await call(request(`?v=${version}&lod=1`, { 'accept-encoding': 'gzip, deflate, br' }));
    expect(ok.status).toBe(200);
    // Next compresses route handler responses itself and strips Content-Encoding set here.
    expect(ok.headers.get('content-encoding')).toBeNull();
    expect(ok.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(ok.headers.get('content-type')).toContain('application/json');
    const etag = ok.headers.get('etag');
    expect(etag).toBe(`"${version}-1"`);
    const payload = (await ok.json()) as MapGeometryPayload;
    expect(payload).toMatchObject({ v: version, lod: 1 });
    expect(payload.lines).toHaveLength(page!.map.segments.length);

    for (const ifNoneMatch of [etag as string, `W/${etag}`, `"other", ${etag}`]) {
      const notModified = await call(request(`?v=${version}&lod=1`, { 'if-none-match': ifNoneMatch }));
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get('etag')).toBe(etag);
      expect(notModified.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    }
    expect((await call(request(`?v=${version}&lod=1`, { 'if-none-match': '"other"' }))).status).toBe(200);

    // The trip is parsed once per version, however many requests arrive.
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });

  it('serves the admin model privately on the admin host', async () => {
    const adminPage = await getMapPageData(TRIP_ID, 'admin');
    const publicPage = await getMapPageData(TRIP_ID, 'public');
    expect(adminPage!.map.version).not.toBe(publicPage!.map.version);
    expect(JSON.stringify(publicPage)).not.toContain('PLANNED-SECRET');
    expect(mockLoad).toHaveBeenCalledWith(TRIP_ID, true);
    expect(mockLoad).toHaveBeenCalledWith(TRIP_ID, false);

    const adminResponse = await call(request(`?v=${adminPage!.map.version}&lod=2`, {
      host: 'admin.example.test',
    }));
    expect(adminResponse.status).toBe(200);
    expect(adminResponse.headers.get('cache-control')).toBe('private, no-store');
    expect((await adminResponse.json()).v).toBe(adminPage!.map.version);

    // The admin version is unknown on the public host: it redirects to the public version.
    const publicResponse = await call(request(`?v=${adminPage!.map.version}&lod=2`));
    expect(publicResponse.status).toBe(307);
    expect(publicResponse.headers.get('location')).toContain(`v=${publicPage!.map.version}`);
  });

  it('builds a new version when the trip file changes and keeps serving the old one during its grace period', async () => {
    const first = await getMapPageData(TRIP_ID, 'public');
    mockLoad.mockImplementation(async (_tripId, isAdmin) => buildMapData(isAdmin ? 'admin' : 'public', 0.5));
    await writeTripFile('{"version":2,"changed":true}');

    const second = await getMapPageData(TRIP_ID, 'public');
    expect(second!.map.version).not.toBe(first!.map.version);
    expect(mockLoad).toHaveBeenCalledTimes(2);
    const entries = readdirSync(join(derivedDir(), 'public')).filter(entry => !entry.startsWith('.'));
    expect(entries).toHaveLength(2);

    // An edge-cached page still embeds the first version: its detail geometry stays available.
    const retained = await call(request(`?v=${first!.map.version}&lod=1`));
    expect(retained.status).toBe(200);
    expect(retained.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(retained.headers.get('etag')).toBe(`"${first!.map.version}-1"`);
    expect(((await retained.json()) as MapGeometryPayload).v).toBe(first!.map.version);

    // After the grace period the old version is gone and requests follow the current one.
    const retiredEntry = entries.find(entry => readFileSync(join(derivedDir(), 'public', entry, 'version'), 'utf-8') === first!.map.version);
    const expired = new Date(Date.now() - RETIRED_GRACE_MS - 60_000);
    await utimes(join(derivedDir(), 'public', retiredEntry!, '.retired'), expired, expired);
    const stale = await call(request(`?v=${first!.map.version}&lod=1`));
    expect(stale.status).toBe(307);
    expect(stale.headers.get('location')).toContain(`v=${second!.map.version}`);

    // The next build removes expired entries.
    await writeTripFile('{"version":3}');
    await getMapPageData(TRIP_ID, 'public');
    expect(existsSync(join(derivedDir(), 'public', retiredEntry!))).toBe(false);
  });

  it('does not store a model read before a save under the key of the saved file', async () => {
    let loads = 0;
    mockLoad.mockImplementation(async (_tripId, isAdmin) => {
      loads += 1;
      const data = buildMapData(isAdmin ? 'admin' : 'public', loads === 1 ? 0 : 0.5);
      if (loads === 1) {
        // A save renames a new file into place while the first build is still loading.
        const temp = `${getUnifiedTripFilePath(TRIP_ID)}.tmp`;
        await writeFile(temp, '{"version":2,"saved":"during load"}');
        await rename(temp, getUnifiedTripFilePath(TRIP_ID));
      }
      return data;
    });

    const page = await getMapPageData(TRIP_ID, 'public');
    // The build noticed the save and rebuilt from the saved file.
    expect(loads).toBe(2);
    const expected = await getMapPageData(TRIP_ID, 'public');
    expect(page!.map.version).toBe(expected!.map.version);
    expect(loads).toBe(2);

    // The served and stored model is the saved content, not what the first load read.
    expect(page!.map.version).not.toBe(buildMapArtifacts(buildMapData('public', 0), 'public').page.map.version);
    expect(page!.map.version).toBe(buildMapArtifacts(buildMapData('public', 0.5), 'public').page.map.version);
    const stored = readdirSync(join(derivedDir(), 'public')).filter(entry => !entry.startsWith('.'));
    expect(stored).toHaveLength(1);
    expect(readFileSync(join(derivedDir(), 'public', stored[0], 'version'), 'utf-8')).toBe(page!.map.version);
  });

  it('serves a trip that keeps changing without caching it', async () => {
    let loads = 0;
    mockLoad.mockImplementation(async (_tripId, isAdmin) => {
      loads += 1;
      await writeTripFile(`{"version":${loads + 10}}`);
      return buildMapData(isAdmin ? 'admin' : 'public', loads);
    });

    const page = await getMapPageData(TRIP_ID, 'public');
    expect(page).not.toBeNull();
    expect(loads).toBe(2);
    expect(existsSync(join(derivedDir(), 'public'))
      ? readdirSync(join(derivedDir(), 'public')).filter(entry => !entry.startsWith('.'))
      : []).toHaveLength(0);
  });

  it('rebuilds and replaces a damaged page instead of rebuilding on every request', async () => {
    await getMapPageData(TRIP_ID, 'public');
    const [entry] = readdirSync(join(derivedDir(), 'public')).filter(name => !name.startsWith('.'));
    await writeFile(join(derivedDir(), 'public', entry, 'page.json'), '');
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const rebuilt = await getMapPageData(TRIP_ID, 'public');
    expect(rebuilt).not.toBeNull();
    expect(mockLoad).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(join(derivedDir(), 'public', entry, 'page.json'), 'utf-8')).map.version)
      .toBe(rebuilt!.map.version);

    await getMapPageData(TRIP_ID, 'public');
    expect(mockLoad).toHaveBeenCalledTimes(2);
  });

  it('rebuilds when the build identity changes (a deploy), even if the trip did not', async () => {
    const previous = process.env.TRAVEL_TRACKER_BUILD_ID;
    try {
      process.env.TRAVEL_TRACKER_BUILD_ID = 'build-a';
      await getMapPageData(TRIP_ID, 'public');
      process.env.TRAVEL_TRACKER_BUILD_ID = 'build-b';
      await getMapPageData(TRIP_ID, 'public');
      expect(mockLoad).toHaveBeenCalledTimes(2);
    } finally {
      if (previous === undefined) delete process.env.TRAVEL_TRACKER_BUILD_ID;
      else process.env.TRAVEL_TRACKER_BUILD_ID = previous;
    }
  });

  it('serves the public model on the admin host when the embed asks for it', async () => {
    const publicPage = await getMapPageData(TRIP_ID, 'public');
    const response = await call(request(`?v=${publicPage!.map.version}&lod=1&variant=public`, {
      host: 'admin.example.test',
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const payload = (await response.json()) as MapGeometryPayload;
    expect(payload.v).toBe(publicPage!.map.version);
    expect(JSON.stringify(payload)).not.toContain('PLANNED-SECRET');

    const redirect = await call(request('?v=old&lod=1&variant=public', { host: 'admin.example.test' }));
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get('location')).toBe(
      `/api/map/${TRIP_ID}/geometry?v=${publicPage!.map.version}&lod=1&variant=public`
    );
    expect(redirect.headers.get('cache-control')).toBe('private, no-store');
  });

  it('builds once for concurrent requests', async () => {
    const results = await Promise.all([
      getMapPageData(TRIP_ID, 'public'),
      getMapPageData(TRIP_ID, 'public'),
      call(request('?lod=1&v=x')),
    ]);
    expect(results[0]!.map.version).toBe(results[1]!.map.version);
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });

  it('still serves the map when the artifacts cannot be written', async () => {
    await writeFile(join(getDataDir(), '.derived'), 'not a directory');
    try {
      const page = await getMapPageData(TRIP_ID, 'public');
      expect(page).not.toBeNull();
      const response = await call(request(`?v=${page!.map.version}&lod=1`));
      expect(response.status).toBe(200);
      expect((await response.json()).v).toBe(page!.map.version);
    } finally {
      await rm(join(getDataDir(), '.derived'), { force: true });
    }
  });

  it('rejects bad input and unknown trips without building anything', async () => {
    expect((await call(request('?lod=1&v=x'), '../etc')).status).toBe(400);
    expect((await call(request('?lod=7&v=x'))).status).toBe(400);
    expect((await call(request('?v=x'))).status).toBe(400);

    const missing = await call(request('?lod=1&v=x'), 'nosuchtrip');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(mockLoad).not.toHaveBeenCalled();
    expect(existsSync(derivedDir())).toBe(false);
  });
});
