import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { getBuildIdentity } from '@/app/lib/buildIdentity';
import { getDataDir } from '@/app/lib/dataDirectory';
import { getUnifiedTripFilePath } from '@/app/lib/dataFilePaths';
import { loadMapTravelData } from '@/app/lib/mapShadowData';
import {
  buildMapArtifacts,
  DETAIL_LEVEL_SPECS,
  type MapPageData,
  type MapViewVariant,
} from '@/app/lib/publicMapModel';

/**
 * Disk cache for the derived map view model (see publicMapModel.ts).
 *
 * The full trip is parsed only when the source file changes: artifacts live in
 * `<dataDir>/.derived/map/<tripId>/<variant>/<sourceKey>/`, where the key is built from the trip
 * file's size, mtime and ctime (plus the shadow plan file for the admin variant) and the build
 * identity, so a deploy rebuilds every model with the new code (privacy filters, model shape). A
 * build is single-flight per key, stats the sources before and after loading and is stored only
 * when both match, so content read before a save is never filed under the key of the saved file.
 * It is written durably to a temporary directory and renamed into place. Nothing but the small page
 * JSON is read per request, and nothing is kept in process memory.
 *
 * Superseded keys are retired, not deleted: public pages are edge-cached (PUBLIC_PAGE_CACHE_CONTROL)
 * and stay open in browsers, and such a page asks for the detail geometry of the version it embeds. Retired geometry is served for RETIRED_GRACE_MS, then removed.
 *
 * Geometry is stored uncompressed: Next 16 drops `Content-Encoding` from App Router route
 * handler responses (server/send-response.js FORBIDDEN_HEADERS) and compresses them itself, so
 * precompressed bodies cannot be served from a route handler.
 */

const FORMAT_VERSION = 2;
const SHADOW_DATA_FILENAME = 'shadowTravelData.json';
const PAGE_FILE = 'page.json';
/** The model version (content hash) stored in the directory, so retired geometry can be found. */
const VERSION_FILE = 'version';
/** Written when a key is superseded; its mtime starts the grace period. */
const RETIRED_MARKER = '.retired';
const STALE_TEMP_MS = 10 * 60 * 1000;
/**
 * Far longer than an edge-cached page can live (PUBLIC_PAGE_CACHE_CONTROL: s-maxage plus
 * stale-while-revalidate, 20 min), so pages left open in a browser for a day can still zoom in.
 * Retired entries hold route geometry only (no names, notes or accommodation details).
 */
export const RETIRED_GRACE_MS = 25 * 60 * 60 * 1000;
const MAX_RETIRED_ENTRIES = 4;
const VERSION_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const geometryFileName = (lod: number): string => `geometry-${lod}.json`;

const getDerivedRoot = (): string => join(getDataDir(), '.derived', 'map');

const getVariantDir = (tripId: string, variant: MapViewVariant): string =>
  join(getDerivedRoot(), tripId, variant);

