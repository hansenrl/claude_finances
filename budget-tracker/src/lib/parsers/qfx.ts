import type { Transaction, ParseError } from '../../types';
import { generateTransactionId, truncateFilename, toCalendarDate } from '../utils';

/**
 * A node in a parsed OFX document.
 *
 * OFX is SGML, not XML: leaf elements usually omit their closing tag, but some
 * institutions emit them. Rather than rewriting the document into XML and
 * handing it to DOMParser — which forces us to escape text we do not control,
 * and to guess up front which tags are containers — we read the tag stream
 * directly. Text is never re-serialized, so `&`, `<` and quotes inside merchant
 * names are inert, and a node is a container purely by virtue of having
 * children.
 */
interface OfxNode {
  tag: string;
  text: string;
  children: OfxNode[];
}

export async function parseQFX(content: string, filename?: string): Promise<{
  transactions: Transaction[];
  errors: ParseError[];
}> {
  const errors: ParseError[] = [];
  const transactions: Transaction[] = [];

  try {
    const root = parseOFX(content);

    // Extract account ID (bank or credit card statement)
    const acctFrom = findFirst(root, 'BANKACCTFROM') || findFirst(root, 'CCACCTFROM');
    const accountId = acctFrom ? childText(acctFrom, 'ACCTID') : undefined;

    // Get all transactions
    const stmtTrnNodes = findAll(root, 'STMTTRN');

    if (stmtTrnNodes.length === 0) {
      errors.push({
        message: 'No transactions found in QFX file',
        severity: 'warning'
      });
      return { transactions, errors };
    }

    // Counts of identical date/amount/description tuples seen so far, used to
    // keep IDs distinct when a statement has no FITID to key on.
    const occurrences = new Map<string, number>();

    for (const txnNode of stmtTrnNodes) {
      try {
        const dtPosted = childText(txnNode, 'DTPOSTED') || '';
        const trnAmt = childText(txnNode, 'TRNAMT') || '';
        const fitId = childText(txnNode, 'FITID') || undefined;
        const name = childText(txnNode, 'NAME') || 'Unknown';
        const memo = childText(txnNode, 'MEMO') || undefined;

        // Parse date
        const date = parseOFXDate(dtPosted);
        if (!date) {
          errors.push({
            field: 'DTPOSTED',
            message: `Invalid date format: ${dtPosted}`,
            severity: 'error'
          });
          continue;
        }

        // Parse amount
        const amount = parseFloat(trnAmt);
        if (isNaN(amount)) {
          errors.push({
            field: 'TRNAMT',
            message: `Invalid amount: ${trnAmt}`,
            severity: 'error'
          });
          continue;
        }

        // Decode HTML entities in merchant name
        const description = decodeHTMLEntities(name);

        const tupleKey = `${date}_${amount}_${description}`;
        const occurrence = occurrences.get(tupleKey) ?? 0;
        occurrences.set(tupleKey, occurrence + 1);

        // Generate consistent ID
        const id = await generateTransactionId({
          date,
          amount,
          description,
          accountId,
          fitId,
          occurrence
        });

        // Normalize transaction type: negative amounts are debits (expenses).
        // Zero counts as a debit: a $0.00 authorization is a charge, not a refund.
        const normalizedType = amount <= 0 ? 'DEBIT' : 'CREDIT';

        transactions.push({
          id,
          date,
          description,
          amount, // QFX: negative = debit, positive = credit (already normalized)
          type: normalizedType,
          isExcluded: false,
          source: 'QFX',
          sourceFile: filename ? truncateFilename(filename) : undefined,
          accountId,
          transactionId: fitId,
          memo,
          isManuallyCategorized: false,
        });
      } catch (error) {
        errors.push({
          message: `Error parsing transaction: ${error}`,
          severity: 'error'
        });
      }
    }

    if (transactions.length === 0 && stmtTrnNodes.length > 0) {
      errors.push({
        message: 'No valid transactions found in QFX file',
        severity: 'error'
      });
    }

  } catch (error) {
    errors.push({
      message: `Error parsing QFX file: ${error instanceof Error ? error.message : error}`,
      severity: 'error'
    });
  }

  return { transactions, errors };
}

/**
 * Parse an OFX document into a node tree, starting at the <OFX> tag. Anything
 * before it is the plain-text header and is ignored.
 */
