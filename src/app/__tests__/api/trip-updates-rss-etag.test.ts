/**
 * @jest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NextRequest } from 'next/server';

const TRIP_ID = 'rssTrip';

const writeTrip = (dataDir: string, title: string): void => {
  writeFileSync(
    join(dataDir, `trip-${TRIP_ID}.json`),
    JSON.stringify({
      schemaVersion: 9,
      id: TRIP_ID,
      title,
      description: 'Feed description',
      startDate: '2026-06-01',
      endDate: '2026-06-10',
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-02T00:00:00.000Z',
      travelData: { locations: [{ id: 'l', name: 'Paris', coordinates: [48.85, 2.35], date: '2026-06-01' }], routes: [] },
      publicUpdates: [
        { id: 'u-1', kind: 'location', message: 'Arrived in Paris', createdAt: '2026-06-01T10:00:00.000Z' },
        { id: 'u-2', kind: 'location', message: 'Arrived in Secretville', createdAt: '2026-06-02T10:00:00.000Z' },
      ],
    })
  );
};

describe('trip updates RSS validators', () => {
  let dataDir: string;

  const request = (headers: Record<string, string> = {}): NextRequest =>
    new NextRequest(`https://public.example.test/api/travel-data/${TRIP_ID}/updates/rss`, { headers });
  const params = () => ({ params: Promise.resolve({ tripId: TRIP_ID }) });

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'travel-tracker-rss-etag-'));
    process.env.TEST_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    jest.resetModules();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('serves the feed from the trip summary with ETag and Last-Modified', async () => {
    writeTrip(dataDir, 'Feed Trip');
    const { GET } = await import('@/app/api/travel-data/[tripId]/updates/rss/route');

    const response = await GET(request(), params());
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(response.headers.get('last-modified')).toBe(
      new Date(Math.floor(statSync(join(dataDir, `trip-${TRIP_ID}.json`)).mtimeMs / 1000) * 1000).toUTCString()
    );
    expect(response.headers.get('cache-control')).toBe('public, max-age=300, stale-while-revalidate=3600');
    expect(xml).toContain('<title>Feed Trip - Trip Updates</title>');
    expect(xml).toContain('Arrived in Paris');
    expect(xml).not.toContain('Secretville');
  });

  it('answers 304 for a matching If-None-Match or a current If-Modified-Since', async () => {
    writeTrip(dataDir, 'Feed Trip');
    const { GET } = await import('@/app/api/travel-data/[tripId]/updates/rss/route');
    const first = await GET(request(), params());
    const etag = first.headers.get('etag') as string;
    const lastModified = first.headers.get('last-modified') as string;

    const byEtag = await GET(request({ 'if-none-match': etag }), params());
    expect(byEtag.status).toBe(304);
    expect(await byEtag.text()).toBe('');
    expect(byEtag.headers.get('etag')).toBe(etag);

    const byDate = await GET(request({ 'if-modified-since': lastModified }), params());
    expect(byDate.status).toBe(304);

    // If-None-Match wins over If-Modified-Since when both are present.
    const mismatch = await GET(request({ 'if-none-match': '"stale"', 'if-modified-since': lastModified }), params());
    expect(mismatch.status).toBe(200);
  });

  it('changes validators and content after the trip is saved', async () => {
    writeTrip(dataDir, 'Before');
    const { GET } = await import('@/app/api/travel-data/[tripId]/updates/rss/route');
    const first = await GET(request(), params());
    const etag = first.headers.get('etag') as string;

    writeTrip(dataDir, 'After!');
    const later = new Date(Date.now() + 10_000);
    utimesSync(join(dataDir, `trip-${TRIP_ID}.json`), later, later);

    const second = await GET(request({ 'if-none-match': etag }), params());
    expect(second.status).toBe(200);
    expect(second.headers.get('etag')).not.toBe(etag);
    expect(await second.text()).toContain('<title>After! - Trip Updates</title>');
  });

  it('returns 404 for unknown trips', async () => {
    const { GET } = await import('@/app/api/travel-data/[tripId]/updates/rss/route');
    const response = await GET(request(), params());
    expect(response.status).toBe(404);
  });
});
