import { isValidWeatherPointKey } from '@/app/lib/weatherPointKey';

export type TodayWeatherBlock = {
  icon: string;
  temp?: number | null;
  description?: string;
};

type TodayWeatherBatchResponse = {
  data?: {
    results?: Record<string, { conditions?: { icon?: string; description?: string }; temperature?: { average?: number | null } }>;
    pending?: string[];
    /** Server hint for when pending points are worth asking for again. */
    retryAfterMs?: number;
  };
};

export type TodayWeatherStore = {
  get: (pointKey: string) => TodayWeatherBlock | undefined;
  /** Registers a listener for one point; returns an unsubscribe function. */
  subscribe: (pointKey: string, listener: () => void) => () => void;
  /** Requests weather for the given point keys (`toWeatherPointKey`) via /api/weather/batch. */
  load: (pointKeys: string[]) => Promise<void>;
  /** Resolves once no batch request or scheduled pending retry remains (or the store is disposed). */
  whenIdle: () => Promise<void>;
  dispose: () => void;
};

export type TodayWeatherStoreOptions = {
  date: string;
  fetchImpl?: typeof fetch;
  maxPointsPerRequest?: number;
  pendingRetryMs?: number;
  /** Total time pending points keep being retried, measured from the first response. */
  pendingRetryWindowMs?: number;
};

export const TODAY_WEATHER_BATCH_MAX_POINTS = 200;
export const TODAY_WEATHER_PENDING_RETRY_MS = 5000;
export const TODAY_WEATHER_PENDING_RETRY_WINDOW_MS = 70_000;
export const TODAY_WEATHER_MAX_PENDING_RETRIES = 6;

/**
 * Client-side store for today's marker weather: one batch request per 200 unique points, popups
 * subscribe per point, and points the server reports as `pending` are retried with backoff
 * (honouring the server's `retryAfterMs` hint) for up to ~70 s.
 */
export function createTodayWeatherStore({
  date,
  fetchImpl,
  maxPointsPerRequest = TODAY_WEATHER_BATCH_MAX_POINTS,
  pendingRetryMs = TODAY_WEATHER_PENDING_RETRY_MS,
  pendingRetryWindowMs = TODAY_WEATHER_PENDING_RETRY_WINDOW_MS
}: TodayWeatherStoreOptions): TodayWeatherStore {
  const weatherByPoint = new Map<string, TodayWeatherBlock>();
  const listeners = new Map<string, Set<() => void>>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  let activeRequests = 0;
  let idleWaiters: Array<() => void> = [];

  const isIdle = (): boolean => disposed || (activeRequests === 0 && retryTimers.size === 0);
  const notifyIfIdle = (): void => {
    if (!isIdle()) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach(resolve => resolve());
  };

  const publish = (pointKey: string, block: TodayWeatherBlock): void => {
    weatherByPoint.set(pointKey, block);
    listeners.get(pointKey)?.forEach(listener => listener());
  };

  /** `startedAt`: when the first response for these points arrived (the retry window's origin). */
  type RetryState = { attempt: number; startedAt: number | null };

  const request = async (pointKeys: string[], retry: RetryState): Promise<void> => {
    activeRequests++;
    try {
      await requestChunks(pointKeys, retry);
    } finally {
      activeRequests--;
      notifyIfIdle();
    }
  };

  const requestChunks = async (pointKeys: string[], retry: RetryState): Promise<void> => {
    const doFetch = fetchImpl ?? fetch;
    const pending: string[] = [];
    let retryAfterHintMs = 0;
    // The retry window starts at the first response, not after the last of several chunks.
    let startedAt = retry.startedAt;
    for (let i = 0; i < pointKeys.length; i += maxPointsPerRequest) {
      if (disposed) return;
      const chunk = pointKeys.slice(i, i + maxPointsPerRequest);
      try {
        const params = new URLSearchParams({ date, points: chunk.join(';') });
        const response = await doFetch(`/api/weather/batch?${params.toString()}`);
        startedAt ??= Date.now();
        if (!response.ok || disposed) continue;
        const json = (await response.json()) as TodayWeatherBatchResponse;
        if (disposed) return;
        Object.entries(json.data?.results ?? {}).forEach(([pointKey, weather]) => {
          publish(pointKey, {
            icon: weather.conditions?.icon || '⛅',
            temp: weather.temperature?.average ?? null,
            description: weather.conditions?.description
          });
        });
        if (Array.isArray(json.data?.pending)) {
          pending.push(...json.data.pending);
        }
        const hint = json.data?.retryAfterMs;
        if (typeof hint === 'number' && Number.isFinite(hint) && hint > 0) {
          retryAfterHintMs = Math.max(retryAfterHintMs, hint);
        }
      } catch (error) {
        console.debug('Failed to fetch weather data:', error);
      }
    }
    if (pending.length === 0 || disposed || retry.attempt >= TODAY_WEATHER_MAX_PENDING_RETRIES) return;
    startedAt ??= Date.now();
    const remainingMs = pendingRetryWindowMs - (Date.now() - startedAt);
    if (remainingMs <= 0) return;
    const backoffMs = pendingRetryMs * 2 ** retry.attempt;
    const delayMs = Math.min(remainingMs, Math.max(backoffMs, retryAfterHintMs));
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      void request(pending, { attempt: retry.attempt + 1, startedAt });
    }, delayMs);
    retryTimers.add(timer);
  };

  return {
    get: pointKey => weatherByPoint.get(pointKey),
    subscribe: (pointKey, listener) => {
      let set = listeners.get(pointKey);
      if (!set) {
        set = new Set();
        listeners.set(pointKey, set);
      }
      set.add(listener);
      return () => {
        listeners.get(pointKey)?.delete(listener);
      };
    },
    whenIdle: () => (isIdle() ? Promise.resolve() : new Promise<void>(resolve => {
      idleWaiters.push(resolve);
    })),
    load: pointKeys => {
      // Invalid keys (e.g. NaN or out-of-range stored coordinates) would make the route reject
      // the whole 200-point chunk with 400.
      const unique = Array.from(new Set(pointKeys)).filter(isValidWeatherPointKey);
      return unique.length > 0 ? request(unique, { attempt: 0, startedAt: null }) : Promise.resolve();
    },
    dispose: () => {
      disposed = true;
      retryTimers.forEach(timer => clearTimeout(timer));
      retryTimers.clear();
      listeners.clear();
      notifyIfIdle();
    }
  };
}

