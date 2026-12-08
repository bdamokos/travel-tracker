'use client';

import type { TravelItemsSummary } from '@/app/lib/travelItemsSummary';

/** How long a loaded summary is reused before it is revalidated with its ETag. */
export const TRAVEL_ITEMS_FRESH_MS = 30_000;
export const TRAVEL_ITEMS_TIMEOUT_MS = 10_000;

type Entry = {
  data?: TravelItemsSummary;
  etag?: string | null;
  loadedAt: number;
  inFlight?: Promise<TravelItemsSummary>;
};

const entries = new Map<string, Entry>();

export const travelItemsUrl = (tripId: string): string =>
  `/api/travel-data/${encodeURIComponent(tripId)}/items`;

const readEtag = (response: Response): string | null => {
  try {
    return response.headers?.get?.('etag') ?? null;
  } catch {
    return null;
  }
};

/**
 * Loads a trip's picker summary once per page and shares it between every
 * TravelItemSelector: concurrent callers share one request, and a later call
 * within TRAVEL_ITEMS_FRESH_MS reuses the result. Older entries revalidate with
 * If-None-Match. A failed load is not cached, so a retry fetches again.
 */
export function loadTravelItems(tripId: string): Promise<TravelItemsSummary> {
  const existing = entries.get(tripId);
  if (existing?.inFlight) {
    return existing.inFlight;
  }
  if (existing?.data && Date.now() - existing.loadedAt < TRAVEL_ITEMS_FRESH_MS) {
    return Promise.resolve(existing.data);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TRAVEL_ITEMS_TIMEOUT_MS);
  const headers: Record<string, string> = {};
  if (existing?.data && existing.etag) {
    headers['If-None-Match'] = existing.etag;
  }

  const request = (async (): Promise<{ data: TravelItemsSummary; etag: string | null }> => {
    const response = await fetch(travelItemsUrl(tripId), {
      signal: controller.signal,
      cache: 'no-store',
      headers
    });

    if (response.status === 304 && existing?.data) {
      return { data: existing.data, etag: existing.etag ?? null };
    }

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      console.error('Failed to load travel items response', {
        tripId,
        status: response.status,
        errorBody
      });
      throw new Error('Unable to load travel items. Please try again later.');
    }

    const data = (await response.json()) as TravelItemsSummary;
    return { data, etag: readEtag(response) };
  })();

  const tracked = request
    .then(({ data, etag }) => {
      if (entries.get(tripId)?.inFlight === tracked) {
        entries.set(tripId, { data, etag, loadedAt: Date.now() });
      }
      return data;
    })
    .catch((error: unknown) => {
      const entry = entries.get(tripId);
      if (entry?.inFlight === tracked) {
        entries.delete(tripId);
      }
      throw error;
    })
    .finally(() => clearTimeout(timeoutId));

  entries.set(tripId, { ...existing, loadedAt: existing?.loadedAt ?? 0, inFlight: tracked });
  return tracked;
}

/** Drops cached summaries, for example after the trip itself was saved. */
export function invalidateTravelItems(tripId?: string): void {
  if (tripId === undefined) {
    entries.clear();
    return;
  }
  entries.delete(tripId);
}
