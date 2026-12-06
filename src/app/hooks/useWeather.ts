'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Location } from '@/app/types';
import { WeatherSummary, WeatherAPIResponse, WeatherData } from '@/app/types/weather';

/** /api/weather/location answers 503 + Retry-After while upstream work is still filling the cache. */
export const WEATHER_UNAVAILABLE_MAX_RETRIES = 3;
const DEFAULT_RETRY_AFTER_MS = 10_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 30_000;

function retryDelayMs(response: Response): number {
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
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, ms));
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
      for (let attempt = 0; res.status === 503 && attempt < WEATHER_UNAVAILABLE_MAX_RETRIES; attempt++) {
        await abortableDelay(retryDelayMs(res), controller.signal);
        res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      }
      const json: WeatherAPIResponse = await res.json();

      if (json.success && json.data) {
        let base = json.data;

        // If today is outside the stay window, also fetch today's single-day weather and merge it in
        const todayISO = new Date().toISOString().slice(0, 10);
        const startISO = base.startDate;
        const endISO = base.endDate;
        const isTodayInRange = todayISO >= startISO && todayISO <= endISO;

        if (!isTodayInRange && todayUrl) {
          try {
            const tRes = await fetch(todayUrl, { signal: controller.signal, cache: 'no-store' });
            const tJson: { success: boolean; data?: { dailyWeather?: WeatherData[] }; error?: string } = await tRes.json();
            const today = tJson?.data?.dailyWeather?.[0];
            if (tJson.success && today) {
              const exists = base.dailyWeather.some(d => d.date === today.date);
              const mergedDaily = exists ? base.dailyWeather : [...base.dailyWeather, today];
              // Keep base.summary as-is (represents stay window). Only extend daily list for UI.
              base = {
                ...base,
                dailyWeather: mergedDaily.sort((a, b) => a.date.localeCompare(b.date))
              };
            }
          } catch {
            // Non-fatal; keep base data
          }
        }

        setData(base);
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
    queueMicrotask(() => {
      void fetchWeather();
    });
  }, [fetchWeather]);

  return { data, loading, error, refetch: fetchWeather };
}
