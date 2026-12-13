// Disposable PostgreSQL (PGlite) running the real state machine, admin status
// guards, driver status route, manual-payment route, stock service, city-stock
// mirror and admin-notification writer.
// No live database, Stripe, push or email is touched.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({
  db: null as unknown as PgliteDatabase<typeof import('../db/schema')>,
  pg: null as unknown,
  /** Pooled connections asked for (the stock service opens one per call). */
  connects: 0,
  /** How many of the next connection attempts fail outright. */
  failConnects: 0,
  /** Failed connection attempts time out (the faked clock moves on 9s) instead of failing at once. */
  slowFailures: false,
  /** Drop the connection once, in the middle of the stock deduction. */
  failDeductionOnce: false,
  /** How many of the next reads through `db` fail. */
  failSelects: 0,
  queue: Promise.resolve() as Promise<void>,
  webPush: vi.fn(async () => {}),
  emailAlert: vi.fn(async () => {}),
  customerPush: vi.fn(async () => true),
}));

vi.mock('@/lib/db', async () => {
  const real = await import('../db/schema');
  return {
    ...real,
    db: new Proxy({}, { get(_, key) {
      if (key === 'select' && state.failSelects > 0) {
        state.failSelects -= 1;
        return () => { throw new Error('simulated read failure'); };
      }
      const value = Reflect.get(state.db, key);
      return typeof value === 'function' ? value.bind(state.db) : value;
    } }),
  };
});

// The stock service and manual payments open their own pooled connection.
// PGlite is one session, so connections are handed out one at a time, the way
// the booking row lock serialises real ones.
vi.mock('@neondatabase/serverless', () => ({
  neon: vi.fn(() => vi.fn()),
  Pool: vi.fn(function MockPool() {
    return {
      connect: async () => {
        state.connects += 1;
        if (state.failConnects > 0) {
          state.failConnects -= 1;
          if (state.slowFailures) vi.setSystemTime(Date.now() + 9_000);
          throw new Error('simulated connection failure');
        }
        let free!: () => void;
        const previous = state.queue;
        state.queue = new Promise<void>((resolve) => { free = resolve; });
        await previous;
        return {
          query: async (text: string, params?: unknown[]) => {
            if (state.failDeductionOnce && text.includes('SET stock_new = stock_new - $1')) {
              state.failDeductionOnce = false;
              throw new Error('simulated dropped connection');
            }
            return (state.pg as PGlite).query(text, params as unknown[]);
          },
          release: () => free(),
        };
      },
      end: async () => {},
    };
  }),
}));

vi.mock('@/lib/stripe', () => ({ stripe: { paymentIntents: { retrieve: vi.fn(), cancel: vi.fn() } } }));
vi.mock('@/lib/integrations/tyrerepair-stock-notify', () => ({ fireTyrerepairStockChanged: vi.fn() }));
// The notification row is written for real; only the outside world is stubbed.
vi.mock('@/lib/notifications/send-web-push', () => ({ sendWebPushToAll: state.webPush }));
vi.mock('@/lib/notifications/send-admin-email-alert', () => ({ sendAdminEmailAlert: state.emailAlert }));
vi.mock('@/lib/notifications/customer-push', () => ({ notifyCustomerBookingStatus: state.customerPush }));
vi.mock('@/lib/notifications/driver-push', () => ({ sendDriverPushNotification: vi.fn(async () => {}) }));
vi.mock('@/lib/notifications/admin-status-push', () => ({ sendAdminStatusUpdatePush: vi.fn(async () => {}) }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: vi.fn(async () => {}) }));
vi.mock('@/lib/email/templates', () => ({ jobComplete: () => ({ subject: 's', html: 'h', sender: 'x' }) }));
vi.mock('@/lib/invoices/booking-invoice-sync', () => ({ synchronizeBookingInvoices: vi.fn(async () => {}) }));

const STAFF = '10000000-0000-4000-8000-000000000001';
const DRIVER_USER = '10000000-0000-4000-8000-000000000002';
const DRIVER = '30000000-0000-4000-8000-000000000001';
const GLASGOW = '20000000-0000-4000-8000-000000000001';

