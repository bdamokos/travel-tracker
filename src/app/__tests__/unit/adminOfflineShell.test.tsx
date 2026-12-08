import React from 'react';
import AdminOfflineShell from '@/app/components/AdminOfflineShell';
import OfflineDeltaBanner from '@/app/components/OfflineDeltaBanner';
import OfflineReadyToast from '@/app/components/OfflineReadyToast';
import ServiceWorkerRegistration from '@/app/components/ServiceWorkerRegistration';
import { isAdminDomain } from '@/app/lib/server-domains';

jest.mock('@/app/lib/server-domains', () => ({
  __esModule: true,
  isAdminDomain: jest.fn(),
}));

const mockedIsAdminDomain = isAdminDomain as jest.MockedFunction<typeof isAdminDomain>;

describe('AdminOfflineShell', () => {
  it('renders nothing on public hosts, so public pages ship no service worker or offline UI', async () => {
    mockedIsAdminDomain.mockResolvedValue(false);
    await expect(AdminOfflineShell()).resolves.toBeNull();
  });

  it('renders the service worker registration and offline UI on the admin host', async () => {
    mockedIsAdminDomain.mockResolvedValue(true);
    const element = await AdminOfflineShell();
    expect(element).not.toBeNull();
    const children = React.Children.toArray((element as React.ReactElement<{ children: React.ReactNode }>).props.children);
    expect(children.map((child) => (child as React.ReactElement).type)).toEqual([
      ServiceWorkerRegistration,
      OfflineDeltaBanner,
      OfflineReadyToast,
    ]);
  });
});
