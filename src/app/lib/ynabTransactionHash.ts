import { createHash } from 'crypto';
import type { YnabTransaction } from '@/app/types';

// Server-only: kept out of ynabUtils so client components importing it do not bundle a
// Node crypto polyfill. Stored transaction hashes depend on this exact output.

/**
 * Produces a deterministic fingerprint for a YNAB transaction used for deduplication.
 *
 * @param transaction - Transaction whose `Date`, `Payee`, `Category`, `Outflow`, and `Inflow` fields are used to build the fingerprint.
 * @returns A lowercase hexadecimal SHA-256 digest representing the transaction's fingerprint.
 */
export function createTransactionHash(transaction: YnabTransaction): string {
  const hashString = `${transaction.Date}|${transaction.Payee}|${transaction.Category}|${transaction.Outflow}|${transaction.Inflow}`;
  return createHash('sha256').update(hashString).digest('hex');
}
