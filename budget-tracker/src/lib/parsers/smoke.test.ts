import { describe, it, expect } from 'vitest';
import { parseQFX } from './qfx';
import { parseCSV } from './csv';
import { AnalyticsCalculator } from '../analytics/calculator';

/**
 * End-to-end check over a statement that mixes every case the parsers used to
 * choke on: a bare ampersand, explicit closing tags, a first-of-month date, a
 * refund, and two identical same-day charges.
 */

const STATEMENT = `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>USD<CCACCTFROM><ACCTID>417903XXXXXX8466</CCACCTFROM><BANKTRANLIST><DTSTART>20250101120000<DTEND>20250301120000<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250201120000[0:GMT]<TRNAMT>-84.20<FITID>f1<NAME>AT&T WIRELESS<MEMO>AUTOPAY</STMTTRN><STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20250204120000</DTPOSTED><TRNAMT>-5.00</TRNAMT><FITID>f2</FITID><NAME>COFFEE SHOP</NAME></STMTTRN><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250204120000<TRNAMT>-5.00<FITID>f3<NAME>COFFEE SHOP</STMTTRN><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20250210120000<TRNAMT>44.60<FITID>f4<NAME>RETURN CREDIT</STMTTRN></BANKTRANLIST><LEDGERBAL><BALAMT>-49.60<DTASOF>20250301120000</LEDGERBAL></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;

describe('statement end to end', () => {
  it('imports every transaction and computes the expected totals', async () => {
    const { transactions, errors } = await parseQFX(STATEMENT, 'chase-statement.qfx');

    expect(errors).toEqual([]);
    expect(transactions).toHaveLength(4);

    // The two identical same-day coffees stay distinct
    const coffees = transactions.filter(t => t.description === 'COFFEE SHOP');
    expect(coffees).toHaveLength(2);
    expect(coffees[0].id).not.toBe(coffees[1].id);

    const stats = new AnalyticsCalculator(transactions).computeOverallStats();
    expect(stats.totalDebits).toBeCloseTo(94.2); // 84.20 + 5 + 5
    expect(stats.totalCredits).toBeCloseTo(44.6);
    expect(stats.net).toBeCloseTo(49.6); // matches the statement's ledger balance
    expect(stats.dateRange).toEqual({ start: '2025-02-01', end: '2025-02-10' });

    // The first-of-month charge belongs to February, not January
    const summaries = new AnalyticsCalculator(transactions).computeMonthlySummaries();
    expect(summaries.map(s => s.month)).toEqual(['2025-02']);
  });

  it('produces the same dates when the same statement arrives as CSV', async () => {
    const csvContent = [
      'Trans. Date,Post Date,Description,Amount,Category',
      '02/01/2025,02/01/2025,"AT&T WIRELESS",84.20,"Utilities"',
      '02/04/2025,02/04/2025,"COFFEE SHOP",5.00,"Restaurants"',
      '02/04/2025,02/04/2025,"COFFEE SHOP",5.00,"Restaurants"',
      '02/10/2025,02/10/2025,"RETURN CREDIT",-44.60,"Payments and Credits"',
    ].join('\n');

    const qfx = await parseQFX(STATEMENT);
    const csv = await parseCSV(csvContent);

    expect(csv.transactions.map(t => t.date)).toEqual(qfx.transactions.map(t => t.date));
    expect(csv.transactions.map(t => t.amount)).toEqual(qfx.transactions.map(t => t.amount));
    expect(csv.transactions.map(t => t.type)).toEqual(qfx.transactions.map(t => t.type));
  });
});
