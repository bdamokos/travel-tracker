import { createDetailLevelLoader } from '@/app/lib/mapDetailLevelLoader';
import type { MapGeometryPayload } from '@/app/lib/publicMapModel';

const LEVELS = [
  { lod: 1, minZoom: 9 },
  { lod: 2, minZoom: 12 },
];

const payload = (lod: number): MapGeometryPayload => ({ v: 'v1', lod, lines: [] });

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('createDetailLevelLoader', () => {
  it('requests nothing while the overview is enough', () => {
    const fetchLevel = jest.fn();
    createDetailLevelLoader({ detailLevels: LEVELS, fetchLevel, applyLevel: () => true }).loadForZoom(8);
    expect(fetchLevel).not.toHaveBeenCalled();
  });

  it('does not repeat a level while it is in flight or once it is applied', async () => {
    let resolve: (value: MapGeometryPayload | null) => void = () => undefined;
    const fetchLevel = jest.fn(() => new Promise<MapGeometryPayload | null>((r) => { resolve = r; }));
    const applyLevel = jest.fn(() => true);
    const loader = createDetailLevelLoader({ detailLevels: LEVELS, fetchLevel, applyLevel });

    loader.loadForZoom(10);
    loader.loadForZoom(10);
    expect(fetchLevel).toHaveBeenCalledTimes(1);

    resolve(payload(1));
    await flush();
    expect(applyLevel).toHaveBeenCalledTimes(1);

    loader.loadForZoom(11);
    expect(fetchLevel).toHaveBeenCalledTimes(1);
    loader.loadForZoom(13);
    expect(fetchLevel).toHaveBeenLastCalledWith(2);
  });

  it.each([
    ['a non-OK response', () => Promise.resolve(null)],
    ['a network error', () => Promise.reject(new Error('offline'))],
  ])('requests a level again on a later zoom after %s', async (_label, failure) => {
    const fetchLevel = jest.fn<Promise<MapGeometryPayload | null>, [number]>(failure);
    const applyLevel = jest.fn(() => true);
    const onError = jest.fn();
    const loader = createDetailLevelLoader({ detailLevels: LEVELS, fetchLevel, applyLevel, onError });

    loader.loadForZoom(10);
    await flush();
    expect(fetchLevel).toHaveBeenCalledTimes(1);
    expect(applyLevel).not.toHaveBeenCalled();

    // No retry without a new zoom.
    await flush();
    expect(fetchLevel).toHaveBeenCalledTimes(1);

    fetchLevel.mockImplementation(() => Promise.resolve(payload(1)));
    loader.loadForZoom(10);
    await flush();
    expect(fetchLevel).toHaveBeenCalledTimes(2);
    expect(applyLevel).toHaveBeenCalledWith(payload(1));

    loader.loadForZoom(10);
    expect(fetchLevel).toHaveBeenCalledTimes(2);
  });

  it('treats a payload the map rejects as not loaded', async () => {
    const fetchLevel = jest.fn(() => Promise.resolve(payload(1)));
    const applyLevel = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const loader = createDetailLevelLoader({ detailLevels: LEVELS, fetchLevel, applyLevel });

    loader.loadForZoom(10);
    await flush();
    loader.loadForZoom(10);
    await flush();
    expect(fetchLevel).toHaveBeenCalledTimes(2);
    expect(applyLevel).toHaveBeenCalledTimes(2);

    loader.loadForZoom(10);
    expect(fetchLevel).toHaveBeenCalledTimes(2);
  });
});
