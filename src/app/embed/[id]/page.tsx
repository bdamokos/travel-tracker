import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getMapUrl } from '@/app/lib/domains';
import EmbeddableMap from '@/app/map/[id]/components/EmbeddableMap';
import { loadMapPageData } from '@/app/map/[id]/mapPageData';
import { formatUtcDate } from '@/app/lib/dateUtils';
import InstagramIcon from '@/app/components/icons/InstagramIcon';
import TikTokIcon from '@/app/components/icons/TikTokIcon';
import { isSafePublicHttpUrl } from '@/app/lib/publicUrlValidation';
import styles from './embed.module.css';

// Embeds are always public, whatever the host: they render the public map model only.
const EMBED_VARIANT = 'public';

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const pageData = await loadMapPageData(id, EMBED_VARIANT);

  return {
    title: pageData ? `${pageData.map.title} - Travel Map` : 'Travel Map',
    description: pageData?.description || 'Interactive travel map',
  };
}

export default async function EmbedPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const pageData = await loadMapPageData(id, EMBED_VARIANT);

  if (!pageData) {
    notFound();
  }

  const mapModel = pageData.map;
  const sortedLocations = [...mapModel.locations]
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <h1 className={styles.title}>{mapModel.title}</h1>
        <p className={styles.subtitle}>
          {formatUtcDate(pageData.startDate)} - {formatUtcDate(pageData.endDate)}
          {mapModel.locations.length > 0 && ` • ${mapModel.locations.length} locations`}
        </p>
        {pageData.description && (
          <p className={styles.description}>{pageData.description}</p>
        )}
      </div>
    
      <div className={styles.mapContainer}>
        <EmbeddableMap model={mapModel} publicGeometry />
        <div className={styles.attribution}>
          <a href={getMapUrl(mapModel.id)} target="_blank" rel="noopener">
            View full map
          </a>
        </div>
      </div>

      {/* Location List */}
      {sortedLocations.length > 0 && (
        <div className={styles.locationsSection}>
          <h2 className={styles.sectionTitle}>Locations Visited</h2>
          <div className={styles.locationsGrid}>
            {sortedLocations.map((location, index) => (
              <div key={index} className={styles.locationCard}>
                <h3 className={styles.locationName}>{location.name}</h3>
                <p className={styles.locationDate}>
                  {formatUtcDate(location.date)}
                </p>
                {location.notes && (
                  <p className={styles.locationNotes}>{location.notes}</p>
                )}
              
                {/* Instagram Posts */}
                {location.instagramPosts && location.instagramPosts.length > 0 && (
                  <div className={styles.postsSection}>
                    <div className={`${styles.postsHeader} flex items-center space-x-2`}>
                      <InstagramIcon containerClassName="w-5 h-5" iconClassName="w-3 h-3" ariaLabel="Instagram" />
                      <span>Instagram:</span>
                    </div>
                    {location.instagramPosts.map((post, postIndex) => (
                      <div key={postIndex} className={styles.postLink}>
                        {isSafePublicHttpUrl(post.url) ? (
                          <a href={post.url} target="_blank" rel="noopener">
                            {post.caption || 'View Post'}
                          </a>
                        ) : (
                          <span>{post.caption || 'View Post'}</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* TikTok Posts */}
                {location.tikTokPosts && location.tikTokPosts.length > 0 && (
                  <div className={styles.postsSection}>
                    <div className={`${styles.postsHeader} flex items-center space-x-2`}>
                      <TikTokIcon containerClassName="w-5 h-5" iconClassName="w-3 h-3" ariaLabel="TikTok" />
                      <span>TikTok:</span>
                    </div>
                    {location.tikTokPosts.map((post, postIndex) => (
                      <div key={postIndex} className={styles.postLink}>
                        {isSafePublicHttpUrl(post.url) ? (
                          <a href={post.url} target="_blank" rel="noopener">
                            {post.caption || 'Watch Clip'}
                          </a>
                        ) : (
                          <span>{post.caption || 'Watch Clip'}</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Blog Posts */}
                {location.blogPosts && location.blogPosts.length > 0 && (
                  <div className={styles.postsSection}>
                    <div className={styles.postsHeader}>📝 Blog:</div>
                    {location.blogPosts.map((post, postIndex) => (
                      <div key={postIndex} className={styles.postLink}>
                        {isSafePublicHttpUrl(post.url) ? (
                          <a href={post.url} target="_blank" rel="noopener">
                            {post.title}
                          </a>
                        ) : (
                          <span>{post.title}</span>
                        )}
                        {post.excerpt && (
                          <div className={styles.postExcerpt}>{post.excerpt}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
