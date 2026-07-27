import type { Transaction, Preferences } from '../../types';
import { generateTransactionId } from '../utils';
import { PREFERENCES_VERSION } from '../defaults';

/**
 * Migration from schema v1 to v2.
 *
 * v1 stored:
 *   - `date` as an ISO timestamp string. QFX imports built UTC midnight and CSV
 *     imports built local midnight, so the calendar day a value represents
 *     depends on which parser wrote it.
 *   - `id` as a hash of date+amount+description(+accountId), which collided for
 *     two identical charges on the same day.
 *   - exclusions as a separate 32-bit signature hash of date+amount+description.
 *
 * v2 stores dates as "YYYY-MM-DD", derives IDs from the bank's FITID (or
 * tuple+occurrence for CSV), and tracks exclusions by transaction ID.
 *
 * The original calendar date is recovered rather than guessed: `source` records
 * which parser wrote the value, so reading the UTC parts back for QFX and the
 * local parts back for CSV inverts exactly what each one did.
 */

export interface MigratedData {
  transactions: Transaction[];
  preferences: Preferences | null;
  manualOverrides: Map<string, string>;
}

/** Shape of a v1 transaction as it comes back out of storage. */
interface LegacyTransaction extends Omit<Transaction, 'date'> {
  date: string | Date;
}

/**
 * The v1 exclusion signature hash, preserved solely so stored exclusions can be
 * matched to the transactions they referred to and re-keyed by ID.
 */
function legacySignature(dateISO: string, amount: number, description: string): string {
  const key = `${dateISO}_${amount}_${description}`;
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    const char = key.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Recover the calendar day a v1 date value was meant to represent.
 * QFX values were built at UTC midnight; CSV values at local midnight.
 */
export function recoverCalendarDate(
  value: string | Date,
  source: Transaction['source']
): string {
  // Already a bare calendar date (data migrated by an earlier run). Return it
  // untouched — a date-only string parses as UTC midnight, so reading it back
  // through the local-time branch below would move it a day earlier.
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }

  const date = value instanceof Date ? value : new Date(value);

  if (isNaN(date.getTime())) {
    // Unusable value. Keep the leading 10 chars if they look like a date,
    // otherwise fall back to today.
    const text = String(value);
    return /^\d{4}-\d{2}-\d{2}/.test(text)
      ? text.slice(0, 10)
      : new Date().toISOString().slice(0, 10);
  }

  if (source === 'QFX') {
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Migrate v1 transactions, preferences and manual overrides together. They have
 * to move as a unit because recomputing IDs invalidates every reference to them.
 */
export async function migrateV1ToV2(
  legacyTransactions: LegacyTransaction[],
  legacyPreferences: Record<string, unknown> | null,
  legacyManualOverrides: Map<string, string>
): Promise<MigratedData> {
  const idMap = new Map<string, string>(); // old id -> new id
  const signatureMap = new Map<string, string>(); // old exclusion signature -> new id
  const occurrences = new Map<string, number>();
  const transactions: Transaction[] = [];

  for (const legacy of legacyTransactions) {
    const originalDate = legacy.date instanceof Date
      ? legacy.date.toISOString()
      : String(legacy.date);
    const date = recoverCalendarDate(legacy.date, legacy.source);

    // v1 IDs collided for identical tuples, so duplicates were already dropped
    // on import: every stored row is unique by tuple and starts at occurrence 0.
    const tupleKey = `${date}_${legacy.amount}_${legacy.description}`;
    const occurrence = occurrences.get(tupleKey) ?? 0;
    occurrences.set(tupleKey, occurrence + 1);

    const id = await generateTransactionId({
      date,
      amount: legacy.amount,
      description: legacy.description,
      accountId: legacy.accountId,
      fitId: legacy.transactionId,
      occurrence
    });

    idMap.set(legacy.id, id);
    signatureMap.set(
      legacySignature(originalDate, legacy.amount, legacy.description),
      id
    );

    transactions.push({ ...legacy, id, date });
  }

  // Re-key manual category overrides onto the new IDs
  const manualOverrides = new Map<string, string>();
  legacyManualOverrides.forEach((categoryId, oldId) => {
    const newId = idMap.get(oldId);
    if (newId) {
      manualOverrides.set(newId, categoryId);
    }
  });

  const preferences = legacyPreferences
    ? migratePreferencesV1ToV2(legacyPreferences, signatureMap)
    : null;

  // Reflect the migrated exclusions on the transactions themselves
  if (preferences) {
    const excludedIds = new Set(preferences.excludedTransactionIds);
    for (const transaction of transactions) {
      transaction.isExcluded = excludedIds.has(transaction.id);
    }
  }

  return { transactions, preferences, manualOverrides };
}

/**
 * Migrate a v1 preferences object. Exclusion signatures are translated through
 * `signatureMap`; any signature with no matching transaction is dropped, since
 * there is nothing left for it to exclude.
 */
export function migratePreferencesV1ToV2(
  legacy: Record<string, unknown>,
  signatureMap: Map<string, string>
): Preferences {
  const legacySignatures = Array.isArray(legacy.excludedTransactionSignatures)
    ? (legacy.excludedTransactionSignatures as string[])
    : [];

  const existingIds = Array.isArray(legacy.excludedTransactionIds)
    ? (legacy.excludedTransactionIds as string[])
    : [];

  const excludedTransactionIds = new Set(existingIds);
  for (const signature of legacySignatures) {
    const id = signatureMap.get(signature);
    if (id) {
      excludedTransactionIds.add(id);
    }
  }

  const rest = { ...legacy };
  delete rest.excludedTransactionSignatures;

  return {
    ...(rest as unknown as Preferences),
    excludedTransactionIds: Array.from(excludedTransactionIds),
    excludedRepeatedExpensePatterns: Array.isArray(legacy.excludedRepeatedExpensePatterns)
      ? (legacy.excludedRepeatedExpensePatterns as string[])
      : [],
    lastModified: toISOString(legacy.lastModified),
    version: PREFERENCES_VERSION
  };
}

/** v1 wrote `lastModified` as a Date, an ISO string, or a {__type:'Date'} box. */
function toISOString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'value' in value) {
    return String((value as { value: unknown }).value);
  }
  return new Date().toISOString();
}