export type DailyTodayWeatherStores = {
  /** The store for the current UTC day; a new day starts a new store and loads the points again. */
  current: () => TodayWeatherStore;
  /** Disposes every store this map created. */
  dispose: () => void;
};

/**
 * Keeps one today-weather store per UTC day for a long-lived map, so markers rebuilt after midnight
 * (for example on zoom) show the new day's weather instead of yesterday's under "today".
 */
export function createDailyTodayWeatherStores(
  pointKeys: string[],
  options: Omit<TodayWeatherStoreOptions, 'date'> & { now?: () => Date } = {}
): DailyTodayWeatherStores {
  const { now = () => new Date(), ...storeOptions } = options;
  const utcDay = (): string => now().toISOString().slice(0, 10);
  let date = utcDay();
  let store = createTodayWeatherStore({ ...storeOptions, date });
  void store.load(pointKeys);
  // Earlier days' stores stay alive until the map unmounts: markers bound before midnight still
  // subscribe to them and must keep receiving their pending retries (bounded to ~70 s).
  const allStores = [store];
  return {
    current: () => {
      const today = utcDay();
      if (today !== date) {
        date = today;
        store = createTodayWeatherStore({ ...storeOptions, date });
        allStores.push(store);
        void store.load(pointKeys);
      }
      return store;
    },
    dispose: () => allStores.forEach(s => s.dispose())
  };
}

/** The part of a Leaflet marker that popup weather binding needs. */
export type PopupWeatherMarker = {
  on: (type: 'add' | 'remove', fn: () => void) => unknown;
  setPopupContent: (content: string) => unknown;
};

/**
 * Keeps a marker's popup in step with today's weather while the marker is on the map. Hiding a
 * layer removes its markers, so the subscription is dropped on `remove` and restored on `add`
 * (re-rendering from the store, which may have received weather while the marker was hidden).
 */
export function bindPopupTodayWeather(
  marker: PopupWeatherMarker,
  store: Pick<TodayWeatherStore, 'subscribe'>,
  pointKey: string,
  renderPopup: () => string
): void {
  let unsubscribe: (() => void) | null = null;
  const refresh = (): void => {
    marker.setPopupContent(renderPopup());
  };
  const subscribe = (): void => {
    if (unsubscribe) return;
    unsubscribe = store.subscribe(pointKey, refresh);
  };
  subscribe();
  marker.on('add', () => {
    subscribe();
    refresh();
  });
  marker.on('remove', () => {
    unsubscribe?.();
    unsubscribe = null;
  });
}
