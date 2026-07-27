import { describe, it, expect, afterAll } from 'vitest';
import { AnalyticsCalculator } from './calculator';
import type { Transaction } from '../../types';

const ORIGINAL_TZ = process.env.TZ;

afterAll(() => {
  process.env.TZ = ORIGINAL_TZ;
});

let counter = 0;
function txn(overrides: Partial<Transaction> = {}): Transaction {
  counter += 1;
  return {
    id: `t${counter}`,
    date: '2025-02-15',
    description: 'MERCHANT',
    amount: -10,
    type: 'DEBIT',
    isExcluded: false,
    source: 'CSV',
    isManuallyCategorized: false,
    ...overrides,
  };
}

describe('monthly grouping', () => {
  it('buckets by the stored calendar month regardless of timezone', () => {
    const transactions = [
      txn({ date: '2025-01-31', amount: -10 }),
      txn({ date: '2025-02-01', amount: -20 }),
      txn({ date: '2025-02-28', amount: -30 }),
    ];

    for (const tz of ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
      process.env.TZ = tz;
      const summaries = new AnalyticsCalculator(transactions).computeMonthlySummaries();

      expect(summaries.map(s => s.month)).toEqual(['2025-01', '2025-02']);
      expect(summaries[0].totalDebits).toBe(10);
      expect(summaries[1].totalDebits).toBe(50);
    }
  });
});

describe('overall stats', () => {
  it('reports the date range from the calendar dates', () => {
    const stats = new AnalyticsCalculator([
      txn({ date: '2025-03-09' }),
      txn({ date: '2025-01-02' }),
      txn({ date: '2025-07-21' }),
    ]).computeOverallStats();

    expect(stats.dateRange).toEqual({ start: '2025-01-02', end: '2025-07-21' });
    expect(stats.monthCount).toBe(3);
  });

  it('nets refunds against gross spending', () => {
    const stats = new AnalyticsCalculator([
      txn({ amount: -100, type: 'DEBIT' }),
      txn({ amount: 30, type: 'CREDIT' }),
    ]).computeOverallStats();

    expect(stats.totalDebits).toBe(100);
    expect(stats.totalCredits).toBe(30);
    expect(stats.net).toBe(70);
  });

  it('ignores excluded transactions', () => {
    const stats = new AnalyticsCalculator([
      txn({ amount: -100 }),
      txn({ amount: -40, isExcluded: true }),
    ]).computeOverallStats();

    expect(stats.totalDebits).toBe(100);
    expect(stats.transactionCount).toBe(1);
  });
});

describe('repeated expense detection', () => {
  const monthly = ['2025-01-05', '2025-02-05', '2025-03-05', '2025-04-05'].map(date =>
    txn({ date, description: 'NETFLIX SUBSCRIPTION', amount: -15.99 })
  );

  it('flags a monthly charge as a likely subscription', () => {
    const [expense] = new AnalyticsCalculator(monthly).detectRepeatedExpenses();

    expect(expense.occurrences).toBe(4);
    expect(expense.isLikelySubscription).toBe(true);
    expect(expense.estimatedMonthly).toBeCloseTo(15.99);
  });

  // The excluded-expenses panel relies on this: detection skips excluded
  // transactions, so a caller wanting to list excluded groups has to clear the
  // flag first. Without that the list is silently always empty.
  it('skips excluded transactions, and sees them once the flag is cleared', () => {
    const excluded = monthly.map(t => ({ ...t, isExcluded: true }));

    expect(new AnalyticsCalculator(excluded).detectRepeatedExpenses()).toHaveLength(0);

    const unexcluded = excluded.map(t => ({ ...t, isExcluded: false }));
    expect(new AnalyticsCalculator(unexcluded).detectRepeatedExpenses()).toHaveLength(1);
  });

  it('ignores merchants seen fewer than four times', () => {
    const expenses = new AnalyticsCalculator(monthly.slice(0, 3)).detectRepeatedExpenses();

    expect(expenses).toHaveLength(0);
  });
});
