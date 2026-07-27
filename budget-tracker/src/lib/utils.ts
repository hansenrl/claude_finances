// Generate a unique ID using timestamp and random number
export function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

// Fields that identify a transaction. Two transactions are the same one if and
// only if these produce the same key.
export interface TransactionIdentity {
  date: string; // "YYYY-MM-DD"
  amount: number;
  description: string;
  accountId?: string;
  // Bank-assigned unique ID (QFX FITID). Authoritative when present: it stays
  // stable across re-downloads and distinguishes charges that are otherwise
  // identical.
  fitId?: string;
  // Fallback discriminator for sources without a bank ID (CSV): the number of
  // preceding rows in the same file with an identical date/amount/description.
  // Deterministic for a given file, so re-importing it reproduces the same IDs,
  // while two identical same-day charges still get distinct IDs.
  occurrence?: number;
}

function identityKey(identity: TransactionIdentity): string {
  const { date, amount, description, accountId, fitId, occurrence } = identity;
  if (fitId) {
    return `fitid_${accountId || ''}_${fitId}`;
  }
  return `${date}_${amount}_${description}_${accountId || ''}_${occurrence ?? 0}`;
}

async function hashKey(key: string): Promise<string> {
  // Use crypto API if available (modern browsers)
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoder = new TextEncoder();
    const data = encoder.encode(key);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  // Fallback to simple hash
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    const char = key.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

// Generate a transaction fingerprint that is stable across sessions and
// re-imports, and distinct for distinct transactions.
export async function generateTransactionId(
  identity: TransactionIdentity
): Promise<string> {
  return hashKey(identityKey(identity));
}

// Format currency
export function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(amount);
}

// Format a "YYYY-MM-DD" calendar date for display. The parts are fed to the
// local Date constructor so the rendered day always matches the stored one.
export function formatDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(new Date(year, month - 1, day));
}

// Month bucket ("2025-01") for a "YYYY-MM-DD" calendar date.
export function toMonthKey(date: string): string {
  return date.slice(0, 7);
}

// Timestamp for a calendar date, for interval arithmetic only. Fixed to UTC so
// differences are exact whole days regardless of the local timezone or DST.
export function dateToTimestamp(date: string): number {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

// Format a calendar date from its parts, validating that the day actually
// exists in that month. Returns null for anything out of range, so callers do
// not silently accept rollovers like 2025-13-45.
export function toCalendarDate(
  year: number,
  month: number,
  day: number
): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) {
    return null;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) {
    return null;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

// Restrict transactions to a time window. Start is inclusive, end exclusive.
// Both the filter bounds and transaction dates are "YYYY-MM-DD", so this is a
// plain string comparison with no timezone involved. Shared by the global
// filter and the category breakdown so the two cannot drift apart.
export function filterByTimeWindow<T extends { date: string }>(
  transactions: T[],
  filter: { enabled: boolean; startDate: string | null; endDate: string | null }
): T[] {
  if (!filter.enabled || !filter.startDate || !filter.endDate) {
    return transactions;
  }
  const { startDate, endDate } = filter;
  return transactions.filter(t => t.date >= startDate && t.date < endDate);
}

// Download a blob as a file
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Truncate filename for display (keep last 20 chars with extension)
export function truncateFilename(filename: string, maxLength: number = 20): string {
  if (filename.length <= maxLength) {
    return filename;
  }

  // Get extension
  const lastDotIndex = filename.lastIndexOf('.');
  const extension = lastDotIndex !== -1 ? filename.substring(lastDotIndex) : '';
  const nameWithoutExt = lastDotIndex !== -1 ? filename.substring(0, lastDotIndex) : filename;

  // Calculate how much of the name we can keep
  const availableLength = maxLength - extension.length - 3; // -3 for "..."

  if (availableLength <= 0) {
    return '...' + extension;
  }

  // Take the last N characters of the filename (more useful for date-stamped files)
  const truncatedName = nameWithoutExt.substring(nameWithoutExt.length - availableLength);
  return '...' + truncatedName + extension;
}
