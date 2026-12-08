/**
 * @jest-environment node
 *
 * Route handlers are public by default. This suite discovers every
 * `src/app/**\/route.ts`, calls each exported HTTP handler as a non-admin visitor
 * and fails unless it answers 403 (or 405). Handlers that are public on purpose
 * must be listed in PUBLIC_HANDLERS with a reason.
 */

import { mkdtempSync, readdirSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative, sep } from 'path';
import { NextRequest } from 'next/server';

jest.mock('@/app/lib/server-domains', () => ({
  __esModule: true,
  getCurrentDomain: jest.fn(async () => 'http://public.example.test'),
  isAdminHost: jest.fn(() => false),
  isEmbedHost: jest.fn(() => true),
  isAdminDomain: jest.fn(async () => false),
  isEmbedDomain: jest.fn(async () => true),
}));

jest.mock('next/headers', () => ({
  __esModule: true,
  headers: jest.fn(async () => new Headers({ host: 'public.example.test' })),
  cookies: jest.fn(async () => ({ get: () => undefined, getAll: () => [], has: () => false })),
}));

const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

/** Public on purpose. Key: `<METHOD> <route path>`. Every entry needs a one-line reason. */
const PUBLIC_HANDLERS: Record<string, string> = {
  'GET /api/health': 'Container health probe; returns only status, timestamp and uptime.',
  'GET /api/weather/batch': 'Public map popups fetch weather by coordinates; no trip data involved.',
  'GET /api/weather/[...params]': 'Public map popups fetch weather by coordinates; no trip data involved.',
  'GET /api/travel-data': 'Public map payload; filterTravelDataForServer(host) strips private data per host.',
  'GET /api/travel-data/list': 'Public trip picker; summary uses publicAccommodationCount only.',
  'GET /api/travel-data/[tripId]/updates/rss': 'Public RSS feed; filterUpdatesForPublic hides updates tied to private places.',
  'GET /api/wikipedia/[locationName]': 'Public popups read cached Wikipedia extracts by location name.',
  'GET /api/map/[tripId]/geometry': 'Map route geometry; serves the public map model unless the host is the admin host.',
  'GET /robots.txt': 'Crawler rules; static text chosen by host (admin host disallows everything).',
};

const ROUTE_ROOT = join(process.cwd(), 'src', 'app');
const SANDBOX = mkdtempSync(join(tmpdir(), 'admin-route-guard-'));
process.env.TEST_DATA_DIR = SANDBOX;
process.env.DATA_DIR = SANDBOX;
process.env.ADMIN_DOMAIN = 'admin.example.test';

function findRouteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : findRouteFiles(full);
    return name === 'route.ts' ? [full] : [];
  });
}

function routePathOf(file: string): string {
  const rel = relative(ROUTE_ROOT, file).split(sep).join('/');
  return `/${rel.replace(/\/?route\.ts$/, '')}`;
}

function paramsFor(routePath: string): Record<string, string | string[]> {
  const params: Record<string, string | string[]> = {};
  for (const match of Array.from(routePath.matchAll(/\[(\.\.\.)?([^\]]+)\]/g))) {
    params[match[2]] = match[1] ? ['probe'] : 'probe';
  }
  return params;
}

function concreteUrl(routePath: string): string {
  const path = routePath.replace(/\[\.\.\.[^\]]+\]/g, 'probe').replace(/\[[^\]]+\]/g, 'probe');
  return `http://public.example.test${path}?id=probe`;
}

/** HTTP handlers a module really exports, whatever the export form (declaration, export list, re-export). */
function handlerMethodsOf(mod: Record<string, unknown>): HttpMethod[] {
  return HTTP_METHODS.filter(method => typeof mod[method] === 'function');
}

const routeFiles = findRouteFiles(ROUTE_ROOT).sort();
const cases = routeFiles.flatMap(file => {
  const routePath = routePathOf(file);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(file) as Record<string, unknown>;
  return handlerMethodsOf(mod).map(method => ({ key: `${method} ${routePath}`, method, routePath, file }));
});

const failureMessage = (key: string): string =>
  `New handler ${key} is public. Guard it with requireAdminDomain() from '@/app/lib/adminRouteGuard' or add it to PUBLIC_HANDLERS with a reason.`;

describe('admin route guard', () => {
  beforeAll(() => {
    global.fetch = jest.fn().mockRejectedValue(new Error('network disabled in admin-route-guard test')) as typeof fetch;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterAll(() => {
    jest.restoreAllMocks();
    rmSync(SANDBOX, { recursive: true, force: true });
  });

  it('discovers route handlers', () => {
    expect(cases.length).toBeGreaterThan(30);
  });

  it('discovers handlers exported through export lists and re-exports', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../utils/route-export-forms/exportList') as Record<string, unknown>;
    expect(handlerMethodsOf(mod)).toEqual(['GET', 'PATCH', 'DELETE']);
  });

  it('keeps PUBLIC_HANDLERS free of stale entries and missing reasons', () => {
    const known = new Set(cases.map(c => c.key));
    const stale = Object.keys(PUBLIC_HANDLERS).filter(key => !known.has(key));
    expect(stale).toEqual([]);
    expect(Object.values(PUBLIC_HANDLERS).filter(reason => reason.trim().length === 0)).toEqual([]);
  });

  it.each(cases.map(c => [c.key, c] as const))('%s refuses non-admin visitors unless listed in PUBLIC_HANDLERS', async (key, testCase) => {
    if (key in PUBLIC_HANDLERS) return;

    const mod = (await import(testCase.file)) as Record<HttpMethod, (...args: unknown[]) => Promise<Response>>;
    const handler = mod[testCase.method];
    const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(testCase.method);
    const request = new NextRequest(concreteUrl(testCase.routePath), {
      method: testCase.method,
      headers: { host: 'public.example.test', 'content-type': 'application/json' },
      body: hasBody ? '{}' : undefined,
    });

    let status: number | string;
    try {
      const response = await handler(request, { params: Promise.resolve(paramsFor(testCase.routePath)) });
      status = response.status;
    } catch (error) {
      status = `threw ${(error as Error).message}`;
    }

    if (status !== 403 && status !== 405) {
      throw new Error(`${failureMessage(key)} (responded: ${status})`);
    }
  });
});
