// Disposable PostgreSQL (PGlite): the real unique index, savepoints and advisory locks.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from '../db/schema';
import {
  createWithInvoiceNumber,
  formatInvoiceNumber,
  INVOICE_NUMBER_LOCK_KEY,
  INVOICE_NUMBER_UNIQUE_CONSTRAINT,
  invoiceNumberPrefix,
  isInvoiceNumberConflict,
  lockInvoiceNumbering,
  nextInvoiceNumber,
} from '../invoices/invoice-number';

const pg = new PGlite();
const db = drizzle(pg, { schema });
const NOW = new Date('2026-06-01T08:00:00Z');

function invoiceRow(invoiceNumber: string) {
  return {
    invoiceNumber, status: 'issued', customerName: 'Isolated customer', customerEmail: 'customer@isolated.invalid',
    companyName: 'Tyre Rescue', companyAddress: 'Isolated garage', companyPhone: '0000', companyEmail: 'garage@isolated.invalid',
    issueDate: NOW, dueDate: NOW, subtotal: '10.00', vatAmount: '0.00', totalAmount: '10.00',
  };
}

async function storedNumbers(): Promise<string[]> {
  const rows = await db.select({ n: schema.invoices.invoiceNumber }).from(schema.invoices);
  return rows.map((row) => row.n).sort();
}

beforeAll(async () => {
  const dialect = new PgDialect();
  const { name, columns } = getTableConfig(schema.invoices);
  const definitions = columns.map((column) => {
    let defaultSql = '';
    if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
      ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
      : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
  });
  await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  // The production constraint (drizzle/migrations/0001_fresh_sphinx.sql).
  await pg.exec(`ALTER TABLE invoices ADD CONSTRAINT ${INVOICE_NUMBER_UNIQUE_CONSTRAINT} UNIQUE (invoice_number)`);
}, 30_000);
beforeEach(async () => { await pg.exec('TRUNCATE invoices'); });
afterAll(async () => { await pg.close(); });

describe('invoice number format', () => {
  it('uses one yearly prefix and at least four digits', () => {
    expect(invoiceNumberPrefix(NOW)).toBe('INV-2026-');
    expect(formatInvoiceNumber('INV-2026-', 7)).toBe('INV-2026-0007');
    expect(formatInvoiceNumber('INV-2026-', 12345)).toBe('INV-2026-12345');
  });
});

describe('nextInvoiceNumber', () => {
  it('starts the year at 0001', async () => {
    expect(await nextInvoiceNumber(db, NOW)).toBe('INV-2026-0001');
  });

  it('continues after the greatest number, so a deleted invoice leaves a gap instead of a clash', async () => {
    // A row count would say 2 and offer INV-2026-0003, which already exists.
    await db.insert(schema.invoices).values([invoiceRow('INV-2026-0001'), invoiceRow('INV-2026-0003')]);
    expect(await nextInvoiceNumber(db, NOW)).toBe('INV-2026-0004');
  });

  it('ignores other years, other formats and suffixes too long to be ours', async () => {
    await db.insert(schema.invoices).values([
      invoiceRow('INV-2025-0950'), invoiceRow('INV-2026-0002'), invoiceRow('INV-2026-DRAFT'),
      invoiceRow('INV-TR-12345'), invoiceRow('INV-2026-1234567890123456'),
    ]);
    expect(await nextInvoiceNumber(db, NOW)).toBe('INV-2026-0003');
  });

  it('counts archived and cancelled invoices, which keep their numbers', async () => {
    await db.insert(schema.invoices).values([{ ...invoiceRow('INV-2026-0005'), status: 'cancelled', archivedAt: NOW }]);
    expect(await nextInvoiceNumber(db, NOW)).toBe('INV-2026-0006');
  });
});

describe('isInvoiceNumberConflict', () => {
  it('recognises a duplicate invoice number, raw or wrapped by drizzle', async () => {
    await db.insert(schema.invoices).values(invoiceRow('INV-2026-0001'));
    const error = await db.insert(schema.invoices).values(invoiceRow('INV-2026-0001')).then(() => null, (caught: unknown) => caught);
    expect(error).toBeTruthy();
    expect(isInvoiceNumberConflict(error)).toBe(true);
    const raw = error instanceof DrizzleQueryError ? error.cause : error;
    expect(isInvoiceNumberConflict(raw)).toBe(true);
    expect(isInvoiceNumberConflict(new DrizzleQueryError('insert', [], raw as Error))).toBe(true);
  });

  it('does not treat other failures as a number clash', () => {
    expect(isInvoiceNumberConflict(null)).toBe(false);
    expect(isInvoiceNumberConflict(new Error('network'))).toBe(false);
    expect(isInvoiceNumberConflict({ code: '23505', constraint: 'invoices_pkey' })).toBe(false);
    expect(isInvoiceNumberConflict({ code: '23503', constraint: INVOICE_NUMBER_UNIQUE_CONSTRAINT })).toBe(false);
    expect(isInvoiceNumberConflict({ code: '23505', detail: 'Key (invoice_number)=(INV-2026-0001) already exists.' })).toBe(true);
  });
});

