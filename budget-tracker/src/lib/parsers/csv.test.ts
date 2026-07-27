import { describe, it, expect } from 'vitest';
import { parseCSV, parseCSVDate } from './csv';

const HEADER = 'Trans. Date,Post Date,Description,Amount,Category';

function csv(...rows: string[]): string {
  return [HEADER, ...rows].join('\n');
}

describe('parseCSV', () => {
  it('parses a row and normalizes the sign convention', async () => {
    const { transactions, errors } = await parseCSV(
      csv('01/11/2025,01/11/2025,"SQ *THEE UPPER CRUST",19.01,"Restaurants"'),
      'discover.csv'
    );

    expect(errors).toEqual([]);
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({
      date: '2025-01-11',
      description: 'SQ *THEE UPPER CRUST',
      // CSV positive = charge, normalized to negative = debit
      amount: -19.01,
      type: 'DEBIT',
      source: 'CSV',
      memo: 'Original category: Restaurants',
    });
  });

  it('treats a negative CSV amount as a credit', async () => {
    const { transactions } = await parseCSV(
      csv('01/20/2025,01/20/2025,"DIRECTPAY FULL BALANCE",-204.54,"Payments and Credits"')
    );

    expect(transactions[0]).toMatchObject({ amount: 204.54, type: 'CREDIT' });
  });

  it('classifies a zero amount as a debit rather than a negative-zero credit', async () => {
    const { transactions } = await parseCSV(
      csv('01/20/2025,01/20/2025,"ZERO AUTH",0.00,"Services"')
    );

    expect(transactions[0].amount).toBe(0);
    expect(Object.is(transactions[0].amount, -0)).toBe(false);
    expect(transactions[0].type).toBe('DEBIT');
  });

  it('strips thousands separators from amounts', async () => {
    const { transactions } = await parseCSV(
      csv('02/01/2025,02/01/2025,"BIG PURCHASE","1,234.56","Shopping"')
    );

    expect(transactions[0].amount).toBe(-1234.56);
  });

  it('reports invalid rows and keeps the valid ones', async () => {
    const { transactions, errors } = await parseCSV(
      csv(
        '13/45/2025,13/45/2025,"IMPOSSIBLE DATE",10.00,"Other"',
        '02/01/2025,02/01/2025,"GOOD ROW",10.00,"Other"',
        '02/02/2025,02/02/2025,"BAD AMOUNT",abc,"Other"'
      )
    );

    expect(transactions).toHaveLength(1);
    expect(transactions[0].description).toBe('GOOD ROW');
    expect(errors.map(e => e.field)).toEqual(['Trans. Date', 'Amount']);
  });

  // Regression: IDs used to hash only date+amount+description, so a second
  // identical charge on the same day collapsed into the first one.
  it('gives two identical same-day charges distinct ids', async () => {
    const row = '03/04/2025,03/04/2025,"COFFEE SHOP",5.00,"Restaurants"';
    const { transactions } = await parseCSV(csv(row, row));

    expect(transactions).toHaveLength(2);
    expect(transactions[0].id).not.toBe(transactions[1].id);
  });

  it('reproduces the same ids when the same file is parsed twice', async () => {
    const content = csv(
      '03/04/2025,03/04/2025,"COFFEE SHOP",5.00,"Restaurants"',
      '03/04/2025,03/04/2025,"COFFEE SHOP",5.00,"Restaurants"',
      '03/05/2025,03/05/2025,"BOOKSTORE",22.00,"Shopping"'
    );

    const first = await parseCSV(content);
    const second = await parseCSV(content);

    expect(first.transactions.map(t => t.id)).toEqual(second.transactions.map(t => t.id));
  });
});

describe('parseCSVDate', () => {
  it('converts MM/DD/YYYY to a calendar date', () => {
    expect(parseCSVDate('01/11/2025')).toBe('2025-01-11');
    expect(parseCSVDate('12/31/2025')).toBe('2025-12-31');
  });

  it('rejects out-of-range values instead of rolling them over', () => {
    expect(parseCSVDate('13/01/2025')).toBeNull();
    expect(parseCSVDate('02/30/2025')).toBeNull();
    expect(parseCSVDate('00/10/2025')).toBeNull();
    expect(parseCSVDate('01/11/25')).toBeNull();
    expect(parseCSVDate('2025-01-11')).toBeNull();
    expect(parseCSVDate('')).toBeNull();
  });
});
