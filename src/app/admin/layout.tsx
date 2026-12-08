import AdminOfflineClient from '@/app/components/AdminOfflineClient';

/**
 * The admin app always gets the offline editing UI. It reads no request headers, so /admin stays
 * prerendered; on a public host /sw.js is the kill-switch worker (src/proxy.ts), so registering it
 * there installs nothing that lasts.
 */
export default function AdminLayout({ children }: Readonly<{ children: React.ReactNode }>): React.JSX.Element {
  return (
    <>
      <AdminOfflineClient />
      {children}
    </>
  );
}
