// Disposable PostgreSQL (PGlite) running the real state machine, admin status
// guards, driver status route, manual-payment route, web and mobile admin
// status routes, admin assistant status tool, card refund flow, Stripe payment
// store, stock service, city-stock mirror and admin-notification writer.
// No live database, Stripe, push or email is touched.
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
  /** How many of the next stock deductions lose their connection part-way. */
  failDeductions: 0,
  /** How many of the next reads through `db` fail. */
  failSelects: 0,
  /** Runs once, just before the next pooled connection is handed out. */
  onNextConnect: null as null | (() => Promise<void>),
  queue: Promise.resolve() as Promise<void>,
  webPush: vi.fn(async () => {}),
  emailAlert: vi.fn(async () => {}),
  /** The alert to the staff iPhones. */
  phonePush: vi.fn(),
  customerPush: vi.fn(async () => true),
  /** `after` from next/server. Outside a request it throws, as the real one does here. */
  after: vi.fn<(task: () => unknown) => void>(() => { throw new Error('`after` was called outside a request scope.'); }),
  /** Stripe, as the card refund flow sees it. */
  retrieveIntent: vi.fn(),
  createRefund: vi.fn(),
  listRefunds: vi.fn(async () => ({ data: [] as unknown[] })),
}));

vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPushInBackground: state.phonePush }));
vi.mock('next/server', async (original) => ({ ...await original<typeof import('next/server')>(), after: state.after }));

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
        const interruption = state.onNextConnect;
        state.onNextConnect = null;
        if (interruption) await interruption();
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
            if (state.failDeductions > 0 && text.includes('SET stock_new = stock_new - $1')) {
              state.failDeductions -= 1;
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

vi.mock('@/lib/stripe', () => ({
  createRefund: state.createRefund,
  stripe: {
    paymentIntents: { retrieve: state.retrieveIntent, cancel: vi.fn() },
    refunds: { list: state.listRefunds },
    checkout: { sessions: {
      retrieve: vi.fn(async () => { throw Object.assign(new Error('no such checkout session'), { code: 'resource_missing' }); }),
      list: vi.fn(async () => ({ data: [] })),
    } },
  },
}));
vi.mock('@/lib/integrations/tyrerepair-stock-notify', () => ({ fireTyrerepairStockChanged: vi.fn() }));
// The notification row is written for real; only the outside world is stubbed.
vi.mock('@/lib/notifications/send-web-push', () => ({ sendWebPushToAll: state.webPush }));
vi.mock('@/lib/notifications/send-admin-email-alert', () => ({ sendAdminEmailAlert: state.emailAlert }));
vi.mock('@/lib/notifications/customer-push', () => ({ notifyCustomerBookingStatus: state.customerPush }));
vi.mock('@/lib/notifications/driver-push', () => ({
  sendDriverPushNotification: vi.fn(async () => {}),
  notifyDriverPaymentReceived: vi.fn(async () => {}),
}));
vi.mock('@/lib/notifications/admin-status-push', () => ({ sendAdminStatusUpdatePush: vi.fn(async () => {}) }));
vi.mock('@/lib/email/resend', () => ({
  createNotificationAndSend: vi.fn(async () => {}),
  sendBookingEmailOnce: vi.fn(async () => {}),
}));
vi.mock('@/lib/email/templates', () => {
  const email = () => ({ subject: 's', html: 'h', sender: 'x' });
  return {
    jobComplete: email, jobCancelled: email, jobUpdated: email,
    bookingConfirmed: email, paymentReceipt: email, adminNewBooking: email,
  };
});
vi.mock('@/lib/email/templates/booking-cancelled', () => ({
  bookingCancelled: () => ({ subject: 's', html: 'h', sender: 'x' }),
}));
vi.mock('@/lib/invoices/booking-invoice-sync', () => ({
  synchronizeBookingInvoices: vi.fn(async () => {}),
  applyBookingEditAndSyncInvoices: vi.fn(async () => {}),
}));
vi.mock('@/lib/bookings/job-change-notifications', () => ({
  notifyDriverJobRemoved: vi.fn(async () => {}),
  notifyBookingCancelled: vi.fn(async () => {}),
  notifyIfRescheduled: vi.fn(async () => {}),
}));
// Only the booking detail screens use it, and it reaches into the driver app,
// whose own toolchain is not installed here.
vi.mock('@/lib/admin/driverSituation', () => ({
  calculateDriverSituation: vi.fn(),
  estimateUrbanDriveMinutesFromMiles: vi.fn(),
}));

const STAFF = '10000000-0000-4000-8000-000000000001';
const DRIVER_USER = '10000000-0000-4000-8000-000000000002';
const DRIVER = '30000000-0000-4000-8000-000000000001';
const GLASGOW = '20000000-0000-4000-8000-000000000001';

vi.mock('@/lib/auth', () => ({
  requireDriverMobile: async () => ({ user: { id: '10000000-0000-4000-8000-000000000002' }, driverId: '30000000-0000-4000-8000-000000000001' }),
  requireAdminMobile: async () => ({ user: { id: '10000000-0000-4000-8000-000000000001' } }),
  requireAdmin: async () => ({ user: { id: '10000000-0000-4000-8000-000000000001', role: 'admin' } }),
}));

import { NextRequest } from 'next/server';
import { executeTransition } from '@/lib/state-machine';
import { overrideBookingStatus } from '@/lib/bookings/admin-status-guards';
import {
  restoreStockForClosedBooking,
  settleBookingStock,
  settleBookingStockOnStatus,
} from '@/lib/inventory/booking-stock-settlement';
import { commitReservationsForBooking } from '@/lib/inventory/stock-service';
import { refundBookingCardPayments } from '@/lib/payments/booking-refund';
import { persistStripeWebhook, type VerifiedStripePayment } from '@/lib/payments/stripe-webhook-store';
import { settleStockAfterPayment } from '@/lib/payments/payment-success-notifications';
import { toolMap } from '@/lib/ai/admin-agent/tools';
import { PATCH as driverStatus } from '@/app/api/driver/jobs/[ref]/status/route';
import { POST as manualPayment } from '@/app/api/mobile/admin/bookings/[ref]/manual-payment/route';
import { PATCH as webAdminStatus } from '@/app/api/admin/bookings/[ref]/route';
import { PATCH as mobileAdminStatus } from '@/app/api/mobile/admin/bookings/[ref]/route';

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
    schema.payments, schema.paymentEvents, schema.drivers, schema.refunds, schema.auditLogs,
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
  // Constraints the code under test leans on. The staff member or driver who
  // triggers a stock change must be a real user, as in production.
  await pg.exec(`
    ALTER TABLE inventory_movements ADD FOREIGN KEY (actor_user_id) REFERENCES users(id);
    ALTER TABLE booking_status_history ADD FOREIGN KEY (actor_user_id) REFERENCES users(id);
    ALTER TABLE audit_logs ADD FOREIGN KEY (actor_user_id) REFERENCES users(id);
    CREATE UNIQUE INDEX payments_stripe_pi_id_unique ON payments (stripe_pi_id);
  `);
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
  state.after.mockReset();
  state.retrieveIntent.mockReset();
  state.createRefund.mockReset();
  state.listRefunds.mockReset();
  state.connects = 0;
  state.failConnects = 0;
  state.slowFailures = false;
  state.failDeductions = 0;
  state.failSelects = 0;
  state.onNextConnect = null;
  await pg.exec(`
    TRUNCATE stock_movements, stock_inventory_balances, stock_cities, admin_notifications, inventory_movements,
      inventory_reservations, booking_tyres, booking_status_history, payment_events, payments, refunds, audit_logs,
      drivers, bookings, tyre_products;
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
  stripePiId?: string;
}) {
  sequence += 1;
  const [row] = await state.db.insert(schema.bookings).values({
    refNumber: `TYR-STK-${sequence}`, status: input.status, paymentType: input.paymentType ?? 'stripe',
    bookingType: 'emergency', serviceType: input.serviceType ?? 'tyre_replacement', addressLine: 'Isolated road',
    lat: '55.8', lng: '-4.2', customerName: 'Isolated', customerEmail: 'i@isolated.invalid', customerPhone: '07700900123',
    priceSnapshot: {}, subtotal: '100', vatAmount: '20', totalAmount: '120',
    stripePiId: input.stripePiId ?? `cs_test_isolated_${sequence}`,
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
  (await rows<{ stock_new: number | null }>('SELECT stock_new FROM tyre_products WHERE id = $1', [tyre(n)]))[0].stock_new;
const cityStock = async (n: number) =>
  (await rows<{ current_stock: number }>(
    'SELECT current_stock FROM stock_inventory_balances WHERE tyre_product_id = $1 AND city_id = $2', [tyre(n), GLASGOW],
  ))[0].current_stock;
/** Staff put the count right on both counters (new stock arrived, or a correction). */
async function setStock(n: number, stock: number) {
  await pg.query('UPDATE tyre_products SET stock_new = $1 WHERE id = $2', [stock, tyre(n)]);
  await pg.query('UPDATE stock_inventory_balances SET current_stock = $1 WHERE tyre_product_id = $2', [stock, tyre(n)]);
}
const sales = (bookingId: string) => rows<{ quantity_delta: number; note: string; actor_user_id: string | null }>(
  `SELECT quantity_delta, note, actor_user_id FROM inventory_movements WHERE booking_id = $1 AND movement_type = 'sale'`, [bookingId]);
/** Every stock movement of a booking, oldest first, as [type, quantity]. */
const movements = async (bookingId: string) => (await rows<{ movement_type: string; quantity_delta: number }>(
  'SELECT movement_type, quantity_delta FROM inventory_movements WHERE booking_id = $1 ORDER BY created_at', [bookingId],
)).map((row) => [row.movement_type, row.quantity_delta]);
const stockAlerts = () => rows<{
  severity: string; title: string; body: string; entity_type: string; entity_id: string; link: string | null;
  metadata: {
    refNumber?: string; stockCommitCode?: string; stockStage?: string;
    tyres?: Array<{ tyreId: string; quantity: number; stockNew: number | null }>;
  };
}>(`SELECT severity, title, body, entity_type, entity_id, link, metadata FROM admin_notifications
    WHERE type = 'stock.low' ORDER BY created_at`);
/** The alert the Stripe payment path raises when a paid booking's tyres cannot be taken. */
const paymentPathAlert = (bookingId: string) => state.db.insert(schema.adminNotifications).values({
  type: 'stock.low', title: 'Paid booking needs stock check', body: 'earlier alert',
  entityType: 'booking', entityId: bookingId, severity: 'critical', metadata: { stockCommitCode: 'INSUFFICIENT_STOCK' },
});
const statusOf = async (id: string) =>
  (await state.db.select({ status: schema.bookings.status }).from(schema.bookings).where(eq(schema.bookings.id, id)))[0].status;

describe('settleBookingStock', () => {
  it('takes nothing more off when staff already recorded the sale in the Stock app, and puts nothing back on cancel', async () => {
    await addTyre(16, 10);
    const booking = await seedBooking({ status: 'paid', tyres: [[16, 2]] });
    // What the Stock app does: a SALE linked to the booking, and both counters at the new figure.
    await pg.query(
      `INSERT INTO stock_movements (city_id, tyre_product_id, movement_type, quantity_delta, previous_balance,
         resulting_balance, booking_id, sale_channel, reason)
       VALUES ($1, $2, 'SALE', -2, 10, 8, $3, 'EMERGENCY_CALL_OUT', 'sold on the call out')`,
      [GLASGOW, tyre(16), booking.id],
    );
    await setStock(16, 8);

    await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' });

    expect(await totalStock(16)).toBe(8);
    expect(await cityStock(16)).toBe(8);
    expect(await movements(booking.id)).toEqual([['sale', 0]]);
    expect(await stockAlerts()).toEqual([]);

    expect(await restoreStockForClosedBooking({ bookingId: booking.id, refNumber: booking.refNumber })).toBe(true);
    expect(await totalStock(16)).toBe(8);
    expect(await cityStock(16)).toBe(8);
  });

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

  it('when stock is short before the job is done: nothing goes negative, and one warning asks for stock, not for a sale recorded by hand', async () => {
    await addTyre(16, 1);
    const booking = await seedBooking({ status: 'paid', tyres: [[16, 2]] });

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'paid' })).toBe('failed');
    expect(await totalStock(16)).toBe(1);
    expect(await cityStock(16)).toBe(1);
    expect(await sales(booking.id)).toEqual([]);
    expect(await stockAlerts()).toEqual([{
      severity: 'warning',
      title: 'Booking tyres short in stock',
      body: `${booking.refNumber} needs 2 x 205/55R16 Budget Economy (1 in stock). `
        + 'Add the tyres to stock when they arrive, or correct the count. '
        + 'Do not record this sale by hand: it comes off stock when the job is completed.',
      entity_type: 'booking',
      entity_id: booking.id,
      link: `/admin/bookings/${booking.refNumber}`,
      metadata: {
        refNumber: booking.refNumber,
        stockCommitCode: 'INSUFFICIENT_STOCK',
        stockStage: 'before_job_done',
        tyres: [{ tyreId: tyre(16), quantity: 2, stockNew: 1 }],
      },
    }]);
    // The staff iPhones get the same words.
    expect(state.phonePush).toHaveBeenCalledTimes(1);
    expect(state.phonePush).toHaveBeenCalledWith({
      kind: 'booking_stock_alert',
      title: 'Booking tyres short in stock',
      body: (await stockAlerts())[0].body,
      data: { refNumber: booking.refNumber },
    });
    // A normal push, not the urgent one that stays on screen.
    expect(state.webPush).toHaveBeenCalledTimes(1);
    expect(state.webPush).toHaveBeenCalledWith(expect.objectContaining({ urgency: 'normal', requireInteraction: false }));

    // Another trigger while stock is still short says nothing new.
    expect(await settleBookingStock({ bookingId: booking.id, reason: 'payment recorded by staff' })).toBe('failed');
    expect(await stockAlerts()).toHaveLength(1);
    expect(state.webPush).toHaveBeenCalledTimes(1);

    // Staff do what the warning asks: the tyres arrive and are added. The job
    // then completes and the tyres come off once, with nothing more to read.
    await setStock(16, 3);
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('deducted');
    expect(await totalStock(16)).toBe(1);
    expect(await cityStock(16)).toBe(1);
    expect(await sales(booking.id)).toHaveLength(1);
    expect(await stockAlerts()).toHaveLength(1);
    expect(state.webPush).toHaveBeenCalledTimes(1);
  });

  it('when stock is still short as the job completes: one last warning asks for a correction by hand', async () => {
    await addTyre(16, 1);
    const booking = await seedBooking({ status: 'paid', tyres: [[16, 2]] });
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'paid' })).toBe('failed');
    await pg.query(`UPDATE bookings SET status = 'completed' WHERE id = $1`, [booking.id]);

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('failed');
    const alerts = await stockAlerts();
    expect(alerts.map((alert) => [alert.title, alert.metadata.stockStage])).toEqual([
      ['Booking tyres short in stock', 'before_job_done'],
      ['Booking tyres not taken off stock', 'job_done'],
    ]);
    expect(alerts[1]).toMatchObject({
      severity: 'warning',
      body: `${booking.refNumber} is completed but 2 x 205/55R16 Budget Economy (1 in stock) could not be taken off stock. `
        + 'Check the count in the Stock app and correct it by hand.',
      link: `/admin/bookings/${booking.refNumber}`,
      metadata: { stockCommitCode: 'INSUFFICIENT_STOCK' },
    });
    expect(state.webPush).toHaveBeenCalledTimes(2);
    expect(state.webPush).toHaveBeenLastCalledWith(expect.objectContaining({ urgency: 'normal', requireInteraction: false }));
    expect(await totalStock(16)).toBe(1);

    // A replay of the completion adds no third.
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('failed');
    expect(await stockAlerts()).toHaveLength(2);
    expect(state.webPush).toHaveBeenCalledTimes(2);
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
      `${booking.refNumber} is completed but 2 x 205/55R16 Budget Economy (4 in stock), 1 x 205/55R17 Budget Economy (0 in stock) `
        + 'could not be taken off stock. Check the count in the Stock app and correct it by hand.',
    );
  });

  it('treats a tyre with no stock figure as out of stock', async () => {
    await addTyre(16, 5);
    await pg.query('UPDATE tyre_products SET stock_new = NULL WHERE id = $1', [tyre(16)]);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 1]] });

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('failed');
    expect(await totalStock(16)).toBeNull();
    expect(await cityStock(16)).toBe(5);
    expect(await sales(booking.id)).toEqual([]);
    const [alert] = await stockAlerts();
    expect(alert.body).toContain('1 x 205/55R16 Budget Economy (0 in stock)');
    expect(alert.metadata.tyres).toEqual([{ tyreId: tyre(16), quantity: 1, stockNew: null }]);
  });

  it('deducts only the stocked tyres of a booking that also holds a line without a tyre', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });
    await state.db.insert(schema.bookingTyres).values({ bookingId: booking.id, tyreId: null, quantity: 3, unitPrice: '10', service: 'fit' });
    const noTyreLines = await seedBooking({ status: 'completed' });
    await state.db.insert(schema.bookingTyres).values({ bookingId: noTyreLines.id, tyreId: null, quantity: 1, unitPrice: '10', service: 'repair' });

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('deducted');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([expect.objectContaining({ quantity_delta: -2 })]);

    expect(await settleBookingStockOnStatus({ bookingId: noTyreLines.id, status: 'completed' })).toBe('no_tyres');
    expect(state.connects).toBe(1);
    expect(await stockAlerts()).toEqual([]);
  });

  it('before the job is done, adds no alert when the payment path already raised one', async () => {
    await addTyre(16, 0);
    const booking = await seedBooking({ status: 'paid', paymentType: 'full', tyres: [[16, 1]] });
    await paymentPathAlert(booking.id);
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'paid' })).toBe('failed');
    expect(await stockAlerts()).toHaveLength(1);
    expect(state.webPush).not.toHaveBeenCalled();
  });

  it('an earlier alert never hides the last one: a completed job that is still short is always reported', async () => {
    await addTyre(16, 0);
    const booking = await seedBooking({ status: 'completed', paymentType: 'full', tyres: [[16, 1]] });
    await paymentPathAlert(booking.id);
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('failed');
    const alerts = await stockAlerts();
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatchObject({ title: 'Booking tyres not taken off stock', metadata: { stockStage: 'job_done' } });
    expect(state.webPush).toHaveBeenCalledTimes(1);
  });

  it('asks once more when the connection drops mid-deduction, and deducts once', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });
    state.failDeductions = 1;

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('deducted');
    expect(state.connects).toBe(2);
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toHaveLength(1);
    expect(await stockAlerts()).toEqual([]);
  });

  it('never throws when the database cannot be reached as a job completes: it reports the failure and alerts once', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });
    state.failConnects = 2;

    await expect(settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).resolves.toBe('failed');
    expect(state.connects).toBe(2);
    expect(await totalStock(16)).toBe(5);
    const alerts = await stockAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      severity: 'warning',
      title: 'Booking tyres not taken off stock',
      metadata: { stockCommitCode: 'DB_ERROR', stockStage: 'job_done' },
    });
    expect(alerts[0].body).toBe(
      `${booking.refNumber} is completed but 2 x 205/55R16 Budget Economy (5 in stock) could not be taken off stock. `
        + 'Check the count in the Stock app and correct it by hand.',
    );
  });

  it('a database error before the job is done raises no alert: the completion tries again', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'paid', tyres: [[16, 2]] });
    state.failConnects = 2;

    await expect(settleBookingStockOnStatus({ bookingId: booking.id, status: 'paid' })).resolves.toBe('failed');
    expect(state.connects).toBe(2);
    expect(await totalStock(16)).toBe(5);
    expect(await stockAlerts()).toEqual([]);
    expect(state.webPush).not.toHaveBeenCalled();

    // Nothing is left behind to mislead staff once the job completes.
    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('deducted');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toHaveLength(1);
    expect(await stockAlerts()).toEqual([]);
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

  it('puts the tyres straight back when the booking is closed while they are being deducted', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'paid', tyres: [[16, 2]] });
    // Someone else closes the booking after the quick look and before the
    // deduction takes its lock. Their own stock restore finds nothing yet.
    state.onNextConnect = async () => {
      await pg.query(`UPDATE bookings SET status = 'cancelled_refund_pending' WHERE id = $1`, [booking.id]);
      await restoreStockForClosedBooking({ bookingId: booking.id, refNumber: booking.refNumber, actorUserId: STAFF });
    };

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'paid', actorUserId: STAFF })).toBe('not_applicable');
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await movements(booking.id)).toEqual([['sale', -2], ['cancel-restore', 2]]);
    expect(await stockAlerts()).toEqual([]);

    // Nothing more moves, whoever asks again.
    expect(await restoreStockForClosedBooking({ bookingId: booking.id, refNumber: booking.refNumber, actorUserId: STAFF })).toBe(true);
    expect(await settleBookingStock({ bookingId: booking.id, reason: 'payment recorded by staff' })).toBe('not_applicable');
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
  });

  it('a cancelled booking keeps its tyres even when the quick look fails', async () => {
    await addTyre(16, 5);
    for (const status of ['cancelled', 'cancelled_refund_pending', 'refunded']) {
      const booking = await seedBooking({ status, tyres: [[16, 2]] });
      state.failSelects = 1;
      expect(await settleBookingStock({ bookingId: booking.id, reason: 'payment recorded by staff' })).toBe('not_applicable');
      expect(await movements(booking.id)).toEqual([['sale', -2], ['cancel-restore', 2]]);
    }
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await stockAlerts()).toEqual([]);
  });

  it('keeps the deduction when the booking cannot be read again afterwards', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });
    state.onNextConnect = async () => { state.failSelects = 1; };

    expect(await settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed' })).toBe('deducted');
    expect(state.failSelects).toBe(0);
    expect(await totalStock(16)).toBe(3);
    expect(await movements(booking.id)).toEqual([['sale', -2]]);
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

  it('a booking marked paid during a database blip is deducted when its job completes, with no alert in between', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });
    state.failConnects = 2;

    expect((await executeTransition(booking.id, 'paid', { userId: STAFF, role: 'admin' })).success).toBe(true);
    expect(await statusOf(booking.id)).toBe('paid');
    expect(await totalStock(16)).toBe(5);
    expect(await stockAlerts()).toEqual([]);

    for (const next of ['driver_assigned', 'en_route', 'arrived', 'in_progress', 'completed'] as const) {
      expect((await executeTransition(booking.id, next, { userId: STAFF, role: 'admin' })).success).toBe(true);
    }
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([
      { quantity_delta: -2, note: `Booking ${booking.refNumber} completed: stock deducted`, actor_user_id: STAFF },
    ]);
    expect(await stockAlerts()).toEqual([]);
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
    // No request here to keep alive, so the route waited for the stock step itself.
    expect(state.after.mock.results).toEqual([expect.objectContaining({ type: 'throw' })]);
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
    expect(alerts[0].body).toContain(`${booking.refNumber} is completed but 1 x 205/55R16 Budget Economy (0 in stock)`);
    expect(alerts[0].metadata.stockStage).toBe('job_done');
    expect(state.customerPush).toHaveBeenCalledWith({ bookingId: booking.id, status: 'completed' });
  });

  /** Inside a real request: `after` keeps the function alive for what it is given. */
  function insideRequest() {
    const keptAlive: Array<() => unknown> = [];
    state.after.mockImplementationOnce((task) => { keptAlive.push(task); });
    return keptAlive;
  }
  /** A stock database that hands out no connection until the returned gate is opened. */
  function slowStockDatabase() {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    state.onNextConnect = () => gate;
    return open;
  }
  /** The route's answer, or a failure if the driver is left waiting for it. */
  async function answered(request: Promise<Response>): Promise<Response> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = await Promise.race([
      request,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2_000); }),
    ]);
    clearTimeout(timer);
    if (!answer) throw new Error('The driver was kept waiting for the stock step.');
    return answer;
  }

  it('answers the driver without waiting for a slow stock database, and the tyres still come off', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'in_progress', driverId: DRIVER, tyres: [[16, 2]] });
    await state.db.insert(schema.drivers).values({ id: DRIVER, userId: DRIVER_USER, status: 'on_job' });
    const openGate = slowStockDatabase();
    const keptAlive = insideRequest();

    const answer = await answered(patch(booking.refNumber, 'completed'));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ success: true, previousStatus: 'in_progress', newStatus: 'completed' });
    expect(await statusOf(booking.id)).toBe('completed');
    // The driver is free and the customer told while stock is still waiting.
    expect(await rows('SELECT status FROM drivers WHERE id = $1', [DRIVER])).toEqual([{ status: 'available' }]);
    expect(state.customerPush).toHaveBeenCalledWith({ bookingId: booking.id, status: 'completed' });
    expect(await totalStock(16)).toBe(5);
    expect(await movements(booking.id)).toEqual([]);

    // The request is kept alive for the stock step, which then finishes.
    expect(keptAlive).toHaveLength(1);
    openGate();
    await expect(keptAlive[0]()).resolves.toBe('deducted');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([
      { quantity_delta: -2, note: `Booking ${booking.refNumber} completed: stock deducted`, actor_user_id: DRIVER_USER },
    ]);
  });

  it('a stock database that cannot be reached neither holds up nor fails "Complete"; the office is told', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'in_progress', driverId: DRIVER, tyres: [[16, 2]] });
    const openGate = slowStockDatabase();
    const keptAlive = insideRequest();

    const response = await answered(patch(booking.refNumber, 'completed'));
    expect(response.status).toBe(200);
    expect(await statusOf(booking.id)).toBe('completed');
    expect(await stockAlerts()).toEqual([]);

    // The connection then fails, and so does the one retry.
    state.failConnects = 2;
    openGate();
    await expect(keptAlive[0]()).resolves.toBe('failed');
    expect(await totalStock(16)).toBe(5);
    const alerts = await stockAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      title: 'Booking tyres not taken off stock',
      metadata: { stockCommitCode: 'DB_ERROR', stockStage: 'job_done' },
    });
  });

  it('earlier steps of the job leave stock alone', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'driver_assigned', driverId: DRIVER, tyres: [[16, 2]] });
    expect((await patch(booking.refNumber, 'en_route')).status).toBe(200);
    expect((await patch(booking.refNumber, 'arrived')).status).toBe(200);
    expect(state.after).not.toHaveBeenCalled();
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
    const alerts = await stockAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ title: 'Booking tyres short in stock', entity_id: short.id, metadata: { stockStage: 'before_job_done' } });
  });

  it('a payment recorded on a job that was already completed moves no stock', async () => {
    await addTyre(16, 5);
    // A job completed before stock was settled automatically: never deducted.
    // What happens to its count is the owner's decision, not a side effect of
    // tidying up its payment.
    const booking = await seedBooking({ status: 'completed', tyres: [[16, 2]] });

    for (const kind of ['deposit', 'full'] as const) {
      const response = await post(booking.refNumber, kind);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'recorded', kind, bookingStatus: 'completed' });
    }
    expect(await rows('SELECT event_type FROM payment_events WHERE booking_id = $1 ORDER BY created_at', [booking.id]))
      .toEqual([{ event_type: 'deposit_succeeded' }, { event_type: 'manual_paid' }]);
    // Only the two payment transactions ran: no stock transaction.
    expect(state.connects).toBe(2);
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await movements(booking.id)).toEqual([]);
    expect(await stockAlerts()).toEqual([]);
  });

  it('a stock step that failed is not run again by tapping twice: the completed job settles it, once', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'driver_assigned', tyres: [[16, 2]] });
    state.failDeductions = 2; // the deduction and its one quick retry both lose their connection

    expect(await (await post(booking.refNumber, 'full')).json()).toMatchObject({ status: 'recorded', bookingStatus: 'driver_assigned' });
    expect(state.failDeductions).toBe(0);
    expect(await totalStock(16)).toBe(5);
    expect(await stockAlerts()).toEqual([]);

    const connectsBefore = state.connects;
    expect(await (await post(booking.refNumber, 'full')).json()).toEqual({ status: 'already_recorded', kind: 'full' });
    expect(state.connects).toBe(connectsBefore + 1); // the payment check, nothing else
    expect(await totalStock(16)).toBe(5);

    for (const next of ['en_route', 'arrived', 'in_progress', 'completed'] as const) {
      expect((await executeTransition(booking.id, next, { userId: STAFF, role: 'admin' })).success).toBe(true);
    }
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await movements(booking.id)).toEqual([['sale', -2]]);
    expect(await stockAlerts()).toEqual([]);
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

});

describe('staff screens and the admin assistant', () => {
  const webAdmin = (ref: string, body: Record<string, unknown>) => webAdminStatus(
    new NextRequest(`https://isolated.invalid/api/admin/bookings/${ref}`, { method: 'PATCH', body: JSON.stringify(body) }),
    { params: Promise.resolve({ ref }) },
  );
  const mobileAdmin = (ref: string, body: Record<string, unknown>) => mobileAdminStatus(
    new Request(`https://isolated.invalid/api/mobile/admin/bookings/${ref}`, { method: 'PATCH', body: JSON.stringify(body) }),
    { params: Promise.resolve({ ref }) },
  );
  const assistant = (ref: string, newStatus: string) => toolMap.get('update_booking_status')!
    .execute({ ref, newStatus }, { userId: STAFF, userRole: 'admin' });

  it('web admin: a booking marked paid comes off stock, and "refund pending" puts the tyres back, once', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });

    const paid = await webAdmin(booking.refNumber, { status: 'paid' });
    expect(paid.status).toBe(200);
    expect(await paid.json()).toEqual({ success: true, previousStatus: 'awaiting_payment', newStatus: 'paid' });
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([
      { quantity_delta: -2, note: `Booking ${booking.refNumber} paid: stock deducted`, actor_user_id: STAFF },
    ]);

    const closed = await webAdmin(booking.refNumber, { status: 'cancelled_refund_pending' });
    expect(closed.status).toBe(200);
    expect(await statusOf(booking.id)).toBe('cancelled_refund_pending');
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await movements(booking.id)).toEqual([['sale', -2], ['cancel-restore', 2]]);

    // The last step of the same hand-made refund moves nothing more.
    expect((await webAdmin(booking.refNumber, { status: 'refunded' })).status).toBe(200);
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await movements(booking.id)).toHaveLength(2);
  });

  it('web admin: a job completed by hand comes off stock, though it was never paid', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'in_progress', tyres: [[16, 2]] });

    const response = await webAdmin(booking.refNumber, { status: 'completed' });
    expect(response.status).toBe(200);
    expect(await statusOf(booking.id)).toBe('completed');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await movements(booking.id)).toEqual([['sale', -2]]);
  });

  it('web admin: "refund pending" is refused for a card-paid booking, and its stock stays as it is', async () => {
    await addTyre(16, 3);
    const booking = await seedBooking({ status: 'paid', paymentType: 'full', tyres: [[16, 2]], stripePiId: 'pi_test_card_paid' });
    await state.db.insert(schema.payments).values({ bookingId: booking.id, stripePiId: 'pi_test_card_paid', amount: '120', status: 'succeeded' });
    await state.db.insert(schema.inventoryMovements).values({
      tyreId: tyre(16), bookingId: booking.id, movementType: 'sale', quantityDelta: -2, stockAfter: 3, note: 'Stripe webhook: pi_test_card_paid',
    });

    const response = await webAdmin(booking.refNumber, { status: 'cancelled_refund_pending' });
    expect(response.status).toBe(400);
    expect(await statusOf(booking.id)).toBe('paid');
    expect(state.connects).toBe(0);
    expect(await totalStock(16)).toBe(3);
    expect(await movements(booking.id)).toEqual([['sale', -2]]);
  });

  it('mobile admin: a one-step "completed" comes off stock', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'driver_assigned', tyres: [[16, 2]] });

    const response = await mobileAdmin(booking.refNumber, { status: 'completed' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, previousStatus: 'driver_assigned', status: 'completed' });
    expect(await rows('SELECT status, completed_at IS NOT NULL AS stamped FROM bookings WHERE id = $1', [booking.id]))
      .toEqual([{ status: 'completed', stamped: true }]);
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([
      { quantity_delta: -2, note: `Booking ${booking.refNumber} completed: stock deducted`, actor_user_id: STAFF },
    ]);
  });

  it('mobile admin: a deposit marked by hand comes off stock, and "refund pending" puts the tyres back', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', paymentType: 'deposit', tyres: [[16, 2]] });

    expect((await mobileAdmin(booking.refNumber, { status: 'deposit_paid' })).status).toBe(200);
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);

    expect((await mobileAdmin(booking.refNumber, { status: 'cancelled_refund_pending' })).status).toBe(200);
    expect(await statusOf(booking.id)).toBe('cancelled_refund_pending');
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await movements(booking.id)).toEqual([['sale', -2], ['cancel-restore', 2]]);
  });

  it('admin assistant: paid by hand comes off stock, and "refund pending" puts the tyres back', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });

    expect(await assistant(booking.refNumber, 'paid')).toMatchObject({ success: true, after: { status: 'paid' } });
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);

    expect(await assistant(booking.refNumber, 'cancelled_refund_pending'))
      .toMatchObject({ success: true, after: { status: 'cancelled_refund_pending' } });
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await movements(booking.id)).toEqual([['sale', -2], ['cancel-restore', 2]]);
    expect(await rows('SELECT action, actor_user_id FROM audit_logs ORDER BY created_at')).toEqual([
      { action: 'status_change', actor_user_id: STAFF },
      { action: 'status_change', actor_user_id: STAFF },
    ]);
  });

  it('admin assistant: cancelling a cash quick-booking returns the tyres its finalising took', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', paymentType: 'cash', tyres: [[16, 2]] });
    // What finalising a cash quick-booking does.
    expect((await commitReservationsForBooking({ bookingId: booking.id, actor: 'admin', actorUserId: STAFF, note: 'Cash quick-booking' })).success).toBe(true);
    expect(await totalStock(16)).toBe(3);

    expect(await assistant(booking.refNumber, 'cancelled')).toMatchObject({ success: true, after: { status: 'cancelled' } });
    expect(await statusOf(booking.id)).toBe('cancelled');
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await movements(booking.id)).toEqual([['sale', -2], ['cancel-restore', 2]]);
  });

  // Production, 2026-12-15: five jobs in a month were completed with no payment
  // recorded, so the books showed finished jobs and no money.
  describe('Complete Job on a job with no payment recorded', () => {
    const note = async (bookingId: string) => (await rows<{ note: string }>(
      `SELECT note FROM booking_status_history WHERE booking_id = $1 AND to_status = 'completed'`, [bookingId]))[0]?.note;
    const unpaidAlerts = () => state.phonePush.mock.calls.map(([alert]) => alert as { kind: string; body: string })
      .filter((alert) => alert.kind === 'job_completed_unpaid');
    const pay = (ref: string, body: Record<string, unknown>) => manualPayment(
      new Request('https://isolated.invalid/api/mobile/admin/bookings/x/manual-payment', { method: 'POST', body: JSON.stringify(body) }),
      { params: Promise.resolve({ ref }) },
    );

    it('says so in the history and tells the staff iPhones at once', async () => {
      const booking = await seedBooking({ status: 'driver_assigned', driverId: DRIVER });
      expect((await mobileAdmin(booking.refNumber, { status: 'completed', note: 'Marked completed in one step by mobile admin app' })).status).toBe(200);
      expect(await statusOf(booking.id)).toBe('completed');
      expect(await note(booking.id)).toBe('Marked completed in one step by mobile admin app (no payment recorded: £120.00 due)');
      expect(unpaidAlerts()).toEqual([expect.objectContaining({
        kind: 'job_completed_unpaid',
        body: `${booking.refNumber} was marked completed, but no payment is recorded (£120.00 due). Record how the customer paid.`,
      })]);
    });

    it('when staff answer "not paid yet", the history says so and no alert is sent', async () => {
      const booking = await seedBooking({ status: 'driver_assigned', driverId: DRIVER });
      expect((await mobileAdmin(booking.refNumber, { status: 'completed', note: 'Done', unpaidAtCompletion: true })).status).toBe(200);
      expect(await note(booking.id)).toBe('Done (customer has not paid yet: £120.00 due)');
      expect(unpaidAlerts()).toEqual([]);
    });

    it('cash paid on site is recorded as cash, and the job then completes quietly', async () => {
      const booking = await seedBooking({ status: 'driver_assigned', driverId: DRIVER });
      expect(await (await pay(booking.refNumber, { kind: 'full', method: 'cash', note: 'Paid in cash on site' })).json())
        .toMatchObject({ status: 'recorded', kind: 'full', amountPence: 12000 });
      expect(await rows('SELECT event_type, payment_method, paid_via, amount_pence FROM payment_events WHERE booking_id = $1', [booking.id]))
        .toEqual([{ event_type: 'cash_confirmed', payment_method: 'cash', paid_via: 'cash', amount_pence: 12000 }]);

      expect((await mobileAdmin(booking.refNumber, { status: 'completed', note: 'Done' })).status).toBe(200);
      expect(await note(booking.id)).toBe('Done');
      expect(unpaidAlerts()).toEqual([]);
    });

    it('a payment recorded by hand closes the card link, so the customer cannot pay twice', async () => {
      const booking = await seedBooking({ status: 'driver_assigned', driverId: DRIVER, stripePiId: 'cs_live_isolated_still_open' });
      const sessions = (await import('@/lib/stripe')).stripe.checkout.sessions as unknown as {
        retrieve: ReturnType<typeof vi.fn>; expire?: ReturnType<typeof vi.fn>;
      };
      sessions.retrieve.mockResolvedValueOnce({ id: 'cs_live_isolated_still_open', status: 'open', payment_status: 'unpaid' });
      sessions.expire = vi.fn(async () => ({ id: 'cs_live_isolated_still_open', status: 'expired', payment_status: 'unpaid' }));
      try {
        expect(await (await pay(booking.refNumber, { kind: 'full', method: 'cash' })).json()).toMatchObject({ status: 'recorded' });
        expect(sessions.expire).toHaveBeenCalledWith('cs_live_isolated_still_open');
      } finally {
        delete sessions.expire;
      }
    });

    it('card or transfer is recorded as a manual payment, as before', async () => {
      const booking = await seedBooking({ status: 'driver_assigned', driverId: DRIVER });
      await pay(booking.refNumber, { kind: 'full', method: 'other' });
      await pay(booking.refNumber, { kind: 'full' });
      expect(await rows('SELECT event_type, payment_method, paid_via FROM payment_events WHERE booking_id = $1', [booking.id]))
        .toEqual([{ event_type: 'manual_paid', payment_method: 'manual', paid_via: 'manual' }]);
      expect((await mobileAdmin(booking.refNumber, { status: 'completed', note: 'Done' })).status).toBe(200);
      expect(await note(booking.id)).toBe('Done');
    });
  });

  it('admin assistant: a status that closes nothing leaves stock alone', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });
    expect(await assistant(booking.refNumber, 'driver_assigned')).toMatchObject({ success: true });
    expect(state.connects).toBe(0);
    expect(await totalStock(16)).toBe(5);
  });
});

