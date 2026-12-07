/**
 * @jest-environment node
 */
import { existsSync } from 'fs';
import { join } from 'path';

describe('instrumentation location', () => {
  it('lives in src/ next to the app directory so the standalone build includes it', () => {
    const root = process.cwd();
    expect(existsSync(join(root, 'src', 'app'))).toBe(true);
    expect(existsSync(join(root, 'src', 'instrumentation.ts'))).toBe(true);
    // A root-level copy compiles but is left out of .next/standalone, so the preloader never starts.
    expect(existsSync(join(root, 'instrumentation.ts'))).toBe(false);
  });
});