vi.mock('@/lib/auth', () => ({
  requireDriverMobile: async () => ({ user: { id: '10000000-0000-4000-8000-000000000002' }, driverId: '30000000-0000-4000-8000-000000000001' }),
  requireAdminMobile: async () => ({ user: { id: '10000000-0000-4000-8000-000000000001' } }),
}));

import { executeTransition } from '@/lib/state-machine';
import { overrideBookingStatus } from '@/lib/bookings/admin-status-guards';
import {
  restoreStockForClosedBooking,
  settleBookingStock,
  settleBookingStockOnStatus,
} from '@/lib/inventory/booking-stock-settlement';
import { PATCH as driverStatus } from '@/app/api/driver/jobs/[ref]/status/route';
import { POST as manualPayment } from '@/app/api/mobile/admin/bookings/[ref]/manual-payment/route';

const pg = new PGlite();
const tyre = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query(text, params)).rows as T[];
}

beforeAll(async () => {
  state.pg = pg;
  await pg.exec(`
    CREATE TYPE notification_severity AS ENUM ('info','success','warning','critical');
    CREATE TABLE users (id uuid PRIMARY KEY);
    INSERT INTO users VALUES ('${STAFF}'), ('${DRIVER_USER}');
  `);
  // Tables the code under test reads and writes through drizzle: built from
  // the real schema, so a renamed or missing column fails here.
  const dialect = new PgDialect();
  for (const table of [
    schema.bookings, schema.bookingStatusHistory, schema.bookingTyres, schema.tyreProducts,
    schema.inventoryMovements, schema.inventoryReservations, schema.adminNotifications,
    schema.payments, schema.paymentEvents, schema.drivers,
  ]) {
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
  // The Stock app's per-city counter, with the constraints the mirror relies on.
  await pg.exec(`
    CREATE TABLE stock_cities (
      id uuid PRIMARY KEY, name text, is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE stock_inventory_balances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      city_id uuid NOT NULL REFERENCES stock_cities(id),
      tyre_product_id uuid NOT NULL REFERENCES tyre_products(id),
      current_stock int NOT NULL DEFAULT 0 CHECK (current_stock >= 0),
      reserved_stock int NOT NULL DEFAULT 0,
      ordered_stock int NOT NULL DEFAULT 0,
      min_stock int NOT NULL DEFAULT 0,
      target_stock int NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT NOW(),
      updated_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX stock_inventory_balances_city_product_unique
      ON stock_inventory_balances (city_id, tyre_product_id);
    CREATE TYPE stock_sale_channel AS ENUM ('GARAGE','EMERGENCY_CALL_OUT');
    CREATE TYPE stock_movement_type AS ENUM ('RECEIVED','SALE','SALE_REVERSAL','RETURN','DAMAGED','CORRECTION');
    CREATE TABLE stock_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      city_id uuid NOT NULL REFERENCES stock_cities(id),
      tyre_product_id uuid NOT NULL REFERENCES tyre_products(id),
      movement_type stock_movement_type NOT NULL,
      quantity_delta int NOT NULL CHECK (quantity_delta != 0),
      previous_balance int NOT NULL CHECK (previous_balance >= 0),
      resulting_balance int NOT NULL CHECK (resulting_balance >= 0),
      actor_user_id uuid REFERENCES users(id),
      shift_id uuid, booking_id uuid REFERENCES bookings(id), sale_channel stock_sale_channel,
      reverses_movement_id uuid REFERENCES stock_movements(id), idempotency_key varchar(200) UNIQUE,
      reason text, note text,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      occurred_at timestamptz NOT NULL DEFAULT NOW(),
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX stock_movements_reverses_unique_idx ON stock_movements (reverses_movement_id) WHERE reverses_movement_id IS NOT NULL;
  `);
  state.db = drizzle(pg, { schema });
}, 30_000);

beforeEach(async () => {
  vi.clearAllMocks();
  state.connects = 0;
  state.failConnects = 0;
  state.slowFailures = false;
  state.failDeductionOnce = false;
  state.failSelects = 0;
  await pg.exec(`
    TRUNCATE stock_movements, stock_inventory_balances, stock_cities, admin_notifications, inventory_movements,
      inventory_reservations, booking_tyres, booking_status_history, payment_events, payments, drivers, bookings, tyre_products;
    INSERT INTO stock_cities (id, name, created_at) VALUES ('${GLASGOW}', 'Glasgow', '2026-01-01');
  `);
});

afterAll(async () => { await pg.close(); });

/** A 205/55R<n> tyre holding `stock` on both counters. */
async function addTyre(n: number, stock: number) {
  await state.db.insert(schema.tyreProducts).values({
    id: tyre(n), brand: 'Budget', pattern: 'Economy', width: 205, aspect: 55, rim: n,
    sizeDisplay: `205/55R${n}`, season: 'summer', slug: `budget-economy-${n}`, stockNew: stock,
  });
  await pg.query(
    'INSERT INTO stock_inventory_balances (city_id, tyre_product_id, current_stock) VALUES ($1, $2, $3)',
    [GLASGOW, tyre(n), stock],
  );
}

let sequence = 0;
/** A quick-book payment-link booking (payment_type "stripe") unless told otherwise. */
async function seedBooking(input: {
  status: string;
  tyres?: Array<[n: number, quantity: number]>;
  paymentType?: string;
  driverId?: string;
  serviceType?: string;
}) {
  sequence += 1;
  const [row] = await state.db.insert(schema.bookings).values({
    refNumber: `TYR-STK-${sequence}`, status: input.status, paymentType: input.paymentType ?? 'stripe',
    bookingType: 'emergency', serviceType: input.serviceType ?? 'tyre_replacement', addressLine: 'Isolated road',
    lat: '55.8', lng: '-4.2', customerName: 'Isolated', customerEmail: 'i@isolated.invalid', customerPhone: '07700900123',
    priceSnapshot: {}, subtotal: '100', vatAmount: '20', totalAmount: '120', stripePiId: `cs_test_isolated_${sequence}`,
    driverId: input.driverId ?? null,
  }).returning();
  for (const [n, quantity] of input.tyres ?? []) {
    await state.db.insert(schema.bookingTyres).values({
      bookingId: row.id, tyreId: tyre(n), quantity, unitPrice: '50', service: 'fit',
    });
  }
  return row;
}

const totalStock = async (n: number) =>
  (await rows<{ stock_new: number }>('SELECT stock_new FROM tyre_products WHERE id = $1', [tyre(n)]))[0].stock_new;
const cityStock = async (n: number) =>
  (await rows<{ current_stock: number }>(
    'SELECT current_stock FROM stock_inventory_balances WHERE tyre_product_id = $1 AND city_id = $2', [tyre(n), GLASGOW],
  ))[0].current_stock;
const sales = (bookingId: string) => rows<{ quantity_delta: number; note: string; actor_user_id: string | null }>(
  `SELECT quantity_delta, note, actor_user_id FROM inventory_movements WHERE booking_id = $1 AND movement_type = 'sale'`, [bookingId]);
const stockAlerts = () => rows<{
  severity: string; title: string; body: string; entity_type: string; entity_id: string; link: string | null;
  metadata: { refNumber?: string; stockCommitCode?: string; tyres?: Array<{ tyreId: string; quantity: number; stockNew: number }> };
}>(`SELECT severity, title, body, entity_type, entity_id, link, metadata FROM admin_notifications WHERE type = 'stock.low'`);
const statusOf = async (id: string) =>
  (await state.db.select({ status: schema.bookings.status }).from(schema.bookings).where(eq(schema.bookings.id, id)))[0].status;

describe('settleBookingStock', () => {
  it('takes the tyres of a completed, never-paid payment-link booking off both counters, once', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed', actorUserId: STAFF })).toBe('deducted');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([
      { quantity_delta: -2, note: `Booking ${booking.refNumber} completed: stock deducted`, actor_user_id: STAFF },
    ]);

    // A replay finds the sale marker and changes nothing.
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('already_deducted');
    expect(await settleBookingStock({ bookingId: booking.id, reason: 'payment recorded by staff' })).toBe('already_deducted');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toHaveLength(1);
    expect(await stockAlerts()).toEqual([]);
  });

  it('deducts once when two callers get past the quick look together', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });

    const outcomes = await Promise.all([
      settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' }),
      settleBookingStock({ bookingId: booking.id, reason: 'payment recorded by staff' }),
    ]);
    expect([...outcomes].sort()).toEqual(['already_deducted', 'deducted']);
    expect(state.connects).toBe(2);
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toHaveLength(1);
  });

  it('ignores a status that does not sell tyres, without touching the database', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'driver_assigned', tyres: [[16, 2]] });
    for (const status of ['awaiting_payment', 'payment_failed', 'driver_assigned', 'en_route', 'arrived', 'in_progress',
      'cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial']) {
      state.failSelects = 1; // any read would throw and be counted down
      expect(await settleBookingStockOnStatus({ bookingId: booking.id, status })).toBe('not_applicable');
      expect(state.failSelects).toBe(1);
    }
    expect(state.connects).toBe(0);
    expect(await totalStock(16)).toBe(5);
  });

  it('does nothing for a booking without tyres (a puncture repair)', async () => {
    const booking = await seedBooking({ status: 'completed', serviceType: 'puncture_repair' });
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('no_tyres');
    expect(state.connects).toBe(0);
    expect(await stockAlerts()).toEqual([]);
  });

  it('leaves alone a booking whose payment already took the tyres', async () => {
    await addTyre(16, 3);
    const booking = await seedBooking({ status: 'completed', paymentType: 'full', tyres: [[16, 2]] });
    await state.db.insert(schema.inventoryMovements).values({
      tyreId: tyre(16), bookingId: booking.id, movementType: 'sale', quantityDelta: -2, stockAfter: 3, note: 'Stripe webhook: pi_isolated',
    });
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('already_deducted');
    expect(state.connects).toBe(0);
    expect(await totalStock(16)).toBe(3);
  });

  it('never deducts for a booking that is already cancelled or refunded', async () => {
    await addTyre(16, 5);
    for (const status of ['cancelled', 'cancelled_refund_pending', 'refunded']) {
      const booking = await seedBooking({ status, tyres: [[16, 1]] });
      expect(await settleBookingStock({ bookingId: booking.id, reason: 'payment recorded by staff' })).toBe('not_applicable');
    }
    expect(state.connects).toBe(0);
    expect(await totalStock(16)).toBe(5);
  });

  it('when stock is short: nothing goes negative, and staff get one warning naming the booking and the tyre', async () => {
    await addTyre(16, 1);
    const booking = await seedBooking({ status: 'paid', tyres: [[16, 2]] });

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'paid' })).toBe('failed');
    expect(await totalStock(16)).toBe(1);
    expect(await cityStock(16)).toBe(1);
    expect(await sales(booking.id)).toEqual([]);
    expect(await stockAlerts()).toEqual([{
      severity: 'warning',
      title: 'Booking tyres not taken off stock',
      body: `${booking.refNumber}: 2 x 205/55R16 Budget Economy (1 in stock) could not be taken off stock. Check the count in the Stock app.`,
      entity_type: 'booking',
      entity_id: booking.id,
      link: `/admin/bookings/${booking.refNumber}`,
      metadata: {
        refNumber: booking.refNumber,
        stockCommitCode: 'INSUFFICIENT_STOCK',
        tyres: [{ tyreId: tyre(16), quantity: 2, stockNew: 1 }],
      },
    }]);
    // A normal push, not the urgent one that stays on screen.
    expect(state.webPush).toHaveBeenCalledTimes(1);
    expect(state.webPush).toHaveBeenCalledWith(expect.objectContaining({ urgency: 'normal', requireInteraction: false }));

    // The job is then completed with stock still short: no second alert.
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('failed');
    expect(await stockAlerts()).toHaveLength(1);
    expect(state.webPush).toHaveBeenCalledTimes(1);
    expect(await totalStock(16)).toBe(1);

    // Once the count is corrected, the next call deducts it.
    await pg.query('UPDATE tyre_products SET stock_new = 2 WHERE id = $1', [tyre(16)]);
    await pg.query('UPDATE stock_inventory_balances SET current_stock = 2 WHERE tyre_product_id = $1', [tyre(16)]);
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('deducted');
    expect(await totalStock(16)).toBe(0);
    expect(await cityStock(16)).toBe(0);
  });

  it('names every tyre of the booking and deducts none of them when one is short', async () => {
    await addTyre(16, 4);
    await addTyre(17, 0);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 1], [17, 1], [16, 1]] });

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('failed');
    expect(await totalStock(16)).toBe(4);
    expect(await totalStock(17)).toBe(0);
    const [alert] = await stockAlerts();
    expect(alert.body).toBe(
      `${booking.refNumber}: 2 x 205/55R16 Budget Economy (4 in stock), 1 x 205/55R17 Budget Economy (0 in stock) could not be taken off stock. Check the count in the Stock app.`,
    );
  });

  it('adds no alert when the payment path already raised one for the booking', async () => {
    await addTyre(16, 0);
    const booking = await seedBooking({ status: 'completed', paymentType: 'full', tyres: [[16, 1]] });
    await state.db.insert(schema.adminNotifications).values({
      type: 'stock.low', title: 'Paid booking needs stock check', body: 'earlier alert',
      entityType: 'booking', entityId: booking.id, severity: 'critical',
    });
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('failed');
    expect(await stockAlerts()).toHaveLength(1);
    expect(state.webPush).not.toHaveBeenCalled();
  });

  it('asks once more when the connection drops mid-deduction, and deducts once', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });
    state.failDeductionOnce = true;

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('deducted');
    expect(state.connects).toBe(2);
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toHaveLength(1);
    expect(await stockAlerts()).toEqual([]);
  });

  it('never throws when the database cannot be reached: it reports the failure and alerts once', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });
    state.failConnects = 2;

    await expect(settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).resolves.toBe('failed');
    expect(state.connects).toBe(2);
    expect(await totalStock(16)).toBe(5);
    const alerts = await stockAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: 'warning', metadata: { stockCommitCode: 'DB_ERROR' } });
    expect(alerts[0].body).toContain(`${booking.refNumber}: 2 x 205/55R16 Budget Economy (5 in stock)`);
  });

  it('does not ask again when the first attempt was slow to fail', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });
    state.failConnects = 2;
    state.slowFailures = true;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
    // One attempt only: the request is not held for a second timeout.
    expect(state.connects).toBe(1);
    expect(await totalStock(16)).toBe(5);
    expect(await stockAlerts()).toHaveLength(1);
  });

  it('still deducts when the quick look itself fails', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });
    state.failSelects = 1;

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('deducted');
    expect(await totalStock(16)).toBe(3);
    expect(await sales(booking.id)).toHaveLength(1);
  });
});

