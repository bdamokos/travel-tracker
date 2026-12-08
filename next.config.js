// import { createRequire } from 'module';
// const require = createRequire(import.meta.url);

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'standalone',
  // No next/image usage: keep /_next/image from acting as a public remote-image transcoding proxy
  // (Leaflet loads OSM tiles directly in the browser).
  images: {
    unoptimized: true,
  },
  // src/proxy.ts must see RSC requests (flight headers and the `_rsc` query) to keep them
  // `private, no-store`: by default Next strips both before the proxy runs, so a request with an
  // `RSC: 1` header got the public page's s-maxage on its redirect, which an edge cache keyed by
  // URL would replay to plain page visitors.
  skipProxyUrlNormalize: true,
  async headers() {
    // Map, embed, maps-list and calendar pages get host-aware Cache-Control from src/proxy.ts:
    // admin vs public is decided by the request Host at runtime, which build-time headers cannot do.
    return [
      {
        source: '/calendars',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400'
          }
        ],
      },
    ];
  },
  typescript: {
    // Only fail build on type errors, not linting issues
    ignoreBuildErrors: false,
  },
};

export default nextConfig;
