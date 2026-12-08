/**
 * @jest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NextRequest } from 'next/server';

jest.mock('@/app/lib/server-domains', () => ({
  __esModule: true,
  isAdminDomain: jest.fn(),
  isAdminHost: jest.fn((host: string | null) => host === 'admin.example.test'),
}));

const TRIP_ID = 'etagTrip';

const writeTrip = (dataDir: string, title: string): void => {
  writeFileSync(
    join(dataDir, `trip-${TRIP_ID}.json`),
    JSON.stringify({
      schemaVersion: 9,
      id: TRIP_ID,
      title,
      description: '',
      startDate: '2026-06-01',
      endDate: '2026-06-10',
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-02T00:00:00.000Z',
      travelData: {
        locations: [],
        routes: [{ id: 'r', from: 'A', to: 'B', privateNotes: 'SENTINEL_PRIVATE_NOTE', type: 'plane' }],
      },
      accommodations: [],
      publicUpdates: [],
    })
  );
};

describe('travel-data GET validators', () => {
  let dataDir: string;

  const request = (host: string, headers: Record<string, string> = {}): NextRequest =>
    new NextRequest(`https://${host}/api/travel-data?id=${TRIP_ID}`, { headers: { host, ...headers } });

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'travel-tracker-travel-etag-'));
    process.env.TEST_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    jest.resetModules();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('answers 304 to a matching public If-None-Match and keeps the public cache policy', async () => {
    writeTrip(dataDir, 'Trip');
    const { GET } = await import('@/app/api/travel-data/route');

    const first = await GET(request('public.example.test'));
    const etag = first.headers.get('etag') as string;
    expect(first.status).toBe(200);
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(JSON.stringify(await first.json())).not.toContain('SENTINEL_PRIVATE_NOTE');

    const second = await GET(request('public.example.test', { 'if-none-match': etag }));
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
    expect(second.headers.get('etag')).toBe(etag);
    expect(second.headers.get('cache-control')).toBe(first.headers.get('cache-control'));
  });

  it('never shares validators between admin and public responses, and keeps admin no-store', async () => {
    writeTrip(dataDir, 'Trip');
    const { GET } = await import('@/app/api/travel-data/route');

    const publicResponse = await GET(request('public.example.test'));
    const publicEtag = publicResponse.headers.get('etag') as string;

    const admin = await GET(request('admin.example.test', { 'if-none-match': publicEtag }));
    expect(admin.status).toBe(200);
    expect(admin.headers.get('cache-control')).toBe('no-store');
    expect(admin.headers.get('etag')).not.toBe(publicEtag);
    expect(JSON.stringify(await admin.json())).toContain('SENTINEL_PRIVATE_NOTE');

    const adminEtag = admin.headers.get('etag') as string;
    const publicWithAdminEtag = await GET(request('public.example.test', { 'if-none-match': adminEtag }));
    expect(publicWithAdminEtag.status).toBe(200);
  });

  it('issues a new validator once the trip file changes', async () => {
    writeTrip(dataDir, 'Trip');
    const { GET } = await import('@/app/api/travel-data/route');
    const etag = (await GET(request('public.example.test'))).headers.get('etag') as string;

    writeTrip(dataDir, 'Trip 2');
    const later = new Date(Date.now() + 10_000);
    utimesSync(join(dataDir, `trip-${TRIP_ID}.json`), later, later);

    const response = await GET(request('public.example.test', { 'if-none-match': etag }));
    expect(response.status).toBe(200);
    expect((await response.json()).title).toBe('Trip 2');
  });
});
