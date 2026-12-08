import { NextRequest, NextResponse } from 'next/server';
import { isAdminHost } from '@/app/lib/server-domains';
import { getMapGeometryUrl, type MapViewVariant } from '@/app/lib/publicMapModel';
import { getMapVersion, isKnownGeometryLod, readMapGeometry } from '@/app/lib/publicMapModelStore';

export const dynamic = 'force-dynamic';

const TRIP_ID_PATTERN = /^[A-Za-z0-9]+$/;
const PUBLIC_IMMUTABLE = 'public, max-age=31536000, immutable';
const PUBLIC_REDIRECT = 'public, max-age=60';
const PRIVATE_NO_STORE = 'private, no-store';

const etagFor = (version: string, lod: number): string => `"${version}-${lod}"`;

const matchesIfNoneMatch = (header: string | null, etag: string): boolean => {
  if (!header) return false;
  if (header.trim() === '*') return true;
  // Compression layers may weaken the validator (W/"..."); the content is the same.
  return header.split(',').some(token => token.trim().replace(/^W\//, '') === etag);
};

const errorResponse = (error: string, status: number): NextResponse =>
  NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

const redirectToVersion = (tripId: string, version: string, lod: number, variant: MapViewVariant): Response =>
  new Response(null, {
    status: 307,
    headers: {
      Location: getMapGeometryUrl(tripId, version, lod),
      'Cache-Control': variant === 'admin' ? PRIVATE_NO_STORE : PUBLIC_REDIRECT,
    },
  });

/**
 * Detail geometry for the map pages: one level of encoded polylines per request, read from the
 * derived files built once per trip version (Next compresses the response). Host-aware like the
 * pages: the admin host gets the admin model (planning data, never cached), every other host the
 * public model, immutable under its content-hash URL.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ tripId: string }> }
): Promise<Response> {
  const { tripId } = await params;
  if (!TRIP_ID_PATTERN.test(tripId) || tripId.length > 200) {
    return errorResponse('Invalid trip id', 400);
  }

  const lod = Number(request.nextUrl.searchParams.get('lod'));
  if (!Number.isInteger(lod) || !isKnownGeometryLod(lod)) {
    return errorResponse('Invalid level of detail', 400);
  }

  const variant: MapViewVariant = isAdminHost(request.headers.get('host')) ? 'admin' : 'public';
  const cacheControl = variant === 'admin' ? PRIVATE_NO_STORE : PUBLIC_IMMUTABLE;

  try {
    const version = await getMapVersion(tripId, variant);
    if (!version) {
      return errorResponse('Trip not found', 404);
    }

    if (request.nextUrl.searchParams.get('v') !== version) {
      return redirectToVersion(tripId, version, lod, variant);
    }

    const etag = etagFor(version, lod);
    const validatorHeaders: Record<string, string> = {
      'Cache-Control': cacheControl,
      ETag: etag,
    };

    if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers: validatorHeaders });
    }

    const file = await readMapGeometry(tripId, variant, lod);
    if (!file) {
      return errorResponse('Trip not found', 404);
    }
    if (file.version !== version) {
      // The trip changed while this request ran; let the client follow the new version.
      return redirectToVersion(tripId, file.version, lod, variant);
    }

    return new Response(new Uint8Array(file.body), {
      status: 200,
      headers: {
        ...validatorHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('Error serving map geometry:', error);
    return errorResponse('Failed to load map geometry', 500);
  }
}
