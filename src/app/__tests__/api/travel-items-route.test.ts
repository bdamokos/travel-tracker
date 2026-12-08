/**
 * @jest-environment node
 */

import { rm, writeFile } from 'fs/promises';
import { NextRequest } from 'next/server';

import { getUnifiedTripFilePath } from '@/app/lib/dataFilePaths';
import { GET } from '@/app/api/travel-data/[tripId]/items/route';
import { loadUnifiedTripData } from '@/app/lib/unifiedDataService';

jest.mock('@/app/lib/server-domains', () => ({
  __esModule: true,
  isAdminDomain: jest.fn(),
  isAdminHost: jest.fn((host: string | null) => host === 'admin.example.test')
}));

jest.mock('@/app/lib/unifiedDataService', () => ({
  __esModule: true,
  loadUnifiedTripData: jest.fn()
}));

const { isAdminDomain: mockIsAdminDomain } = jest.requireMock('@/app/lib/server-domains');
const mockLoadUnifiedTripData = loadUnifiedTripData as jest.MockedFunction<typeof loadUnifiedTripData>;

const trip = {
  schemaVersion: 4,
  id: 'trip-1',
  title: 'Trip',
  description: 'Description',
  startDate: new Date('2024-01-01T00:00:00.000Z'),
  endDate: new Date('2024-01-10T00:00:00.000Z'),
  createdAt: '2024-01-01T00:00:00.000Z',
  travelData: {
    instagramUsername: 'private-handle',
    locations: [
      {
        id: 'location-1',
        name: 'Paris',
        coordinates: [48.85, 2.35],
        date: new Date('2024-01-02T00:00:00.000Z'),
        endDate: new Date('2024-01-05T00:00:00.000Z'),
        notes: 'Stay',
        instagramPosts: [{ id: 'ig', url: 'https://instagram.com/p/x' }],
        costTrackingLinks: [{ expenseId: 'expense-1' }]
      }
    ],
    routes: [
      {
        id: 'route-1',
        from: 'Paris',
        to: 'Lyon',
        transportType: 'train',
        date: new Date('2024-01-05T00:00:00.000Z'),
        privateNotes: 'admin only',
        routePoints: [[48.85, 2.35], [45.76, 4.84]],
        costTrackingLinks: [{ expenseId: 'expense-2' }],
        subRoutes: [
          {
            id: 'route-1-a',
            from: 'Paris',
            to: 'Dijon',
            type: 'train',
            routePoints: [[48.85, 2.35], [47.32, 5.04]]
          }
        ]
      }
    ]
  },
  accommodations: [
    {
      id: 'acc-1',
      name: 'Hotel',
      locationId: 'location-1',
      accommodationData: 'x'.repeat(250),
      costTrackingLinks: [{ expenseId: 'expense-3' }],
      createdAt: '2024-01-01T00:00:00.000Z'
    }
  ],
  publicUpdates: []
};

const request = (headers: Record<string, string> = {}) =>
  new NextRequest('http://admin.example.test/api/travel-data/trip-1/items', {
    headers: { host: 'admin.example.test', ...headers }
  });

const TRIP_ID = 'itemstrip1';
const params = { params: Promise.resolve({ tripId: TRIP_ID }) };

// The ETag comes from the trip file's stat; the parsed content comes from the mocked loader.
const writeTripFile = (content: string): Promise<void> => writeFile(getUnifiedTripFilePath(TRIP_ID), content);

describe('GET /api/travel-data/[tripId]/items', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockIsAdminDomain.mockResolvedValue(true);
    mockLoadUnifiedTripData.mockResolvedValue(trip as never);
    await writeTripFile('{"version":1}');
  });

  afterAll(async () => {
    await rm(getUnifiedTripFilePath(TRIP_ID), { force: true });
  });

  it('refuses public hosts without loading the trip', async () => {
    mockIsAdminDomain.mockResolvedValue(false);
    const response = await GET(request(), params);
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mockLoadUnifiedTripData).not.toHaveBeenCalled();
  });

  it('returns picker fields only, without geometry or cost links', async () => {
    const response = await GET(request(), params);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('etag')).toMatch(/^".+"$/);

    const body = await response.json();
    expect(body).toEqual({
      id: 'trip-1',
      title: 'Trip',
      locations: [
        {
          id: 'location-1',
          name: 'Paris',
          date: '2024-01-02T00:00:00.000Z',
          endDate: '2024-01-05T00:00:00.000Z',
          notes: 'Stay'
        }
      ],
      routes: [
        {
          id: 'route-1',
          from: 'Paris',
          to: 'Lyon',
          transportType: 'train',
          date: '2024-01-05T00:00:00.000Z',
          subRoutes: [{ id: 'route-1-a', from: 'Paris', to: 'Dijon', type: 'train' }]
        }
      ],
      accommodations: [
        { id: 'acc-1', name: 'Hotel', locationId: 'location-1', accommodationData: 'x'.repeat(100) }
      ]
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain('routePoints');
    expect(text).not.toContain('costTrackingLinks');
    expect(text).not.toContain('privateNotes');
    expect(text).not.toContain('private-handle');
  });

  it('answers 304 from the file stat, without parsing the trip', async () => {
    const first = await GET(request(), params);
    const etag = first.headers.get('etag') as string;
    expect(mockLoadUnifiedTripData).toHaveBeenCalledTimes(1);

    const second = await GET(request({ 'if-none-match': etag }), params);
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
    expect(second.headers.get('cache-control')).toBe('private, no-store');
    expect(await second.text()).toBe('');
    expect(mockLoadUnifiedTripData).toHaveBeenCalledTimes(1);

    const stale = await GET(request({ 'if-none-match': '"other"' }), params);
    expect(stale.status).toBe(200);
  });

  it('changes the ETag when the trip file is saved', async () => {
    const first = await GET(request(), params);
    const etag = first.headers.get('etag') as string;

    await writeTripFile('{"version":2,"changed":true}');
    const afterSave = await GET(request({ 'if-none-match': etag }), params);
    expect(afterSave.status).toBe(200);
    expect(afterSave.headers.get('etag')).not.toBe(etag);
  });

  it('answers 404 for a missing trip', async () => {
    await rm(getUnifiedTripFilePath(TRIP_ID), { force: true });
    mockLoadUnifiedTripData.mockResolvedValue(null);
    const response = await GET(request(), params);
    expect(response.status).toBe(404);
  });
});
