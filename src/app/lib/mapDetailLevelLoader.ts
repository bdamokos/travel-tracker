import type { MapGeometryLevel, MapGeometryPayload } from '@/app/lib/publicMapModel';

export type DetailLevelLoader = {
  /** Requests the finest level `zoom` calls for, unless it is already applied or in flight. */
  loadForZoom: (zoom: number) => void;
};

/**
 * Loads finer route geometry as the map zooms in. A level counts as loaded only once it has been
 * applied; a failed, non-OK or unusable response just ends the request, so the next zoom change
 * asks again (retries follow the user's zooming, never a timer or a loop).
 */
export function createDetailLevelLoader({
  detailLevels,
  fetchLevel,
  applyLevel,
  onError,
}: {
  detailLevels: readonly MapGeometryLevel[];
  /** Resolves with the level's payload, or null when the response was not usable. */
  fetchLevel: (lod: number) => Promise<MapGeometryPayload | null>;
  /** Applies a fetched level; returns false when it does not fit the map (other version, shape). */
  applyLevel: (payload: MapGeometryPayload) => boolean;
  onError?: (error: unknown) => void;
}): DetailLevelLoader {
  let appliedLevel = 0;
  const inFlight = new Set<number>();

  const loadForZoom = (zoom: number): void => {
    const target = detailLevels
      .filter(level => zoom >= level.minZoom)
      .reduce<number>((best, level) => Math.max(best, level.lod), 0);
    if (target <= appliedLevel || inFlight.has(target)) return;

    inFlight.add(target);
    fetchLevel(target)
      .then((payload) => {
        if (payload && payload.lod > appliedLevel && applyLevel(payload)) {
          appliedLevel = payload.lod;
        }
      })
      .catch((error: unknown) => {
        onError?.(error);
      })
      .finally(() => {
        inFlight.delete(target);
      });
  };

  return { loadForZoom };
}
