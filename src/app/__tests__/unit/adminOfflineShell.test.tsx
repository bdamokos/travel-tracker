import { render, screen } from '@testing-library/react';
import AdminOfflineShell from '@/app/components/AdminOfflineShell';
import AdminOfflineClient from '@/app/components/AdminOfflineClient';
import { isAdminDomain } from '@/app/lib/server-domains';

jest.mock('@/app/lib/server-domains', () => ({
  __esModule: true,
  isAdminDomain: jest.fn(),
}));

jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: (loader: () => Promise<unknown>) => {
    const source = loader.toString();
    const name = /ServiceWorkerRegistration|OfflineDeltaBanner|OfflineReadyToast/.exec(source)?.[0] ?? 'Unknown';
    const Stub = (): React.JSX.Element => <div data-testid={`dynamic-${name}`} />;
    return Stub;
  },
}));

const mockedIsAdminDomain = isAdminDomain as jest.MockedFunction<typeof isAdminDomain>;

describe('AdminOfflineShell', () => {
  it('renders nothing on public hosts, so public pages ship no service worker or offline UI', async () => {
    mockedIsAdminDomain.mockResolvedValue(false);
    await expect(AdminOfflineShell()).resolves.toBeNull();
  });

  it('renders the offline client on the admin host', async () => {
    mockedIsAdminDomain.mockResolvedValue(true);
    const element = await AdminOfflineShell();
    expect(element?.type).toBe(AdminOfflineClient);
  });

  it('loads the service worker registration and offline UI on demand', () => {
    render(<AdminOfflineClient />);
    expect(screen.getByTestId('dynamic-ServiceWorkerRegistration')).toBeInTheDocument();
    expect(screen.getByTestId('dynamic-OfflineDeltaBanner')).toBeInTheDocument();
    expect(screen.getByTestId('dynamic-OfflineReadyToast')).toBeInTheDocument();
  });
});
