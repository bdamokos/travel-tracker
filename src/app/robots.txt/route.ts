import { isAdminDomain } from '@/app/lib/server-domains';
import { ADMIN_ROBOTS_TXT, PUBLIC_ROBOTS_TXT, ROBOTS_CACHE_CONTROL } from '@/app/lib/hostDeliveryPolicy';

export async function GET(): Promise<Response> {
  const body = (await isAdminDomain()) ? ADMIN_ROBOTS_TXT : PUBLIC_ROBOTS_TXT;
  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': ROBOTS_CACHE_CONTROL,
    },
  });
}
