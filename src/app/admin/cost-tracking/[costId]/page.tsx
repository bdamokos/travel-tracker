'use client';

import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState, useCallback, useRef } from 'react';
import { CostTrackingData, ExistingTrip } from '@/app/types';
import { EXPENSE_CATEGORIES } from '@/app/lib/costUtils';
import CostTrackerEditor from '@/app/admin/components/CostTracking/CostTrackerEditor';
import { getTodayLocalDay } from '@/app/lib/localDateUtils';
import { createCostDataDelta, isCostDataDeltaEmpty, snapshotCostData } from '@/app/lib/costDataDelta';
import {
  formatOfflineConflictMessage,
  hasPendingOfflineDeltaForCostId,
  normalizeCostEntryId,
  queueCostDelta,
  syncOfflineDeltaQueue
} from '@/app/lib/offlineDeltaSync';
import { getCachedCostTracker, setCachedCostTracker } from '@/app/lib/costTrackerCache';
import { usePublishUnsavedEdits } from '@/app/lib/unsavedEdits';

function migrateCostData(costData: CostTrackingData): CostTrackingData {
  return {
    ...costData,
    expenses: costData.expenses.map((expense) => ({
      ...expense,
      expenseType: expense.expenseType || 'actual'
    }))
  };
}

function serializeCostDataForSave(costData: CostTrackingData): Omit<CostTrackingData, 'reservedBudget'> & { reservedBudget: number | null } {
  return {
    ...costData,
    reservedBudget: costData.reservedBudget ?? null
  };
}