describe('status changes settle stock', () => {
  it('a job completed through the state machine comes off stock, though its payment link was never paid', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'in_progress', tyres: [[16, 2]] });

    const result = await executeTransition(booking.id, 'completed', { userId: STAFF, role: 'admin' }, 'Job done');
    expect(result).toMatchObject({ success: true, previousStatus: 'in_progress', newStatus: 'completed' });
    expect(await statusOf(booking.id)).toBe('completed');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([
      { quantity_delta: -2, note: `Booking ${booking.refNumber} completed: stock deducted`, actor_user_id: STAFF },
    ]);
  });

  it('a booking staff mark paid is deducted then, and not again on the way to completed', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });

    expect((await executeTransition(booking.id, 'paid', { userId: STAFF, role: 'admin' })).success).toBe(true);
    expect(await totalStock(16)).toBe(3);
    expect(state.connects).toBe(1);

    for (const next of ['driver_assigned', 'en_route', 'arrived', 'in_progress', 'completed'] as const) {
      expect((await executeTransition(booking.id, next, { userId: STAFF, role: 'admin' })).success).toBe(true);
    }
    expect(await statusOf(booking.id)).toBe('completed');
    // No further stock transaction: the quick look saw the sale marker.
    expect(state.connects).toBe(1);
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toHaveLength(1);
  });

  it('a deposit marked by hand counts as sold, like a deposit paid by card', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', paymentType: 'deposit', tyres: [[16, 1]] });
    expect((await executeTransition(booking.id, 'deposit_paid', { userId: STAFF, role: 'admin' })).success).toBe(true);
    expect(await totalStock(16)).toBe(4);
    expect((await sales(booking.id))[0].note).toBe(`Booking ${booking.refNumber} deposit paid: stock deducted`);
  });

  it('a one-step complete by the office (status override) is deducted', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'driver_assigned', tyres: [[16, 2]] });
    const changed = await overrideBookingStatus({
      bookingId: booking.id, fromStatus: 'driver_assigned', toStatus: 'completed', actorUserId: STAFF,
      note: 'Status changed by mobile admin app', extra: { completedAt: new Date() },
    });
    expect(changed).toBe(true);
    expect(await statusOf(booking.id)).toBe('completed');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
  });

  it('a change the system makes itself (no staff member) is deducted too', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });
    expect(await overrideBookingStatus({
      bookingId: booking.id, fromStatus: 'awaiting_payment', toStatus: 'paid', actorUserId: null, note: 'system',
    })).toBe(true);
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect((await sales(booking.id))[0].actor_user_id).toBeNull();
  });

  it('the status change succeeds when stock is short, and staff are told once', async () => {
    await addTyre(16, 1);
    const booking = await seedBooking({ status: 'in_progress', tyres: [[16, 2]] });

    const result = await executeTransition(booking.id, 'completed', { userId: STAFF, role: 'admin' });
    expect(result.success).toBe(true);
    expect(await statusOf(booking.id)).toBe('completed');
    expect(await rows('SELECT 1 FROM booking_status_history WHERE booking_id = $1 AND to_status = $2', [booking.id, 'completed']))
      .toHaveLength(1);
    expect(await totalStock(16)).toBe(1);
    expect(await stockAlerts()).toHaveLength(1);
  });

  it('the status change succeeds when the stock step cannot reach the database', async () => {
    await addTyre(16, 5);
    const first = await seedBooking({ status: 'in_progress', tyres: [[16, 2]] });
    const second = await seedBooking({ status: 'paid', tyres: [[16, 1]] });
    state.failConnects = 4;

    expect((await executeTransition(first.id, 'completed', { userId: STAFF, role: 'admin' })).success).toBe(true);
    expect(await overrideBookingStatus({
      bookingId: second.id, fromStatus: 'paid', toStatus: 'completed', actorUserId: STAFF, note: 'one step',
    })).toBe(true);
    expect(await statusOf(first.id)).toBe('completed');
    expect(await statusOf(second.id)).toBe('completed');
    expect(await totalStock(16)).toBe(5);
    expect(await stockAlerts()).toHaveLength(2);
  });

  it('a change that lost the compare-and-set, or was refused, does not touch stock', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'in_progress', tyres: [[16, 2]] });
    expect(await overrideBookingStatus({
      bookingId: booking.id, fromStatus: 'paid', toStatus: 'completed', actorUserId: STAFF, note: 'stale view',
    })).toBe(false);
    expect((await executeTransition(booking.id, 'paid', { userId: STAFF, role: 'admin' })).success).toBe(false);
    expect(state.connects).toBe(0);
    expect(await totalStock(16)).toBe(5);
  });

  it('a step that sells nothing (dispatch) opens no stock transaction', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });
    expect((await executeTransition(booking.id, 'driver_assigned', { userId: STAFF, role: 'admin' })).success).toBe(true);
    expect(state.connects).toBe(0);
    expect(await totalStock(16)).toBe(5);
  });
});

