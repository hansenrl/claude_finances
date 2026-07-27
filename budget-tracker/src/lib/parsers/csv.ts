import Papa from 'papaparse';
import type { Transaction, ParseError } from '../../types';
import { generateTransactionId, truncateFilename, toCalendarDate } from '../utils';

interface CSVRow {
  'Trans. Date'?: string;
  'Description'?: string;
  'Amount'?: string;
  'Category'?: string;
}

export async function parseCSV(content: string, filename?: string): Promise<{
  transactions: Transaction[];
  errors: ParseError[];
}> {
  const errors: ParseError[] = [];
  const transactions: Transaction[] = [];

  return new Promise((resolve) => {
    Papa.parse(content, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (header) => header.trim(),
      complete: async (results) => {
        const { data, errors: parseErrors } = results;

        // Add CSV parsing errors
        parseErrors.forEach((error) => {
          errors.push({
            line: error.row,
            message: error.message,
            severity: 'error'
          });
        });

        // Counts of identical date/amount/description tuples seen so far. A CSV
        // has no bank-assigned transaction ID, so this is what keeps two
        // identical same-day charges from collapsing into one.
        const occurrences = new Map<string, number>();

        // Process each row
        for (const [index, record] of (data as CSVRow[]).entries()) {
          try {
            // Expected columns: Trans. Date, Post Date, Description, Amount, Category
            const transDate = record['Trans. Date'];
            const description = record['Description'];
            const amountStr = record['Amount'];
            const category = record['Category'];

            // Validate required fields
            if (!transDate || !description || !amountStr) {
              errors.push({
                line: index + 2, // +1 for header, +1 for 0-index
                message: 'Missing required fields (Trans. Date, Description, or Amount)',
                severity: 'warning'
              });
              continue;
            }

            // Parse date (MM/DD/YYYY format)
            const date = parseCSVDate(transDate);
            if (!date) {
              errors.push({
                line: index + 2,
                field: 'Trans. Date',
                message: `Invalid date format: ${transDate}`,
                severity: 'error'
              });
              continue;
            }

            // Parse amount
            const amount = parseFloat(amountStr.replace(/,/g, ''));
            if (isNaN(amount)) {
              errors.push({
                line: index + 2,
                field: 'Amount',
                message: `Invalid amount: ${amountStr}`,
                severity: 'error'
              });
              continue;
            }

            // CSV convention: positive = debit, negative = credit
            // Normalize to: negative = debit, positive = credit.
            // `|| 0` collapses -0, which would otherwise be typed as a credit.
            const normalizedAmount = -amount || 0;
            // Zero counts as a debit: a $0.00 authorization is a charge, not a refund.
            const type: 'DEBIT' | 'CREDIT' = normalizedAmount <= 0 ? 'DEBIT' : 'CREDIT';

            const trimmedDescription = description.trim();
            const tupleKey = `${date}_${normalizedAmount}_${trimmedDescription}`;
            const occurrence = occurrences.get(tupleKey) ?? 0;
            occurrences.set(tupleKey, occurrence + 1);

            // Generate consistent ID
            const id = await generateTransactionId({
              date,
              amount: normalizedAmount,
              description: trimmedDescription,
              occurrence
            });

            transactions.push({
              id,
              date,
              description: trimmedDescription,
              amount: normalizedAmount,
              type,
              isExcluded: false,
              source: 'CSV',
              sourceFile: filename ? truncateFilename(filename) : undefined,
              isManuallyCategorized: false,
              // Store original category from CSV as memo for reference
              memo: category ? `Original category: ${category}` : undefined,
            });
          } catch (error) {
            errors.push({
              line: index + 2,
              message: `Error parsing row: ${error}`,
              severity: 'error'
            });
          }
        }

        if (transactions.length === 0 && data.length > 0) {
          errors.push({
            message: 'No valid transactions found in CSV file',
            severity: 'error'
          });
        }

        resolve({ transactions, errors });
      },
      error: (error: Error) => {
        errors.push({
          message: `Error parsing CSV file: ${error.message}`,
          severity: 'error'
        });
        resolve({ transactions: [], errors });
      }
    });
  });
}

/**
 * Parse an MM/DD/YYYY statement date into a "YYYY-MM-DD" calendar date.
 *
 * Out-of-range values are rejected rather than rolled over, so 13/45/2025 is an
 * error instead of silently becoming a date in 2026.
 */
export function parseCSVDate(dateStr: string): string | null {
  if (!dateStr) return null;

  // Expected format: MM/DD/YYYY
  const parts = dateStr.trim().split('/');
  if (parts.length !== 3) return null;
  if (!parts.every(part => /^\d+$/.test(part))) return null;

  const month = parseInt(parts[0], 10);
  const day = parseInt(parts[1], 10);
  const year = parseInt(parts[2], 10);

  return toCalendarDate(year, month, day);
}
