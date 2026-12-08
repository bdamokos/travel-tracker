/**
 * @jest-environment node
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { createTransactionHash } from '@/app/lib/ynabTransactionHash';
import { buildWikipediaReferenceUrl, parseWikipediaReference } from '@/app/lib/wikipediaUtils';

const source = (relativePath: string) => readFileSync(join(process.cwd(), relativePath), 'utf8');

describe('client modules stay free of Node crypto', () => {
  it.each([
    'src/app/lib/ynabUtils.ts',
    'src/app/lib/wikipediaReference.ts',
    'src/app/admin/components/LocationDisplay.tsx',
    'src/app/admin/components/YnabImportForm.tsx',
    'src/app/admin/components/YnabMappingManager.tsx'
  ])('%s does not import crypto or wikipediaUtils', (file) => {
    const text = source(file);
    expect(text).not.toMatch(/from ['"](node:)?crypto['"]/);
    expect(text).not.toMatch(/from ['"]@\/app\/lib\/wikipediaUtils['"]/);
  });

  it('keeps persisted YNAB transaction hashes byte-identical', () => {
    // Digest recorded from Node's createHash('sha256') before the move; stored hashes depend on it.
    expect(
      createTransactionHash({
        Date: '15/03/2024',
        Payee: 'Café Ñ',
        Category: 'Food: Eating Out',
        Outflow: '€12.50',
        Inflow: '€0.00'
      } as never)
    ).toBe('6ca94c5d10ca7e8f1b66b80ace8e52fe5961657e0c770be48fcfafef26ee0037');
  });

  it('still re-exports the Wikipedia reference helpers for server callers', () => {
    expect(buildWikipediaReferenceUrl(parseWikipediaReference('Q42'))).toBe('https://www.wikidata.org/wiki/Q42');
    expect(buildWikipediaReferenceUrl(parseWikipediaReference('New York'))).toBe('https://en.wikipedia.org/wiki/New_York');
  });
});
