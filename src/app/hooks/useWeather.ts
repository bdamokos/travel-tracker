'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Location } from '@/app/types';
import { WeatherSummary, WeatherAPIResponse, WeatherData } from '@/app/types/weather';

/** /api/weather/location answers 503 + Retry-After while upstream work is still filling the cache. */
export const WEATHER_UNAVAILABLE_MAX_RETRIES = 3;
const DEFAULT_RETRY_AFTER_MS = 10_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 30_000;

/** The server's requested wait, or null when it is longer than a popup should keep loading. */
function retryDelayMs(response: Response): number | null {
  const raw = response.headers.get('retry-after');
  let ms = DEFAULT_RETRY_AFTER_MS;
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) {
      ms = seconds * 1000;
    } else {
      const at = Date.parse(raw);
      if (Number.isFinite(at)) ms = at - Date.now();
    }
  }
  if (ms > MAX_RETRY_AFTER_MS) return null;
  return Math.max(MIN_RETRY_AFTER_MS, ms);
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export type UseWeatherResult = {
  data: WeatherSummary | null;
  loading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
};

export function useWeather(location: Location | null): UseWeatherResult {
  const [data, setData] = useState<WeatherSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const url = useMemo(() => {
    if (!location) return null;
    const sp = new URLSearchParams();
    sp.set('lat', location.coordinates[0].toString());
    sp.set('lon', location.coordinates[1].toString());
    sp.set('name', location.name);
    sp.set('id', location.id);
    const startISO = new Date(location.date).toISOString().slice(0, 10);
    sp.set('start', startISO);
    const endISO = location.endDate ? new Date(location.endDate).toISOString().slice(0, 10) : startISO;
    sp.set('end', endISO);
    return `/api/weather/location?${sp.toString()}`;
  }, [location]);

  const todayUrl = useMemo(() => {
    if (!location) return null;
    const todayISO = new Date().toISOString().slice(0, 10);
    const sp = new URLSearchParams();
    sp.set('lat', location.coordinates[0].toString());
    sp.set('lon', location.coordinates[1].toString());
    sp.set('date', todayISO);
    return `/api/weather/date?${sp.toString()}`;
  }, [location]);

  const fetchWeather = useCallback(async () => {
    if (!url) return;
    // Abort any in-flight request when starting a new one
    if (abortRef.current) {
      abortRef.current.abort();
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      let res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      // 503 means the server is still fetching: wait as asked (bounded) and retry the same range.
      // A long Retry-After (spent upstream allowance) ends retries: the popup shows weather as unavailable.
      for (let attempt = 0; res.status === 503 && attempt < WEATHER_UNAVAILABLE_MAX_RETRIES; attempt++) {
        const delayMs = retryDelayMs(res);
        if (delayMs === null) break;
        await abortableDelay(delayMs, controller.signal);
        res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      }
      const json: WeatherAPIResponse = await res.json();

      if (json.success && json.data) {
        const base = json.data;
        // Show the stay weather at once; today's single-day weather (when outside the stay) merges in later.
        setData(base);
        if (abortRef.current === controller) setLoading(false);

        const todayISO = new Date().toISOString().slice(0, 10);
        const isTodayInRange = todayISO >= base.startDate && todayISO <= base.endDate;

        if (!isTodayInRange && todayUrl) {
          try {
            const tRes = await fetch(todayUrl, { signal: controller.signal, cache: 'no-store' });
            const tJson: { success: boolean; data?: { dailyWeather?: WeatherData[] }; error?: string } = await tRes.json();
            const today = tJson?.data?.dailyWeather?.[0];
            if (tJson.success && today && abortRef.current === controller && !controller.signal.aborted) {
              // Keep summary as-is (represents the stay window); only extend the daily list for the UI.
              setData(prev => {
                if (prev !== base || base.dailyWeather.some(d => d.date === today.date)) return prev;
                return {
                  ...base,
                  dailyWeather: [...base.dailyWeather, today].sort((a, b) => a.date.localeCompare(b.date))
                };
              });
            }
          } catch {
            // Non-fatal; keep base data
          }
        }
      } else {
        // Never present today's single-day weather as the stay summary for a failed range.
        setError(json.error || 'Failed to fetch weather');
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        return; // ignore aborted requests
      }
      setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      // A superseded request must not clear the loading state of its replacement.
      if (abortRef.current === controller) setLoading(false);
    }
  }, [url, todayUrl]);

  // Stop pending requests and retry waits when the component unmounts.
  useEffect(() => () => abortRef.current?.abort(), []);

  // Clear previous data immediately when switching locations/URL to avoid stale display
  useEffect(() => {
    queueMicrotask(() => {
      setData(null);
      setError(null);
    });
  }, [url]);

  useEffect(() => {
    // A start queued before unmount (or before the URL changed) must not run afterwards.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void fetchWeather();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchWeather]);

  return { data, loading, error, refetch: fetchWeather };
}
