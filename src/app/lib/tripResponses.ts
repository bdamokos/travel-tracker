import type { UnifiedTripData } from '@/app/lib/dataMigration';
import { filterTravelDataForServer } from '@/app/lib/serverPrivacyUtils';
import { validateAllTripBoundaries } from '@/app/lib/tripBoundaryValidation';
import { redactYnabConfig } from '@/app/lib/ynabConfigSecurity';

/**
 * Bodies of the GET endpoints that answer from one whole trip file: `/api/travel-data?id=`,
 * `/api/cost-tracking?id=` and `/api/travel-data/<id>/expense-links`. Each builder is a pure
 * function of the parsed trip (and, for travel data, whether the host is the admin host), so
 * `tripResponseStore.ts` can store the serialized result per trip file version.
 */

const DEBUG_TRAVEL_DATA = process.env.DEBUG_TRAVEL_DATA === 'true';

/** `/api/travel-data?id=` body: the travel data portion (with accommodations), privacy-filtered by host. */
export function buildTravelDataResponse(
  unifiedData: UnifiedTripData,
  host: string | null
): ReturnType<typeof filterTravelDataForServer> {
  if (DEBUG_TRAVEL_DATA) {
    console.log('[GET] Loading trip %s, has %d routes', unifiedData.id, unifiedData.travelData?.routes?.length || 0);
    unifiedData.travelData?.routes?.forEach(
      (route: { id: string; routePoints?: [number, number][] }, index: number) => {
        const routePointsCount = route.routePoints ? route.routePoints.length : 0;
        console.log('[GET] Route %d (%s): %d route points', index, route.id, routePointsCount);
      }
    );
  }

  // Return the travel data portion for backward compatibility, including accommodations
  const travelData = {
    id: unifiedData.id,
    title: unifiedData.title,
    description: unifiedData.description,
    startDate: unifiedData.startDate,
    endDate: unifiedData.endDate,
    instagramUsername: unifiedData.travelData?.instagramUsername,
    locations: unifiedData.travelData?.locations || [],
    routes: unifiedData.travelData?.routes || [],
    days: unifiedData.travelData?.days,
    accommodations: unifiedData.accommodations || [],
    publicUpdates: unifiedData.publicUpdates || []
  };

  // Apply server-side privacy filtering based on domain
  const filteredData = filterTravelDataForServer(travelData, host);

  if (DEBUG_TRAVEL_DATA && filteredData.routes) {
    filteredData.routes.forEach((route: { id: string; routePoints?: [number, number][] }, index: number) => {
      const routePointsCount = route.routePoints ? route.routePoints.length : 0;
      console.log('[GET] After filtering - Route %d (%s): %d route points', index, route.id, routePointsCount);
    });
  }

  return filteredData;
}

/** `/api/cost-tracking?id=` body (legacy cost tracker shape, YNAB key redacted); null without cost data. */
export function buildCostTrackingResponse(unifiedData: UnifiedTripData, cleanId: string): Record<string, unknown> | null {
  if (!unifiedData.costData) {
    return null;
  }

  // Validate trip boundaries
  const validation = validateAllTripBoundaries(unifiedData);
  if (!validation.isValid) {
    console.warn('Trip boundary violations detected in trip %s:', cleanId, validation.errors);
    // Continue processing but log the violations
  }

  // Extract cost data in legacy format for backward compatibility
  // Ensure all expenses belong to this trip (they should due to unified data structure)
  return {
    id: `cost-${cleanId}`,
    tripId: cleanId,
    tripTitle: unifiedData.title,
    tripStartDate: unifiedData.startDate,
    tripEndDate: unifiedData.endDate,
    overallBudget: unifiedData.costData.overallBudget,
    reservedBudget: unifiedData.costData.reservedBudget,
    currency: unifiedData.costData.currency,
    customCategories: unifiedData.costData.customCategories,
    countryBudgets: unifiedData.costData.countryBudgets,
    expenses: unifiedData.costData.expenses, // These are already trip-scoped by design
    ynabImportData: unifiedData.costData.ynabImportData,
    ynabConfig: redactYnabConfig(unifiedData.costData.ynabConfig),
    createdAt: unifiedData.createdAt,
    updatedAt: unifiedData.updatedAt,
    // Add validation status for monitoring
    hasValidationWarnings: !validation.isValid
  };
}

export interface ExpenseLink {
  expenseId: string;
  travelItemId: string;
  travelItemName: string;
  travelItemType: 'location' | 'accommodation' | 'route';
  description?: string;
  splitMode?: 'equal' | 'percentage' | 'fixed';
  splitValue?: number;
}

