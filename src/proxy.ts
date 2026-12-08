import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getDeliveryDecision, isRscRequest } from '@/app/lib/hostDeliveryPolicy';
import { isAdminHost } from '@/app/lib/server-domains';

export function proxy(request: NextRequest): NextResponse {
  const { pathname, searchParams } = request.nextUrl;
  const decision = getDeliveryDecision({
    isAdmin: isAdminHost(request.headers.get('host')),
    pathname,
    isRscRequest: isRscRequest(request.headers, searchParams),
  });

  const response = decision.rewriteTo
    ? NextResponse.rewrite(new URL(decision.rewriteTo, request.url))
    : NextResponse.next();

  if (decision.cacheControl) {
    response.headers.set('Cache-Control', decision.cacheControl);
  }

  return response;
}

export const config = {
  matcher: [
    '/sw.js',
    '/maps',
    '/map/:path*',
    '/embed/:path*',
    '/calendars/:path+',
    '/admin',
    '/admin/((?!api(?:/|$)).*)',
  ],
};
