import AdminOfflineClient from '@/app/components/AdminOfflineClient';
import { isAdminDomain } from '@/app/lib/server-domains';

/**
 * Offline editing UI (service worker, queued-delta banner, offline-ready toast), rendered only on the
 * admin host. Used by the layouts of host-aware pages (/maps, /map/[id], /calendars/[tripId]); the
 * admin app renders AdminOfflineClient directly so /admin stays static. Public pages and embeds ship none of this JavaScript; their /sw.js is a kill switch
 * that removes workers installed by older releases (see src/proxy.ts).
 */
export default async function AdminOfflineShell(): Promise<React.JSX.Element | null> {
  if (!(await isAdminDomain())) {
    return null;
  }

  return <AdminOfflineClient />;
}
