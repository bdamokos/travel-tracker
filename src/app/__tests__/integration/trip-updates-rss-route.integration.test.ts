import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NextRequest } from 'next/server';
import { GET as rssGET } from '@/app/api/travel-data/[tripId]/updates/rss/route';
import { UnifiedTripData } from '@/app/lib/dataMigration';

// The feed reads the trip index sidecar built from the trip file, so tests write real files.
const TRIP_ID = 'rssTrip1';
let dataDir: string;
let previousDataDir: string | undefined;

const writeTrip = (trip: UnifiedTripData): void => {
  writeFileSync(join(dataDir, `trip-${TRIP_ID}.json`), JSON.stringify(trip));
};

const createMockTripData = (): UnifiedTripData => ({
  schemaVersion: 9,
  id: TRIP_ID,
  title: 'Europe & Beyond',
  description: 'A <trip> feed',
  startDate: '2024-01-01T00:00:00.000Z',
  endDate: '2024-01-31T00:00:00.000Z',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-04T12:00:00.000Z',
  publicUpdates: [
    {
      id: 'manual-1',
      createdAt: '2024-01-03T09:00:00.000Z',
      message: 'Manual <announce> & update',
      kind: 'manual',
      links: [{ url: 'javascript:alert(1)', title: 'Invalid link' }],
    },
    {
      id: 'auto-1',
      createdAt: '2024-01-04T10:00:00.000Z',
      message: 'New trip location added: Budapest on Jan 4, 2024.',
      kind: 'auto',
      links: [{ url: 'https://example.com/post?x=1&y=2', title: 'Trip & Post' }],
    },
    {
      id: 'auto-2',
      createdAt: '2024-01-02T10:00:00.000Z',
      message: 'New trip location added: Secret Base on Jan 2, 2024.',
      kind: 'auto',
    },
  ],
  travelData: {
    locations: [
      {
        id: 'loc-1',
        name: 'Budapest',
        coordinates: [47.4979, 19.0402],
        date: new Date('2024-01-04T00:00:00.000Z'),
      },
    ],
    routes: [],
    days: [],
  },
});

describe('Trip updates RSS route', () => {
  beforeEach(() => {
    previousDataDir = process.env.TEST_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), 'travel-tracker-rss-route-'));
    process.env.TEST_DATA_DIR = dataDir;
  });

  afterEach(() => {
    process.env.TEST_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('returns 404 when trip does not exist', async () => {
    const request = new NextRequest(`https://travel.example/api/travel-data/${TRIP_ID}/updates/rss`);
    const response = await rssGET(request, { params: Promise.resolve({ tripId: TRIP_ID }) });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Trip not found' });
  });

  it('returns RSS XML with filtering and escaped output', async () => {
    writeTrip(createMockTripData());

    const request = new NextRequest(`https://travel.example/api/travel-data/${TRIP_ID}/updates/rss`);
    const response = await rssGET(request, { params: Promise.resolve({ tripId: TRIP_ID }) });
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/rss+xml');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300, stale-while-revalidate=3600');
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<rss version="2.0"');
    expect(xml).toContain('<title>Europe &amp; Beyond - Trip Updates</title>');
    expect(xml).toContain('<description>A &lt;trip&gt; feed</description>');
    expect(xml).toContain(
      `<atom:link href="https://travel.example/api/travel-data/${TRIP_ID}/updates/rss" rel="self" type="application/rss+xml"/>`
    );
    expect(xml).toContain('Manual &lt;announce&gt; &amp; update');
    expect(xml).toContain('https://example.com/post?x=1&amp;y=2');
    expect(xml).toContain(
      `<guid isPermaLink="false">https://travel.example/api/travel-data/${TRIP_ID}/updates/rss#auto-1</guid>`
    );
    expect(xml).not.toContain('Secret Base');
    expect(xml).not.toContain('javascript:alert(1)');

    const budapestIndex = xml.indexOf('Budapest');
    const manualIndex = xml.indexOf('Manual &lt;announce&gt;');
    expect(budapestIndex).toBeGreaterThanOrEqual(0);
    expect(manualIndex).toBeGreaterThanOrEqual(0);
    expect(budapestIndex).toBeLessThan(manualIndex);
  });

  it('falls back to trip updatedAt when item dates are invalid', async () => {
    const tripData = createMockTripData();
    tripData.publicUpdates = [
      {
        id: 'bad-date',
        createdAt: 'not-a-date',
        message: 'Date fallback check',
        kind: 'manual',
      },
    ];
    writeTrip(tripData);

    const request = new NextRequest(`https://travel.example/api/travel-data/${TRIP_ID}/updates/rss`);
    const response = await rssGET(request, { params: Promise.resolve({ tripId: TRIP_ID }) });
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(xml).toContain('Thu, 04 Jan 2024 12:00:00 GMT');
    expect(xml).not.toContain('Invalid Date');
  });
});
