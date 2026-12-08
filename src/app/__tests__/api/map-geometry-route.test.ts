/**
 * @jest-environment node
 */

import { existsSync, readdirSync } from 'fs';
import { rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { brotliDecompressSync, gunzipSync } from 'zlib';
import { NextRequest } from 'next/server';

import { GET } from '@/app/api/map/[tripId]/geometry/route';
import { getDataDir } from '@/app/lib/dataDirectory';
import { getUnifiedTripFilePath } from '@/app/lib/dataFilePaths';
import { loadMapTravelDataForServer } from '@/app/lib/mapShadowData';
import { getMapPageData } from '@/app/lib/publicMapModelStore';
import type { MapGeometryPayload } from '@/app/lib/publicMapModel';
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

    const br = await call(request(`?v=${version}&lod=1`, { 'accept-encoding': 'gzip, deflate, br' }));
    expect(br.status).toBe(200);
    expect(br.headers.get('content-encoding')).toBe('br');
    expect(br.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(br.headers.get('vary')).toBe('Accept-Encoding');
    expect(br.headers.get('content-type')).toContain('application/json');
    const etag = br.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]+-1-br"$/);
    const brBody = Buffer.from(await br.arrayBuffer());
    expect(Number(br.headers.get('content-length'))).toBe(brBody.length);
    const payload = JSON.parse(brotliDecompressSync(brBody).toString('utf-8')) as MapGeometryPayload;
    expect(payload).toMatchObject({ v: version, lod: 1 });
    expect(payload.lines).toHaveLength(page!.map.segments.length);

    const gz = await call(request(`?v=${version}&lod=1`, { 'accept-encoding': 'gzip' }));
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    const gzPayload = JSON.parse(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString('utf-8'));
    expect(gzPayload).toEqual(payload);

    const identity = await call(request(`?v=${version}&lod=1`, { 'accept-encoding': 'br;q=0, gzip;q=0' }));
    expect(identity.headers.get('content-encoding')).toBeNull();
    expect(await identity.json()).toEqual(payload);

    const notModified = await call(request(`?v=${version}&lod=1`, {
      'accept-encoding': 'br',
      'if-none-match': etag as string,
    }));
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe(etag);
    expect(notModified.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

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
      'accept-encoding': 'br',
    }));
    expect(adminResponse.status).toBe(200);
    expect(adminResponse.headers.get('cache-control')).toBe('private, no-store');

    // The admin version is unknown on the public host: it redirects to the public version.
    const publicResponse = await call(request(`?v=${adminPage!.map.version}&lod=2`));
    expect(publicResponse.status).toBe(307);
    expect(publicResponse.headers.get('location')).toContain(`v=${publicPage!.map.version}`);
  });

  it('builds a new version when the trip file changes and removes the old one', async () => {
    const first = await getMapPageData(TRIP_ID, 'public');
    mockLoad.mockImplementation(async (_tripId, isAdmin) => buildMapData(isAdmin ? 'admin' : 'public', 0.5));
    await writeTripFile('{"version":2,"changed":true}');

    const second = await getMapPageData(TRIP_ID, 'public');
    expect(second!.map.version).not.toBe(first!.map.version);
    expect(mockLoad).toHaveBeenCalledTimes(2);
    expect(readdirSync(join(derivedDir(), 'public')).filter(entry => !entry.startsWith('.'))).toHaveLength(1);

    const stale = await call(request(`?v=${first!.map.version}&lod=1`));
    expect(stale.status).toBe(307);
    expect(stale.headers.get('location')).toContain(`v=${second!.map.version}`);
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
      const response = await call(request(`?v=${page!.map.version}&lod=1`, { 'accept-encoding': 'br' }));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('etag')).toMatch(/-1-identity"$/);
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