describe('card refund that Stripe refuses', () => {
  it('puts the booking back to paid and takes its tyres if the payment never could; the refund that goes through returns them', async () => {
    await addTyre(16, 5);
    // Paid by card while stock was short, so the payment could not take the
    // tyres. They have arrived since.
    const booking = await seedBooking({ status: 'paid', paymentType: 'full', tyres: [[16, 2]], stripePiId: 'pi_test_refund' });
    await state.db.insert(schema.payments).values({ bookingId: booking.id, stripePiId: 'pi_test_refund', amount: '120', status: 'succeeded' });
    await paymentPathAlert(booking.id);
    let refundedPence = 0;
    state.retrieveIntent.mockImplementation(async () => ({
      id: 'pi_test_refund', status: 'succeeded', amount_received: 12_000, created: 1,
      latest_charge: { amount_captured: 12_000, amount_refunded: refundedPence },
    }));
    state.createRefund.mockRejectedValueOnce(new Error('simulated card network failure'));

    const refused = await refundBookingCardPayments({ booking, reason: 'Customer cancelled', actorUserId: STAFF });
    expect(refused).toMatchObject({ ok: false, status: 502 });
    expect(await statusOf(booking.id)).toBe('paid');
    expect(await rows('SELECT from_status, to_status FROM booking_status_history WHERE booking_id = $1 ORDER BY created_at', [booking.id]))
      .toEqual([
        { from_status: 'paid', to_status: 'cancelled_refund_pending' },
        { from_status: 'cancelled_refund_pending', to_status: 'paid' },
      ]);
    // The job is on again, so its tyres are sold: once.
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await movements(booking.id)).toEqual([['sale', -2]]);
    expect(await stockAlerts()).toHaveLength(1);

    const refund = { id: 're_test_1', amount: 12_000, currency: 'gbp', status: 'succeeded', payment_intent: 'pi_test_refund', metadata: { reason: 'Customer cancelled' } };
    state.createRefund.mockImplementationOnce(async () => {
      refundedPence = 12_000;
      return refund;
    });
    state.listRefunds.mockResolvedValue({ data: [refund] });
    const refunded = await refundBookingCardPayments({ booking, reason: 'Customer cancelled', actorUserId: STAFF });
    expect(refunded).toMatchObject({ ok: true, refundedPence: 12_000, finalStatus: 'refunded' });
    expect(await statusOf(booking.id)).toBe('refunded');
    expect(await totalStock(16)).toBe(5);
    expect(await cityStock(16)).toBe(5);
    expect(await movements(booking.id)).toEqual([['sale', -2], ['refund-restore', 2]]);
  });
});

