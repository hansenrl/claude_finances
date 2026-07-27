// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { StorageManager } from './manager';
import { recoverCalendarDate } from './migrations';
import { PREFERENCES_VERSION } from '../defaults';

/**
 * Migration tests for stored data written before the date/ID rework.
 *
 * These run in a timezone west of UTC, because that is where the two v1 date
 * conventions disagree: a QFX value stored at UTC midnight reads as the previous
 * day locally, while a CSV value stored at local midnight reads correctly.
 */

const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = 'America/Los_Angeles';

afterAll(() => {
  process.env.TZ = ORIGINAL_TZ;
});

/** The v1 exclusion signature hash. */
function legacySignature(dateISO: string, amount: number, description: string): string {
  const key = `${dateISO}_${amount}_${description}`;
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) - hash) + key.charCodeAt(i);
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

// A QFX transaction posted 2025-02-01, stored the way v1 wrote it: UTC midnight.
const QFX_DATE_ISO = '2025-02-01T00:00:00.000Z';
// A CSV transaction dated 02/01/2025, stored the way v1 wrote it: local midnight.
const CSV_DATE_ISO = new Date(2025, 1, 1).toISOString();

const LEGACY_TRANSACTIONS = [
  {
    id: 'old-qfx-id',
    date: QFX_DATE_ISO,
    description: 'FIRST OF MONTH',
    amount: -25,
    type: 'DEBIT',
    isExcluded: false,
    source: 'QFX',
    accountId: 'acct-1',
    transactionId: 'FITID-1',
    isManuallyCategorized: false,
  },
  {
    id: 'old-csv-id',
    date: CSV_DATE_ISO,
    description: 'COFFEE SHOP',
    amount: -5,
    type: 'DEBIT',
    isExcluded: true,
    source: 'CSV',
    isManuallyCategorized: true,
  },
];

function seedLegacyStore() {
  localStorage.clear();
  localStorage.setItem('budget_tracker_transactions', JSON.stringify(LEGACY_TRANSACTIONS));
  localStorage.setItem(
    'budget_tracker_preferences',
    JSON.stringify({
      categories: [{ id: 'c1', name: 'Restaurants', color: '#fff', patterns: [] }],
      rules: [],
      // The excluded one is the CSV coffee shop
      excludedTransactionSignatures: [legacySignature(CSV_DATE_ISO, -5, 'COFFEE SHOP')],
      excludedRepeatedExpensePatterns: ['SOME MERCHANT'],
      version: 1,
      lastModified: '2025-06-01T00:00:00.000Z',
    })
  );
  localStorage.setItem(
    'budget_tracker_manual_overrides',
    JSON.stringify({ 'old-csv-id': 'c1' })
  );
}

describe('recoverCalendarDate', () => {
  it('reads QFX values back in UTC and CSV values back in local time', () => {
    expect(recoverCalendarDate(QFX_DATE_ISO, 'QFX')).toBe('2025-02-01');
    expect(recoverCalendarDate(CSV_DATE_ISO, 'CSV')).toBe('2025-02-01');
  });

  it('passes through a value that is already a calendar date', () => {
    expect(recoverCalendarDate('2025-02-01', 'CSV')).toBe('2025-02-01');
  });
});

describe('v1 to v2 migration', () => {
  beforeEach(() => {
    seedLegacyStore();
  });

  it('recovers the true calendar date for both sources', async () => {
    const { transactions } = await new StorageManager().loadAll();

    expect(transactions.map(t => t.date)).toEqual(['2025-02-01', '2025-02-01']);
  });

  it('rebuilds ids and re-keys manual overrides onto them', async () => {
    const { transactions, manualOverrides } = await new StorageManager().loadAll();

    const csvTransaction = transactions.find(t => t.description === 'COFFEE SHOP')!;
    expect(csvTransaction.id).not.toBe('old-csv-id');
    expect(manualOverrides.get(csvTransaction.id)).toBe('c1');
    expect(manualOverrides.has('old-csv-id')).toBe(false);
  });

  it('carries exclusions across as transaction ids', async () => {
    const { transactions, preferences } = await new StorageManager().loadAll();

    const excluded = transactions.find(t => t.description === 'COFFEE SHOP')!;
    const kept = transactions.find(t => t.description === 'FIRST OF MONTH')!;

    expect(preferences!.excludedTransactionIds).toEqual([excluded.id]);
    expect(excluded.isExcluded).toBe(true);
    expect(kept.isExcluded).toBe(false);
  });

  it('preserves the rest of the preferences', async () => {
    const { preferences } = await new StorageManager().loadAll();

    expect(preferences!.categories).toHaveLength(1);
    expect(preferences!.excludedRepeatedExpensePatterns).toEqual(['SOME MERCHANT']);
    expect(preferences!.version).toBe(PREFERENCES_VERSION);
    expect(typeof preferences!.lastModified).toBe('string');
    expect('excludedTransactionSignatures' in preferences!).toBe(false);
  });

  it('persists the result so the migration only runs once', async () => {
    const first = await new StorageManager().loadAll();
    expect(localStorage.getItem('budget_tracker_version')).toBe(String(PREFERENCES_VERSION));

    // A second load must not migrate again, and must be stable
    const second = await new StorageManager().loadAll();
    expect(second.transactions.map(t => t.id)).toEqual(first.transactions.map(t => t.id));
    expect(second.transactions.map(t => t.date)).toEqual(first.transactions.map(t => t.date));
    expect(second.preferences!.excludedTransactionIds).toEqual(
      first.preferences!.excludedTransactionIds
    );
  });

  it('leaves a fresh install alone', async () => {
    localStorage.clear();

    const { transactions, preferences } = await new StorageManager().loadAll();

    expect(transactions).toEqual([]);
    expect(preferences).toBeNull();
  });
});
