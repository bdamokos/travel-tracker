/**
 * Trip index sidecars: small per-trip summaries derived from `trip-*.json`.
 *
 * Each summary lives in `<dataDir>/.derived/trip-index/<trip file name>` and records the source
 * file's mtime and size plus the build identity (summaries hold public-filtered updates, so a deploy
 * that changes the filters rebuilds them). A summary whose key no longer matches is rebuilt on the next
 * read (single-flight per source version) and replaced atomically (temp file + rename), so saves
 * invalidate it without any explicit hook. Nothing here keeps parsed trips in process memory.
 */

import { createHash } from 'crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'fs/promises';
import { basename, join } from 'path';
import type { TripUpdate } from '@/app/types';
import { getBuildIdentity } from './buildIdentity';
import { getDataDir } from './dataDirectory';
import { getUnifiedTripFilePath } from './dataFilePaths';
import { isUnifiedFormat } from './dataMigration';
import { filterUpdatesForPublic } from './updateFilters';

export const TRIP_INDEX_VERSION = 1;

export type TripFileVersion = {
  mtimeMs: number;
  size: number;
  /** Saves replace the file by rename, so the inode also changes on every save. */
  ino: number;
};

export type TripIndexLocation = {
  id?: string;
  name?: string;
  coordinates?: unknown;
  date?: string;
  endDate?: string;
  wikipediaRef?: string;
};

export type TripSummary = {
  id: string;
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  createdAt: string;
  updatedAt: string;
  hasTravel: boolean;
  hasCost: boolean;
  /** travelData.locations plus legacy day locations */
  locationCount: number;
  /** travelData.locations only */
  travelLocationCount: number;
  accommodationCount: number;
  publicAccommodationCount: number;
  routeCount: number;
  /** Every location (direct and legacy day ones) with the fields enrichment warm-up needs. */
  locations: TripIndexLocation[];
  /** publicUpdates filtered with filterUpdatesForPublic, as the RSS feed publishes them. */
  rssUpdates: TripUpdate[];
};

type TripIndexRecord = {
  v: number;
  /** Build identity (getBuildIdentity) of the code that wrote the summary. */
  b?: string;
  mtimeMs: number;
  size: number;
  ino: number;
  summary: TripSummary | null;
};

const inFlightBuilds = new Map<string, Promise<TripSummary | null>>();

const getIndexDir = (): string => join(getDataDir(), '.derived', 'trip-index');

const isTripFileName = (name: string): boolean => name.startsWith('trip-') && name.endsWith('.json');

const toStringValue = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return '';
};

const toOptionalString = (value: unknown): string | undefined => {
  const result = toStringValue(value);
  return result ? result : undefined;
};

const asArray = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

export async function statTripFilePath(filePath: string): Promise<TripFileVersion | null> {
  try {
    const stats = await stat(filePath);
    if (!stats.isFile()) return null;
    return { mtimeMs: stats.mtimeMs, size: stats.size, ino: stats.ino };
  } catch {
    return null;
  }
}

/** Stat of `trip-<id>.json`, or null when the id is invalid or the file is missing. */
export async function statTripFile(tripId: string): Promise<TripFileVersion | null> {
  let filePath: string;
  try {
    filePath = getUnifiedTripFilePath(tripId);
  } catch {
    return null;
  }
  return statTripFilePath(filePath);
}

/**
 * A strong entity tag for a response derived only from the trip file version, the running build
 * (so a deploy that changes filtering or format never answers 304 for an old body) and the given
 * salt (response kind, host mode, origin, format version).
 */
export function buildTripEtag(version: TripFileVersion, ...salt: string[]): string {
  const hash = createHash('sha256')
    .update([version.mtimeMs, version.size, version.ino, getBuildIdentity(), ...salt].join('\u0000'))
    .digest('base64url')
    .slice(0, 27);
  return `"${hash}"`;
}

