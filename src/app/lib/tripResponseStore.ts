import { mkdir, open, readdir, rename, rm, stat, type FileHandle } from 'fs/promises';
import { join } from 'path';
import { Readable } from 'stream';
import { getBuildIdentity } from '@/app/lib/buildIdentity';
import { getDataDir } from '@/app/lib/dataDirectory';
import { getUnifiedTripFilePath } from '@/app/lib/dataFilePaths';
import type { UnifiedTripData } from '@/app/lib/dataMigration';
import { isAdminHost } from '@/app/lib/server-domains';
import {
  buildCostTrackingResponse,
  buildExpenseLinksResponse,
  buildTravelDataResponse,
} from '@/app/lib/tripResponses';
import { loadUnifiedTripData } from '@/app/lib/unifiedDataService';

/**
 * Disk cache for the serialized bodies of the GET endpoints that answer from one whole trip file
 * (see tripResponses.ts): `/api/travel-data?id=` per host mode, `/api/cost-tracking?id=` and
 * `/api/travel-data/<id>/expense-links`.
 *
 * Without it every request parses the whole trip (tens of MB with route geometry) with the date
 * reviver and serializes it again, and the admin editor asks for three of them at once. Bodies are
 * built from the same parse and the same builders the handlers used, serialized with
 * `JSON.stringify` as `Response.json` does, and stored as
 * `<dataDir>/.derived/responses/<tripId>/<kind>/<sourceKey>.json`. The key is the trip file's size,
 * mtime, ctime and inode plus the build identity, so a save or a deploy selects a new key. One miss
 * builds every kind of its group (admin: travel data, cost tracking, expense links; public: travel
 * data) from a single parse, single-flight per key. The sources are statted before and after
 * loading and the bodies stored only when both match, so content read before a save is never
 * filed under the saved file's key. Files are fsynced before the rename into place; superseded keys
 * are removed. Nothing is kept in process memory, and a failed write serves the built body.
 */

export type TripResponseKind = 'travel-data-admin' | 'travel-data-public' | 'cost-tracking' | 'expense-links';

export type TripResponseResult =
  | { status: 'ok'; body: ReadableStream<Uint8Array> | string }
  /** The trip does not exist or cannot be read, or it has nothing for this kind (no cost data). */
  | { status: 'missing' };

type Group = 'admin' | 'public';

const FORMAT_VERSION = 1;
const STALE_TEMP_MS = 10 * 60 * 1000;
const STREAM_CHUNK_BYTES = 256 * 1024;
/** Stored for a kind the readable trip has nothing for; no builder serializes to `null`. */
const MISSING_BODY = 'null';

const GROUP_KINDS: Record<Group, TripResponseKind[]> = {
  admin: ['travel-data-admin', 'cost-tracking', 'expense-links'],
  public: ['travel-data-public'],
};

const groupOf = (kind: TripResponseKind): Group => (kind === 'travel-data-public' ? 'public' : 'admin');

const serialize = (value: unknown): string => JSON.stringify(value);

let jsonContentType: string | undefined;

/** The Content-Type `Response.json` sets in this runtime (Bun's includes `;charset=utf-8`), for stored bodies. */
export const getJsonContentType = (): string =>
  (jsonContentType ??= Response.json(null).headers.get('content-type') ?? 'application/json');

/**
 * Serializes one kind from the parsed trip; null when the trip has nothing for it, undefined when
 * this request's host cannot build it (the admin travel data needs the admin host).
 */
function buildBody(kind: TripResponseKind, trip: UnifiedTripData, tripId: string, host: string | null): string | null | undefined {
  switch (kind) {
    case 'travel-data-admin':
      return isAdminHost(host) ? serialize(buildTravelDataResponse(trip, host)) : undefined;
    case 'travel-data-public':
      return isAdminHost(host) ? undefined : serialize(buildTravelDataResponse(trip, host));
    case 'cost-tracking': {
      const costData = buildCostTrackingResponse(trip, tripId);
      return costData ? serialize(costData) : null;
    }
    case 'expense-links':
      return serialize(buildExpenseLinksResponse(trip));
  }
}

const getKindDir = (tripId: string, kind: TripResponseKind): string =>
  join(getDataDir(), '.derived', 'responses', tripId, kind);

