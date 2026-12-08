'use client';

import { useEffect } from 'react';
import { formatOfflineConflictMessage, syncOfflineDeltaQueue } from '@/app/lib/offlineDeltaSync';
import {
  SERVICE_WORKER_APPLY_UPDATE_EVENT,
  SERVICE_WORKER_OFFLINE_READY_DETAIL_STORAGE_KEY,
  SERVICE_WORKER_OFFLINE_READY_EVENT,
  SERVICE_WORKER_UPDATE_AVAILABLE_EVENT,
  type ServiceWorkerOfflineReadyDetail
} from '@/app/lib/serviceWorkerEvents';
import { buildWarmupTargets } from '@/app/lib/serviceWorkerWarmup';
import { reloadPage } from '@/app/lib/pageReload';
import { hasUnsavedEdits, whenNoUnsavedEdits } from '@/app/lib/unsavedEdits';

const SERVICE_WORKER_PATH = '/sw.js';
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MIN_UPDATE_CHECK_SPACING_MS = 15 * 60 * 1000;
const REGISTRATION_IDLE_TIMEOUT_MS = 5000;
const OFFLINE_CACHE_WARMUP_SESSION_KEY = 'travel-tracker-offline-cache-warmup-v1';
const OFFLINE_CACHE_WARMUP_HEADER = 'x-travel-tracker-precache';
const OFFLINE_CACHE_WARMUP_CONCURRENCY = 6;
const OFFLINE_CACHE_WARMUP_MAX_TRIPS = 30;
const OFFLINE_CACHE_WARMUP_MAX_COST_ENTRIES = 30;
const SERVICE_WORKER_CACHE_PREFIXES = ['app-shell-', 'static-', 'data-', 'tiles-'] as const;
const SERVICE_WORKER_CACHE_VERSION_PATTERN = /const\s+CACHE_VERSION\s*=\s*['"]([^'"]+)['"]/;

type WarmUrlResult = 'warmed' | 'retryable-failure' | 'skipped';

type GenericRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is GenericRecord => {
  return typeof value === 'object' && value !== null;
};

const getNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const normalizedValue = value.trim();
  if (normalizedValue.length === 0) {
    return null;
  }

  return normalizedValue;
};

const normalizeCostEntryId = (id: string): string => {
  return id.replace(/^(cost-)+/, '');
};

const parseTripIdsFromList = (entries: unknown[]): string[] => {
  const tripIds = new Set<string>();

  entries.forEach((entry) => {
    if (!isRecord(entry)) {
      return;
    }

    const id = getNonEmptyString(entry.id);
    if (id) {
      tripIds.add(id);
    }
  });

  return Array.from(tripIds).slice(0, OFFLINE_CACHE_WARMUP_MAX_TRIPS);
};

const parseCostIdsFromList = (entries: unknown[]): { tripIds: string[]; costEntryIds: string[] } => {
  const tripIds = new Set<string>();
  const costEntryIds = new Set<string>();

  entries.forEach((entry) => {
    if (!isRecord(entry)) {
      return;
    }

    const tripId = getNonEmptyString(entry.tripId);
    if (tripId) {
      tripIds.add(tripId);
    }

    const rawCostId = getNonEmptyString(entry.id);
    if (!rawCostId) {
      return;
    }

    costEntryIds.add(rawCostId);
    costEntryIds.add(normalizeCostEntryId(rawCostId));

    if (!tripId) {
      tripIds.add(normalizeCostEntryId(rawCostId));
    }
  });

  return {
    tripIds: Array.from(tripIds).slice(0, OFFLINE_CACHE_WARMUP_MAX_COST_ENTRIES),
    costEntryIds: Array.from(costEntryIds).slice(0, OFFLINE_CACHE_WARMUP_MAX_COST_ENTRIES * 2),
  };
};

const fetchJsonArray = async (url: string): Promise<unknown[]> => {
  try {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      return [];
    }

    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) {
      return [];
    }

    return payload;
  } catch {
    return [];
  }
};

const isRetryableWarmupStatus = (status: number): boolean => {
  return status === 408 || status === 425 || status === 429 || status >= 500;
};

const warmUrl = async (url: string): Promise<WarmUrlResult> => {
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      headers: {
        [OFFLINE_CACHE_WARMUP_HEADER]: '1',
      },
    });

    if (response.ok) {
      return 'warmed';
    }

    if (isRetryableWarmupStatus(response.status)) {
      return 'retryable-failure';
    }

    return 'skipped';
  } catch {
    return 'retryable-failure';
  }
};