export default function CostTrackingPage() {
  const params = useParams();
  const router = useRouter();
  const costId = params?.costId as string;
  const isNewCostTracker = costId === 'new';
  
  const [isAuthorized, setIsAuthorized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [existingTrips, setExistingTrips] = useState<ExistingTrip[]>([]);
  const [autoSaving, setAutoSaving] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  usePublishUnsavedEdits(hasUnsavedChanges || autoSaving);
  // Migrate and snapshot the cached tracker once, not on every render.
  const [migratedCachedCostData] = useState<CostTrackingData | null>(() => {
    const cached = !isNewCostTracker && costId ? getCachedCostTracker(costId) : null;
    return cached ? migrateCostData(cached) : null;
  });
  const [initialLastSavedSnapshot] = useState<CostTrackingData | null>(() =>
    migratedCachedCostData ? snapshotCostData(migratedCachedCostData) : null
  );

  const [costData, setCostData] = useState<CostTrackingData>(() => (
    migratedCachedCostData
      ? migratedCachedCostData
      : {
          id: '',
          tripId: '',
          tripTitle: '',
          tripStartDate: getTodayLocalDay(),
          tripEndDate: getTodayLocalDay(),
          overallBudget: 0,
          reservedBudget: 0,
          currency: 'EUR',
          countryBudgets: [],
          expenses: [],
          customCategories: [...EXPENSE_CATEGORIES],
          createdAt: '',
        }
  ));

  const [selectedTrip, setSelectedTrip] = useState<ExistingTrip | null>(null);
  const lastSavedCostDataRef = useRef<CostTrackingData | null>(initialLastSavedSnapshot);
  const currentCostDataRef = useRef<CostTrackingData>(costData);

  // Check admin access
  useEffect(() => {
    currentCostDataRef.current = costData;
  }, [costData]);

  useEffect(() => {
    const checkAdminAccess = async () => {
      try {
        const response = await fetch('/api/admin-check', { cache: 'no-store' });
        if (response.ok) {
          setIsAuthorized(true);
        } else {
          router.push('/maps');
        }
      } catch {
        // If we can't check, assume we're on the correct domain for dev
        setIsAuthorized(true);
      } finally {
        setLoading(false);
      }
    };

    checkAdminAccess();
  }, [router]);

  // Load existing trips
  useEffect(() => {
    const loadExistingTrips = async () => {
      try {
        const baseUrl = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
        const response = await fetch(`${baseUrl}/api/travel-data/list`, { cache: 'no-store' });
        if (response.ok) {
          const trips = await response.json();
          setExistingTrips(trips);
        } else {
          setExistingTrips([]);
        }
      } catch (error) {
        console.error('Error loading trips:', error);
      }
    };

    if (isAuthorized) {
      loadExistingTrips();
    }
  }, [isAuthorized]);

  // Function to load cost tracking data
  const loadCostData = useCallback(async () => {
    if (!isNewCostTracker && costId && isAuthorized) {
      const cachedSnapshot = getCachedCostTracker(costId);
      if (cachedSnapshot) {
        const migratedCachedData = migrateCostData(cachedSnapshot);
        setCostData(migratedCachedData);
        lastSavedCostDataRef.current = snapshotCostData(migratedCachedData);
        setHasUnsavedChanges(false);
      }

      try {
        const baseUrl = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
        const response = await fetch(`${baseUrl}/api/cost-tracking?id=${costId}`, { cache: 'no-store' });
        
        if (response.ok) {
          const data = await response.json() as CostTrackingData;
          const migratedData = migrateCostData(data);
          
          setCostData(migratedData);
          lastSavedCostDataRef.current = snapshotCostData(migratedData);
          setHasUnsavedChanges(false);
          setCachedCostTracker(migratedData);
        } else {
          if (cachedSnapshot) {
            console.warn(`Falling back to cached cost tracker data for ${costId} after refresh failure.`);
            return;
          }
          const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
          console.error('Error response:', response.status, errorData);
          alert(`Error loading cost entry: ${errorData.error || 'Unknown error'}`);
          router.push('/admin');
        }
      } catch (error) {
        if (cachedSnapshot) {
          console.warn(`Falling back to cached cost tracker data for ${costId} after network failure.`, error);
          return;
        }
        console.error('Error loading cost entry:', error);
        alert('Error loading cost entry');
        router.push('/admin');
      }
    }
  }, [costId, isNewCostTracker, isAuthorized, router]);

  // Load cost tracking data if editing existing
  useEffect(() => {
    queueMicrotask(() => {
      void loadCostData();
    });
  }, [loadCostData]);

  // Auto-save function for existing cost trackers
  const autoSaveCostData = useCallback(async () => {
    if (isNewCostTracker) return false;
    
    // Validation (silent)
    if (!costData.tripId || !costData.overallBudget || costData.overallBudget <= 0) {
      return false;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine && hasPendingOfflineDeltaForCostId(costData.id)) {
      return false;
    }

    type SaveAttemptResult = 'persisted' | 'queued' | 'failed';

    const tryQueueOfflineDelta = (): SaveAttemptResult => {
      if (!lastSavedCostDataRef.current || !costData.id) {
        return 'failed';
      }

      const queued = queueCostDelta({
        id: costData.id,
        baseSnapshot: lastSavedCostDataRef.current,
        pendingSnapshot: costData
      });

      if (queued.queued) {
        console.warn('Auto-save queued offline cost delta for later sync:', costData.id);
        return 'queued';
      }

      return 'failed';
    };

    const saveFullCostData = async (): Promise<SaveAttemptResult> => {
      const baseUrl = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/api/cost-tracking?id=${costData.id}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(serializeCostDataForSave(costData)),
        });
      } catch (error) {
        console.warn('Auto-save (full) network failure, queuing offline delta:', error);
        return tryQueueOfflineDelta();
      }

      if (!response.ok) {
        const shouldQueue = response.status === 503 || (typeof navigator !== 'undefined' && !navigator.onLine);
        if (shouldQueue) {
          return tryQueueOfflineDelta();
        }

        let errorDetails = '';
        try {
          errorDetails = await response.text();
        } catch {
          errorDetails = '';
        }
        console.error('Auto-save (full) failed:', response.status, errorDetails);
        return 'failed';
      }

      return 'persisted';
    };

    const saveDeltaCostData = async (): Promise<SaveAttemptResult> => {
      if (!lastSavedCostDataRef.current) {
        return 'failed';
      }

      const delta = createCostDataDelta(lastSavedCostDataRef.current, costData);
      if (!delta || isCostDataDeltaEmpty(delta)) {
        return 'persisted';
      }

      try {
        const baseUrl = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
        const response = await fetch(`${baseUrl}/api/cost-tracking?id=${costData.id}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ deltaUpdate: delta }),
        });

        if (!response.ok) {
          const shouldQueue = response.status === 503 || (typeof navigator !== 'undefined' && !navigator.onLine);
          if (shouldQueue) {
            return tryQueueOfflineDelta();
          }

          let errorDetails = '';
          try {
            errorDetails = await response.text();
          } catch {
            errorDetails = '';
          }
          console.warn('Auto-save (delta) failed, will fallback to full save:', response.status, errorDetails);
          return 'failed';
        }

        return 'persisted';
      } catch (error) {
        console.warn('Auto-save (delta) network error, queuing offline delta:', error);
        return tryQueueOfflineDelta();
      }
    };

    const deltaSaveResult = await saveDeltaCostData();
    if (deltaSaveResult === 'persisted') {
      lastSavedCostDataRef.current = snapshotCostData(costData);
      setCachedCostTracker(costData);
      return true;
    }
    if (deltaSaveResult === 'queued') {
      return false;
    }

    const fullSaveResult = await saveFullCostData();
    if (fullSaveResult === 'persisted') {
      lastSavedCostDataRef.current = snapshotCostData(costData);
      setCachedCostTracker(costData);
      return true;
    }

    return false;
  }, [costData, isNewCostTracker]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const activeCostId = costData.id || costId;
    if (!activeCostId) {
      return;
    }

    const handleSync = async () => {
      await syncOfflineDeltaQueue({
        onConflict: (conflict) => {
          if (conflict.kind !== 'cost') {
            return;
          }

          if (normalizeCostEntryId(conflict.id) !== normalizeCostEntryId(activeCostId)) {
            return;
          }

          alert(formatOfflineConflictMessage(conflict));
        },
        onSynced: (entry) => {
          if (entry.kind !== 'cost') {
            return;
          }

          if (normalizeCostEntryId(entry.id) !== normalizeCostEntryId(activeCostId)) {
            return;
          }

          const syncedSnapshot = snapshotCostData(entry.pendingSnapshot);
          lastSavedCostDataRef.current = syncedSnapshot;
          setCachedCostTracker(syncedSnapshot);

          const currentSnapshot = snapshotCostData(currentCostDataRef.current);
          const hasRemainingLocalChanges = !isCostDataDeltaEmpty(
            createCostDataDelta(syncedSnapshot, currentSnapshot)
          );

          setHasUnsavedChanges(hasRemainingLocalChanges);
        }
      });
    };

    void handleSync();
    window.addEventListener('online', handleSync);

    return () => {
      window.removeEventListener('online', handleSync);
    };
  }, [costData.id, costId]);

  // Auto-save effect for edit mode
  useEffect(() => {
    if (!isNewCostTracker && costData.id && costData.tripId && costData.overallBudget > 0 && hasUnsavedChanges) {
      const timeoutId = setTimeout(async () => {
        try {
          setAutoSaving(true);
          const success = await autoSaveCostData();
          // Edits made while this save was in flight are still unsaved.
          if (success && currentCostDataRef.current === costData) {
            setHasUnsavedChanges(false);
          }
          setAutoSaving(false);
        } catch (error) {
          console.error('Auto-save failed:', error);
          setAutoSaving(false);
        }
      }, 2000);

      return () => clearTimeout(timeoutId);
    }
    // Return undefined cleanup function for other code paths
    return undefined;
  }, [costData, hasUnsavedChanges, isNewCostTracker, autoSaveCostData]);

  // Track when user makes changes
  useEffect(() => {
    if (!isNewCostTracker && costData.id) {
      queueMicrotask(() => setHasUnsavedChanges(true));
    }
  }, [costData, isNewCostTracker]);

  const saveCostData = async () => {
    try {
      if (!costData.tripId || !costData.overallBudget || costData.overallBudget <= 0) {
        alert('Please select a trip and set an overall budget (greater than 0) before saving.');
        return;
      }

      const method = isNewCostTracker ? 'POST' : 'PUT';
      const baseUrl = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
      const url = isNewCostTracker ? `${baseUrl}/api/cost-tracking` : `${baseUrl}/api/cost-tracking?id=${costData.id}`;
      
      const dataToSave = isNewCostTracker 
        ? { ...serializeCostDataForSave(costData), id: undefined }
        : serializeCostDataForSave(costData);
      
      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(dataToSave),
      });
      
      if (response.ok) {
        const savedData = await response.json();
        const persistedCostData = {
          ...costData,
          id: isNewCostTracker ? `cost-${savedData.id}` : costData.id,
          createdAt: savedData.data?.createdAt ?? costData.createdAt,
          updatedAt: savedData.data?.updatedAt ?? costData.updatedAt
        };
        setHasUnsavedChanges(false);
        lastSavedCostDataRef.current = snapshotCostData(persistedCostData);
        setCachedCostTracker(persistedCostData);
        alert('Cost tracking data saved successfully!');
        
        if (isNewCostTracker) {
          // Redirect to the new cost tracker's URL
          router.push(`/admin/cost-tracking/${savedData.id}`);
        }
      } else {
        const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
        console.error('Save error:', response.status, errorData);
        alert(`Error saving cost tracking data: ${errorData.error || 'Unknown error'}`);
      }
    } catch (error) {
      console.error('Error:', error);
      alert(`Error saving cost tracking data: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  };

  const handleCancel = () => {
    router.push('/admin?tab=cost');
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-32 w-32 border-b-2 border-blue-600 mx-auto"></div>
          <p className="mt-4 text-gray-600 dark:text-gray-400">Loading...</p>
        </div>
      </div>
    );
  }

  if (!isAuthorized) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <p className="text-gray-600 dark:text-gray-400">Checking authorization...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white dark:bg-gray-900">
      <div className="container mx-auto px-4 py-6">
        <div className="space-y-8 text-gray-900 dark:text-gray-100">
          <div className="flex justify-between items-center">
            <h1 className="text-3xl font-bold">
              {isNewCostTracker ? 'Create New Cost Tracker' : 'Edit Cost Tracker'}
            </h1>
            <button
              onClick={handleCancel}
              className="px-4 py-2 bg-gray-500 text-white rounded-md hover:bg-gray-600"
            >
              ← Back to Cost Tracking
            </button>
          </div>

          <CostTrackerEditor
            costData={costData}
            setCostData={setCostData}
            onSave={saveCostData}
            existingTrips={existingTrips}
            selectedTrip={selectedTrip}
            setSelectedTrip={setSelectedTrip}
            mode={isNewCostTracker ? 'create' : 'edit'}
            autoSaving={autoSaving}
            setHasUnsavedChanges={setHasUnsavedChanges}
            onRefreshData={loadCostData}
          />
        </div>
      </div>
    </div>
  );
}