const bodyFileName = (key: string): string => `${key}.json`;

/** Cache key for the trip file's current version, or null when it does not exist (or the id is invalid). */
async function getSourceKey(tripId: string): Promise<string | null> {
  let tripPath: string;
  try {
    tripPath = getUnifiedTripFilePath(tripId);
  } catch {
    return null;
  }
  try {
    const info = await stat(tripPath);
    if (!info.isFile()) return null;
    return `v${FORMAT_VERSION}-${getBuildIdentity()}-${info.size}-${Math.floor(info.mtimeMs)}-${Math.floor(info.ctimeMs)}-${info.ino}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** First and last byte of a file: enough to tell a complete JSON body from a truncated one. */
async function readEnds(handle: FileHandle, size: number): Promise<[number, number]> {
  const ends = Buffer.alloc(2);
  await handle.read(ends, 0, 1, 0);
  await handle.read(ends, 1, 1, size - 1);
  return [ends[0], ends[1]];
}

const isMissingMarkerFile = async (handle: FileHandle, size: number): Promise<boolean> => {
  if (size !== MISSING_BODY.length) return false;
  const content = Buffer.alloc(size);
  await handle.read(content, 0, size, 0);
  return content.toString('utf-8') === MISSING_BODY;
};

/**
 * Stored body for `key` as a stream over the open file (so the response never holds the whole
 * body in memory), the missing marker as null, or undefined when there is no usable file. A body
 * is complete when it starts with `{`/`[` and ends with the matching bracket.
 */
async function openStoredBody(tripId: string, kind: TripResponseKind, key: string): Promise<ReadableStream<Uint8Array> | null | undefined> {
  const path = join(getKindDir(tripId, kind), bodyFileName(key));
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.warn('Cannot read stored %s response for trip %s:', kind, tripId, error);
    }
    return undefined;
  }

  let complete = false;
  try {
    const { size } = await handle.stat();
    if (await isMissingMarkerFile(handle, size)) {
      await handle.close();
      return null;
    }
    if (size >= 2) {
      const [first, last] = await readEnds(handle, size);
      complete = (first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d);
    }
    if (complete) {
      // The stream closes the handle when it ends, fails or is cancelled. Large chunks keep the
      // response compression as tight as for a single buffer (it flushes per chunk).
      return Readable.toWeb(handle.createReadStream({ highWaterMark: STREAM_CHUNK_BYTES })) as unknown as ReadableStream<Uint8Array>;
    }
  } catch (error) {
    console.warn('Cannot read stored %s response for trip %s:', kind, tripId, error);
    await handle.close().catch(() => undefined);
    return undefined;
  }

  await handle.close().catch(() => undefined);
  // Damaged (for example truncated by a power loss): replace it instead of rebuilding every time.
  console.warn('Discarding damaged stored %s response for trip %s', kind, tripId);
  await rm(path, { force: true }).catch(() => undefined);
  return undefined;
}

async function writeBodyDurably(dir: string, key: string, body: string): Promise<void> {
  const tempPath = join(dir, `.tmp-${key}-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    const handle = await open(tempPath, 'w');
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, join(dir, bodyFileName(key)));
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Removes superseded keys and abandoned temporaries; keeps `key` and the trip's current key. */
async function removeOutdatedBodies(tripId: string, kind: TripResponseKind, key: string): Promise<void> {
  const dir = getKindDir(tripId, kind);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  // A newer save may already have stored its own key; never remove the current one.
  const currentKey = await getSourceKey(tripId).catch(() => null);
  const keep = new Set([bodyFileName(key), ...(currentKey ? [bodyFileName(currentKey)] : [])]);
  const now = Date.now();
  await Promise.all(entries.map(async entry => {
    if (keep.has(entry)) return;
    const path = join(dir, entry);
    if (entry.startsWith('.tmp-')) {
      // Another build may still be writing it; only clear temporaries that were abandoned.
      try {
        if (now - (await stat(path)).mtimeMs < STALE_TEMP_MS) return;
      } catch {
        return;
      }
    }
    await rm(path, { force: true }).catch(() => undefined);
  }));
}

/**
 * Bodies of one group by kind (null: nothing for that kind) and the error of each kind whose
 * builder threw, so one failing builder fails only its own endpoint; null when the trip cannot be
 * loaded.
 */
type GroupBodies = { bodies: Map<TripResponseKind, string | null>; failures: Map<TripResponseKind, unknown> } | null;

const inFlightBuilds = new Map<string, Promise<GroupBodies>>();

async function buildAndStoreGroup(tripId: string, group: Group, host: string | null, expectedKey: string): Promise<GroupBodies> {
  // As in publicMapModelStore: store only when the trip file still has the key it had before
  // loading. Loading itself can rewrite the file (schema migration, self-healing); one retry
  // covers that, after which the bodies are served without being stored.
  let key = expectedKey;
  for (let attempt = 0; ; attempt++) {
    const trip = await loadUnifiedTripData(tripId);
    // A failed load (including transient read errors) is never stored.
    if (!trip) return null;
    const keyAfterLoad = await getSourceKey(tripId);

    const bodies = new Map<TripResponseKind, string | null>();
    const failures = new Map<TripResponseKind, unknown>();
    for (const kind of GROUP_KINDS[group]) {
      try {
        const body = buildBody(kind, trip, tripId, host);
        if (body !== undefined) bodies.set(kind, body);
      } catch (error) {
        failures.set(kind, error);
      }
    }

    if (keyAfterLoad !== key) {
      if (keyAfterLoad === null || attempt >= 1) return { bodies, failures };
      key = keyAfterLoad;
      continue;
    }

    for (const [kind, body] of bodies) {
      const dir = getKindDir(tripId, kind);
      try {
        await mkdir(dir, { recursive: true });
        await writeBodyDurably(dir, key, body ?? MISSING_BODY);
      } catch (error) {
        // A full or read-only disk must not take the editor down; this build is served uncached.
        console.error('Error storing %s response for trip %s:', kind, tripId, error);
        continue;
      }
      await removeOutdatedBodies(tripId, kind, key);
    }
    return { bodies, failures };
  }
}

/**
 * Serialized GET body of `kind` for the trip's current version, built once per trip file version.
 * `tripId` must already be normalized the way the handler loads the trip (for example without the
 * `cost-` prefix), and `host` is the request Host (it selects the privacy filter of travel data).
 * Throws what the builders throw, as the handlers did.
 */
export async function getTripResponse(tripId: string, kind: TripResponseKind, host: string | null): Promise<TripResponseResult> {
  const key = await getSourceKey(tripId);
  // No trip file (or an id that cannot name one): load as the handlers always did, uncached.
  if (!key) return buildUncached(tripId, kind, host);

  const stored = await openStoredBody(tripId, kind, key);
  if (stored === null) return { status: 'missing' };
  if (stored) return { status: 'ok', body: stored };

  const group = groupOf(kind);
  const flightKey = `${tripId}\u0000${group}\u0000${key}`;
  let build = inFlightBuilds.get(flightKey);
  if (!build) {
    build = buildAndStoreGroup(tripId, group, host, key).finally(() => {
      inFlightBuilds.delete(flightKey);
    });
    inFlightBuilds.set(flightKey, build);
  }
  const built = await build;
  if (!built) return { status: 'missing' };
  if (built.failures.has(kind)) throw built.failures.get(kind);

  const body = built.bodies.get(kind);
  // The in-flight build came from a request that could not build this kind; build it alone.
  if (body === undefined) return buildUncached(tripId, kind, host);
  return body === null ? { status: 'missing' } : { status: 'ok', body };
}

async function buildUncached(tripId: string, kind: TripResponseKind, host: string | null): Promise<TripResponseResult> {
  const trip = await loadUnifiedTripData(tripId);
  if (!trip) return { status: 'missing' };
  const body = buildBody(kind, trip, tripId, host) ?? null;
  return body === null ? { status: 'missing' } : { status: 'ok', body };
}

/** Removes every stored response of a deleted trip. */
export async function removeTripResponses(tripId: string): Promise<void> {
  try {
    getUnifiedTripFilePath(tripId);
  } catch {
    return;
  }
  await rm(join(getDataDir(), '.derived', 'responses', tripId), { recursive: true, force: true }).catch(() => undefined);
}
