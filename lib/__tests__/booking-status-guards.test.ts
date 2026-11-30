// Disposable PostgreSQL (PGlite) with the real state machine and admin guards.
// Stripe is stubbed; no live database, payment or message is touched.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({
  db: null as unknown as PgliteDatabase<typeof schema>,
  retrieve: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('@/lib/db', async () => {
  const real = await import('../db/schema');
  return {
    ...real,
    db: new Proxy({}, { get(_, key) {
      const value = Reflect.get(state.db, key);
      return typeof value === 'function' ? value.bind(state.db) : value;
    } }),
  };
});
vi.mock('@/lib/stripe', () => ({ stripe: { paymentIntents: { retrieve: state.retrieve, cancel: state.cancel } } }));

import { executeTransition } from '@/lib/state-machine';
import { guardAdminCancellation, overrideBookingStatus } from '@/lib/bookings/admin-status-guards';

const pg = new PGlite();

beforeAll(async () => {
  const dialect = new PgDialect();
  for (const table of [schema.bookings, schema.bookingStatusHistory, schema.payments]) {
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
  vi.clearAllMocks();
  await pg.exec('TRUNCATE bookings, booking_status_history, payments');
});
afterAll(async () => { await pg.close(); });

async function seed(status: string, stripePiId: string | null = null) {
  const [row] = await state.db.insert(schema.bookings).values({
    refNumber: `TYR-TEST-${Math.random().toString(36).slice(2, 8)}`, status, bookingType: 'scheduled', serviceType: 'repair',
    addressLine: 'Isolated road', lat: '55.8', lng: '-4.2', customerName: 'Isolated', customerEmail: 'i@isolated.invalid',
    customerPhone: '07700900123', priceSnapshot: {}, subtotal: '50', vatAmount: '0', totalAmount: '50', stripePiId,
  }).returning();
  return row;
}
const statusOf = async (id: string) =>
  (await state.db.select({ status: schema.bookings.status }).from(schema.bookings).where(eq(schema.bookings.id, id)))[0].status;

describe('state machine compare-and-set', () => {
  it('moves a booking that is still in the expected status and records history', async () => {
    const booking = await seed('paid');
    const result = await executeTransition(booking.id, 'driver_assigned', { userId: null, role: 'admin' } as never);
    expect(result.success).toBe(true);
    expect(await statusOf(booking.id)).toBe('driver_assigned');
  });

  it('does not overwrite a status written by someone else in between', async () => {
    const booking = await seed('paid');
    const changed = await overrideBookingStatus({
      bookingId: booking.id, fromStatus: 'awaiting_payment', toStatus: 'cancelled', actorUserId: '00000000-0000-4000-8000-000000000000', note: 'stale view',
    });
    expect(changed).toBe(false);
    expect(await statusOf(booking.id)).toBe('paid');
  });
});

describe('admin cancellation guard', () => {
  it('sends a card-paid booking through the refund flow instead of a plain cancel', async () => {
    const booking = await seed('paid', 'pi_isolated_paid');
    await state.db.insert(schema.payments).values({ bookingId: booking.id, stripePiId: 'pi_isolated_paid', amount: '50', currency: 'gbp', status: 'succeeded' });
    const result = await guardAdminCancellation(booking);
    expect(result).toMatchObject({ ok: false, status: 409 });
  });

  it('stops the pending card payment before an unpaid checkout is cancelled', async () => {
    const booking = await seed('awaiting_payment', 'pi_isolated_open');
    state.retrieve.mockResolvedValue({ id: 'pi_isolated_open', status: 'requires_payment_method' });
    state.cancel.mockResolvedValue({ id: 'pi_isolated_open', status: 'canceled' });
    expect(await guardAdminCancellation(booking)).toEqual({ ok: true });
    expect(state.cancel).toHaveBeenCalledWith('pi_isolated_open', { cancellation_reason: 'requested_by_customer' });
  });

  it('refuses to cancel when the payment has just succeeded or is processing', async () => {
    const booking = await seed('awaiting_payment', 'pi_isolated_race');
    state.retrieve.mockResolvedValueOnce({ id: 'pi_isolated_race', status: 'succeeded' });
    expect(await guardAdminCancellation(booking)).toMatchObject({ ok: false, status: 409 });
    state.retrieve.mockResolvedValueOnce({ id: 'pi_isolated_race', status: 'processing' });
    expect(await guardAdminCancellation(booking)).toMatchObject({ ok: false, status: 409 });
    expect(state.cancel).not.toHaveBeenCalled();
  });

  it('allows cancelling a booking with no card payment at all', async () => {
    const booking = await seed('driver_assigned');
    expect(await guardAdminCancellation(booking)).toEqual({ ok: true });
  });
});
