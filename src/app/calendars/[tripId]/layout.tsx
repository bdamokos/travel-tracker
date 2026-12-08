import AdminOfflineShell from '@/app/components/AdminOfflineShell';

/**
 * Host-aware pages (rendered per request anyway) get the offline editing UI on the admin host only.
 * It is not in the root layout: reading the Host there would make every route dynamic.
 */
export default function CalendarLayout({ children }: Readonly<{ children: React.ReactNode }>): React.JSX.Element {
  return (
    <>
      <AdminOfflineShell />
      {children}
    </>
  );
}