function parseOFX(content: string): OfxNode {
  const start = content.search(/<OFX>/i);
  if (start === -1) {
    throw new Error('Invalid OFX file: <OFX> tag not found');
  }

  const sgml = content.substring(start);
  const root: OfxNode = { tag: 'ROOT', text: '', children: [] };
  const stack: OfxNode[] = [root];
  const current = () => stack[stack.length - 1];

  let i = 0;
  while (i < sgml.length) {
    const open = sgml.indexOf('<', i);

    // Text run up to the next tag belongs to the innermost open node.
    if (open === -1) {
      current().text += sgml.substring(i);
      break;
    }
    if (open > i) {
      current().text += sgml.substring(i, open);
    }

    const close = sgml.indexOf('>', open);
    if (close === -1) {
      // Trailing '<' with no matching '>': treat the remainder as text.
      current().text += sgml.substring(open);
      break;
    }

    const raw = sgml.substring(open + 1, close).trim();
    i = close + 1;

    // Skip processing instructions, declarations and comments (<?xml ...?>).
    if (raw.startsWith('?') || raw.startsWith('!')) {
      continue;
    }

    if (raw.startsWith('/')) {
      // Closing tag: unwind to the innermost matching open node. Leaf elements
      // whose closing tag was omitted are popped along the way. A closing tag
      // with no match open (stray or already closed) is ignored.
      const tag = raw.substring(1).trim().toUpperCase();
      for (let depth = stack.length - 1; depth > 0; depth--) {
        if (stack[depth].tag === tag) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }

    // Opening tag. Attributes are not used by OFX transaction data; keep only
    // the tag name.
    const selfClosing = raw.endsWith('/');
    const tag = raw.split(/[\s/]/)[0].toUpperCase();
    if (!tag) {
      continue;
    }

    // A node that already holds text and has no children is a leaf whose
    // closing tag was omitted, so the tag now opening is its sibling, not its
    // child. This replaces the old hardcoded list of container tag names.
    if (stack.length > 1 && current().children.length === 0 && current().text.trim() !== '') {
      stack.pop();
    }

    const node: OfxNode = { tag, text: '', children: [] };
    current().children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root;
}

/** Depth-first search for the first descendant with the given tag. */
function findFirst(node: OfxNode, tag: string): OfxNode | undefined {
  for (const child of node.children) {
    if (child.tag === tag) return child;
    const found = findFirst(child, tag);
    if (found) return found;
  }
  return undefined;
}

/** All descendants with the given tag, in document order. */
function findAll(node: OfxNode, tag: string): OfxNode[] {
  const matches: OfxNode[] = [];
  for (const child of node.children) {
    if (child.tag === tag) {
      matches.push(child);
    } else {
      matches.push(...findAll(child, tag));
    }
  }
  return matches;
}

/** Trimmed text of the first direct child with the given tag. */
function childText(node: OfxNode, tag: string): string | undefined {
  const child = node.children.find(c => c.tag === tag);
  const text = child?.text.trim();
  return text ? text : undefined;
}

/**
 * Parse an OFX timestamp into a "YYYY-MM-DD" calendar date.
 *
 * Handles YYYYMMDD, YYYYMMDDHHMMSS, YYYYMMDDHHMMSS[OFFSET:TZ] and
 * YYYYMMDDHHMMSS.mmm. Only the date part is kept: a statement date is a
 * calendar day, and building a Date here is what previously made QFX imports
 * land a day early for anyone west of UTC.
 */
export function parseOFXDate(dateStr: string): string | null {
  if (!dateStr) return null;

  const cleaned = dateStr.trim().split('[')[0].split('.')[0];
  if (!/^\d{8}/.test(cleaned)) return null;

  const year = parseInt(cleaned.substring(0, 4), 10);
  const month = parseInt(cleaned.substring(4, 6), 10);
  const day = parseInt(cleaned.substring(6, 8), 10);

  return toCalendarDate(year, month, day);
}

function decodeHTMLEntities(text: string): string {
  const entities: Record<string, string> = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&apos;': "'",
    '&#39;': "'",
  };

  return text.replace(/&[a-z0-9#]+;/gi, (match) => entities[match.toLowerCase()] || match);
}
