/**
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';

type DataDirectoryModule = typeof import('@/app/lib/dataDirectory');

const DATA_ENV_KEYS = ['TEST_DATA_DIR', 'TRAVEL_TRACKER_DATA_DIR', 'DATA_DIR'] as const;

function withoutDataDirEnv<T>(run: () => T): T {
  const saved = Object.fromEntries(DATA_ENV_KEYS.map(key => [key, process.env[key]]));
  DATA_ENV_KEYS.forEach(key => delete process.env[key]);
  try {
    return run();
  } finally {
    DATA_ENV_KEYS.forEach(key => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    });
  }
}

describe('test data directory guard', () => {
  const realDataDir = path.join(process.cwd(), 'data');

  it('gives every test file a throwaway TEST_DATA_DIR outside ./data', () => {
    const dir = process.env.TEST_DATA_DIR;
    expect(dir).toBeTruthy();
    expect(path.resolve(dir!).startsWith(realDataDir)).toBe(false);
  });

  it('refuses to fall back to ./data under Jest', () => {
    withoutDataDirEnv(() => {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getDataDir } = require('@/app/lib/dataDirectory') as DataDirectoryModule;
        expect(() => getDataDir()).toThrow('Tests must set TEST_DATA_DIR');
      });
    });
  });

  it('ignores DATA_DIR and TRAVEL_TRACKER_DATA_DIR under Jest when TEST_DATA_DIR is missing', () => {
    withoutDataDirEnv(() => {
      for (const key of ['DATA_DIR', 'TRAVEL_TRACKER_DATA_DIR'] as const) {
        process.env[key] = path.join(process.cwd(), 'data');
        jest.isolateModules(() => {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { getDataDir } = require('@/app/lib/dataDirectory') as DataDirectoryModule;
          expect(() => getDataDir()).toThrow('Tests must set TEST_DATA_DIR');
        });
        delete process.env[key];
      }
    });
  });

  it('refuses a TEST_DATA_DIR that points into ./data', () => {
    withoutDataDirEnv(() => {
      process.env.TEST_DATA_DIR = path.join(process.cwd(), 'data', 'nested');
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getDataDir } = require('@/app/lib/dataDirectory') as DataDirectoryModule;
        expect(() => getDataDir()).toThrow('Tests must set TEST_DATA_DIR');
      });
    });
  });

  it('stops a test that loads weatherService without a data dir before it creates ./data (d3ce42c)', () => {
    const existedBefore = fs.existsSync(realDataDir);
    withoutDataDirEnv(() => {
      jest.isolateModules(() => {
        expect(() => {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('@/app/services/weatherService');
        }).toThrow('Tests must set TEST_DATA_DIR');
      });
    });
    if (!existedBefore) expect(fs.existsSync(realDataDir)).toBe(false);
  });
});
