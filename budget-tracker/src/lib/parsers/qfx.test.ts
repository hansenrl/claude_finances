import { describe, it, expect } from 'vitest';
import { parseQFX, parseOFXDate } from './qfx';

const HEADER = [
  'OFXHEADER:100',
  'DATA:OFXSGML',
  'VERSION:102',
  'SECURITY:NONE',
  'ENCODING:USASCII',
  '',
].join('\n');

/** SGML-style OFX: leaf elements omit their closing tags. */
function sgmlStatement(transactions: string): string {
  return `${HEADER}<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>USD<CCACCTFROM><ACCTID>417903XXXXXX8466</CCACCTFROM><BANKTRANLIST><DTSTART>20250101120000<DTEND>20250201120000${transactions}</BANKTRANLIST><LEDGERBAL><BALAMT>-100.00<DTASOF>20250201120000</LEDGERBAL></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
}

const SGML_TXN =
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250111120000[0:GMT]<TRNAMT>-19.01<FITID>2025011100001<NAME>SQ *THEE UPPER CRUST<MEMO>SACRAMENTO CA</STMTTRN>';

describe('parseQFX', () => {
  it('parses an SGML statement without closing tags on leaves', async () => {
    const { transactions, errors } = await parseQFX(sgmlStatement(SGML_TXN), 'statement.qfx');

    expect(errors).toEqual([]);
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({
      date: '2025-01-11',
      description: 'SQ *THEE UPPER CRUST',
      amount: -19.01,
      type: 'DEBIT',
      accountId: '417903XXXXXX8466',
      transactionId: '2025011100001',
      memo: 'SACRAMENTO CA',
      source: 'QFX',
    });
  });

  // Regression: the old converter emitted a duplicate </TAG> for every leaf
  // that had an explicit closing tag, which made the whole document unparseable
  // and silently imported zero transactions.
  it('parses a statement where leaves do have closing tags', async () => {
    const xmlStyle = `${HEADER}<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKACCTFROM><ACCTID>12345678</ACCTID></BANKACCTFROM><BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20250111120000</DTPOSTED><TRNAMT>-19.01</TRNAMT><FITID>abc123</FITID><NAME>SQ *THEE UPPER CRUST</NAME></STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

    const { transactions, errors } = await parseQFX(xmlStyle, 'statement.qfx');

    expect(errors).toEqual([]);
    expect(transactions).toHaveLength(1);
    expect(transactions[0].description).toBe('SQ *THEE UPPER CRUST');
    expect(transactions[0].amount).toBe(-19.01);
    expect(transactions[0].accountId).toBe('12345678');
  });

  // Regression: text used to be re-serialized into XML, so a merchant name with
  // a bare ampersand produced a parse error and dropped the entire file.
  it('keeps merchant names containing a bare ampersand', async () => {
    const txn =
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250115120000<TRNAMT>-84.20<FITID>f1<NAME>AT&T WIRELESS</STMTTRN>';

    const { transactions, errors } = await parseQFX(sgmlStatement(txn));

    expect(errors).toEqual([]);
    expect(transactions).toHaveLength(1);
    expect(transactions[0].description).toBe('AT&T WIRELESS');
  });

  it('decodes escaped entities in merchant names', async () => {
    const txn =
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250115120000<TRNAMT>-12.00<FITID>f2<NAME>BED BATH &amp; BEYOND</STMTTRN>';

    const { transactions } = await parseQFX(sgmlStatement(txn));

    expect(transactions[0].description).toBe('BED BATH & BEYOND');
  });

  // Regression: container tags used to come from a hardcoded allowlist, so any
  // nested element not on the list (PAYEE, CURRENCY, ...) corrupted the tree.
  it('handles nested elements that are not in any allowlist', async () => {
    const txn =
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250120120000<TRNAMT>-45.00<FITID>f3<NAME>UTILITY CO<PAYEE><NAME>UTILITY CO<ADDR1>1 Main St<CITY>Springfield</PAYEE><CURRENCY><CURRATE>1.0<CURSYM>USD</CURRENCY></STMTTRN>';

    const { transactions, errors } = await parseQFX(sgmlStatement(txn));

    expect(errors).toEqual([]);
    expect(transactions).toHaveLength(1);
    // NAME is read as a direct child, not the one nested inside PAYEE
    expect(transactions[0].description).toBe('UTILITY CO');
    expect(transactions[0].amount).toBe(-45);
  });

  it('parses multiple transactions and classifies credits', async () => {
    const txns =
      SGML_TXN +
      '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20250115120000<TRNAMT>44.60<FITID>f9<NAME>REFUND</STMTTRN>';

    const { transactions } = await parseQFX(sgmlStatement(txns));

    expect(transactions).toHaveLength(2);
    expect(transactions[1]).toMatchObject({ amount: 44.6, type: 'CREDIT' });
  });

  it('reports a warning when the file has no transactions', async () => {
    const { transactions, errors } = await parseQFX(sgmlStatement(''));

    expect(transactions).toHaveLength(0);
    expect(errors[0]).toMatchObject({ severity: 'warning' });
  });

  it('reports an error when the file is not OFX at all', async () => {
    const { transactions, errors } = await parseQFX('not an ofx file');

    expect(transactions).toHaveLength(0);
    expect(errors[0].message).toContain('<OFX>');
  });

  it('skips a malformed transaction but keeps the rest of the file', async () => {
    const txns =
      '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>NOTADATE<TRNAMT>-1.00<FITID>bad<NAME>BROKEN</STMTTRN>' +
      SGML_TXN;

    const { transactions, errors } = await parseQFX(sgmlStatement(txns));

    expect(transactions).toHaveLength(1);
    expect(transactions[0].description).toBe('SQ *THEE UPPER CRUST');
    expect(errors).toHaveLength(1);
    expect(errors[0].field).toBe('DTPOSTED');
  });
});

describe('parseOFXDate', () => {
  it('accepts the documented timestamp formats', () => {
    expect(parseOFXDate('20251109120000[0:GMT]')).toBe('2025-11-09');
    expect(parseOFXDate('20251109165449.617')).toBe('2025-11-09');
    expect(parseOFXDate('20251109120000')).toBe('2025-11-09');
    expect(parseOFXDate('20251109')).toBe('2025-11-09');
  });

  it('rejects malformed and out-of-range values instead of rolling them over', () => {
    expect(parseOFXDate('')).toBeNull();
    expect(parseOFXDate('NOTADATE')).toBeNull();
    expect(parseOFXDate('2025110')).toBeNull();
    expect(parseOFXDate('20251301')).toBeNull(); // month 13
    expect(parseOFXDate('20250230')).toBeNull(); // Feb 30
  });

  it('accepts a leap day in a leap year', () => {
    expect(parseOFXDate('20240229')).toBe('2024-02-29');
    expect(parseOFXDate('20250229')).toBeNull();
  });
});
