import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { loadUnifiedTripData } from '@/app/lib/unifiedDataService';
import { requireAdminDomain } from '@/app/lib/adminRouteGuard';
import { buildTravelItemsSummary } from '@/app/lib/travelItemsSummary';

const PRIVATE_NO_STORE = 'private, no-store';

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
    const etag = `"${createHash('sha1').update(body).digest('base64url')}"`;
    const headers = { 'Cache-Control': PRIVATE_NO_STORE, ETag: etag };

    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch && ifNoneMatch.split(',').some((candidate) => candidate.trim() === etag)) {
      return new NextResponse(null, { status: 304, headers });
    }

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
