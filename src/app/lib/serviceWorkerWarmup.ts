const OFFLINE_CACHE_WARMUP_MAX_ROUTE_URLS = 320;

const buildEditorSectionUrls = (basePath: string): string[] => {
  return [
    `${basePath}?section=trip`,
    `${basePath}?section=locations`,
    `${basePath}?section=routes`,
    `${basePath}?section=accommodations`,
    `${basePath}?section=updates`,
  ];
};

/**
 * App-shell routes the admin service worker can actually keep offline. Trip data APIs are
 * network-only in the worker and map/embed/calendar pages are `no-store` on the admin host, so
 * fetching them here would only cost server renders and bytes without caching anything.
 */
export const buildWarmupTargets = (tripIds: string[], costEntryIds: string[]): string[] => {
  const routeUrls = new Set<string>([
    '/maps',
    '/admin',
    '/admin?tab=travel',
    '/admin?tab=cost',
    '/admin/edit/new',
    '/admin/cost-tracking/new',
  ]);

  tripIds.forEach((tripId) => {
    const editorBasePath = `/admin/edit/${encodeURIComponent(tripId)}`;
    routeUrls.add(editorBasePath);
    buildEditorSectionUrls(editorBasePath).forEach((sectionUrl) => routeUrls.add(sectionUrl));
  });

  costEntryIds.forEach((costEntryId) => {
    routeUrls.add(`/admin/cost-tracking/${encodeURIComponent(costEntryId)}`);
  });

  return Array.from(routeUrls).slice(0, OFFLINE_CACHE_WARMUP_MAX_ROUTE_URLS);
};