describe('driver app: job status', () => {
  const patch = (ref: string, status: string) => driverStatus(
    new Request('https://isolated.invalid/api/driver/jobs/x/status', { method: 'PATCH', body: JSON.stringify({ status }) }),
    { params: Promise.resolve({ ref }) },
  );

  it('completing a job takes its tyres off stock, whoever was or was not paid', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'in_progress', driverId: DRIVER, tyres: [[16, 2]] });

    const response = await patch(booking.refNumber, 'completed');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, previousStatus: 'in_progress', newStatus: 'completed' });
    expect(await statusOf(booking.id)).toBe('completed');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect((await sales(booking.id))[0]).toMatchObject({ quantity_delta: -2, actor_user_id: DRIVER_USER });
  });

  it('the job still completes when stock is short, and the office gets the warning', async () => {
    await addTyre(16, 0);
    const booking = await seedBooking({ status: 'in_progress', driverId: DRIVER, tyres: [[16, 1]] });

    const response = await patch(booking.refNumber, 'completed');
    expect(response.status).toBe(200);
    expect(await statusOf(booking.id)).toBe('completed');
    expect(await totalStock(16)).toBe(0);
    const alerts = await stockAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain(`${booking.refNumber}: 1 x 205/55R16 Budget Economy (0 in stock)`);
    expect(state.customerPush).toHaveBeenCalledWith({ bookingId: booking.id, status: 'completed' });
  });

  it('earlier steps of the job leave stock alone', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'driver_assigned', driverId: DRIVER, tyres: [[16, 2]] });
    expect((await patch(booking.refNumber, 'en_route')).status).toBe(200);
    expect((await patch(booking.refNumber, 'arrived')).status).toBe(200);
    expect(state.connects).toBe(0);
    expect(await totalStock(16)).toBe(5);
  });
});

