/**
 * Host-aware delivery rules applied by `src/proxy.ts` at request time.
 *
 * Admin vs public is decided per request from the Host header (ADMIN_DOMAIN is runtime env),
 * so these rules cannot live in next.config `headers()`, which is fixed at build time.
 */

/**
 * Public map, embed, list and calendar pages: browsers revalidate, shared caches (Cloudflare) may keep
 * them for 10 minutes and serve them stale for at most 10 more while revalidating. The stale window
 * must stay short: these pages carry content gated only by privacy flags (calendar pages serialise
 * accommodation details), so after the owner makes something private a rarely visited page must not
 * keep showing it for long. Public visitors therefore see a privacy change within 20 minutes.
 */
export const PUBLIC_PAGE_SHARED_MAX_AGE_SECONDS = 600;
export const PUBLIC_PAGE_STALE_WHILE_REVALIDATE_SECONDS = 600;
export const PUBLIC_PAGE_CACHE_CONTROL = `public, max-age=0, s-maxage=${PUBLIC_PAGE_SHARED_MAX_AGE_SECONDS}, stale-while-revalidate=${PUBLIC_PAGE_STALE_WHILE_REVALIDATE_SECONDS}`;
/** Admin app shell: never shared, always revalidated, but storable so the admin service worker can keep it offline. */
export const ADMIN_SHELL_CACHE_CONTROL = 'private, no-cache';
export const NO_STORE_CACHE_CONTROL = 'no-store';
export const PRIVATE_NO_STORE_CACHE_CONTROL = 'private, no-store';
/** Admin service worker script: every update check revalidates at the origin. */
export const ADMIN_SERVICE_WORKER_CACHE_CONTROL = 'no-cache';
/** Public kill-switch worker: static, so the edge may answer update checks for a short while. */
export const PUBLIC_SERVICE_WORKER_CACHE_CONTROL = 'public, max-age=0, s-maxage=600';

export const SERVICE_WORKER_PATH = '/sw.js';
/** Served in place of `/sw.js` on public hosts: removes service workers installed by older releases. */
export const PUBLIC_SERVICE_WORKER_SCRIPT_PATH = '/sw-unregister.js';

export type DeliveryDecision = {
  /** Cache-Control to set on the response, or null to keep the framework default. */
  cacheControl: string | null;
  /** Internal path to rewrite to, or null to serve the requested path. */
  rewriteTo: string | null;
};

const PUBLIC_DETAIL_PAGE_PATTERN = /^\/(map|embed|calendars)\/[^/]+\/?$/;

const isAdminAppPath = (pathname: string): boolean =>
  (pathname === '/admin' || pathname.startsWith('/admin/')) &&
  pathname !== '/admin/api' &&
  !pathname.startsWith('/admin/api/');

export function getDeliveryDecision({
  isAdmin,
  pathname,
  isRscRequest,
}: {
  isAdmin: boolean;
  pathname: string;
  isRscRequest: boolean;
}): DeliveryDecision {
  if (pathname === SERVICE_WORKER_PATH) {
    return isAdmin
      ? { cacheControl: ADMIN_SERVICE_WORKER_CACHE_CONTROL, rewriteTo: null }
      : { cacheControl: PUBLIC_SERVICE_WORKER_CACHE_CONTROL, rewriteTo: PUBLIC_SERVICE_WORKER_SCRIPT_PATH };
  }

  const isMapsList = pathname === '/maps' || pathname === '/maps/';
  const isPublicDetailPage = PUBLIC_DETAIL_PAGE_PATTERN.test(pathname);

  if (isAdmin) {
    // Map, embed and calendar detail pages render planning/shadow data on the admin host.
    if (isPublicDetailPage) {
      return { cacheControl: NO_STORE_CACHE_CONTROL, rewriteTo: null };
    }

    if (isMapsList || isAdminAppPath(pathname)) {
      return {
        cacheControl: isRscRequest ? PRIVATE_NO_STORE_CACHE_CONTROL : ADMIN_SHELL_CACHE_CONTROL,
        rewriteTo: null,
      };
    }

    return { cacheControl: null, rewriteTo: null };
  }

  if (isMapsList || isPublicDetailPage) {
    // RSC (client navigation/prefetch) payloads share the URL with the HTML; keep them out of shared caches.
    return {
      cacheControl: isRscRequest ? PRIVATE_NO_STORE_CACHE_CONTROL : PUBLIC_PAGE_CACHE_CONTROL,
      rewriteTo: null,
    };
  }

  if (isAdminAppPath(pathname)) {
    return { cacheControl: NO_STORE_CACHE_CONTROL, rewriteTo: null };
  }

  return { cacheControl: null, rewriteTo: null };
}

/** True for App Router flight requests (client navigation, prefetch) as opposed to document requests. */
export function isRscRequest(headers: Headers, searchParams: URLSearchParams): boolean {
  return (
    headers.get('rsc') === '1' ||
    headers.has('next-router-prefetch') ||
    headers.has('next-router-state-tree') ||
    searchParams.has('_rsc')
  );
}

export const PUBLIC_ROBOTS_TXT = [
  'User-agent: *',
  'Allow: /maps',
  'Allow: /map/',
  'Allow: /embed/',
  'Disallow: /api/',
  'Disallow: /admin',
  'Disallow: /calendars',
  'Disallow: /_next/image',
  '',
].join('\n');

export const ADMIN_ROBOTS_TXT = ['User-agent: *', 'Disallow: /', ''].join('\n');

export const ROBOTS_CACHE_CONTROL = 'public, max-age=3600, s-maxage=86400';
