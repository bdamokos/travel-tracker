import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { headers } from 'next/headers';
import EmbeddableMap from './components/EmbeddableMap';
import { formatDateRange, formatUtcDate } from '@/app/lib/dateUtils';
import InstagramIcon from '@/app/components/icons/InstagramIcon';
import TikTokIcon from '@/app/components/icons/TikTokIcon';
import TripUpdates from '@/app/components/TripUpdates';
import { SHADOW_LOCATION_PREFIX } from '@/app/lib/shadowConstants';
import { isAdminHost } from '@/app/lib/server-domains';
import { isSafePublicHttpUrl } from '@/app/lib/publicUrlValidation';
import type { MapViewVariant } from '@/app/lib/publicMapModel';
import { loadMapPageData } from './mapPageData';

async function getRequestVariant(): Promise<MapViewVariant> {
  const headersList = await headers();
  return isAdminHost(headersList.get('host')) ? 'admin' : 'public';
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const pageData = await loadMapPageData(id, await getRequestVariant());
  
  if (!pageData) {
    return {
      title: 'Travel Map Not Found',
    };
  }
  
  return {
    title: `${pageData.map.title} - Travel Map`,
    description: pageData.description || `Travel map from ${pageData.startDate} to ${pageData.endDate}`,
    alternates: {
      types: {
        'application/rss+xml': `/api/travel-data/${encodeURIComponent(id)}/updates/rss`
      }
    }
  };
}

