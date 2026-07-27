import { describe, it, expect, afterAll } from 'vitest';
import { parseQFX } from './qfx';
import { parseCSV } from './csv';
import { toMonthKey, formatDate } from '../utils';

/**
 * Regression tests for the QFX/CSV date mismatch.
 *
 * QFX dates used to be built at UTC midnight and CSV dates at local midnight,
 * so west of UTC the same transaction rendered a day earlier when it came from
 * a QFX file and landed in the previous month's totals. A calendar date must
 * not depend on the machine's timezone or on which parser produced it.
 */

const ORIGINAL_TZ = process.env.TZ;

const TIMEZONES = [
  'UTC',
  'America/Los_Angeles', // UTC-8: a UTC midnight falls on the previous day
  'America/New_York', // UTC-5
  'Asia/Tokyo', // UTC+9: a local midnight falls on the previous day in UTC
  'Pacific/Kiritimati', // UTC+14, the extreme case
];

function withTimezone<T>(tz: string, fn: () => T): T {
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    process.env.TZ = ORIGINAL_TZ;
  }
}

// The first of the month is the case that used to shift into the prior month.
const QFX = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKACCTFROM><ACCTID>1<BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250201120000[0:GMT]<TRNAMT>-25.00<FITID>f1<NAME>FIRST OF MONTH</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

const CSV = [
  'Trans. Date,Post Date,Description,Amount,Category',
  '02/01/2025,02/01/2025,"FIRST OF MONTH",25.00,"Other"',
].join('\n');

afterAll(() => {
  process.env.TZ = ORIGINAL_TZ;
});

describe('calendar dates are timezone independent', () => {
  it.each(TIMEZONES)('QFX parses to the posted day in %s', async (tz) => {
    const { transactions } = await withTimezone(tz, () => parseQFX(QFX));

    expect(transactions[0].date).toBe('2025-02-01');
    expect(toMonthKey(transactions[0].date)).toBe('2025-02');
  });

  it.each(TIMEZONES)('CSV parses to the transaction day in %s', async (tz) => {
    const { transactions } = await withTimezone(tz, () => parseCSV(CSV));

    expect(transactions[0].date).toBe('2025-02-01');
    expect(toMonthKey(transactions[0].date)).toBe('2025-02');
  });

  it.each(TIMEZONES)('QFX and CSV agree on the same transaction in %s', async (tz) => {
    const [qfx, csv] = await withTimezone(tz, () =>
      Promise.all([parseQFX(QFX), parseCSV(CSV)])
    );

    expect(qfx.transactions[0].date).toBe(csv.transactions[0].date);
  });

  it.each(TIMEZONES)('displays the stored day in %s', (tz) => {
    withTimezone(tz, () => {
      expect(formatDate('2025-02-01')).toBe('Feb 1, 2025');
      expect(formatDate('2025-12-31')).toBe('Dec 31, 2025');
    });
  });
});
