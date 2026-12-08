'use client';

import dynamic from 'next/dynamic';

// Loaded through next/dynamic so these modules stay out of the root layout's entry chunks:
// a static import would put them in every page's scripts, admin host or not.
const ServiceWorkerRegistration = dynamic(() => import('@/app/components/ServiceWorkerRegistration'));
const OfflineDeltaBanner = dynamic(() => import('@/app/components/OfflineDeltaBanner'));
const OfflineReadyToast = dynamic(() => import('@/app/components/OfflineReadyToast'));

export default function AdminOfflineClient(): React.JSX.Element {
  return (
    <>
      <ServiceWorkerRegistration />
      <OfflineDeltaBanner />
      <OfflineReadyToast />
    </>
  );
}