describe('payment link paid through Stripe', () => {
  type Booking = Awaited<ReturnType<typeof seedBooking>>;
  /** A verified "checkout paid" event for the booking's payment link. */
  const linkPaid = (booking: Booking, event = 'evt_test_1'): VerifiedStripePayment => ({
    eventId: event, eventType: 'checkout.session.completed', createdAt: new Date(), outcome: 'succeeded',
    payment: {
      bookingId: booking.id, refNumber: booking.refNumber, project: 'tyrerescue',
      paymentIntentId: `pi_test_${booking.refNumber}`, sessionId: booking.stripePiId,
      amountPence: 12_000, currency: 'gbp', purpose: 'full',
    },
  });
  /** What the webhook route does with a verified payment event. */
  async function receive(event: VerifiedStripePayment) {
    const saved = await persistStripeWebhook(event);
    if (saved.state === 'applied' || saved.state === 'duplicate') {
      await settleStockAfterPayment({
        bookingId: event.payment.bookingId, refNumber: event.payment.refNumber, actor: 'webhook',
        note: `Stripe webhook: ${event.payment.paymentIntentId}`,
      });
    }
    return saved;
  }
  const finishJob = async (bookingId: string, from: 'awaiting_payment' | 'paid') => {
    for (const next of ['driver_assigned', 'en_route', 'arrived', 'in_progress', 'completed'] as const) {
      expect((await executeTransition(bookingId, next, { userId: STAFF, role: 'admin' })).success, `${from} -> ${next}`).toBe(true);
    }
  };

  it('is deducted by the payment, and not again when the event is replayed or the job completes', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });

    expect(await receive(linkPaid(booking))).toMatchObject({ state: 'applied', previousStatus: 'awaiting_payment' });
    expect(await rows('SELECT status, payment_type FROM bookings WHERE id = $1', [booking.id]))
      .toEqual([{ status: 'paid', payment_type: 'full' }]);
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);

    expect(await receive(linkPaid(booking))).toMatchObject({ state: 'duplicate' });
    await finishJob(booking.id, 'paid');
    expect(await statusOf(booking.id)).toBe('completed');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([
      expect.objectContaining({ quantity_delta: -2, note: `Stripe webhook: pi_test_${booking.refNumber}` }),
    ]);
  });

  it('a link payment the system does not accept leaves stock alone; the completed job then takes the tyres', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });
    // The price was edited after the link was sent, so the amounts differ.
    await pg.query(`UPDATE bookings SET total_amount = '150' WHERE id = $1`, [booking.id]);

    expect(await receive(linkPaid(booking))).toMatchObject({ state: 'ignored', reason: 'amount_mismatch' });
    expect(await statusOf(booking.id)).toBe('awaiting_payment');
    expect(await totalStock(16)).toBe(5);

    await finishJob(booking.id, 'awaiting_payment');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await sales(booking.id)).toEqual([
      { quantity_delta: -2, note: `Booking ${booking.refNumber} completed: stock deducted`, actor_user_id: STAFF },
    ]);
  });

  it('a link paid on top of a payment recorded by hand deducts nothing more', async () => {
    await addTyre(16, 5);
    const booking = await seedBooking({ status: 'awaiting_payment', tyres: [[16, 2]] });
    const response = await manualPayment(
      new Request('https://isolated.invalid/api/mobile/admin/bookings/x/manual-payment', { method: 'POST', body: JSON.stringify({ kind: 'full' }) }),
      { params: Promise.resolve({ ref: booking.refNumber }) },
    );
    expect(await response.json()).toMatchObject({ status: 'recorded', bookingStatus: 'paid' });
    expect(await totalStock(16)).toBe(3);

    expect(await receive(linkPaid(booking))).toMatchObject({ state: 'needs_checking', reason: 'payment_exceeds_outstanding_balance' });
    await finishJob(booking.id, 'paid');
    expect(await totalStock(16)).toBe(3);
    expect(await cityStock(16)).toBe(3);
    expect(await movements(booking.id)).toEqual([['sale', -2]]);
  });
});
