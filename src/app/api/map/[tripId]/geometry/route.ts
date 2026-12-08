import { NextRequest, NextResponse } from 'next/server';
import { isAdminHost } from '@/app/lib/server-domains';
import { getMapGeometryUrl, type MapViewVariant } from '@/app/lib/publicMapModel';
import {
  getMapVersion,
  GEOMETRY_ENCODINGS,
  isKnownGeometryLod,
  negotiateEncoding,
  readMapGeometry,
  type GeometryEncoding,
} from '@/app/lib/publicMapModelStore';

export const dynamic = 'force-dynamic';

const TRIP_ID_PATTERN = /^[A-Za-z0-9]+$/;
const PUBLIC_IMMUTABLE = 'public, max-age=31536000, immutable';
const PUBLIC_REDIRECT = 'public, max-age=60';
const PRIVATE_NO_STORE = 'private, no-store';

const etagFor = (version: string, lod: number, encoding: GeometryEncoding): string =>
  `"${version}-${lod}-${encoding}"`;

const matchesIfNoneMatch = (header: string | null, version: string, lod: number): boolean => {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const candidates = new Set(GEOMETRY_ENCODINGS.map(encoding => etagFor(version, lod, encoding)));
  return header.split(',').some(token => candidates.has(token.trim().replace(/^W\//, '')));
};

const errorResponse = (error: string, status: number): NextResponse =>
  NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * Detail geometry for the map pages: one level of encoded polylines per request, served from
 * precompressed files built once per trip version. Host-aware like the pages: the admin host gets
 * the admin model (planning data, never cached), every other host the public model, immutable
 * under its content-hash URL.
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
      return new Response(null, {
        status: 307,
        headers: {
          Location: getMapGeometryUrl(tripId, version, lod),
          'Cache-Control': variant === 'admin' ? PRIVATE_NO_STORE : PUBLIC_REDIRECT,
        },
      });
    }

    const encoding = negotiateEncoding(request.headers.get('accept-encoding'));
    const commonHeaders: Record<string, string> = {
      'Cache-Control': cacheControl,
      ETag: etagFor(version, lod, encoding),
      Vary: 'Accept-Encoding',
    };

    if (matchesIfNoneMatch(request.headers.get('if-none-match'), version, lod)) {
      return new Response(null, { status: 304, headers: commonHeaders });
    }

    const file = await readMapGeometry(tripId, variant, lod, encoding);
    if (!file) {
      return errorResponse('Trip not found', 404);
    }
    if (file.version !== version) {
      // The trip changed while this request ran; let the client follow the new version.
      return new Response(null, {
        status: 307,
        headers: {
          Location: getMapGeometryUrl(tripId, file.version, lod),
          'Cache-Control': variant === 'admin' ? PRIVATE_NO_STORE : PUBLIC_REDIRECT,
        },
      });
    }

    const headers: Record<string, string> = {
      ...commonHeaders,
      ETag: etagFor(version, lod, file.encoding),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(file.body.length),
      'X-Content-Type-Options': 'nosniff',
    };
    if (file.encoding !== 'identity') {
      headers['Content-Encoding'] = file.encoding;
    }

    return new Response(new Uint8Array(file.body), { status: 200, headers });
  } catch (error) {
    console.error('Error serving map geometry:', error);
    return errorResponse('Failed to load map geometry', 500);
  }
}