const warmUrlsWithConcurrency = async (urls: string[]): Promise<{ warmed: number; failed: number }> => {
  if (urls.length === 0) {
    return { warmed: 0, failed: 0 };
  }

  const workerCount = Math.min(OFFLINE_CACHE_WARMUP_CONCURRENCY, urls.length);
  let cursor = 0;

  const workerResults = await Promise.all(
    Array.from({ length: workerCount }).map(async () => {
      let warmed = 0;
      let failed = 0;

      while (true) {
        const index = cursor;
        cursor += 1;

        if (index >= urls.length) {
          break;
        }

        const warmResult = await warmUrl(urls[index]);
        if (warmResult === 'warmed') {
          warmed += 1;
        } else if (warmResult === 'retryable-failure') {
          failed += 1;
        }
      }

      return { warmed, failed };
    })
  );

  return workerResults.reduce(
    (accumulator, workerResult) => {
      return {
        warmed: accumulator.warmed + workerResult.warmed,
        failed: accumulator.failed + workerResult.failed,
      };
    },
    { warmed: 0, failed: 0 }
  );
};

const getServiceWorkerCacheVersion = async (): Promise<string | null> => {
  try {
    // `no-cache` revalidates with the origin (usually a 304) instead of downloading the worker again.
    const response = await fetch(SERVICE_WORKER_PATH, {
      cache: 'no-cache',
    });

    if (!response.ok) {
      return null;
    }

    const source = await response.text();
    const versionMatch = source.match(SERVICE_WORKER_CACHE_VERSION_PATTERN);
    if (!versionMatch) {
      return null;
    }

    return versionMatch[1];
  } catch {
    return null;
  }
};

const getServiceWorkerLegacyResetKey = (cacheVersion: string): string => {
  return `travel-tracker-sw-legacy-reset-${cacheVersion}`;
};

const isLegacyServiceWorkerCache = (cacheName: string, cacheVersion: string): boolean => {
  return SERVICE_WORKER_CACHE_PREFIXES.some((prefix) => {
    if (!cacheName.startsWith(prefix)) {
      return false;
    }

    return cacheName !== `${prefix}${cacheVersion}`;
  });
};

const resetLegacyServiceWorkerState = async (cacheVersion: string): Promise<boolean> => {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('caches' in window)) {
    return false;
  }

  const resetKey = getServiceWorkerLegacyResetKey(cacheVersion);
  let hasResetMarker = false;
  try {
    hasResetMarker = window.localStorage.getItem(resetKey) === 'done';
  } catch {
    return false;
  }

  if (hasResetMarker) {
    return false;
  }

  const cacheNames = await caches.keys();
  const legacyCacheNames = cacheNames.filter((cacheName) => isLegacyServiceWorkerCache(cacheName, cacheVersion));

  if (legacyCacheNames.length === 0) {
    try {
      window.localStorage.setItem(resetKey, 'done');
    } catch {
      return false;
    }
    return false;
  }

  const registrations = await navigator.serviceWorker.getRegistrations();

  await Promise.all(
    registrations.map(async (existingRegistration) => {
      try {
        await existingRegistration.unregister();
      } catch {
        // Ignore unregister failures and continue.
      }
    })
  );

  await Promise.all(
    legacyCacheNames.map(async (cacheName) => {
      try {
        await caches.delete(cacheName);
      } catch {
        // Ignore cache deletion failures and continue.
      }
    })
  );

  try {
    window.localStorage.setItem(resetKey, 'done');
  } catch {
    return false;
  }

  return true;
};

const notifyUpdateAvailable = (): void => {
  window.dispatchEvent(new CustomEvent(SERVICE_WORKER_UPDATE_AVAILABLE_EVENT));
};

const notifyOfflineReady = (detail: ServiceWorkerOfflineReadyDetail): void => {
  try {
    window.sessionStorage.setItem(SERVICE_WORKER_OFFLINE_READY_DETAIL_STORAGE_KEY, JSON.stringify(detail));
  } catch {
    // Ignore storage write failures (for example in private browsing modes).
  }

  window.dispatchEvent(
    new CustomEvent<ServiceWorkerOfflineReadyDetail>(SERVICE_WORKER_OFFLINE_READY_EVENT, {
      detail,
    })
  );
};

const isDocumentHidden = (): boolean => {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
};

