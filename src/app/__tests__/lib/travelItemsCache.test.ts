import { invalidateTravelItems, loadTravelItems, TRAVEL_ITEMS_FRESH_MS } from '@/app/lib/travelItemsCache';
import { setCachedTravelData } from '@/app/lib/travelDataCache';

const summary = { id: 'trip-1', title: 'Trip', locations: [], routes: [], accommodations: [] };

const okResponse = (etag = '"v1"') =>
  ({
    ok: true,
    status: 200,
    headers: new Headers({ etag }),
    json: async () => summary
  }) as unknown as Response;

describe('travelItemsCache', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    invalidateTravelItems();
    fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  it('shares one request between concurrent and later callers', async () => {
    const [first, second] = await Promise.all([loadTravelItems('trip-1'), loadTravelItems('trip-1')]);
    const third = await loadTravelItems('trip-1');
    expect(first).toBe(summary);
    expect(second).toBe(summary);
    expect(third).toBe(summary);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/travel-data/trip-1/items', expect.objectContaining({ cache: 'no-store' }));
  });

  it('does not cache failures', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(loadTravelItems('trip-1')).rejects.toThrow('network down');
    await expect(loadTravelItems('trip-1')).resolves.toBe(summary);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('revalidates stale entries with If-None-Match and reuses data on 304', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    await loadTravelItems('trip-1');
    jest.setSystemTime(1_000_000 + TRAVEL_ITEMS_FRESH_MS + 1);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 304, headers: new Headers() } as unknown as Response);

    await expect(loadTravelItems('trip-1')).resolves.toBe(summary);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].headers).toEqual({ 'If-None-Match': '"v1"' });
  });

  it('refetches after the trip itself is saved', async () => {
    await loadTravelItems('trip-1');
    setCachedTravelData({ id: 'trip-1' } as never);
    await loadTravelItems('trip-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
