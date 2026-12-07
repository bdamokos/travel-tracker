import { mkdirSync } from 'fs';
import { join, resolve, sep } from 'path';

/**
 * Provides a central data directory that can be overridden for tests.
 * Uses TEST_DATA_DIR / TRAVEL_TRACKER_DATA_DIR / DATA_DIR when available to avoid
 * writing to the repository's real data folder during automated runs.
 */
let cachedDataDir: string | null = null;
let cachedEnvValue: string | null = null;

export function getDataDir(): string {
  const envValue =
    process.env.TEST_DATA_DIR ||
    process.env.TRAVEL_TRACKER_DATA_DIR ||
    process.env.DATA_DIR ||
    null;

  if (cachedDataDir && cachedEnvValue === envValue) {
    return cachedDataDir;
  }

  const realDataDir = join(process.cwd(), 'data');
  const dataDir = envValue ? resolve(envValue) : realDataDir;
  if (process.env.NODE_ENV === 'test') {
    // ./data holds real user data; a test that would reach it must fail instead of writing there.
    const insideRealData = dataDir === realDataDir || dataDir.startsWith(`${realDataDir}${sep}`);
    if (!process.env.TEST_DATA_DIR || insideRealData) {
      throw new Error('Tests must set TEST_DATA_DIR (jest.setup.js does); never use ./data.');
    }
  }
  mkdirSync(dataDir, { recursive: true });

  cachedDataDir = dataDir;
  cachedEnvValue = envValue;

  return dataDir;
}