/** Runs `callback` once the page has loaded and the main thread is idle, so registration never competes with first render. */
const runAfterLoadAndIdle = (callback: () => void): (() => void) => {
  let idleHandle: number | null = null;
  let timeoutHandle: number | null = null;
  let cancelled = false;

  const scheduleIdle = (): void => {
    if (cancelled) {
      return;
    }

    if (typeof window.requestIdleCallback === 'function') {
      idleHandle = window.requestIdleCallback(() => {
        idleHandle = null;
        if (!cancelled) {
          callback();
        }
      }, { timeout: REGISTRATION_IDLE_TIMEOUT_MS });
      return;
    }

    timeoutHandle = window.setTimeout(() => {
      timeoutHandle = null;
      if (!cancelled) {
        callback();
      }
    }, 1);
  };

  if (document.readyState === 'complete') {
    scheduleIdle();
  } else {
    window.addEventListener('load', scheduleIdle, { once: true });
  }

  return () => {
    cancelled = true;
    window.removeEventListener('load', scheduleIdle);
    if (idleHandle !== null && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(idleHandle);
    }
    if (timeoutHandle !== null) {
      window.clearTimeout(timeoutHandle);
    }
  };
};

const isIgnorableServiceWorkerUpdateError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toLowerCase();
  return error.name === 'InvalidStateError' && message.includes('newestworker') && message.includes('null');
};

