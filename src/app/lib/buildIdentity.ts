import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Identity of the running build, used to salt derived caches on the data volume (map models, trip
 * index sidecars) and stat-based ETags. Their content depends on code (privacy filters, model
 * shape), so a deploy must invalidate them even when the trip files did not change.
 *
 * `TRAVEL_TRACKER_BUILD_ID` overrides it (tests); otherwise it is Next's `.next/BUILD_ID`, which the
 * standalone output ships next to server.js. Without either (dev without a build) it is `dev`.
 */
let cachedIdentity: string | null = null;
let cachedOverride: string | undefined;

export function getBuildIdentity(): string {
  const override = process.env.TRAVEL_TRACKER_BUILD_ID || undefined;
  if (cachedIdentity !== null && cachedOverride === override) {
    return cachedIdentity;
  }

  let identity = override;
  if (!identity) {
    try {
      identity = readFileSync(join(process.cwd(), '.next', 'BUILD_ID'), 'utf-8').trim();
    } catch {
      identity = '';
    }
  }

  // Keys are used in directory names: keep them filesystem-safe.
  cachedIdentity = (identity || 'dev').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  cachedOverride = override;
  return cachedIdentity;
}
