// Disposable PostgreSQL (PGlite) and the real slot-occupancy code; no live database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({ db: null as unknown as PgliteDatabase<typeof schema> }));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get(_, key) {
  const value = Reflect.get(state.db, key);
  return typeof value === 'function' ? value.bind(state.db) : value;
} }) }));

import { validateScheduledSlotForBooking } from '@/lib/availability';

const pg = new PGlite();
const slotDate = '2030-06-04';
// 10:00 Europe/London in June (BST) is 09:00 UTC.
const appointment = new Date('2030-06-04T09:00:00Z');

beforeAll(async () => {
  const dialect = new PgDialect();
  for (const table of [schema.bookings, schema.availabilitySlots, schema.paymentEvents]) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map((column) => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  state.db = drizzle(pg, { schema });
}, 30_000);

beforeEach(async () => {
  await pg.exec('TRUNCATE bookings, availability_slots, payment_events');
  await state.db.insert(schema.availabilitySlots).values({
    date: slotDate, timeStart: '10:00', timeEnd: '11:00', maxBookings: 1, active: true,
  });
});
afterAll(async () => { await pg.close(); });

async function seedBooking(options: { status: string; ageMinutes: number; publicCheckout: boolean }) {
  const createdAt = new Date(Date.now() - options.ageMinutes * 60_000);
  const [row] = await state.db.insert(schema.bookings).values({
    refNumber: `TYR-TEST-${Math.random().toString(36).slice(2, 8)}`,
    status: options.status, bookingType: 'scheduled', scheduledAt: appointment, serviceType: 'repair',
    addressLine: 'Isolated road', lat: '55.8', lng: '-4.2', customerName: 'Isolated', customerEmail: 'i@isolated.invalid',
    customerPhone: '07700900123', priceSnapshot: {}, subtotal: '50', vatAmount: '0', totalAmount: '50',
    createdAt, updatedAt: createdAt,
  }).returning({ id: schema.bookings.id });
  if (options.publicCheckout) {
    await state.db.insert(schema.paymentEvents).values({
      bookingId: row.id, eventType: 'link_created', source: 'public_booking', status: 'pending',
    });
  }
}

describe('slot occupancy for unpaid website checkouts', () => {
  it('a fresh unpaid website checkout still holds the slot', async () => {
    await seedBooking({ status: 'awaiting_payment', ageMinutes: 10, publicCheckout: true });
    const result = await validateScheduledSlotForBooking(appointment);
    expect(result).toMatchObject({ ok: false, code: 'SLOT_FULL' });
  });

  it('a lapsed unpaid website checkout no longer blocks the slot', async () => {
    await seedBooking({ status: 'awaiting_payment', ageMinutes: 90, publicCheckout: true });
    const result = await validateScheduledSlotForBooking(appointment);
    expect(result.ok).toBe(true);
  });

  it('an old unpaid admin booking (no website checkout) keeps its slot', async () => {
    await seedBooking({ status: 'awaiting_payment', ageMinutes: 600, publicCheckout: false });
    const result = await validateScheduledSlotForBooking(appointment);
    expect(result).toMatchObject({ ok: false, code: 'SLOT_FULL' });
  });

  it('paid and deposit-paid bookings always hold the slot', async () => {
    for (const status of ['paid', 'deposit_paid']) {
      await pg.exec('TRUNCATE bookings, payment_events');
      await seedBooking({ status, ageMinutes: 600, publicCheckout: true });
      const result = await validateScheduledSlotForBooking(appointment);
      expect(result, status).toMatchObject({ ok: false, code: 'SLOT_FULL' });
    }
  });
});