export default function ServiceWorkerRegistration(): null {
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }

    let hasRefreshedForNewWorker = false;
    let registration: ServiceWorkerRegistration | null = null;
    let waitingWorker: ServiceWorker | null = null;
    let currentInstallingWorker: ServiceWorker | null = null;
    let installingStateChangeHandler: (() => void) | null = null;
    let offlineWarmupInFlight: Promise<void> | null = null;
    let shouldReloadForControllerChange = false;
    let isUnmounted = false;
    let lastUpdateCheckAt = 0;
    let cancelDeferredReload: (() => void) | null = null;

    // Update checks and warmup pause while the tab is hidden, so an open admin tab does not keep
    // waking the server; they resume when the tab becomes visible again.
    const triggerRegistrationUpdate = (reason: string): void => {
      if (!registration || !navigator.onLine || isDocumentHidden()) {
        return;
      }

      const now = Date.now();
      if (now - lastUpdateCheckAt < MIN_UPDATE_CHECK_SPACING_MS) {
        return;
      }
      lastUpdateCheckAt = now;

      void registration.update().catch((error: unknown) => {
        if (isIgnorableServiceWorkerUpdateError(error)) {
          console.debug(`Service worker update skipped (${reason}):`, error);
          return;
        }

        console.warn(`Service worker update check failed (${reason}):`, error);
      });
    };

    const activateWaitingWorker = (): void => {
      if (!waitingWorker) {
        return;
      }

      shouldReloadForControllerChange = true;
      waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    };

    const requestUpdateActivation = (): void => {
      if (!waitingWorker) {
        return;
      }

      if (hasUnsavedEdits()) {
        notifyUpdateAvailable();
        return;
      }

      activateWaitingWorker();
    };

    const runOfflineCacheWarmup = async (): Promise<void> => {
      if (isUnmounted) {
        return;
      }

      if (!navigator.onLine || isDocumentHidden()) {
        return;
      }

      if (!navigator.serviceWorker.controller) {
        return;
      }

      if (window.sessionStorage.getItem(OFFLINE_CACHE_WARMUP_SESSION_KEY) === 'done') {
        return;
      }

      if (offlineWarmupInFlight) {
        await offlineWarmupInFlight;
        return;
      }

      offlineWarmupInFlight = (async () => {
        const travelListEntries = await fetchJsonArray('/api/travel-data/list');
        const costListEntries = await fetchJsonArray('/api/cost-tracking/list');

        const tripIds = new Set<string>(parseTripIdsFromList(travelListEntries));
        const costListParsed = parseCostIdsFromList(costListEntries);
        costListParsed.tripIds.forEach((tripId) => tripIds.add(tripId));

        const routeUrls = buildWarmupTargets(Array.from(tripIds), costListParsed.costEntryIds);
        const routeWarmupResult = await warmUrlsWithConcurrency(routeUrls);
        const totalWarmedCount = routeWarmupResult.warmed;
        const totalFailedCount = routeWarmupResult.failed;

        if (totalWarmedCount === 0) {
          return;
        }

        const warmupDetail: ServiceWorkerOfflineReadyDetail = {
          warmedRouteCount: routeWarmupResult.warmed,
          warmedDataCount: 0,
          failedRouteCount: routeWarmupResult.failed,
          failedDataCount: 0,
          tripCount: tripIds.size,
          costEntryCount: costListParsed.costEntryIds.length,
          timestamp: new Date().toISOString(),
        };

        notifyOfflineReady(warmupDetail);

        if (totalFailedCount === 0) {
          window.sessionStorage.setItem(OFFLINE_CACHE_WARMUP_SESSION_KEY, 'done');
        }
      })()
        .catch((error: unknown) => {
          console.warn('Service worker offline cache warmup failed:', error);
        })
        .finally(() => {
          offlineWarmupInFlight = null;
        });

      await offlineWarmupInFlight;
    };

    const onControllerChange = (): void => {
      if (!shouldReloadForControllerChange || hasRefreshedForNewWorker) {
        return;
      }

      shouldReloadForControllerChange = false;
      hasRefreshedForNewWorker = true;

      if (hasUnsavedEdits()) {
        notifyUpdateAvailable();
        return;
      }

      reloadPage();
    };

    const onOnline = (): void => {
      if (!registration) {
        return;
      }

      triggerRegistrationUpdate('online');
      void runOfflineCacheWarmup();
    };

    const onFocus = (): void => {
      triggerRegistrationUpdate('focus');

      void runOfflineCacheWarmup();
    };

    const onVisibilityChange = (): void => {
      if (isDocumentHidden() || !registration) {
        return;
      }

      triggerRegistrationUpdate('visible');
      void runOfflineCacheWarmup();
    };

    const onApplyUpdate = (): void => {
      activateWaitingWorker();
    };

    const onUpdateFound = (): void => {
      const installingWorker = registration?.installing;

      if (!installingWorker) {
        return;
      }

      if (currentInstallingWorker && installingStateChangeHandler) {
        currentInstallingWorker.removeEventListener('statechange', installingStateChangeHandler);
      }

      currentInstallingWorker = installingWorker;

      const handleStateChange = (): void => {
        if (installingWorker.state !== 'installed') {
          return;
        }

        installingWorker.removeEventListener('statechange', handleStateChange);

        if (currentInstallingWorker === installingWorker) {
          currentInstallingWorker = null;
          installingStateChangeHandler = null;
        }

        if (!navigator.serviceWorker.controller) {
          return;
        }

        waitingWorker = installingWorker;
        notifyUpdateAvailable();
        requestUpdateActivation();
      };

      installingStateChangeHandler = handleStateChange;
      installingWorker.addEventListener('statechange', handleStateChange);
    };

    const registerServiceWorker = async (): Promise<void> => {
      try {
        registration = await navigator.serviceWorker.register(SERVICE_WORKER_PATH, {
          scope: '/',
        });
      } catch (error: unknown) {
        console.error('Service worker registration failed:', error);
        return;
      }

      // Registering fetched the worker script; count it as the latest update check.
      lastUpdateCheckAt = Date.now();

      registration.addEventListener('updatefound', onUpdateFound);
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
      window.addEventListener('online', onOnline);
      window.addEventListener('focus', onFocus);
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener(SERVICE_WORKER_APPLY_UPDATE_EVENT, onApplyUpdate);

      if (registration.waiting) {
        waitingWorker = registration.waiting;
        notifyUpdateAvailable();
        requestUpdateActivation();
      }

      void syncOfflineDeltaQueue({
        onConflict: (conflict) => {
          window.alert(formatOfflineConflictMessage(conflict));
        }
      });

      void runOfflineCacheWarmup();
    };

    const initializeServiceWorker = async (): Promise<void> => {
      let cacheVersion: string | null = null;
      try {
        cacheVersion = await getServiceWorkerCacheVersion();
      } catch (error) {
        console.warn('Service worker cache version discovery failed:', error);
      }

      if (isUnmounted) {
        return;
      }

      if (cacheVersion) {
        try {
          const didResetLegacyState = await resetLegacyServiceWorkerState(cacheVersion);
          if (isUnmounted) {
            return;
          }

          if (didResetLegacyState) {
            // The reload drops a page served by the old worker. Editors autosave a couple of seconds
            // after a change, so wait until none holds unsaved edits; the reload registers the worker.
            cancelDeferredReload = whenNoUnsavedEdits(() => {
              if (!isUnmounted) {
                reloadPage();
              }
            });
            return;
          }
        } catch (error) {
          console.warn('Service worker legacy reset failed, continuing with registration:', error);
        }
      }

      if (isUnmounted) {
        return;
      }

      try {
        await registerServiceWorker();
      } catch (error) {
        console.warn('Service worker initialization failed while registering:', error);
      }
    };

    const cancelScheduledInitialization = runAfterLoadAndIdle(() => {
      void initializeServiceWorker();
    });

    const updateInterval = window.setInterval(() => {
      triggerRegistrationUpdate('interval');
    }, UPDATE_CHECK_INTERVAL_MS);

    return () => {
      if (currentInstallingWorker && installingStateChangeHandler) {
        currentInstallingWorker.removeEventListener('statechange', installingStateChangeHandler);
      }

      if (registration) {
        registration.removeEventListener('updatefound', onUpdateFound);
      }

      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener(SERVICE_WORKER_APPLY_UPDATE_EVENT, onApplyUpdate);
      window.clearInterval(updateInterval);
      cancelScheduledInitialization();
      cancelDeferredReload?.();
      isUnmounted = true;
    };
  }, []);

  return null;
}
