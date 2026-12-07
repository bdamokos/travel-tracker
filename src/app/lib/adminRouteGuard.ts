import { NextResponse } from 'next/server';
import { isAdminDomain } from '@/app/lib/server-domains';

export type AdminGuardOptions = {
  /** Error text for the 403 body. Defaults to 'Admin domain required'. */
  message?: string;
  /** Extra response headers, for example `{ 'Cache-Control': 'private, no-store' }`. */
  headers?: HeadersInit;
};

export async function requireAdminDomain(
  options: AdminGuardOptions = {}
): Promise<NextResponse<{ error: string }> | null> {
  const isAdmin = await isAdminDomain();
  if (isAdmin) return null;
  return NextResponse.json(
    { error: options.message ?? 'Admin domain required' },
    options.headers ? { status: 403, headers: options.headers } : { status: 403 }
  );
}