describe('Assisted Chat: payment recorded by hand', () => {
  const post = (ref: string, kind: 'full' | 'deposit') => manualPayment(
    new Request('https://isolated.invalid/api/mobile/admin/bookings/x/manual-payment', { method: 'POST', body: JSON.stringify({ kind }) }),
    { params: Promise.resolve({ ref }) },
  );

  it('takes the tyres off stock when the payment is recorded, even if the job is already dispatched', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'driver_assigned', tyres: [[16, 2]] });

    const response = await post(booking.refNumber, 'full');
    expect(await response.json()).toMatchObject({ status: 'recorded', kind: 'full', bookingStatus: 'driver_assigned' });
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect((await sales(booking.id))[0]).toMatchObject({
      note: `Booking ${booking.refNumber} payment recorded by staff: stock deducted`, actor_user_id: STAFF,
    });

    // Recording it again, or completing the job, deducts nothing more.
    expect(await (await post(booking.refNumber, 'full')).json()).toEqual({ status: 'already_recorded', kind: 'full' });
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('already_deducted');
    expect(await totalStock(16)).toBe(3);
    expect(await sales(booking.id)).toHaveLength(1);
  });

  it('a deposit recorded by hand counts as sold, and the payment is kept when stock is short', async () => {
    await addTyre(16, 5);
    await addTyre(17, 0);
    const inStock = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 1]] });
    const short = await seedBooking({ status: 'awaiting_payment', tyres: [[17, 1]] });

    expect(await (await post(inStock.refNumber, 'deposit')).json()).toMatchObject({ status: 'recorded', bookingStatus: 'deposit_paid' });
    expect(await totalStock(16)).toBe(4);

    const response = await post(short.refNumber, 'full');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'recorded', bookingStatus: 'paid' });
    expect(await statusOf(short.id)).toBe('paid');
    expect(await totalStock(17)).toBe(0);
    expect(await stockAlerts()).toHaveLength(1);
  });
});

