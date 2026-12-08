// import { createRequire } from 'module';
// const require = createRequire(import.meta.url);

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'standalone',
  // Allow loading map tiles from OpenStreetMap
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'tile.openstreetmap.org',
        pathname: '/**',
      },
    ],
  },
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