/** RFC 9110 weak comparison of an If-None-Match header against one entity tag. */
export function ifNoneMatchSatisfied(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const opaque = etag.replace(/^W\//, '');
  return ifNoneMatch
    .split(',')
    .map(candidate => candidate.trim())
    .some(candidate => candidate === '*' || candidate.replace(/^W\//, '') === opaque);
}

export function buildTripSummary(data: unknown): TripSummary | null {
  if (!isUnifiedFormat(data)) return null;

  const raw = data as unknown as Record<string, unknown>;
  const travelData = (raw.travelData ?? undefined) as Record<string, unknown> | undefined;
  const directLocations = asArray<Record<string, unknown>>(travelData?.locations);
  const routes = asArray<Record<string, unknown>>(travelData?.routes);
  const days = asArray<Record<string, unknown>>(travelData?.days);
  const dayLocations = days.flatMap(day => asArray<Record<string, unknown>>(day?.locations));
  const dayTransportCount = days.reduce((sum, day) => sum + (day?.transportation ? 1 : 0), 0);
  const accommodations = asArray<Record<string, unknown>>(raw.accommodations);

  const locations: TripIndexLocation[] = [...directLocations, ...dayLocations].map(location => ({
    id: toOptionalString(location?.id),
    name: toOptionalString(location?.name),
    coordinates: location?.coordinates,
    date: toOptionalString(location?.date),
    endDate: toOptionalString(location?.endDate),
    wikipediaRef: toOptionalString(location?.wikipediaRef),
  }));

  return {
    id: toStringValue(raw.id),
    title: toStringValue(raw.title),
    description: toStringValue(raw.description),
    startDate: toStringValue(raw.startDate),
    endDate: toStringValue(raw.endDate),
    createdAt: toStringValue(raw.createdAt),
    updatedAt: toStringValue(raw.updatedAt),
    hasTravel: Boolean(raw.travelData),
    hasCost: Boolean(raw.costData),
    locationCount: directLocations.length + dayLocations.length,
    travelLocationCount: directLocations.length,
    accommodationCount: accommodations.length,
    publicAccommodationCount: accommodations.filter(accommodation => accommodation?.isAccommodationPublic).length,
    routeCount: routes.length + dayTransportCount,
    locations,
    rssUpdates: filterUpdatesForPublic(
      asArray<TripUpdate>(raw.publicUpdates),
      directLocations as { name?: string }[],
      routes as { from?: string; to?: string }[]
    ),
  };
}

async function readIndexRecord(indexPath: string): Promise<TripIndexRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(indexPath, 'utf-8')) as TripIndexRecord;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function writeIndexRecordAtomically(indexPath: string, record: TripIndexRecord): Promise<void> {
  const tempPath = join(
    getIndexDir(),
    `.${basename(indexPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  );
  try {
    await mkdir(getIndexDir(), { recursive: true });
    await writeFile(tempPath, JSON.stringify(record), 'utf-8');
    await rename(tempPath, indexPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    console.warn('[TripIndex] Could not write %s:', basename(indexPath), error);
  }
}

const sameVersion = (left: TripFileVersion, right: TripFileVersion): boolean =>
  left.mtimeMs === right.mtimeMs && left.size === right.size && left.ino === right.ino;

async function buildAndStore(
  filePath: string,
  indexPath: string,
  version: TripFileVersion
): Promise<TripSummary | null> {
  const content = await readFile(filePath, 'utf-8');
  let summary: TripSummary | null;
  try {
    // No reviver: the summary only keeps strings, and a plain parse is several times faster.
    summary = buildTripSummary(JSON.parse(content));
  } catch (error) {
    // Corrupt files are left to loadUnifiedTripData's self-healing; do not record a summary.
    console.warn('[TripIndex] Could not parse %s:', basename(filePath), error);
    return null;
  }

  const after = await statTripFilePath(filePath);
  if (after && sameVersion(after, version)) {
    await writeIndexRecordAtomically(indexPath, {
      v: TRIP_INDEX_VERSION,
      b: getBuildIdentity(),
      mtimeMs: version.mtimeMs,
      size: version.size,
      ino: version.ino,
      summary,
    });
  }
  return summary;
}

async function getSummaryForFile(fileName: string): Promise<TripSummary | null> {
  const filePath = join(getDataDir(), fileName);
  const version = await statTripFilePath(filePath);
  if (!version) return null;

  const indexPath = join(getIndexDir(), fileName);
  const record = await readIndexRecord(indexPath);
  if (
    record &&
    record.v === TRIP_INDEX_VERSION &&
    record.b === getBuildIdentity() &&
    sameVersion(record, version)
  ) {
    return record.summary;
  }

  const key = `${indexPath}\u0000${version.mtimeMs}\u0000${version.size}\u0000${version.ino}`;
  const pending = inFlightBuilds.get(key);
  if (pending) return pending;

  const build = buildAndStore(filePath, indexPath, version).finally(() => {
    inFlightBuilds.delete(key);
  });
  inFlightBuilds.set(key, build);
  return build;
}

/** The summary of one trip, or null when the trip is missing, invalid or unreadable. */
export async function getTripSummary(tripId: string): Promise<TripSummary | null> {
  let filePath: string;
  try {
    filePath = getUnifiedTripFilePath(tripId);
  } catch {
    return null;
  }
  try {
    return await getSummaryForFile(basename(filePath));
  } catch (error) {
    console.warn('[TripIndex] Could not summarize trip %s:', tripId, error);
    return null;
  }
}

/** Summaries of every unified trip file in the data directory (unsorted). */
export async function listTripSummaries(): Promise<TripSummary[]> {
  const files = (await readdir(getDataDir())).filter(isTripFileName);
  const summaries: TripSummary[] = [];
  for (const file of files) {
    try {
      const summary = await getSummaryForFile(file);
      if (summary) summaries.push(summary);
    } catch (error) {
      console.warn('[TripIndex] Could not summarize %s:', file, error);
    }
  }
  return summaries;
}