export default async function MapPage({
  params,
  searchParams
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ debug?: string | string[] }>;
}) {
  const { id } = await params;
  const resolvedSearchParams = await searchParams;

  const debugParam = resolvedSearchParams?.debug;
  const isDebugMode = Array.isArray(debugParam)
    ? debugParam.some(value => value !== '0' && value.toLowerCase() !== 'false')
    : typeof debugParam === 'string' && debugParam !== '0' && debugParam.toLowerCase() !== 'false';
  
  // Admin vs public is decided by the request host; the admin model includes planning data.
  const variant = await getRequestVariant();
  const isAdmin = variant === 'admin';

  const pageData = await loadMapPageData(id, variant);

  if (!pageData) {
    notFound();
  }

  const mapModel = pageData.map;
  const sortedLocations = [...mapModel.locations]
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  
  return (
    <div className="min-h-screen bg-white dark:bg-gray-900">
      <div className="container mx-auto px-4 py-6">
        {/* Planning Mode Banner */}
        {isAdmin && (
          <div className="mb-6 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-4">
            <div className="flex">
              <div className="flex-shrink-0">
                <svg className="h-5 w-5 text-blue-400" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
                </svg>
              </div>
              <div className="ml-3">
                <h3 className="text-sm font-medium text-blue-800 dark:text-blue-200">
                  Planning Mode Active
                </h3>
                <div className="mt-2 text-sm text-blue-700 dark:text-blue-300">
                  <p>
                    You are viewing this map with shadow planning data. Shadow locations and routes are marked with {SHADOW_LOCATION_PREFIX}.
                  </p>
                </div>
              </div>
            </div>
          </div>
        )}
        
        <header className="mb-6">
          <div className="flex items-start justify-between">
            <div>
              <h1 className="text-3xl font-bold text-gray-800 dark:text-white mb-2">
                {mapModel.title}
                {isAdmin && <span className="ml-2 text-sm text-blue-600 dark:text-blue-400">{SHADOW_LOCATION_PREFIX} Planning Mode</span>}
              </h1>
              {pageData.description && (
                <p className="text-gray-600 dark:text-gray-300 mb-2">{pageData.description}</p>
              )}
              <p className="text-sm text-gray-500 dark:text-gray-400">
                {formatUtcDate(pageData.startDate)} - {formatUtcDate(pageData.endDate)}
              </p>
            </div>
            <a 
              href={`/calendars/${mapModel.id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center px-4 py-2 border border-purple-300 rounded-md shadow-sm bg-white text-sm font-medium text-purple-700 hover:bg-purple-50 dark:bg-gray-700 dark:border-purple-600 dark:text-purple-300 dark:hover:bg-gray-600"
            >
              📅 View Calendar
            </a>
          </div>
        </header>

        <TripUpdates
          updates={pageData.updates}
          className="mb-6"
          locations={pageData.locationTimings}
          routes={pageData.routeTimings}
        />

        <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg overflow-hidden">
          <div style={{ height: '600px' }}>
            <EmbeddableMap model={mapModel} debug={isDebugMode} />
          </div>
        </div>
        
        {/* Location List */}
        {sortedLocations.length > 0 && (
          <div className="mt-6 bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6">
            <h2 className="text-xl font-semibold mb-4 text-gray-900 dark:text-white">Locations Visited</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {sortedLocations.map((location, index) => (
                <div key={index} className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
                  <h3 className="font-medium text-gray-800 dark:text-white">{location.name}</h3>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mb-2">
                    {formatDateRange(location.date, location.endDate)}
                  </p>
                  {location.notes && (
                    <p className="text-sm text-gray-600 dark:text-gray-300">{location.notes}</p>
                  )}
                  
                  {/* Display Blog Posts */}
                  {location.blogPosts && location.blogPosts.length > 0 && (
                    <div className="mt-3 pt-3 border-t border-gray-200 dark:border-gray-600">
                      <div className="space-y-2">
                        {location.blogPosts.map((post, postIndex) => (
                          <div key={post.id || postIndex}>
                            {isSafePublicHttpUrl(post.url) ? (
                              <a
                                href={post.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-green-700 dark:text-green-300 hover:text-green-800 dark:hover:text-green-200 text-sm font-medium underline block"
                                title={post.title}
                              >
                                📝 {post.title}
                              </a>
                            ) : (
                              <span className="text-sm font-medium text-gray-700 dark:text-gray-300 block">
                                📝 {post.title}
                              </span>
                            )}
                            {post.excerpt && (
                              <p className="text-xs text-gray-600 dark:text-gray-400 mt-1">{post.excerpt}</p>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  
                  {/* Display Instagram Posts */}
                  {location.instagramPosts && location.instagramPosts.length > 0 && (
                    <div className="mt-3 pt-3 border-t border-gray-200 dark:border-gray-600">
                      <div className="space-y-2">
                        {location.instagramPosts.map((post, postIndex) => (
                          <div key={post.id || postIndex}>
                            {isSafePublicHttpUrl(post.url) ? (
                              <a
                                href={post.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex items-center space-x-2 text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 text-sm font-medium underline"
                                title={post.caption || post.url}
                              >
                                <InstagramIcon
                                  containerClassName="w-6 h-6"
                                  iconClassName="w-3.5 h-3.5"
                                  ariaLabel="Instagram"
                                />
                                <span>{post.caption || 'Instagram Post'}</span>
                              </a>
                            ) : (
                              <span className="flex items-center space-x-2 text-sm font-medium text-gray-700 dark:text-gray-300">
                                <InstagramIcon
                                  containerClassName="w-6 h-6"
                                  iconClassName="w-3.5 h-3.5"
                                  ariaLabel="Instagram"
                                />
                                <span>{post.caption || 'Instagram Post'}</span>
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Display TikTok Posts */}
                  {location.tikTokPosts && location.tikTokPosts.length > 0 && (
                    <div className="mt-3 pt-3 border-t border-gray-200 dark:border-gray-600">
                      <div className="space-y-2">
                        {location.tikTokPosts.map((post, postIndex) => (
                          <div key={post.id || postIndex}>
                            {isSafePublicHttpUrl(post.url) ? (
                              <a
                                href={post.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex items-center space-x-2 text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white text-sm font-medium underline"
                                title={post.caption || post.url}
                              >
                                <TikTokIcon
                                  containerClassName="w-6 h-6"
                                  iconClassName="w-3.5 h-3.5"
                                  ariaLabel="TikTok"
                                />
                                <span>{post.caption || 'TikTok Clip'}</span>
                              </a>
                            ) : (
                              <span className="flex items-center space-x-2 text-sm font-medium text-gray-700 dark:text-gray-300">
                                <TikTokIcon
                                  containerClassName="w-6 h-6"
                                  iconClassName="w-3.5 h-3.5"
                                  ariaLabel="TikTok"
                                />
                                <span>{post.caption || 'TikTok Clip'}</span>
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        
        {/* Embed Info */}
        {/* <div className="mt-6 bg-gray-50 dark:bg-gray-800 rounded-lg p-4">
          <h3 className="font-medium text-gray-800 dark:text-white mb-2">Embed this map</h3>
          <p className="text-sm text-gray-600 dark:text-gray-400 mb-2">
            Use this iframe code to embed the map in your blog:
          </p>
          <code className="block bg-white dark:bg-gray-700 p-3 rounded-sm border border-gray-200 dark:border-gray-600 text-xs font-mono break-all text-gray-900 dark:text-gray-100">
            {`<iframe src="${getEmbedUrl(travelData.id)}" width="100%" height="600" frameborder="0"></iframe>`}
          </code>
        </div> */}
      </div>
    </div>
  );
} 
