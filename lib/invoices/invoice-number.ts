import { sql, type SQL } from 'drizzle-orm';

/**
 * One invoice number sequence per calendar year: INV-2026-0001, INV-2026-0002 ...
 *
 * Every creator (quick-book finalize, web and mobile manual invoices, the
 * admin agent, booking invoice sync) allocates greatest stored suffix + 1 for
 * the year, never a row count. A count goes wrong as soon as any invoice row
 * below the top is deleted: count + 1 then names a number that still exists,
 * the unique index rejects it, and every later creation fails until the year
 * ends. Note: hard-deleting the year's top invoice frees its number, and the
 * next invoice takes it again (as before); voiding instead of deleting avoids that.
 */

/** Shared with lib/invoices/booking-invoice-sync.ts, so locked allocators queue on one lock. */
export const INVOICE_NUMBER_LOCK_KEY = 'booking-invoice-number-allocation';

/** Postgres name of the UNIQUE("invoice_number") constraint (drizzle/migrations/0001_fresh_sphinx.sql). */
export const INVOICE_NUMBER_UNIQUE_CONSTRAINT = 'invoices_invoice_number_unique';

/** Enough for a burst of simultaneous creators; each retry reads the new greatest number. */
export const INVOICE_NUMBER_MAX_ATTEMPTS = 8;

/** Suffixes longer than this are not ours (and would not fit a safe integer), so they are ignored. */
const MAX_SUFFIX_DIGITS = 15;

export interface InvoiceNumberRunner {
  execute: (query: SQL) => PromiseLike<unknown>;
}

export function invoiceNumberPrefix(now: Date = new Date()): string {
  return `INV-${now.getFullYear()}-`;
}

export function formatInvoiceNumber(prefix: string, sequence: number): string {
  return `${prefix}${String(sequence).padStart(4, '0')}`;
}

function resultRows(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

/**
 * The number after the greatest one stored this year. Archived and voided rows
 * keep their numbers; a deleted row in the middle leaves a gap, never a clash.
 */
export async function nextInvoiceNumber(runner: InvoiceNumberRunner, now: Date = new Date()): Promise<string> {
  const prefix = invoiceNumberPrefix(now);
  const pattern = `^${prefix}([0-9]{1,${MAX_SUFFIX_DIGITS}})$`;
  const result = await runner.execute(sql`
    SELECT COALESCE(MAX(SUBSTRING(invoice_number FROM ${pattern}::text)::bigint), 0) AS last_number
    FROM invoices
    WHERE invoice_number LIKE ${`${prefix}%`}::text AND invoice_number ~ ${pattern}::text
  `);
  const last = Number(resultRows(result)[0]?.last_number ?? 0);
  if (!Number.isSafeInteger(last) || last < 0) {
    throw new Error('Invoice numbering could not read the last invoice number.');
  }
  return formatInvoiceNumber(prefix, last + 1);
}

/**
 * Serialise allocation with every other locked allocator until the surrounding
 * transaction ends. Only meaningful inside a transaction.
 */
export async function lockInvoiceNumbering(runner: InvoiceNumberRunner): Promise<void> {
  await runner.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${INVOICE_NUMBER_LOCK_KEY}))`);
}

/** True when an error (or one it wraps, e.g. DrizzleQueryError.cause) is a duplicate invoice number. */
export function isInvoiceNumberConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; constraint?: unknown; detail?: unknown; cause?: unknown };
    if (candidate.code === '23505') {
      if (candidate.constraint === INVOICE_NUMBER_UNIQUE_CONSTRAINT) return true;
      return candidate.constraint == null
        && typeof candidate.detail === 'string'
        && candidate.detail.includes('(invoice_number)');
    }
    current = candidate.cause;
  }
  return false;
}

/**
 * Allocate the next number and create the invoice with it. If another creator
 * took the same number first, read the new greatest number and try again.
 *
 * Inside a transaction, `create` must run in a savepoint (tx.transaction) so a
 * duplicate does not abort the outer transaction.
 */
export async function createWithInvoiceNumber<T>(
  runner: InvoiceNumberRunner,
  create: (invoiceNumber: string) => Promise<T>,
  options: { now?: Date; maxAttempts?: number } = {},
): Promise<{ invoiceNumber: string; created: T }> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? INVOICE_NUMBER_MAX_ATTEMPTS);
  for (let attempt = 1; ; attempt += 1) {
    const invoiceNumber = await nextInvoiceNumber(runner, options.now ?? new Date());
    try {
      return { invoiceNumber, created: await create(invoiceNumber) };
    } catch (error) {
      if (attempt >= maxAttempts || !isInvoiceNumberConflict(error)) throw error;
    }
  }
}