describe('createWithInvoiceNumber', () => {
  const insertDraft = (candidate: string) => db.insert(schema.invoices).values(invoiceRow(candidate)).returning({ id: schema.invoices.id });

  it('creates with the next number and reports it', async () => {
    await db.insert(schema.invoices).values(invoiceRow('INV-2026-0009'));
    const result = await createWithInvoiceNumber(db, insertDraft, { now: NOW });
    expect(result.invoiceNumber).toBe('INV-2026-0010');
    expect(result.created).toHaveLength(1);
  });

  it('gives simultaneous creators distinct numbers instead of failing', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => createWithInvoiceNumber(db, insertDraft, { now: NOW })));
    expect(results.map((result) => result.invoiceNumber).sort()).toEqual([
      'INV-2026-0001', 'INV-2026-0002', 'INV-2026-0003', 'INV-2026-0004', 'INV-2026-0005', 'INV-2026-0006',
    ]);
    expect(await storedNumbers()).toHaveLength(6);
  });

  it('retries a clash with the next free number', async () => {
    let calls = 0;
    const result = await createWithInvoiceNumber(db, async (candidate) => {
      calls += 1;
      // Another creator takes the number between our read and our insert.
      if (calls === 1) await db.insert(schema.invoices).values(invoiceRow(candidate));
      return insertDraft(candidate);
    }, { now: NOW });
    expect(calls).toBe(2);
    expect(result.invoiceNumber).toBe('INV-2026-0002');
    expect(await storedNumbers()).toEqual(['INV-2026-0001', 'INV-2026-0002']);
  });

  it('stops after the attempt limit and does not retry other errors', async () => {
    let clashes = 0;
    await expect(createWithInvoiceNumber(db, async (candidate) => {
      clashes += 1;
      await db.insert(schema.invoices).values(invoiceRow(candidate));
      return insertDraft(candidate);
    }, { now: NOW, maxAttempts: 3 })).rejects.toSatisfy(isInvoiceNumberConflict);
    expect(clashes).toBe(3);

    let failures = 0;
    await expect(createWithInvoiceNumber(db, async () => {
      failures += 1;
      throw new Error('stock commit failed');
    }, { now: NOW })).rejects.toThrow('stock commit failed');
    expect(failures).toBe(1);
  });

  it('inside a transaction, a clash rolls back only its savepoint and the transaction still commits', async () => {
    const created = await db.transaction(async (tx) => {
      await lockInvoiceNumbering(tx);
      let calls = 0;
      const result = await createWithInvoiceNumber(tx, async (candidate) => {
        calls += 1;
        // An unlocked creator wins this number inside the same window.
        if (calls === 1) await tx.insert(schema.invoices).values(invoiceRow(candidate));
        return tx.transaction(async (savepoint) => savepoint.insert(schema.invoices).values(invoiceRow(candidate)).returning({ id: schema.invoices.id }));
      }, { now: NOW });
      expect(calls).toBe(2);
      return result.invoiceNumber;
    });
    expect(created).toBe('INV-2026-0002');
    expect(await storedNumbers()).toEqual(['INV-2026-0001', 'INV-2026-0002']);
  });
});

describe('every invoice creator uses the shared allocator', () => {
  const root = join(__dirname, '..', '..');
  const read = (path: string) => readFileSync(join(root, path), 'utf8');

  it('no creator numbers invoices by counting rows', () => {
    for (const path of [
      'app/api/admin/quick-book/[id]/finalize/route.ts',
      'app/api/admin/invoices/route.ts',
      'app/api/mobile/admin/invoices/route.ts',
      'lib/ai/admin-agent/invoice-parser.ts',
    ]) {
      const source = read(path);
      expect(source, path).toContain('@/lib/invoices/invoice-number');
      expect(source, path).not.toMatch(/padStart\(4/);
      expect(source, path).not.toMatch(/INV-\$\{/);
    }
  });

  it('booking invoice sync queues on the same lock', () => {
    const source = read('lib/invoices/booking-invoice-sync.ts');
    expect(source).toContain('[INVOICE_NUMBER_LOCK_KEY]');
    expect(INVOICE_NUMBER_LOCK_KEY).toBe('booking-invoice-number-allocation');
  });
});
