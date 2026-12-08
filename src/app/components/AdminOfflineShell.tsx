import OfflineDeltaBanner from '@/app/components/OfflineDeltaBanner';
import OfflineReadyToast from '@/app/components/OfflineReadyToast';
import ServiceWorkerRegistration from '@/app/components/ServiceWorkerRegistration';
import { isAdminDomain } from '@/app/lib/server-domains';

/**
 * Offline editing UI (service worker, queued-delta banner, offline-ready toast), rendered only on the
 * admin host. Public pages and embeds ship none of this JavaScript; their /sw.js is a kill switch
 * that removes workers installed by older releases (see src/proxy.ts).
 */
export default async function AdminOfflineShell(): Promise<React.JSX.Element | null> {
  if (!(await isAdminDomain())) {
    return null;
  }

  return (
    <>
      <ServiceWorkerRegistration />
      <OfflineDeltaBanner />
      <OfflineReadyToast />
    </>
  );
}
