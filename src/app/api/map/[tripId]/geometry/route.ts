import { NextRequest, NextResponse } from 'next/server';
import { isAdminHost } from '@/app/lib/server-domains';
import { getMapGeometryUrl, type MapViewVariant } from '@/app/lib/publicMapModel';
import {
  getMapVersion,
  isKnownGeometryLod,
  readMapGeometry,
  readRetiredMapGeometry,
  type MapGeometryFile,
} from '@/app/lib/publicMapModelStore';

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

const redirectToVersion = (
  tripId: string,
  version: string,
  lod: number,
  variantQuery: string,
  cacheControl: string
): Response =>
  new Response(null, {
    status: 307,
    headers: {
      Location: `${getMapGeometryUrl(tripId, version, lod)}${variantQuery}`,
      'Cache-Control': cacheControl,
    },
  });

const geometryResponse = (file: MapGeometryFile, lod: number, cacheControl: string, ifNoneMatch: string | null): Response => {
  const etag = etagFor(file.version, lod);
  const validatorHeaders: Record<string, string> = { 'Cache-Control': cacheControl, ETag: etag };
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers: validatorHeaders });
  }
  return new Response(new Uint8Array(file.body), {
    status: 200,
    headers: {
      ...validatorHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    },
  });
};

/**
 * Detail geometry for the map pages: one level of encoded polylines per request, read from the
 * derived files built once per trip version (Next compresses the response). Host-aware like the
 * pages: the admin host gets the admin model (planning data, never cached), every other host the
 * public model, immutable under its content-hash URL. `variant=public` asks for the public model on
 * any host (the embed page always renders it). A superseded version still in its grace period is
 * served as is, so pages kept by an edge cache after a save still get their detail geometry.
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

  const adminHost = isAdminHost(request.headers.get('host'));
  const forcePublic = request.nextUrl.searchParams.get('variant') === 'public';
  const variant: MapViewVariant = adminHost && !forcePublic ? 'admin' : 'public';
  const variantQuery = forcePublic ? '&variant=public' : '';
  // Nothing served on the admin host goes to shared caches, even the public model.
  const cacheControl = adminHost ? PRIVATE_NO_STORE : PUBLIC_IMMUTABLE;
  const redirectCacheControl = adminHost ? PRIVATE_NO_STORE : PUBLIC_REDIRECT;
  const ifNoneMatch = request.headers.get('if-none-match');

  try {
    const version = await getMapVersion(tripId, variant);
    if (!version) {
      return errorResponse('Trip not found', 404);
    }

    const requestedVersion = request.nextUrl.searchParams.get('v');
    if (requestedVersion !== version) {
      const retired = requestedVersion
        ? await readRetiredMapGeometry(tripId, variant, lod, requestedVersion)
        : null;
      if (retired) {
        return geometryResponse(retired, lod, cacheControl, ifNoneMatch);
      }
      return redirectToVersion(tripId, version, lod, variantQuery, redirectCacheControl);
    }

    if (matchesIfNoneMatch(ifNoneMatch, etagFor(version, lod))) {
      return new Response(null, {
        status: 304,
        headers: { 'Cache-Control': cacheControl, ETag: etagFor(version, lod) },
      });
    }

    const file = await readMapGeometry(tripId, variant, lod);
    if (!file) {
      return errorResponse('Trip not found', 404);
    }
    if (file.version !== version) {
      // The trip changed while this request ran; let the client follow the new version.
      return redirectToVersion(tripId, file.version, lod, variantQuery, redirectCacheControl);
    }

    return geometryResponse(file, lod, cacheControl, null);
  } catch (error) {
    console.error('Error serving map geometry:', error);
    return errorResponse('Failed to load map geometry', 500);
  }
}
