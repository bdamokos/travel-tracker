import { NextRequest, NextResponse } from 'next/server';
import { loadUnifiedTripData } from '@/app/lib/unifiedDataService';
import { requireAdminDomain } from '@/app/lib/adminRouteGuard';
import { buildTravelItemsSummary } from '@/app/lib/travelItemsSummary';
import { buildTripEtag, ifNoneMatchSatisfied, statTripFile } from '@/app/lib/tripIndex';

const PRIVATE_NO_STORE = 'private, no-store';
const TRAVEL_ITEMS_ETAG_VERSION = 'travel-items-v1';

/**
 * Lightweight list of a trip's locations, routes and accommodations for admin
 * pickers: ids, names, dates and transport types, without geometry.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ tripId: string }> }
): Promise<NextResponse> {
  const forbidden = await requireAdminDomain({ headers: { 'Cache-Control': PRIVATE_NO_STORE } });
  if (forbidden) {
    return forbidden;
  }

  try {
    const { tripId } = await params;
    if (!tripId) {
      return NextResponse.json(
        { error: 'Trip ID is required' },
        { status: 400, headers: { 'Cache-Control': PRIVATE_NO_STORE } }
      );
    }

    // The summary depends only on the trip file, so its stat is the validator: an unchanged trip
    // answers 304 before the file is read or parsed.
    const version = await statTripFile(tripId);
    const etag = version ? buildTripEtag(version, TRAVEL_ITEMS_ETAG_VERSION) : null;
    if (etag && ifNoneMatchSatisfied(request.headers.get('if-none-match'), etag)) {
      return new NextResponse(null, { status: 304, headers: { 'Cache-Control': PRIVATE_NO_STORE, ETag: etag } });
    }

    const unifiedData = await loadUnifiedTripData(tripId);
    if (!unifiedData) {
      return NextResponse.json(
        { error: 'Travel data not found' },
        { status: 404, headers: { 'Cache-Control': PRIVATE_NO_STORE } }
      );
    }

    const body = JSON.stringify(
      buildTravelItemsSummary({
        id: unifiedData.id,
        title: unifiedData.title,
        locations: unifiedData.travelData?.locations,
        routes: unifiedData.travelData?.routes,
        accommodations: unifiedData.accommodations
      })
    );
    const headers: Record<string, string> = { 'Cache-Control': PRIVATE_NO_STORE };
    if (etag) headers.ETag = etag;

    return new NextResponse(body, {
      status: 200,
      headers: { ...headers, 'Content-Type': 'application/json' }
    });
  } catch (error) {
    console.error('Error loading travel items:', error);
    return NextResponse.json(
      { error: 'Failed to load travel items' },
      { status: 500, headers: { 'Cache-Control': PRIVATE_NO_STORE } }
    );
  }
}