/** `/api/travel-data/<id>/expense-links` body: every link to an existing expense, modern links first. */
export function buildExpenseLinksResponse(tripData: UnifiedTripData): ExpenseLink[] {
  const expenseLinks: ExpenseLink[] = [];
  const processedExpenseIds = new Set<string>(); // Track processed expenses to avoid duplicates

  // Get valid expense IDs for filtering
  const validExpenseIds = new Set(
    (tripData.costData?.expenses || []).map(expense => expense.id)
  );

  // PHASE 1: Collect links from costTrackingLinks (modern system)
  // Collect links from locations (only for expenses that exist)
  if (tripData.travelData?.locations) {
    tripData.travelData.locations.forEach(location => {
      if (location.costTrackingLinks) {
        location.costTrackingLinks.forEach(link => {
          // Only include links to expenses that actually exist in this trip
          if (validExpenseIds.has(link.expenseId)) {
            expenseLinks.push({
              expenseId: link.expenseId,
              travelItemId: location.id,
              travelItemName: location.name,
              travelItemType: 'location',
              description: link.description,
              splitMode: link.splitMode,
              splitValue: link.splitValue
            });
            processedExpenseIds.add(link.expenseId);
          }
        });
      }
    });
  }

  // Collect links from accommodations (only for expenses that exist)
  if (tripData.accommodations) {
    tripData.accommodations.forEach(accommodation => {
      if (accommodation.costTrackingLinks) {
        accommodation.costTrackingLinks.forEach(link => {
          // Only include links to expenses that actually exist in this trip
          if (validExpenseIds.has(link.expenseId)) {
            expenseLinks.push({
              expenseId: link.expenseId,
              travelItemId: accommodation.id,
              travelItemName: accommodation.name,
              travelItemType: 'accommodation',
              description: link.description,
              splitMode: link.splitMode,
              splitValue: link.splitValue
            });
            processedExpenseIds.add(link.expenseId);
          }
        });
      }
    });
  }

  // Collect links from routes (only for expenses that exist)
  if (tripData.travelData?.routes) {
    tripData.travelData.routes.forEach(route => {
      if (route.costTrackingLinks) {
        route.costTrackingLinks.forEach(link => {
          // Only include links to expenses that actually exist in this trip
          if (validExpenseIds.has(link.expenseId)) {
            expenseLinks.push({
              expenseId: link.expenseId,
              travelItemId: route.id,
              travelItemName: `${route.from} → ${route.to}`,
              travelItemType: 'route',
              description: link.description,
              splitMode: link.splitMode,
              splitValue: link.splitValue
            });
            processedExpenseIds.add(link.expenseId);
          }
        });
      }

      route.subRoutes?.forEach(segment => {
        if (segment.costTrackingLinks) {
          segment.costTrackingLinks.forEach(link => {
            if (validExpenseIds.has(link.expenseId)) {
              expenseLinks.push({
                expenseId: link.expenseId,
                travelItemId: segment.id,
                travelItemName: `${segment.from} → ${segment.to}`,
                travelItemType: 'route',
                description: link.description,
                splitMode: link.splitMode,
                splitValue: link.splitValue
              });
              processedExpenseIds.add(link.expenseId);
            }
          });
        }
      });
    });
  }

  // PHASE 2: Collect links from travelReference (legacy system) - only for unprocessed expenses
  // This handles cases like Antarctica Hostel where costTrackingLinks is empty but travelReference exists
  if (tripData.costData?.expenses) {
    tripData.costData.expenses.forEach(expense => {
      // Only process if we haven't already found a link for this expense
      if (expense.travelReference && !processedExpenseIds.has(expense.id)) {
        const travelRef = expense.travelReference;

        // Find the travel item and create the link
        let travelItemId: string | undefined;
        let travelItemName: string | undefined;
        let travelItemType: 'location' | 'accommodation' | 'route' | undefined;

        if (travelRef.type === 'location' && travelRef.locationId) {
          const location = tripData.travelData?.locations?.find(loc => loc.id === travelRef.locationId);
          if (location) {
            travelItemId = location.id;
            travelItemName = location.name;
            travelItemType = 'location';
          }
        } else if (travelRef.type === 'accommodation' && travelRef.accommodationId) {
          const accommodation = tripData.accommodations?.find(acc => acc.id === travelRef.accommodationId);
          if (accommodation) {
            travelItemId = accommodation.id;
            travelItemName = accommodation.name;
            travelItemType = 'accommodation';
          }
        } else if (travelRef.type === 'route' && travelRef.routeId) {
          const route = tripData.travelData?.routes?.find(r => r.id === travelRef.routeId);
          const subRoute = tripData.travelData?.routes
            ?.flatMap(r => r.subRoutes || [])
            .find(segment => segment.id === travelRef.routeId);

          if (route) {
            travelItemId = route.id;
            travelItemName = `${route.from} → ${route.to}`;
            travelItemType = 'route';
          } else if (subRoute) {
            travelItemId = subRoute.id;
            travelItemName = `${subRoute.from} → ${subRoute.to}`;
            travelItemType = 'route';
          }
        }

        if (travelItemId && travelItemName && travelItemType) {
          expenseLinks.push({
            expenseId: expense.id,
            travelItemId: travelItemId,
            travelItemName: travelItemName,
            travelItemType: travelItemType,
            description: travelRef.description
          });
        }
      }
    });
  }

  return expenseLinks;
}