describe('a booking paid by hand and then cancelled', () => {
  it('gets its tyres back on both counters, once', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });
    await executeTransition(booking.id, 'paid', { userId: STAFF, role: 'admin' });
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);

    const input = { bookingId: booking.id, refNumber: booking.refNumber, actorUserId: STAFF };
    expect(await restoreStockForClosedBooking(input)).toBe(true);
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await restoreStockForClosedBooking(input)).toBe(true);
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
  });

  it('returns nothing for a booking that was never deducted, and never throws', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'cancelled_refund_pending', tyres: [[16, 2]] });
    const input = { bookingId: booking.id, refNumber: booking.refNumber, actorUserId: STAFF };
    expect(await restoreStockForClosedBooking(input)).toBe(true);
    expect(await totalStock(16)).toBe(5);

    state.failConnects = 1;
    await expect(restoreStockForClosedBooking(input)).resolves.toBe(false);
    expect(await totalStock(16)).toBe(5);
  });

  it('is wired to "refund pending" on the staff screens and to closing statuses in the admin assistant', () => {
    const read = (file: string) => readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
    expect(read('app/api/admin/bookings/[ref]/route.ts'))
      .toMatch(/if \(newStatus === 'cancelled_refund_pending'\) \{\s+await restoreStockForClosedBooking\(/);
    expect(read('app/api/mobile/admin/bookings/[ref]/route.ts'))
      .toMatch(/if \(nextStatus === 'cancelled_refund_pending'\) \{\s+await restoreStockForClosedBooking\(/);
    expect(read('lib/ai/admin-agent/tools.ts'))
      .toMatch(/if \(toStatus === 'cancelled' \|\| toStatus === 'cancelled_refund_pending'\) \{\s+await restoreStockForClosedBooking\(/);
  });
});