const statKey = async (path: string): Promise<string | null> => {
  try {
    const info = await stat(path);
    return `${info.size}-${Math.floor(info.mtimeMs)}-${Math.floor(info.ctimeMs)}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

/** Returns the cache key for the trip's current source files, or null when the trip does not exist. */
async function getSourceKey(tripId: string, variant: MapViewVariant): Promise<string | null> {
  let tripPath: string;
  try {
    tripPath = getUnifiedTripFilePath(tripId);
  } catch {
    return null;
  }

  const tripKey = await statKey(tripPath);
  if (!tripKey) return null;

  const prefix = `v${FORMAT_VERSION}-${getBuildIdentity()}-${tripKey}`;
  if (variant === 'public') {
    return prefix;
  }

  const shadowKey = (await statKey(join(getDataDir(), SHADOW_DATA_FILENAME))) ?? 'none';
  return `${prefix}-s${shadowKey}`;
}

const readPage = async (dir: string): Promise<MapPageData | null> => {
  try {
    return JSON.parse(await readFile(join(dir, PAGE_FILE), 'utf-8')) as MapPageData;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
};

const isErrno = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === code;

/** Time the entry was superseded, marking it now if it was not yet; null when it cannot be marked. */
const retiredAt = async (entryPath: string, now: number): Promise<number | null> => {
  const marker = join(entryPath, RETIRED_MARKER);
  try {
    return (await stat(marker)).mtimeMs;
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) return null;
  }
  try {
    await writeFile(marker, '');
    return now;
  } catch {
    return null;
  }
};

const hasVersionFile = async (entryPath: string): Promise<boolean> => {
  try {
    await stat(join(entryPath, VERSION_FILE));
    return true;
  } catch {
    return false;
  }
};

/**
 * Retires every key but `keepKey`: keeps the newest MAX_RETIRED_ENTRIES for RETIRED_GRACE_MS so
 * edge-cached pages can still load their geometry, and removes the rest and abandoned temporaries.
 */
const removeOutdatedEntries = async (variantDir: string, keepKey: string): Promise<void> => {
  let entries: string[];
  try {
    entries = await readdir(variantDir);
  } catch {
    return;
  }

  const now = Date.now();
  const retired: Array<{ entryPath: string; since: number }> = [];
  const removals: string[] = [];
  await Promise.all(entries.map(async entry => {
    if (entry === keepKey) return;
    const entryPath = join(variantDir, entry);
    if (entry.startsWith('.tmp-')) {
      // Another build may still be writing it; only clear temporaries that were abandoned.
      try {
        const info = await stat(entryPath);
        if (now - info.mtimeMs < STALE_TEMP_MS) return;
      } catch {
        return;
      }
      removals.push(entryPath);
      return;
    }
    // Directories from older formats have no version file and cannot serve geometry.
    const since = (await hasVersionFile(entryPath)) ? await retiredAt(entryPath, now) : null;
    if (since === null || now - since > RETIRED_GRACE_MS) {
      removals.push(entryPath);
    } else {
      retired.push({ entryPath, since });
    }
  }));

  retired.sort((a, b) => b.since - a.since);
  removals.push(...retired.slice(MAX_RETIRED_ENTRIES).map(entry => entry.entryPath));
  await Promise.all(removals.map(entryPath =>
    rm(entryPath, { recursive: true, force: true }).catch(() => undefined)
  ));
};

/** Writes and fsyncs a file, so a renamed artifacts directory never holds empty files after a power loss. */
const writeFileDurably = async (path: string, data: string): Promise<void> => {
  const handle = await open(path, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const isReadablePage = async (dir: string): Promise<boolean> => {
  try {
    return (await readPage(dir)) !== null;
  } catch {
    return false;
  }
};

async function writeArtifacts(
  variantDir: string,
  key: string,
  page: MapPageData,
  geometry: Map<number, string>
): Promise<void> {
  const finalDir = join(variantDir, key);
  const tempDir = join(variantDir, `.tmp-${key}-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await mkdir(tempDir, { recursive: true });

  try {
    for (const [lod, json] of geometry) {
      await writeFileDurably(join(tempDir, geometryFileName(lod)), json);
    }
    await writeFileDurably(join(tempDir, VERSION_FILE), page.map.version);
    await writeFileDurably(join(tempDir, PAGE_FILE), JSON.stringify(page));

    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tempDir, finalDir);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EPERM') throw error;
        // Another process finished the same key first; its copy is identical. A damaged copy
        // (unreadable page) is replaced, or every request would rebuild the trip.
        if (attempt >= 1 || (await isReadablePage(finalDir))) return;
        await rm(finalDir, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** `dir` is null only when the artifacts could not be written; `geometry` then serves this build. */
type BuildResult = { dir: string | null; page: MapPageData; geometry?: Map<number, string> } | null;

const inFlightBuilds = new Map<string, Promise<BuildResult>>();

async function buildAndStore(tripId: string, variant: MapViewVariant, expectedKey: string): Promise<BuildResult> {
  // `key` was taken before loading. Store only when the sources still have that key afterwards: a
  // save that lands during the load would otherwise file pre-save content under the post-save key
  // and serve it (including data the owner has since made private) until the next save. Loading
  // itself can rewrite the file (schema migration, self-healing); one retry covers that. Every
  // attempt reads the files afresh: a request-memoised copy could predate the key it is filed under.
  let key = expectedKey;
  for (let attempt = 0; ; attempt++) {
    const travelData = await loadMapTravelData(tripId, variant === 'admin');
    if (!travelData) return null;
    const keyAfterLoad = await getSourceKey(tripId, variant);
    const { page, geometry } = buildMapArtifacts(travelData, variant);

    if (keyAfterLoad !== key) {
      if (keyAfterLoad === null || attempt >= 1) {
        // The trip keeps changing (or vanished): serve this build without caching it.
        return { dir: null, page, geometry };
      }
      key = keyAfterLoad;
      continue;
    }

    const variantDir = getVariantDir(tripId, variant);
    try {
      await mkdir(variantDir, { recursive: true });
      await writeArtifacts(variantDir, key, page, geometry);
    } catch (error) {
      // A full or read-only disk must not take the map down; serve this build uncached.
      console.error('Error writing map view model artifacts:', error);
      return { dir: null, page, geometry };
    }
    await removeOutdatedEntries(variantDir, key);

    return { dir: join(variantDir, key), page };
  }
}

/** Returns the artifacts directory and page data for the trip's current version, building them once. */
async function ensureArtifacts(tripId: string, variant: MapViewVariant): Promise<BuildResult> {
  const key = await getSourceKey(tripId, variant);
  if (!key) return null;

  const dir = join(getVariantDir(tripId, variant), key);
  let cachedPage: MapPageData | null = null;
  try {
    cachedPage = await readPage(dir);
  } catch (error) {
    // A damaged page (for example truncated by a power loss) is rebuilt; remove it so the rebuilt
    // artifacts can take its place instead of every request rebuilding the trip.
    console.warn('Discarding unreadable map view model %s:', key, error);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  if (cachedPage) return { dir, page: cachedPage };

  const flightKey = `${tripId}\u0000${variant}\u0000${key}`;
  const existing = inFlightBuilds.get(flightKey);
  if (existing) return existing;

  const build = buildAndStore(tripId, variant, key).finally(() => {
    inFlightBuilds.delete(flightKey);
  });
  inFlightBuilds.set(flightKey, build);
  return build;
}

/** Page data for /map/[id] and /embed/[id]; null when the trip does not exist. */
export async function getMapPageData(tripId: string, variant: MapViewVariant): Promise<MapPageData | null> {
  try {
    return (await ensureArtifacts(tripId, variant))?.page ?? null;
  } catch (error) {
    console.error('Error building map view model:', error);
    return null;
  }
}

export type MapGeometryFile = {
  version: string;
  body: Buffer;
};

export const isKnownGeometryLod = (lod: number): boolean =>
  DETAIL_LEVEL_SPECS.some(spec => spec.lod === lod);

/** Current version of the trip's map model, or null when the trip does not exist. */
export async function getMapVersion(tripId: string, variant: MapViewVariant): Promise<string | null> {
  return (await ensureArtifacts(tripId, variant))?.page.map.version ?? null;
}

/** Reads one geometry level (JSON of MapGeometryPayload) for the trip's current version. */
export async function readMapGeometry(
  tripId: string,
  variant: MapViewVariant,
  lod: number
): Promise<MapGeometryFile | null> {
  if (!isKnownGeometryLod(lod)) return null;

  // A save between resolving the version and reading the file removes the old directory; retry once.
  for (let attempt = 0; ; attempt++) {
    const artifacts = await ensureArtifacts(tripId, variant);
    if (!artifacts) return null;
    if (!artifacts.dir) {
      const json = artifacts.geometry?.get(lod);
      if (json === undefined) return null;
      return { version: artifacts.page.map.version, body: Buffer.from(json, 'utf-8') };
    }
    try {
      const body = await readFile(join(artifacts.dir, geometryFileName(lod)));
      return { version: artifacts.page.map.version, body };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt >= 1) throw error;
    }
  }
}

/**
 * Reads one geometry level of a superseded version that is still within its grace period (see
 * removeOutdatedEntries), for pages served from an edge cache after a save. Null when that version
 * is unknown or expired; the caller then redirects to the current version.
 */
export async function readRetiredMapGeometry(
  tripId: string,
  variant: MapViewVariant,
  lod: number,
  version: string
): Promise<MapGeometryFile | null> {
  if (!isKnownGeometryLod(lod) || !VERSION_PATTERN.test(version)) return null;

  const variantDir = getVariantDir(tripId, variant);
  let entries: string[];
  try {
    entries = await readdir(variantDir);
  } catch {
    return null;
  }

  const now = Date.now();
  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    const entryPath = join(variantDir, entry);
    try {
      if ((await readFile(join(entryPath, VERSION_FILE), 'utf-8')) !== version) continue;
      const marker = await stat(join(entryPath, RETIRED_MARKER)).catch(() => null);
      if (marker && now - marker.mtimeMs > RETIRED_GRACE_MS) return null;
      return { version, body: await readFile(join(entryPath, geometryFileName(lod))) };
    } catch {
      continue;
    }
  }
  return null;
}
