/** @jest-environment node */

import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { NextRequest } from 'next/server';
import {
  ADMIN_ROBOTS_TXT,
  ADMIN_SERVICE_WORKER_CACHE_CONTROL,
  ADMIN_SHELL_CACHE_CONTROL,
  NO_STORE_CACHE_CONTROL,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  PUBLIC_PAGE_CACHE_CONTROL,
  PUBLIC_ROBOTS_TXT,
  PUBLIC_SERVICE_WORKER_CACHE_CONTROL,
  PUBLIC_SERVICE_WORKER_SCRIPT_PATH,
  getDeliveryDecision,
} from '@/app/lib/hostDeliveryPolicy';
import { buildWarmupTargets } from '@/app/lib/serviceWorkerWarmup';
import { proxy, config as proxyConfig } from '@/proxy';

const ADMIN = 'admin.example.test';
const PUBLIC = 'maps.example.test';

const PUBLIC_PAGES = ['/maps', '/map/trip-1', '/embed/trip-1', '/calendars/trip-1'];

const callProxy = (host: string, pathname: string, headers: Record<string, string> = {}) =>
  proxy(new NextRequest(`https://${host}${pathname}`, { headers: { host, ...headers } }));

describe('host delivery policy', () => {
  const originalAdminDomain = process.env.ADMIN_DOMAIN;

  beforeAll(() => {
    process.env.ADMIN_DOMAIN = ADMIN;
  });

  afterAll(() => {
    process.env.ADMIN_DOMAIN = originalAdminDomain;
  });

  it.each(PUBLIC_PAGES)('lets shared caches keep public %s documents on the public host', (pathname) => {
    expect(getDeliveryDecision({ isAdmin: false, pathname, isRscRequest: false })).toEqual({
      cacheControl: PUBLIC_PAGE_CACHE_CONTROL,
      rewriteTo: null,
    });
    expect(getDeliveryDecision({ isAdmin: false, pathname, isRscRequest: true }).cacheControl).toBe(
      PRIVATE_NO_STORE_CACHE_CONTROL
    );
  });

  it('keeps the shared-cache lifetime of public pages short, so privacy changes reach rarely visited pages', () => {
    // Calendar HTML serialises accommodation details gated only by privacy flags; a day of
    // stale-while-revalidate would let the edge keep serving something the owner made private.
    const directives = Object.fromEntries(
      PUBLIC_PAGE_CACHE_CONTROL.split(',').map((part) => {
        const [name, value] = part.trim().split('=');
        return [name, value === undefined ? true : Number(value)];
      })
    );
    expect(directives.public).toBe(true);
    expect(directives['max-age']).toBe(0);
    expect(directives['s-maxage']).toBeLessThanOrEqual(600);
    expect(directives['stale-while-revalidate']).toBeLessThanOrEqual(600);
    for (const pathname of PUBLIC_PAGES) {
      expect(getDeliveryDecision({ isAdmin: false, pathname, isRscRequest: false }).cacheControl).toBe(
        PUBLIC_PAGE_CACHE_CONTROL
      );
    }
  });

  it.each(['/map/trip-1', '/embed/trip-1', '/calendars/trip-1'])(
    'never lets admin-host %s become cacheable',
    (pathname) => {
      for (const isRscRequest of [false, true]) {
        expect(getDeliveryDecision({ isAdmin: true, pathname, isRscRequest }).cacheControl).toBe(NO_STORE_CACHE_CONTROL);
      }
    }
  );

  it('keeps the admin shell private but storable for the admin service worker', () => {
    for (const pathname of ['/admin', '/admin/edit/trip-1', '/admin/cost-tracking/c1', '/maps']) {
      const decision = getDeliveryDecision({ isAdmin: true, pathname, isRscRequest: false });
      expect(decision.cacheControl).toBe(ADMIN_SHELL_CACHE_CONTROL);
      expect(decision.cacheControl).not.toContain('public');
    }
  });

  it('leaves admin APIs and unknown paths to their own headers', () => {
    for (const isAdmin of [false, true]) {
      expect(getDeliveryDecision({ isAdmin, pathname: '/admin/api/accommodations', isRscRequest: false }).cacheControl).toBeNull();
      expect(getDeliveryDecision({ isAdmin, pathname: '/api/travel-data', isRscRequest: false }).cacheControl).toBeNull();
      expect(getDeliveryDecision({ isAdmin, pathname: '/map/a/b', isRscRequest: false }).cacheControl).toBeNull();
    }
  });

  it('serves the kill-switch worker on public hosts only', () => {
    expect(getDeliveryDecision({ isAdmin: false, pathname: '/sw.js', isRscRequest: false })).toEqual({
      cacheControl: PUBLIC_SERVICE_WORKER_CACHE_CONTROL,
      rewriteTo: PUBLIC_SERVICE_WORKER_SCRIPT_PATH,
    });
    expect(getDeliveryDecision({ isAdmin: true, pathname: '/sw.js', isRscRequest: false })).toEqual({
      cacheControl: ADMIN_SERVICE_WORKER_CACHE_CONTROL,
      rewriteTo: null,
    });
  });

  it('applies the policy per Host in the proxy', () => {
    expect(callProxy(PUBLIC, '/map/trip-1').headers.get('cache-control')).toBe(PUBLIC_PAGE_CACHE_CONTROL);
    expect(callProxy(ADMIN, '/map/trip-1').headers.get('cache-control')).toBe(NO_STORE_CACHE_CONTROL);
    expect(callProxy(`${ADMIN}:443`, '/map/trip-1').headers.get('cache-control')).toBe(NO_STORE_CACHE_CONTROL);
    expect(callProxy(PUBLIC, '/map/trip-1', { rsc: '1' }).headers.get('cache-control')).toBe(PRIVATE_NO_STORE_CACHE_CONTROL);
    expect(callProxy(PUBLIC, '/map/trip-1?_rsc=abc').headers.get('cache-control')).toBe(PRIVATE_NO_STORE_CACHE_CONTROL);

    const publicWorker = callProxy(PUBLIC, '/sw.js');
    expect(publicWorker.headers.get('x-middleware-rewrite')).toBe(`https://${PUBLIC}${PUBLIC_SERVICE_WORKER_SCRIPT_PATH}`);
    const adminWorker = callProxy(ADMIN, '/sw.js');
    expect(adminWorker.headers.get('x-middleware-rewrite')).toBeNull();
    expect(adminWorker.headers.get('cache-control')).toBe(ADMIN_SERVICE_WORKER_CACHE_CONTROL);
  });

  it('keeps the proxy off API routes', () => {
    const matchers = proxyConfig.matcher.join(' ');
    expect(matchers).not.toMatch(/\/api\b(?!\(\?:)/);
    expect(proxyConfig.matcher).toContain('/admin/((?!api(?:/|$)).*)');
  });

  it('lets crawlers reach public map pages but not APIs, admin or the admin host', () => {
    expect(PUBLIC_ROBOTS_TXT).toMatch(/^Allow: \/map\/$/m);
    expect(PUBLIC_ROBOTS_TXT).toMatch(/^Disallow: \/api\/$/m);
    expect(PUBLIC_ROBOTS_TXT).toMatch(/^Disallow: \/admin$/m);
    expect(ADMIN_ROBOTS_TXT).toMatch(/^Disallow: \/$/m);
  });
});

describe('public kill-switch service worker', () => {
  const load = (cacheNames: string[]) => {
    const listeners: Record<string, (event: unknown) => void> = {};
    const deleteCache = jest.fn().mockResolvedValue(true);
    const unregister = jest.fn().mockResolvedValue(true);
    const skipWaiting = jest.fn();
    const source = fs.readFileSync(path.join(process.cwd(), 'public', PUBLIC_SERVICE_WORKER_SCRIPT_PATH), 'utf8');
    vm.runInNewContext(source, {
      self: {
        addEventListener: (type: string, handler: (event: unknown) => void) => {
          listeners[type] = handler;
        },
        skipWaiting,
        registration: { unregister },
        clients: { claim: jest.fn(), matchAll: jest.fn() },
      },
      caches: { keys: jest.fn().mockResolvedValue(cacheNames), delete: deleteCache },
      console,
    });
    return { listeners, deleteCache, unregister, skipWaiting, source };
  };

  it('activates at once, deletes only its own caches and unregisters without reloading pages', async () => {
    const { listeners, deleteCache, unregister, skipWaiting, source } = load([
      'app-shell-v15',
      'static-v15',
      'data-v15',
      'tiles-v15',
      'someone-else',
    ]);

    expect(Object.keys(listeners).sort()).toEqual(['activate', 'install']);
    listeners.install({});
    expect(skipWaiting).toHaveBeenCalled();

    let pending: Promise<unknown> = Promise.resolve();
    listeners.activate({ waitUntil: (promise: Promise<unknown>) => { pending = promise; } });
    await pending;

    expect(deleteCache.mock.calls.map(([name]) => name).sort()).toEqual([
      'app-shell-v15',
      'data-v15',
      'static-v15',
      'tiles-v15',
    ]);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(source).not.toMatch(/navigate\(|reload\(/);
  });

  it('still unregisters when Cache Storage fails', async () => {
    const { listeners, unregister, deleteCache } = load(['data-v15']);
    deleteCache.mockRejectedValue(new Error('denied'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let pending: Promise<unknown> = Promise.resolve();
    listeners.activate({ waitUntil: (promise: Promise<unknown>) => { pending = promise; } });
    await pending;
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('admin offline warmup targets', () => {
  it('warms only app-shell routes the admin service worker can store', () => {
    const urls = buildWarmupTargets(['trip 1'], ['c1']);
    expect(urls).toContain('/admin/edit/trip%201');
    expect(urls).toContain('/admin/edit/trip%201?section=routes');
    expect(urls).toContain('/admin/cost-tracking/c1');
    expect(urls).toContain('/maps');
    for (const url of urls) {
      expect(url).not.toMatch(/^\/(api|admin\/api|map\/|embed\/|calendars\/)/);
    }
  });
});
