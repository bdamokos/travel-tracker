import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { getDataDir } from '@/app/lib/dataDirectory';
import { getUnifiedTripFilePath } from '@/app/lib/dataFilePaths';
import { loadMapTravelDataForServer } from '@/app/lib/mapShadowData';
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
 * file's size, mtime and ctime (plus the shadow plan file for the admin variant). A build is
 * single-flight per key, written to a temporary directory and renamed into place, and older keys
 * are removed afterwards. Nothing but the small page JSON is read per request, and nothing is
 * kept in process memory.
 *
 * Geometry is stored uncompressed: Next 16 drops `Content-Encoding` from App Router route
 * handler responses (server/send-response.js FORBIDDEN_HEADERS) and compresses them itself, so
 * precompressed bodies cannot be served from a route handler.
 */

const FORMAT_VERSION = 1;
const SHADOW_DATA_FILENAME = 'shadowTravelData.json';
const PAGE_FILE = 'page.json';
const STALE_TEMP_MS = 10 * 60 * 1000;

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

  if (variant === 'public') {
    return `v${FORMAT_VERSION}-${tripKey}`;
  }

  const shadowKey = (await statKey(join(getDataDir(), SHADOW_DATA_FILENAME))) ?? 'none';
  return `v${FORMAT_VERSION}-${tripKey}-s${shadowKey}`;
}

const readPage = async (dir: string): Promise<MapPageData | null> => {
  try {
    return JSON.parse(await readFile(join(dir, PAGE_FILE), 'utf-8')) as MapPageData;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const removeOutdatedEntries = async (variantDir: string, keepKey: string): Promise<void> => {
  let entries: string[];
  try {
    entries = await readdir(variantDir);
  } catch {
    return;
  }

  const now = Date.now();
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
    }
    await rm(entryPath, { recursive: true, force: true }).catch(() => undefined);
  }));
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
    await writeFile(join(tempDir, PAGE_FILE), JSON.stringify(page));
    for (const [lod, json] of geometry) {
      await writeFile(join(tempDir, geometryFileName(lod)), json);
    }

    try {
      await rename(tempDir, finalDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Another process finished the same key first; its copy is identical.
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EPERM') throw error;
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** `dir` is null only when the artifacts could not be written; `geometry` then serves this build. */
type BuildResult = { dir: string | null; page: MapPageData; geometry?: Map<number, string> } | null;

const inFlightBuilds = new Map<string, Promise<BuildResult>>();

async function buildAndStore(tripId: string, variant: MapViewVariant, expectedKey: string): Promise<BuildResult> {
  const travelData = await loadMapTravelDataForServer(tripId, variant === 'admin');
  if (!travelData) return null;

  // Loading can rewrite the file (schema migration); key the artifacts by what was actually read.
  const key = (await getSourceKey(tripId, variant)) ?? expectedKey;
  const { page, geometry } = buildMapArtifacts(travelData, variant);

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

/** Returns the artifacts directory and page data for the trip's current version, building them once. */
async function ensureArtifacts(tripId: string, variant: MapViewVariant): Promise<BuildResult> {
  const key = await getSourceKey(tripId, variant);
  if (!key) return null;

  const dir = join(getVariantDir(tripId, variant), key);
  const cachedPage = await readPage(dir).catch(() => null);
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
