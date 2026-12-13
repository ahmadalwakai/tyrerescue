import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';

const state = vi.hoisted(() => ({
  db: null as unknown,
  pg: null as unknown,
  /** Makes every city-ledger insert of the booking code fail. */
  failMirror: false,
  /** Makes any pooled statement that contains this text fail. */
  failStatement: null as string | null,
  /** Makes the pooled connection itself fail. */
  failConnect: false,
  /** Every statement sent through a pooled connection. */
  statements: [] as string[],
  push: vi.fn<(payload: Record<string, unknown>) => Promise<void>>(async () => {}),
  email: vi.fn<(message: Record<string, unknown>) => Promise<{ success: boolean }>>(async () => ({ success: true })),
}));

vi.mock('@/lib/db', () => ({
  db: new Proxy({}, { get: (_target, property) => (state.db as Record<PropertyKey, unknown>)[property] }),
}));

vi.mock('@/lib/integrations/tyrerepair-stock-notify', () => ({
  fireTyrerepairStockChanged: vi.fn(),
}));

// The notification itself is the real one, saved in the test database. Only
// the channels that leave the machine are replaced.
vi.mock('@/lib/notifications/send-web-push', () => ({ sendWebPushToAll: state.push }));
vi.mock('@/lib/email/sender', () => ({ sendWithFallback: state.email }));

// The watchdog, the booking code and the Stock app each open their own pooled
// connection; hand them the isolated database.
vi.mock('@neondatabase/serverless', () => ({
  Pool: vi.fn(function MockPool() {
    return {
      connect: async () => {
        if (state.failConnect) throw new Error('simulated connection failure');
        return {
          query: async (text: string, params?: unknown[]) => {
            state.statements.push(text);
            if (state.failMirror && text.includes('INSERT INTO stock_movements')) {
              throw new Error('simulated stock_movements failure');
            }
            if (state.failStatement && text.includes(state.failStatement)) {
              throw new Error('simulated query failure');
            }
            return (state.pg as PGlite).query(text, params as unknown[]);
          },
          release: () => {},
        };
      },
      end: async () => {},
    };
  }),
}));

import { getDefaultPriceString } from '@/lib/inventory/default-price-map';
import { commitReservationsForBooking, restoreBookingStock } from '@/lib/inventory/stock-service';
import type { StockQueryRunner } from '@/lib/stock/city-stock-mirror';
import { recordCityStockMovement, reverseCityStockSale } from '@/lib/stock/city-stock-service';
import {
  BOOKING_CITY_DEDUCTION_LIVE_AT,
  STOCK_APP_ADD_TYRE_ACTION,
  buildStockWatchdogMessage,
  londonDayKey,
  runStockWatchdog,
  runStockWatchdogChecks,
  stockWatchdogScope,
  type StockWatchdogChecks,
} from '@/lib/stock/stock-watchdog';
import { GET } from '../../app/api/cron/stock-watchdog/route';

const GLASGOW = '20000000-0000-4000-8000-000000000001';
const EDINBURGH = '20000000-0000-4000-8000-000000000002';
const STAFF = '10000000-0000-4000-8000-000000000001';
const SHIFT = '30000000-0000-4000-8000-000000000001';
const pad = (n: number) => String(n).padStart(12, '0');
const tyre = (n: number) => `40000000-0000-4000-8000-${pad(n)}`;
const booking = (n: number) => `60000000-0000-4000-8000-${pad(n)}`;
const ref = (n: number) => `TR-${1000 + n}`;
const size = (n: number, rim = 16) => `${195 + n * 10}/55/R${rim}`;

/** A daily run, well after bookings started coming off the city stock. */
const NOW = new Date('2027-01-20T06:30:00Z');
const hoursAgo = (hours: number, from = NOW) => new Date(from.getTime() - hours * 3_600_000).toISOString();
/** The same moment the way the watchdog prints it. */
const stamp = (hours: number, from = NOW) => hoursAgo(hours, from).replace(/\.\d{3}Z$/, 'Z');
const LONG_AGO = '2026-06-01T00:00:00Z';

const read = (file: string) => readFileSync(path.resolve(__dirname, '../..', file), 'utf8');

const pg = new PGlite();
const runner: StockQueryRunner = {
  query: (text, params) => pg.query<Record<string, unknown>>(text, params as unknown[]),
};
const check = (now: Date = NOW) => runStockWatchdogChecks(runner, now);

async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query(text, params)).rows as T[];
}

// ── Rows, shaped like production ───────────────────────

async function addTyre(
  n: number,
  options: { stock?: number | null; brand?: string; rim?: number; price?: string | null } = {},
) {
  const rim = options.rim ?? 16;
  await pg.query(
    `INSERT INTO tyre_products (id, brand, pattern, width, aspect, rim, size_display, season, price_new, stock_new, slug)
     VALUES ($1, $2, 'Standard', $3, 55, $4, $5, 'summer', $6, $7, $8)`,
    [
      tyre(n), options.brand ?? 'Budget', 195 + n * 10, rim, size(n, rim),
      'price' in options ? options.price : '58.00',
      'stock' in options ? options.stock : 0,
      `tyre-${n}`,
    ],
  );
}

async function addBalance(n: number, stock: number, options: { city?: string; createdAt?: string } = {}) {
  await pg.query(
    `INSERT INTO stock_inventory_balances (city_id, tyre_product_id, current_stock, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)`,
    [options.city ?? GLASGOW, tyre(n), stock, options.createdAt ?? LONG_AGO],
  );
}

async function addBooking(
  n: number,
  tyres: Array<[number | null, number]>,
  options: { status?: string; completedAt?: string | null; updatedAt?: string; preOrder?: boolean } = {},
) {
  await pg.query(
    `INSERT INTO bookings (id, ref_number, status, has_pre_order_items, completed_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [booking(n), ref(n), options.status ?? 'paid', options.preOrder ?? false, options.completedAt ?? null,
      LONG_AGO, options.updatedAt ?? LONG_AGO],
  );
  for (const [tyreNumber, quantity] of tyres) {
    await pg.query(
      `INSERT INTO booking_tyres (booking_id, tyre_id, quantity, unit_price, service) VALUES ($1, $2, $3, '58.00', 'fit')`,
      [booking(n), tyreNumber === null ? null : tyre(tyreNumber), quantity],
    );
  }
}

/** A row of the total's ledger, as the booking commit and restore write them. */
async function ledger(bookingNumber: number, tyreNumber: number, quantity: number, at: string, type = 'sale') {
  await pg.query(
    `INSERT INTO inventory_movements (tyre_id, booking_id, movement_type, quantity_delta, stock_after, note, created_at)
     VALUES ($1, $2, $3, $4, 0, 'test', $5)`,
    [tyre(tyreNumber), booking(bookingNumber), type, type === 'sale' ? -quantity : quantity, at],
  );
}

interface CityMovement {
  tyre: number;
  delta: number;
  /** The city balance before this movement. */
  before: number;
  at: string;
  type?: 'RECEIVED' | 'SALE' | 'SALE_REVERSAL' | 'RETURN' | 'DAMAGED' | 'CORRECTION';
  booking?: number | null;
  reason?: string | null;
  channel?: 'GARAGE' | 'EMERGENCY_CALL_OUT' | null;
  actor?: string | null;
  city?: string;
}

/** A row of the city ledger. Returns its id. */
async function cityMovement(m: CityMovement): Promise<string> {
  const [row] = await rows<{ id: string }>(
    `INSERT INTO stock_movements
       (city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance,
        actor_user_id, booking_id, sale_channel, reason, occurred_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     RETURNING id`,
    [
      m.city ?? GLASGOW, tyre(m.tyre), m.type ?? 'SALE', m.delta, m.before, m.before + m.delta,
      m.actor ?? null, m.booking == null ? null : booking(m.booking), m.channel ?? null, m.reason ?? null, m.at,
    ],
  );
  return row.id;
}

/** What a paid booking writes in the city ledger by itself. */
const bookingSale = (bookingNumber: number, tyreNumber: number, quantity: number, at: string, before = 10) =>
  cityMovement({
    tyre: tyreNumber, delta: -quantity, before, at,
    booking: bookingNumber, reason: 'booking_sale', channel: 'EMERGENCY_CALL_OUT',
  });

/** What staff write when they record a walk-in sale in the Stock app. */
const handSale = (tyreNumber: number, quantity: number, at: string, before = 10) =>
  cityMovement({ tyre: tyreNumber, delta: -quantity, before, at, channel: 'GARAGE', actor: STAFF });

/** An undo in the Stock app, or (reason 'booking_restore') the automatic return on a refund. */
async function reverse(movementId: string, at: string, reason = 'undo_sale') {
  await pg.query(
    `INSERT INTO stock_movements
       (city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance,
        booking_id, reverses_movement_id, reason, occurred_at, created_at)
     SELECT city_id, tyre_product_id, 'SALE_REVERSAL', -quantity_delta, resulting_balance,
            resulting_balance - quantity_delta, booking_id, id, $2, $3::timestamptz, $3::timestamptz
       FROM stock_movements
      WHERE id = $1`,
    [movementId, reason, at],
  );
}

async function statusHistory(bookingNumber: number, toStatus: string, at: string) {
  await pg.query(
    `INSERT INTO booking_status_history (booking_id, from_status, to_status, created_at)
     VALUES ($1, 'in_progress', $2, $3)`,
    [booking(bookingNumber), toStatus, at],
  );
}

/** The audit row POST /api/stock/cities/[cityId]/tyres writes for a new tyre. */
async function addedFromStockApp(
  entityId: string,
  at: string,
  options: { action?: string; entityType?: string; actor?: string | null } = {},
) {
  await pg.query(
    `INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, after_json, created_at)
     VALUES ($1, 'admin', $2, $3, $4, '{"season":"summer"}'::jsonb, $5)`,
    [
      'actor' in options ? options.actor : STAFF,
      options.entityType ?? 'tyre_product',
      entityId,
      options.action ?? STOCK_APP_ADD_TYRE_ACTION,
      at,
    ],
  );
}

const notifications = () => rows<{
  type: string; title: string; body: string; entity_type: string; entity_id: string;
  severity: string; link: string | null; created_by: string | null; is_read: boolean;
  metadata: Record<string, unknown> | null;
}>(
  `SELECT type, title, body, entity_type, entity_id, severity, link, created_by, is_read, metadata
     FROM admin_notifications
    ORDER BY entity_id`,
);

/** Everything the watchdog must leave exactly as it found it. */
async function stockSnapshot(): Promise<string> {
  return JSON.stringify({
    tyres: await rows('SELECT * FROM tyre_products ORDER BY id'),
    balances: await rows('SELECT * FROM stock_inventory_balances ORDER BY id'),
    cityLedger: await rows('SELECT * FROM stock_movements ORDER BY id'),
    ledger: await rows('SELECT * FROM inventory_movements ORDER BY id'),
    reservations: await rows('SELECT * FROM inventory_reservations ORDER BY id'),
    bookings: await rows('SELECT * FROM bookings ORDER BY id'),
    bookingTyres: await rows('SELECT * FROM booking_tyres ORDER BY id'),
    audit: await rows('SELECT * FROM audit_logs ORDER BY id'),
  });
}

beforeAll(async () => {
  state.pg = pg;
  state.db = drizzle(pg);
  // The columns, types, defaults and constraints of the production tables
  // (drizzle/migrations 0000, 0003 and 0022), without the columns nothing here touches.
  await pg.exec(`
    CREATE TABLE users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      email varchar(255) NOT NULL UNIQUE,
      name varchar(255) NOT NULL,
      role text DEFAULT 'customer' NOT NULL
    );
    CREATE TABLE tyre_products (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      brand varchar(100) NOT NULL,
      pattern varchar(200) NOT NULL,
      width integer NOT NULL,
      aspect integer NOT NULL,
      rim integer NOT NULL,
      size_display varchar(20) NOT NULL,
      season text NOT NULL,
      price_new numeric(10, 2),
      stock_new integer DEFAULT 0,
      stock_ordered integer DEFAULT 0,
      is_local_stock boolean DEFAULT true,
      slug varchar(255) NOT NULL UNIQUE,
      created_at timestamptz DEFAULT NOW(),
      updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE bookings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      ref_number varchar(20) NOT NULL UNIQUE,
      status text DEFAULT 'draft' NOT NULL,
      has_pre_order_items boolean DEFAULT false,
      completed_at timestamptz,
      created_at timestamptz DEFAULT NOW(),
      updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE booking_tyres (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      booking_id uuid REFERENCES bookings(id),
      tyre_id uuid REFERENCES tyre_products(id),
      quantity integer DEFAULT 1 NOT NULL,
      unit_price numeric(10, 2) NOT NULL,
      service text NOT NULL
    );
    CREATE TABLE booking_status_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      booking_id uuid REFERENCES bookings(id),
      from_status text,
      to_status text NOT NULL,
      actor_user_id uuid,
      actor_role text,
      note text,
      created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE inventory_reservations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      tyre_id uuid,
      booking_id uuid,
      quantity integer NOT NULL,
      expires_at timestamptz NOT NULL,
      released boolean DEFAULT false
    );
    CREATE TABLE inventory_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      tyre_id uuid,
      booking_id uuid,
      movement_type text,
      quantity_delta integer NOT NULL,
      stock_after integer NOT NULL,
      actor_user_id uuid,
      note text,
      created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      actor_user_id uuid REFERENCES users(id),
      actor_role varchar(20),
      entity_type varchar(50),
      entity_id uuid,
      action varchar(100),
      before_json jsonb,
      after_json jsonb,
      ip_address inet,
      user_agent text,
      created_at timestamptz DEFAULT NOW()
    );
    CREATE TYPE notification_severity AS ENUM ('info', 'success', 'warning', 'critical');
    CREATE TABLE admin_notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      type text NOT NULL,
      title text NOT NULL,
      body text NOT NULL,
      entity_type text NOT NULL,
      entity_id text NOT NULL,
      severity notification_severity DEFAULT 'info' NOT NULL,
      link text,
      metadata jsonb,
      is_read boolean DEFAULT false NOT NULL,
      read_at timestamptz,
      created_by text,
      created_at timestamptz DEFAULT now() NOT NULL
    );

    CREATE TYPE stock_shift_status AS ENUM ('active', 'ended', 'void');
    CREATE TYPE stock_movement_type AS ENUM ('RECEIVED', 'SALE', 'SALE_REVERSAL', 'RETURN', 'DAMAGED', 'CORRECTION');
    CREATE TYPE stock_sale_channel AS ENUM ('GARAGE', 'EMERGENCY_CALL_OUT');
    CREATE TABLE stock_cities (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      slug varchar(100) NOT NULL UNIQUE,
      name varchar(120) NOT NULL,
      is_active boolean DEFAULT true NOT NULL,
      created_at timestamptz DEFAULT NOW() NOT NULL,
      updated_at timestamptz DEFAULT NOW() NOT NULL
    );
    CREATE TABLE stock_shifts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      city_id uuid NOT NULL REFERENCES stock_cities(id) ON DELETE RESTRICT,
      started_at timestamptz DEFAULT NOW() NOT NULL,
      ended_at timestamptz,
      status stock_shift_status DEFAULT 'active' NOT NULL,
      idempotency_key varchar(200) UNIQUE,
      metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
      created_at timestamptz DEFAULT NOW() NOT NULL,
      updated_at timestamptz DEFAULT NOW() NOT NULL
    );
    CREATE TABLE stock_inventory_balances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      city_id uuid NOT NULL REFERENCES stock_cities(id) ON DELETE CASCADE,
      tyre_product_id uuid NOT NULL REFERENCES tyre_products(id) ON DELETE RESTRICT,
      current_stock integer DEFAULT 0 NOT NULL,
      reserved_stock integer DEFAULT 0 NOT NULL,
      ordered_stock integer DEFAULT 0 NOT NULL,
      min_stock integer DEFAULT 0 NOT NULL,
      target_stock integer DEFAULT 0 NOT NULL,
      created_at timestamptz DEFAULT NOW() NOT NULL,
      updated_at timestamptz DEFAULT NOW() NOT NULL,
      CONSTRAINT stock_inventory_balances_current_stock_nonnegative CHECK (current_stock >= 0)
    );
    CREATE UNIQUE INDEX stock_inventory_balances_city_product_unique
      ON stock_inventory_balances (city_id, tyre_product_id);
    CREATE TABLE stock_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      city_id uuid NOT NULL REFERENCES stock_cities(id) ON DELETE RESTRICT,
      tyre_product_id uuid NOT NULL REFERENCES tyre_products(id) ON DELETE RESTRICT,
      movement_type stock_movement_type NOT NULL,
      quantity_delta integer NOT NULL,
      previous_balance integer NOT NULL,
      resulting_balance integer NOT NULL,
      actor_user_id uuid REFERENCES users(id),
      shift_id uuid REFERENCES stock_shifts(id),
      booking_id uuid REFERENCES bookings(id),
      sale_channel stock_sale_channel,
      reverses_movement_id uuid REFERENCES stock_movements(id),
      idempotency_key varchar(200) UNIQUE,
      reason text,
      note text,
      metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
      occurred_at timestamptz DEFAULT NOW() NOT NULL,
      created_at timestamptz DEFAULT NOW() NOT NULL,
      CONSTRAINT stock_movements_quantity_delta_nonzero CHECK (quantity_delta <> 0),
      CONSTRAINT stock_movements_previous_balance_nonnegative CHECK (previous_balance >= 0),
      CONSTRAINT stock_movements_resulting_balance_nonnegative CHECK (resulting_balance >= 0)
    );
    CREATE UNIQUE INDEX stock_movements_reverses_unique_idx
      ON stock_movements (reverses_movement_id) WHERE reverses_movement_id IS NOT NULL;
    CREATE INDEX stock_movements_city_product_occurred_idx
      ON stock_movements (city_id, tyre_product_id, occurred_at);
    CREATE INDEX stock_movements_booking_idx ON stock_movements (booking_id);

    INSERT INTO users (id, email, name, role) VALUES ('${STAFF}', 'sam@example.test', 'Sam', 'admin');
  `);
}, 30_000);

afterAll(async () => { await pg.close(); });

beforeEach(async () => {
  state.failMirror = false;
  state.failStatement = null;
  state.failConnect = false;
  state.statements.length = 0;
  state.push.mockClear();
  state.email.mockClear();
  await pg.exec(`
    DELETE FROM stock_movements; DELETE FROM inventory_movements; DELETE FROM inventory_reservations;
    DELETE FROM booking_status_history; DELETE FROM booking_tyres; DELETE FROM audit_logs;
    DELETE FROM admin_notifications; DELETE FROM stock_inventory_balances; DELETE FROM stock_shifts;
    DELETE FROM bookings; DELETE FROM tyre_products; DELETE FROM stock_cities;
    INSERT INTO stock_cities (id, slug, name, is_active, created_at) VALUES
      ('${EDINBURGH}', 'edinburgh', 'Edinburgh', true, '2026-06-01'),
      ('${GLASGOW}', 'glasgow', 'Glasgow', true, '2026-03-01');
    INSERT INTO stock_shifts (id, user_id, city_id) VALUES ('${SHIFT}', '${STAFF}', '${GLASGOW}');
  `);
});

afterEach(() => { vi.unstubAllEnvs(); });

describe('the look-back window', () => {
  it('goes back 26 hours, so a daily run with jitter misses nothing', () => {
    expect(stockWatchdogScope(NOW)).toEqual({ now: NOW, windowStart: '2027-01-19T04:30:00.000Z', limit: 10 });
  });

  it('names the day the way the shop sees it, in London time', () => {
    expect(londonDayKey(NOW)).toBe('2027-01-20');
    expect(londonDayKey(new Date('2027-06-30T22:59:00Z'))).toBe('2027-06-30');
    expect(londonDayKey(new Date('2027-06-30T23:30:00Z'))).toBe('2027-07-01');
  });
});

describe('a. the two stock counters', () => {
  const mismatch = async () => (await check()).counterMismatch;

  it('is quiet when the website total equals what the cities hold', async () => {
    await addTyre(1, { stock: 5 });
    await addBalance(1, 5);
    await addTyre(2, { stock: 7 }); // spread over two cities
    await addBalance(2, 4);
    await addBalance(2, 3, { city: EDINBURGH });
    await addTyre(3, { stock: null });
    await addBalance(3, 0);
    await pg.exec(`UPDATE stock_cities SET is_active = false WHERE id = '${EDINBURGH}'`);

    expect(await mismatch()).toEqual({ ok: true, count: 0, differing: 0, notInAnyCity: 0, examples: [] });
  });

  it('reports tyres whose counters differ, the biggest difference first', async () => {
    await addTyre(1, { stock: 4 });
    await addBalance(1, 6);
    await addTyre(2, { stock: 10, brand: 'Michelin' });
    await addBalance(2, 1);
    await addTyre(3, { stock: 5 }); // two cities hold 4 between them
    await addBalance(3, 2);
    await addBalance(3, 2, { city: EDINBURGH });

    expect(await mismatch()).toEqual({
      ok: true, count: 3, differing: 3, notInAnyCity: 0,
      examples: [
        { tyreProductId: tyre(2), size: '215/55/R16', brand: 'Michelin', totalStock: 10, cityStock: 1 },
        { tyreProductId: tyre(1), size: '205/55/R16', brand: 'Budget', totalStock: 4, cityStock: 6 },
        { tyreProductId: tyre(3), size: '225/55/R16', brand: 'Budget', totalStock: 5, cityStock: 4 },
      ],
    });
  });

  it('reports tyres that no city holds, whether they have stock or not', async () => {
    await addTyre(1, { stock: 3 });
    await addTyre(2, { stock: 0 });
    await addTyre(3, { stock: 2 });
    await addBalance(3, 2);

    expect(await mismatch()).toEqual({
      ok: true, count: 2, differing: 0, notInAnyCity: 2,
      examples: [
        { tyreProductId: tyre(1), size: '205/55/R16', brand: 'Budget', totalStock: 3, cityStock: null },
        { tyreProductId: tyre(2), size: '215/55/R16', brand: 'Budget', totalStock: 0, cityStock: null },
      ],
    });
  });

  it('keeps the full counts and caps the examples at ten of each kind', async () => {
    for (let n = 1; n <= 13; n += 1) {
      await addTyre(n, { stock: n });
      await addBalance(n, 0);
    }
    for (let n = 14; n <= 25; n += 1) await addTyre(n);

    const result = await mismatch();

    expect(result).toMatchObject({ ok: true, count: 25, differing: 13, notInAnyCity: 12 });
    expect(result.examples).toHaveLength(20);
    expect(result.examples[0]).toMatchObject({ tyreProductId: tyre(13), totalStock: 13, cityStock: 0 });
    expect(result.examples.slice(10).every((example) => example.cityStock === null)).toBe(true);
  });
});

describe('b. a paid booking that never came off the Stock app', () => {
  beforeEach(async () => {
    await addTyre(1, { stock: 8 });
    await addBalance(1, 10);
  });

  /** A paid booking: its tyres left the total at `at`. The city ledger is up to the test. */
  async function paidBooking(n: number, tyres: Array<[number, number]>, at: string) {
    await addBooking(n, tyres);
    for (const [tyreNumber, quantity] of tyres) await ledger(n, tyreNumber, quantity, at);
  }
  const failed = async (now: Date = NOW) => (await check(now)).failedAutoDeduction;
  const quiet = { ok: true, count: 0, examples: [] };

  it('reports the booking when the city held the tyre and nothing was taken', async () => {
    await paidBooking(1, [[1, 2]], hoursAgo(5));

    expect(await failed()).toEqual({
      ok: true, count: 1,
      examples: [{
        bookingId: booking(1), bookingRef: 'TR-1001', soldAt: stamp(5), quantity: 2, tyres: '2 x 205/55/R16 Budget',
      }],
    });
  });

  it('is quiet when the booking came off the city by itself', async () => {
    await paidBooking(1, [[1, 2]], hoursAgo(5));
    await bookingSale(1, 1, 2, hoursAgo(5));

    expect(await failed()).toEqual(quiet);
  });

  it('is quiet when the city had fewer than were sold and gave what it had', async () => {
    await addTyre(2, { stock: 5 });
    await addBalance(2, 0);
    await paidBooking(1, [[2, 3]], hoursAgo(5));
    await bookingSale(1, 2, 1, hoursAgo(5), 1);

    expect(await failed()).toEqual(quiet);
  });

  it('is quiet when staff recorded the sale for that booking in the Stock app', async () => {
    await paidBooking(1, [[1, 2]], hoursAgo(5));
    await cityMovement({
      tyre: 1, delta: -2, before: 10, at: hoursAgo(6), booking: 1, channel: 'EMERGENCY_CALL_OUT', actor: STAFF,
    });

    expect(await failed()).toEqual(quiet);
  });

  it('reports the booking when that hand-recorded sale was undone afterwards', async () => {
    await paidBooking(1, [[1, 2]], hoursAgo(5));
    const recorded = await cityMovement({
      tyre: 1, delta: -2, before: 10, at: hoursAgo(6), booking: 1, channel: 'EMERGENCY_CALL_OUT', actor: STAFF,
    });
    await reverse(recorded, hoursAgo(4));

    expect(await failed()).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1001', quantity: 2 }] });
  });

  it('is quiet when the booking was refunded or cancelled since', async () => {
    await paidBooking(1, [[1, 2]], hoursAgo(5));
    await ledger(1, 1, 2, hoursAgo(3), 'refund-restore');
    await paidBooking(2, [[1, 1]], hoursAgo(4));
    await ledger(2, 1, 1, hoursAgo(2), 'cancel-restore');

    expect(await failed()).toEqual(quiet);
  });

  it('is quiet when the automatic sale was returned to the city by a refund', async () => {
    await paidBooking(1, [[1, 2]], hoursAgo(5));
    const sale = await bookingSale(1, 1, 2, hoursAgo(5));
    await reverse(sale, hoursAgo(3), 'booking_restore');

    expect(await failed()).toEqual(quiet);
  });

  it('is quiet when the city had none of the tyre at that moment', async () => {
    // No stock, and nothing ever moved.
    await addTyre(2, { stock: 3 });
    await addBalance(2, 0);
    await paidBooking(2, [[2, 1]], hoursAgo(5));
    // Delivered, sold out before the booking, restocked after it: four today, none then.
    await addTyre(3, { stock: 4 });
    await addBalance(3, 4);
    await cityMovement({ tyre: 3, delta: 1, before: 0, at: hoursAgo(40), type: 'RECEIVED', actor: STAFF });
    await cityMovement({ tyre: 3, delta: -1, before: 1, at: hoursAgo(30), channel: 'GARAGE', actor: STAFF });
    await paidBooking(3, [[3, 1]], hoursAgo(5));
    await cityMovement({ tyre: 3, delta: 4, before: 0, at: hoursAgo(2), type: 'RECEIVED', actor: STAFF });
    // Nothing logged before the booking; a delivery and a walk-in sale after it.
    await addTyre(4, { stock: 3 });
    await addBalance(4, 3);
    await paidBooking(4, [[4, 1]], hoursAgo(5));
    await cityMovement({ tyre: 4, delta: 4, before: 0, at: hoursAgo(3), type: 'RECEIVED', actor: STAFF });
    await cityMovement({ tyre: 4, delta: -1, before: 4, at: hoursAgo(2), channel: 'GARAGE', actor: STAFF });

    expect(await failed()).toEqual(quiet);
  });

  it('reports the booking when the city had the tyre then, even if it has none now', async () => {
    await pg.exec('DELETE FROM stock_inventory_balances');
    // Sold out once, then three delivered: three at the time, all sold to walk-ins later.
    await addBalance(1, 0);
    await handSale(1, 1, hoursAgo(40), 1);
    await cityMovement({ tyre: 1, delta: 3, before: 0, at: hoursAgo(30), type: 'RECEIVED', actor: STAFF });
    await paidBooking(1, [[1, 1]], hoursAgo(5));
    await handSale(1, 3, hoursAgo(2), 3);
    // Nothing logged before the booking; the next movement started from two.
    await addTyre(2, { stock: 5 });
    await addBalance(2, 5);
    await paidBooking(2, [[2, 1]], hoursAgo(6));
    await handSale(2, 2, hoursAgo(2), 2);
    await cityMovement({ tyre: 2, delta: 5, before: 0, at: hoursAgo(1), type: 'RECEIVED', actor: STAFF });

    const result = await failed();

    expect(result.count).toBe(2);
    expect(result.examples.map((example) => example.bookingRef)).toEqual(['TR-1001', 'TR-1002']);
  });

  it('is quiet when the primary city does not hold the tyre', async () => {
    await addTyre(2, { stock: 5 }); // only the second city holds it
    await addBalance(2, 5, { city: EDINBURGH });
    await paidBooking(2, [[2, 1]], hoursAgo(5));
    await addTyre(3, { stock: 5 }); // no city holds it
    await paidBooking(3, [[3, 1]], hoursAgo(5));

    expect(await failed()).toEqual(quiet);
  });

  it('is quiet when the tyre was only placed in the city after the sale', async () => {
    await addTyre(2, { stock: 4 });
    await addBalance(2, 4, { createdAt: hoursAgo(3) });
    await paidBooking(2, [[2, 1]], hoursAgo(5));

    expect(await failed()).toEqual(quiet);
  });

  it('is quiet when no stock city is active', async () => {
    await paidBooking(1, [[1, 2]], hoursAgo(5));
    await pg.exec('UPDATE stock_cities SET is_active = false');

    expect(await failed()).toEqual(quiet);
  });

  it('looks at the oldest active city, like the booking code', async () => {
    await addTyre(2, { stock: 5 });
    await addBalance(2, 5, { city: EDINBURGH });
    await paidBooking(2, [[2, 1]], hoursAgo(5));
    await pg.exec(`UPDATE stock_cities SET is_active = false WHERE id = '${GLASGOW}'`);

    expect(await failed()).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1002' }] });
  });

  it('only looks at sales of the last 26 hours', async () => {
    await paidBooking(1, [[1, 1]], hoursAgo(27));
    await paidBooking(2, [[1, 1]], hoursAgo(25));

    expect(await failed()).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1002' }] });
  });

  it('ignores sales from before bookings started coming off the city stock', async () => {
    expect(BOOKING_CITY_DEDUCTION_LIVE_AT).toBe('2026-12-13T03:19:00Z');
    const firstNight = new Date('2026-12-14T02:00:00Z'); // its window starts before the go-live
    await paidBooking(1, [[1, 1]], '2026-12-13T02:00:00Z');
    await paidBooking(2, [[1, 1]], '2026-12-13T03:19:00Z');
    await paidBooking(3, [[1, 1]], '2026-12-13T03:19:01Z');

    expect(await failed(firstNight)).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1003' }] });
  });

  it('names only the tyres of a booking that were missed', async () => {
    await addTyre(2, { stock: 5 });
    await addBalance(2, 5);
    await paidBooking(1, [[1, 2], [2, 1]], hoursAgo(5));
    await bookingSale(1, 1, 2, hoursAgo(5));
    await paidBooking(2, [[1, 2], [2, 1]], hoursAgo(4));

    expect((await failed()).examples).toEqual([
      { bookingId: booking(2), bookingRef: 'TR-1002', soldAt: stamp(4), quantity: 3, tyres: '2 x 205/55/R16 Budget, 1 x 215/55/R16 Budget' },
      { bookingId: booking(1), bookingRef: 'TR-1001', soldAt: stamp(5), quantity: 1, tyres: '1 x 215/55/R16 Budget' },
    ]);
  });

  it('keeps the full count and caps the examples at ten, newest first', async () => {
    for (let n = 1; n <= 12; n += 1) await paidBooking(n, [[1, 1]], hoursAgo(n));

    const result = await failed();

    expect(result.count).toBe(12);
    expect(result.examples).toHaveLength(10);
    expect(result.examples[0].bookingRef).toBe('TR-1001');
  });
});

describe('c. a sale recorded by hand on top of a paid booking', () => {
  beforeEach(async () => {
    await addTyre(1, { stock: 7 });
    await addBalance(1, 7);
    await addBooking(1, [[1, 2]]);
  });

  const doubled = async () => (await check()).doubleRecording;
  const quiet = { ok: true, count: 0, examples: [] };

  it('reports a hand-recorded sale of the same tyre close to the booking sale', async () => {
    await bookingSale(1, 1, 2, hoursAgo(5));
    const recorded = await handSale(1, 1, hoursAgo(3), 8);

    expect(await doubled()).toEqual({
      ok: true, count: 1,
      examples: [{
        movementId: recorded, size: '205/55/R16', brand: 'Budget', bookingRef: 'TR-1001',
        manualQuantity: 1, bookingQuantity: 2, manualAt: stamp(3), bookingAt: stamp(5), recordedBy: 'Sam',
      }],
    });
  });

  it('looks 12 hours either side of the booking sale', async () => {
    await bookingSale(1, 1, 2, hoursAgo(13));
    const before = await handSale(1, 1, hoursAgo(24.9));
    await handSale(1, 1, hoursAgo(25.1));
    const after = await handSale(1, 1, hoursAgo(1.1));
    await handSale(1, 1, hoursAgo(0.9));

    const result = await doubled();

    expect(result.count).toBe(2);
    expect(result.examples.map((example) => example.movementId)).toEqual([after, before]);
  });

  it('reports a pair when only one half is inside the look-back window', async () => {
    await bookingSale(1, 1, 2, hoursAgo(20));
    await handSale(1, 1, hoursAgo(30)); // recorded first, the booking came later
    await addTyre(2, { stock: 7 });
    await addBalance(2, 7);
    await addBooking(2, [[2, 1]]);
    await bookingSale(2, 2, 1, hoursAgo(30));
    await handSale(2, 1, hoursAgo(20)); // booking first, recorded by hand later

    expect((await doubled()).count).toBe(2);
  });

  it('does not report a pair an earlier run already covered', async () => {
    await bookingSale(1, 1, 2, hoursAgo(40));
    await handSale(1, 1, hoursAgo(35));
    await handSale(1, 1, hoursAgo(45));

    expect(await doubled()).toEqual(quiet);
  });

  it('is quiet for a walk-in sale of another tyre', async () => {
    await addTyre(2, { stock: 7 });
    await addBalance(2, 7);
    await bookingSale(1, 1, 2, hoursAgo(5));
    await handSale(2, 1, hoursAgo(3));

    expect(await doubled()).toEqual(quiet);
  });

  it('is quiet when the hand-recorded sale was undone', async () => {
    await bookingSale(1, 1, 2, hoursAgo(5));
    const recorded = await handSale(1, 1, hoursAgo(3), 8);
    await reverse(recorded, hoursAgo(2));

    expect(await doubled()).toEqual(quiet);
  });

  it('is quiet when the booking sale was returned by a refund or cancellation', async () => {
    const sale = await bookingSale(1, 1, 2, hoursAgo(5));
    await handSale(1, 1, hoursAgo(3), 8);
    await reverse(sale, hoursAgo(1), 'booking_restore');

    expect(await doubled()).toEqual(quiet);
  });

  it('is quiet for a hand-recorded sale that names its own booking', async () => {
    await addBooking(2, [[1, 1]]);
    await bookingSale(1, 1, 2, hoursAgo(5));
    await cityMovement({
      tyre: 1, delta: -1, before: 8, at: hoursAgo(3), booking: 2, channel: 'EMERGENCY_CALL_OUT', actor: STAFF,
    });

    expect(await doubled()).toEqual(quiet);
  });

  it('is quiet for other stock movements made by hand', async () => {
    await bookingSale(1, 1, 2, hoursAgo(5));
    await cityMovement({ tyre: 1, delta: 4, before: 8, at: hoursAgo(4), type: 'RECEIVED', actor: STAFF });
    await cityMovement({ tyre: 1, delta: -1, before: 12, at: hoursAgo(3), type: 'DAMAGED', actor: STAFF });
    await cityMovement({ tyre: 1, delta: -2, before: 11, at: hoursAgo(2), type: 'CORRECTION', actor: STAFF });

    expect(await doubled()).toEqual(quiet);
  });

  it('counts a hand-recorded sale once, against the nearest booking', async () => {
    await addBooking(2, [[1, 1]]);
    await bookingSale(1, 1, 2, hoursAgo(8));
    await bookingSale(2, 1, 1, hoursAgo(4), 8);
    await handSale(1, 1, hoursAgo(5), 7);

    expect(await doubled()).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1002', bookingQuantity: 1 }] });
  });

  it('counts every hand-recorded sale near a booking, in any city', async () => {
    await addBalance(1, 3, { city: EDINBURGH });
    await bookingSale(1, 1, 2, hoursAgo(5));
    await handSale(1, 1, hoursAgo(4), 8);
    await cityMovement({ tyre: 1, delta: -1, before: 3, at: hoursAgo(3), channel: 'GARAGE', city: EDINBURGH });

    const result = await doubled();

    expect(result.count).toBe(2);
    expect(result.examples.map((example) => example.recordedBy)).toEqual([null, 'Sam']);
  });

  it('keeps the full count and caps the examples at ten', async () => {
    await bookingSale(1, 1, 2, hoursAgo(6));
    for (let n = 1; n <= 11; n += 1) await handSale(1, 1, hoursAgo(n / 2));

    const result = await doubled();

    expect(result.count).toBe(11);
    expect(result.examples).toHaveLength(10);
  });
});

describe('d. a finished job that never came off stock', () => {
  beforeEach(async () => {
    await addTyre(1, { stock: 6 });
    await addBalance(1, 6);
    await addTyre(2, { stock: 4 });
    await addBalance(2, 4);
  });

  const unsold = async () => (await check()).soldNotDeducted;
  const quiet = { ok: true, count: 0, examples: [] };

  it('reports a completed booking that holds tyres and has no sale', async () => {
    await addBooking(1, [[1, 2], [2, 1]], { status: 'completed', completedAt: hoursAgo(4) });

    expect(await unsold()).toEqual({
      ok: true, count: 1,
      examples: [{
        bookingId: booking(1), bookingRef: 'TR-1001', completedAt: stamp(4), quantity: 3,
        tyres: '2 x 205/55/R16 Budget, 1 x 215/55/R16 Budget', hasPreOrderItems: false,
      }],
    });
  });

  it('is quiet when the booking took its tyres off stock', async () => {
    await addBooking(1, [[1, 2]], { status: 'completed', completedAt: hoursAgo(4) });
    await ledger(1, 1, 2, hoursAgo(30));

    expect(await unsold()).toEqual(quiet);
  });

  it('is quiet for bookings that are not completed', async () => {
    await addBooking(1, [[1, 2]], { status: 'paid', completedAt: hoursAgo(4) });
    await addBooking(2, [[1, 2]], { status: 'in_progress', completedAt: hoursAgo(4) });
    await addBooking(3, [[1, 2]], { status: 'cancelled', completedAt: hoursAgo(4) });

    expect(await unsold()).toEqual(quiet);
  });

  it('only looks at jobs completed in the last 26 hours', async () => {
    await addBooking(1, [[1, 1]], { status: 'completed', completedAt: hoursAgo(27) });
    await addBooking(2, [[1, 1]], { status: 'completed', completedAt: hoursAgo(25) });

    expect(await unsold()).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1002' }] });
  });

  it('is quiet for jobs without a stocked tyre', async () => {
    await addBooking(1, [], { status: 'completed', completedAt: hoursAgo(4) }); // a puncture repair
    await addBooking(2, [[null, 2]], { status: 'completed', completedAt: hoursAgo(4) }); // a tyre typed in by hand

    expect(await unsold()).toEqual(quiet);
  });

  it('leaves out tyres staff recorded against the booking in the Stock app', async () => {
    await addBooking(1, [[1, 2], [2, 1]], { status: 'completed', completedAt: hoursAgo(4) });
    await cityMovement({ tyre: 1, delta: -2, before: 6, at: hoursAgo(5), booking: 1, channel: 'EMERGENCY_CALL_OUT', actor: STAFF });

    expect(await unsold()).toMatchObject({
      count: 1, examples: [{ bookingRef: 'TR-1001', quantity: 1, tyres: '1 x 215/55/R16 Budget' }],
    });

    const second = await cityMovement({ tyre: 2, delta: -1, before: 4, at: hoursAgo(5), booking: 1, channel: 'EMERGENCY_CALL_OUT', actor: STAFF });
    expect(await unsold()).toEqual(quiet);

    await reverse(second, hoursAgo(3));
    expect(await unsold()).toMatchObject({ count: 1, examples: [{ quantity: 1, tyres: '1 x 215/55/R16 Budget' }] });
  });

  it('dates a job without a completion time from its status history, then from its last update', async () => {
    await addBooking(1, [[1, 1]], { status: 'completed' });
    await statusHistory(1, 'completed', hoursAgo(3));
    await addBooking(2, [[1, 1]], { status: 'completed', updatedAt: hoursAgo(1) });
    await statusHistory(2, 'completed', hoursAgo(40)); // finished long ago, only edited today
    await addBooking(3, [[1, 1]], { status: 'completed', updatedAt: hoursAgo(2) });
    await addBooking(4, [[1, 1]], { status: 'completed', updatedAt: hoursAgo(50) });

    expect((await unsold()).examples.map((example) => [example.bookingRef, example.completedAt])).toEqual([
      ['TR-1003', stamp(2)],
      ['TR-1001', stamp(3)],
    ]);
  });

  it('says when the job had special-order tyres', async () => {
    await addBooking(1, [[1, 2]], { status: 'completed', completedAt: hoursAgo(4), preOrder: true });

    expect(await unsold()).toMatchObject({ count: 1, examples: [{ hasPreOrderItems: true }] });
  });

  it('keeps the full count and caps the examples at ten, newest first', async () => {
    for (let n = 1; n <= 11; n += 1) {
      await addBooking(n, [[1, 1]], { status: 'completed', completedAt: hoursAgo(n) });
    }

    const result = await unsold();

    expect(result.count).toBe(11);
    expect(result.examples).toHaveLength(10);
    expect(result.examples[0].bookingRef).toBe('TR-1001');
  });
});

describe('e. tyres added from the Stock app that still need a price', () => {
  const unpriced = async () => (await check()).newTyresToPrice;
  const quiet = { ok: true, count: 0, examples: [] };

  it('reports a new tyre that still has the default price of its rim size', async () => {
    await addTyre(1, { rim: 17, price: '72.00', stock: 4 });
    await addBalance(1, 4);
    await addedFromStockApp(tyre(1), hoursAgo(6));

    expect(await unpriced()).toEqual({
      ok: true, count: 1,
      examples: [{
        tyreProductId: tyre(1), size: '205/55/R17', brand: 'Budget', price: 72, addedAt: stamp(6), addedBy: 'Sam',
      }],
    });
  });

  it('knows the default of every rim size, and the fallback for the others', async () => {
    const rims = [13, 15, 17, 19, 21, 22, 24];
    for (const [index, rim] of rims.entries()) {
      await addTyre(index + 1, { rim, price: `${getDefaultPriceString(rim)}.00` });
      await addedFromStockApp(tyre(index + 1), hoursAgo(index + 1));
    }

    const result = await unpriced();

    expect(result.count).toBe(rims.length);
    expect(result.examples.map((example) => example.price)).toEqual([48, 58, 72, 92, 115, 130, 58]);
  });

  it('is quiet once the price was changed', async () => {
    await addTyre(1, { price: '59.99' });
    await addedFromStockApp(tyre(1), hoursAgo(6));
    await addTyre(2, { rim: 17, price: '58.00' }); // the default of another rim size is a real price here
    await addedFromStockApp(tyre(2), hoursAgo(6));

    expect(await unpriced()).toEqual(quiet);
  });

  it('reports a new tyre with no price at all', async () => {
    await addTyre(1, { price: null });
    await addedFromStockApp(tyre(1), hoursAgo(6), { actor: null });

    expect(await unpriced()).toMatchObject({ count: 1, examples: [{ price: null, addedBy: null }] });
  });

  it('only looks at tyres added in the last 26 hours', async () => {
    await addTyre(1);
    await addedFromStockApp(tyre(1), hoursAgo(27));
    await addTyre(2);
    await addedFromStockApp(tyre(2), hoursAgo(25));

    expect(await unpriced()).toMatchObject({ count: 1, examples: [{ tyreProductId: tyre(2) }] });
  });

  it('only looks at tyres the Stock app added', async () => {
    await addTyre(1); // at the default price, but added elsewhere
    await addTyre(2);
    await addedFromStockApp(tyre(2), hoursAgo(6), { action: 'tyre_price_updated' });
    await addTyre(3);
    await addedFromStockApp(tyre(3), hoursAgo(6), { entityType: 'booking' });

    expect(await unpriced()).toEqual(quiet);
  });

  it('counts a tyre once, and ignores one that was deleted since', async () => {
    await addTyre(1);
    await addedFromStockApp(tyre(1), hoursAgo(8));
    await addedFromStockApp(tyre(1), hoursAgo(6));
    await addedFromStockApp(tyre(99), hoursAgo(6));

    expect(await unpriced()).toMatchObject({ count: 1, examples: [{ tyreProductId: tyre(1), addedAt: stamp(6) }] });
  });

  it('keeps the full count and caps the examples at ten', async () => {
    for (let n = 1; n <= 11; n += 1) {
      await addTyre(n);
      await addedFromStockApp(tyre(n), hoursAgo(n));
    }

    const result = await unpriced();

    expect(result.count).toBe(11);
    expect(result.examples).toHaveLength(10);
  });

  it('follows the audit row and the default price the Stock app really writes', () => {
    const route = read('app/api/stock/cities/[cityId]/tyres/route.ts');
    expect(route).toContain(`action: '${STOCK_APP_ADD_TYRE_ACTION}'`);
    expect(route).toContain("entityType: 'tyre_product'");
    expect(route).toContain('entityId: result.tyreProductId');
    expect(read('lib/stock/create-city-tyre.ts')).toContain('getDefaultPriceString(size.rim)');
  });
});

describe('the message an admin reads', () => {
  const nothing = (): StockWatchdogChecks => ({
    counterMismatch: { ok: true, count: 0, differing: 0, notInAnyCity: 0, examples: [] },
    failedAutoDeduction: { ok: true, count: 0, examples: [] },
    doubleRecording: { ok: true, count: 0, examples: [] },
    soldNotDeducted: { ok: true, count: 0, examples: [] },
    newTyresToPrice: { ok: true, count: 0, examples: [] },
  });
  const differing = (n: number) => ({
    tyreProductId: tyre(n), size: size(n), brand: 'Budget', totalStock: 4, cityStock: 6,
  });
  const unplaced = (n: number) => ({
    tyreProductId: tyre(n), size: size(n), brand: 'Budget', totalStock: 3, cityStock: null,
  });
  const newTyre = (n: number, price: number | null) => ({
    tyreProductId: tyre(n), size: size(n), brand: 'Budget', price, addedAt: stamp(1), addedBy: 'Sam',
  });

  it('says nothing when there is nothing to say', () => {
    expect(buildStockWatchdogMessage(nothing())).toBeNull();
  });

  it('tells the owner to count when stock numbers are wrong', () => {
    const checks = nothing();
    checks.counterMismatch = { ok: true, count: 1, differing: 1, notInAnyCity: 0, examples: [differing(1)] };

    expect(buildStockWatchdogMessage(checks)).toEqual({
      title: 'Stock check: 1 thing to look at',
      body: 'The website and the Stock app show different numbers for 1 tyre: 205/55/R16 Budget (website 4, Stock app 6). '
        + 'Count these tyres and correct the numbers in the Stock app.',
    });
  });

  it('shows two examples and says how many more there are', () => {
    const checks = nothing();
    checks.counterMismatch = {
      ok: true, count: 17, differing: 17, notInAnyCity: 0, examples: [differing(1), differing(2), differing(3)],
    };
    checks.soldNotDeducted = {
      ok: true, count: 2,
      examples: [
        { bookingId: booking(1), bookingRef: 'TR-1001', completedAt: stamp(1), quantity: 2, tyres: '2 x 205/55/R16 Budget', hasPreOrderItems: true },
        { bookingId: booking(2), bookingRef: 'TR-1002', completedAt: stamp(2), quantity: 1, tyres: '1 x 215/55/R16 Budget', hasPreOrderItems: false },
      ],
    };

    expect(buildStockWatchdogMessage(checks)).toEqual({
      title: 'Stock check: 19 things to look at',
      body: '2 finished jobs were never taken off stock: TR-1001 (2 x 205/55/R16 Budget, special order), TR-1002 (1 x 215/55/R16 Budget). '
        + 'The website and the Stock app show different numbers for 17 tyres: 205/55/R16 Budget (website 4, Stock app 6), '
        + '215/55/R16 Budget (website 4, Stock app 6) and 15 more. '
        + 'Count these tyres and correct the numbers in the Stock app.',
    });
  });

  it('tells the owner what to do when tyres only need placing or pricing', () => {
    const placing = nothing();
    placing.counterMismatch = { ok: true, count: 2, differing: 0, notInAnyCity: 2, examples: [unplaced(1), unplaced(2)] };
    expect(buildStockWatchdogMessage(placing)?.body).toBe(
      '2 tyres are not in the Stock app yet: 205/55/R16 Budget, 215/55/R16 Budget. '
      + 'Open the stock list in the Stock app and they will be added.',
    );

    const pricing = nothing();
    pricing.newTyresToPrice = { ok: true, count: 2, examples: [newTyre(1, 59.5), newTyre(2, null)] };
    expect(buildStockWatchdogMessage(pricing)?.body).toBe(
      '2 new tyres still have the starting price: 205/55/R16 Budget (£59.50), 215/55/R16 Budget (no price). '
      + 'Set the right price for the new tyres.',
    );

    const both = nothing();
    both.counterMismatch = { ok: true, count: 1, differing: 0, notInAnyCity: 1, examples: [unplaced(1)] };
    both.newTyresToPrice = { ok: true, count: 1, examples: [newTyre(2, 58)] };
    expect(buildStockWatchdogMessage(both)).toEqual({
      title: 'Stock check: 2 things to look at',
      body: '1 tyre is not in the Stock app yet: 205/55/R16 Budget. '
        + '1 new tyre still has the starting price: 215/55/R16 Budget (£58). '
        + 'Open the stock list in the Stock app so they are added, and set the right price for the new tyre.',
    });
  });
});

/** One finding in every check, relative to NOW. Six things in total. */
async function somethingInEveryCheck() {
  await addTyre(1, { stock: 4 }); // a. counters differ
  await addBalance(1, 6);
  await addTyre(2, { stock: 3 }); // a. no city holds it
  await addTyre(3, { stock: 8 }); // b. paid, never taken off the city
  await addBalance(3, 8);
  await addBooking(1, [[3, 2]]);
  await ledger(1, 3, 2, hoursAgo(5));
  await addTyre(4, { stock: 5 }); // c. booking sale plus a hand-recorded sale
  await addBalance(4, 5);
  await addBooking(2, [[4, 1]]);
  await ledger(2, 4, 1, hoursAgo(9));
  await bookingSale(2, 4, 1, hoursAgo(9), 7);
  await handSale(4, 1, hoursAgo(7), 6);
  await addTyre(5, { stock: 2 }); // d. finished, never sold
  await addBalance(5, 2);
  await addBooking(3, [[5, 2]], { status: 'completed', completedAt: hoursAgo(3) });
  await addTyre(6, { stock: 4, rim: 17, price: '72.00' }); // e. new, default price
  await addBalance(6, 4);
  await addedFromStockApp(tyre(6), hoursAgo(6));
}

const SIX_THINGS = {
  title: 'Stock check: 6 things to look at',
  body: '1 paid booking was not taken off the Stock app: TR-1001 (2 x 225/55/R16 Budget). '
    + '1 sale may have been taken off stock twice: 235/55/R16 Budget (booking TR-1002, also recorded by hand by Sam). '
    + '1 finished job was never taken off stock: TR-1003 (2 x 245/55/R16 Budget). '
    + 'The website and the Stock app show different numbers for 1 tyre: 205/55/R16 Budget (website 4, Stock app 6). '
    + '1 tyre is not in the Stock app yet: 215/55/R16 Budget. '
    + '1 new tyre still has the starting price: 255/55/R17 Budget (£72). '
    + 'Count these tyres, correct the numbers in the Stock app and set the right price for the new tyre.',
};

describe('the daily run', () => {
  it('notifies nobody when nothing is wrong', async () => {
    await addTyre(1, { stock: 5 });
    await addBalance(1, 5);
    await addBooking(1, [[1, 2]], { status: 'completed', completedAt: hoursAgo(4) });
    await ledger(1, 1, 2, hoursAgo(6));
    await bookingSale(1, 1, 2, hoursAgo(6), 7);

    const result = await runStockWatchdog({ now: NOW });

    expect(result).toMatchObject({
      ok: true, ranAt: '2027-01-20T06:30:00.000Z', windowStart: '2027-01-19T04:30:00.000Z', day: '2027-01-20',
      totalFindings: 0, notification: { sent: false, reason: 'nothing_found' },
    });
    expect(await notifications()).toEqual([]);
    expect(state.push).not.toHaveBeenCalled();
    expect(state.statements.some((statement) => statement.includes('admin_notifications'))).toBe(false);
  });

  it('sends one plain notification with counts, examples and what to do', async () => {
    vi.stubEnv('ZEPTOMAIL_API_KEY', 'fixture-key');
    await somethingInEveryCheck();

    const result = await runStockWatchdog({ now: NOW });

    expect(result).toMatchObject({ ok: true, day: '2027-01-20', totalFindings: 6, notification: { sent: true, ...SIX_THINGS } });
    expect(result.checks).toMatchObject({
      counterMismatch: { ok: true, count: 2, differing: 1, notInAnyCity: 1 },
      failedAutoDeduction: { ok: true, count: 1 },
      doubleRecording: { ok: true, count: 1 },
      soldNotDeducted: { ok: true, count: 1 },
      newTyresToPrice: { ok: true, count: 1 },
    });

    const saved = await notifications();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      type: 'stock.watchdog', ...SIX_THINGS, entity_type: 'stock', entity_id: '2027-01-20',
      severity: 'warning', link: '/admin/stock', created_by: 'cron', is_read: false,
    });
    expect(saved[0].metadata).toMatchObject({
      adminPath: '/admin/stock', day: '2027-01-20',
      counts: {
        stockNumbersDiffer: 1, notInAnyCity: 1, failedAutoDeduction: 1,
        doubleRecording: 1, soldNotDeducted: 1, newTyresToPrice: 1,
      },
      examples: { failedAutoDeduction: [{ bookingRef: 'TR-1001' }], soldNotDeducted: [{ bookingRef: 'TR-1003' }] },
    });
    expect(result.notification.id).toEqual(expect.any(String));
  });

  it('reaches phones as an ordinary notification, never as an emergency alert, and sends no email', async () => {
    vi.stubEnv('ZEPTOMAIL_API_KEY', 'fixture-key');
    await somethingInEveryCheck();

    await runStockWatchdog({ now: NOW });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(state.push).toHaveBeenCalledTimes(1);
    expect(state.push.mock.calls[0][0]).toMatchObject({
      title: SIX_THINGS.title, url: '/admin/stock', urgency: 'normal', requireInteraction: false,
    });
    expect(state.email).not.toHaveBeenCalled();
  });

  it('does not notify a second time on the same day, and does again the next day', async () => {
    await somethingInEveryCheck();

    const first = await runStockWatchdog({ now: NOW });
    const again = await runStockWatchdog({ now: new Date(NOW.getTime() + 3 * 3_600_000) });

    expect(first.notification.sent).toBe(true);
    expect(again).toMatchObject({ ok: true, totalFindings: 6, notification: { sent: false, reason: 'already_notified_today' } });
    expect(await notifications()).toHaveLength(1);
    expect(state.push).toHaveBeenCalledTimes(1);

    // A day later only the snapshot still applies: the two counter findings.
    const nextDay = await runStockWatchdog({ now: new Date(NOW.getTime() + 24 * 3_600_000) });

    expect(nextDay).toMatchObject({ day: '2027-01-21', totalFindings: 2, notification: { sent: true } });
    expect((await notifications()).map((row) => row.entity_id)).toEqual(['2027-01-20', '2027-01-21']);
  });

  it('a dry run reports everything and notifies nobody', async () => {
    await somethingInEveryCheck();

    const dry = await runStockWatchdog({ now: NOW, dryRun: true });

    expect(dry).toMatchObject({ ok: true, totalFindings: 6, notification: { sent: false, reason: 'dry_run', ...SIX_THINGS } });
    expect(await notifications()).toEqual([]);
    expect(state.push).not.toHaveBeenCalled();

    expect((await runStockWatchdog({ now: NOW })).notification.sent).toBe(true);
  });

  it('still runs the other checks, and still notifies, when one check fails', async () => {
    await somethingInEveryCheck();
    state.failStatement = 'city_totals';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await runStockWatchdog({ now: NOW });

    expect(result.ok).toBe(false);
    expect(result.checks.counterMismatch).toEqual({
      ok: false, count: 0, differing: 0, notInAnyCity: 0, examples: [], error: 'simulated query failure',
    });
    expect(result.totalFindings).toBe(4);
    expect(result.notification).toMatchObject({ sent: true, title: 'Stock check: 4 things to look at' });
    expect(await notifications()).toHaveLength(1);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('says so when the notification could not be saved', async () => {
    await somethingInEveryCheck();
    await pg.exec("ALTER TABLE admin_notifications ADD CONSTRAINT refuse_watchdog CHECK (type <> 'stock.watchdog')");
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await runStockWatchdog({ now: NOW });

      expect(result).toMatchObject({ ok: false, totalFindings: 6, notification: { sent: false, reason: 'save_failed' } });
      expect(await notifications()).toEqual([]);
    } finally {
      await pg.exec('ALTER TABLE admin_notifications DROP CONSTRAINT refuse_watchdog');
      logged.mockRestore();
    }
  });

  it('only reads: stock, bookings and ledgers are exactly as they were', async () => {
    await somethingInEveryCheck();
    const before = await stockSnapshot();

    await runStockWatchdog({ now: NOW });

    expect(await stockSnapshot()).toBe(before);
    // Each of the five checks ran inside its own read-only transaction...
    expect(state.statements.filter((statement) => statement === 'BEGIN TRANSACTION READ ONLY')).toHaveLength(5);
    expect(state.statements.filter((statement) => statement === 'COMMIT')).toHaveLength(5);
    // ...and the watchdog sent no statement that writes.
    expect(state.statements.filter((statement) => /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/.test(statement))).toEqual([]);
  });

  it('the database itself refuses a write made during a check', async () => {
    await somethingInEveryCheck();
    const refused: string[] = [];
    const meddling: StockQueryRunner = {
      query: async (text, params) => {
        if (/^\s*(WITH|SELECT)\b/.test(text)) {
          await pg.query('SAVEPOINT attempt');
          try {
            await pg.query('UPDATE tyre_products SET stock_new = 99');
          } catch (err) {
            refused.push(err instanceof Error ? err.message : String(err));
          }
          await pg.query('ROLLBACK TO SAVEPOINT attempt');
        }
        return pg.query<Record<string, unknown>>(text, params as unknown[]);
      },
    };

    const checks = await runStockWatchdogChecks(meddling, NOW);

    expect(refused).toHaveLength(5);
    expect(refused.every((message) => /read-only transaction/i.test(message))).toBe(true);
    expect(Object.values(checks).every((result) => result.ok)).toBe(true);
    expect(await rows('SELECT stock_new FROM tyre_products WHERE stock_new = 99')).toEqual([]);
  });
});

describe('with the real booking and Stock app code', () => {
  beforeEach(async () => {
    await addTyre(1, { stock: 10 });
    await addBalance(1, 10);
    await addBooking(1, [[1, 2]]);
  });

  const pay = () => commitReservationsForBooking({ bookingId: booking(1), actor: 'webhook' });
  const refund = () => restoreBookingStock({ bookingId: booking(1), reason: 'refund', actor: 'admin' });
  const checkNow = () => check(new Date());
  const counts = async () => {
    const checks = await checkNow();
    return {
      a: checks.counterMismatch.count, b: checks.failedAutoDeduction.count, c: checks.doubleRecording.count,
      d: checks.soldNotDeducted.count, e: checks.newTyresToPrice.count,
    };
  };
  const walkInSale = () => recordCityStockMovement({
    cityId: GLASGOW, tyreProductId: tyre(1), movementType: 'SALE', quantityDelta: -1,
    saleChannel: 'GARAGE', actorUserId: STAFF, shiftId: SHIFT,
  });
  const recordForBooking = (quantity: number) => recordCityStockMovement({
    cityId: GLASGOW, tyreProductId: tyre(1), movementType: 'SALE', quantityDelta: -quantity,
    bookingId: booking(1), saleChannel: 'EMERGENCY_CALL_OUT', actorUserId: STAFF,
  });

  it('a normal paid booking raises nothing', async () => {
    expect(await pay()).toMatchObject({ success: true, alreadyCommitted: false });

    expect(await counts()).toEqual({ a: 0, b: 0, c: 0, d: 0, e: 0 });
  });

  it('reports a booking whose city side failed, until it is refunded', async () => {
    state.failMirror = true;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await pay()).toMatchObject({ success: true });
    logged.mockRestore();
    state.failMirror = false;

    const checks = await checkNow();
    expect(checks.failedAutoDeduction).toMatchObject({
      count: 1, examples: [{ bookingRef: 'TR-1001', quantity: 2, tyres: '2 x 205/55/R16 Budget' }],
    });
    expect(checks.counterMismatch).toMatchObject({ differing: 1, examples: [{ totalStock: 8, cityStock: 10 }] });

    expect(await refund()).toMatchObject({ success: true });
    expect(await counts()).toEqual({ a: 0, b: 0, c: 0, d: 0, e: 0 });
  });

  it('stops reporting it once staff record the sale against the booking', async () => {
    state.failMirror = true;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await pay();
    logged.mockRestore();
    state.failMirror = false;
    expect((await counts()).b).toBe(1);

    expect((await recordForBooking(2)).success).toBe(true);

    expect(await counts()).toEqual({ a: 0, b: 0, c: 0, d: 0, e: 0 });
  });

  it('reports a tyre that was placed in the city by the booking when its sale then failed', async () => {
    await addTyre(2, { stock: 3 }); // no city holds it yet
    await addBooking(2, [[2, 1]]);
    state.failStatement = "'EMERGENCY_CALL_OUT'"; // only the sale itself fails
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await commitReservationsForBooking({ bookingId: booking(2), actor: 'webhook' });
    logged.mockRestore();
    state.failStatement = null;

    expect(await rows('SELECT current_stock FROM stock_inventory_balances WHERE tyre_product_id = $1', [tyre(2)]))
      .toEqual([{ current_stock: 3 }]);
    expect((await checkNow()).failedAutoDeduction).toMatchObject({
      count: 1, examples: [{ bookingRef: 'TR-1002', tyres: '1 x 215/55/R16 Budget' }],
    });
  });

  it('is quiet when the city had none of the tyre, or did not hold it', async () => {
    await addTyre(2, { stock: 3 }); // the city count is already at zero
    await addBalance(2, 0);
    await addBooking(2, [[2, 1]]);
    await addTyre(3, { stock: 3 }); // no city holds it: the booking places it first
    await addBooking(3, [[3, 1]]);
    await addTyre(4, { stock: 5 }); // only the second city holds it
    await addBalance(4, 5, { city: EDINBURGH });
    await addBooking(4, [[4, 1]]);

    for (const n of [2, 3, 4]) {
      expect(await commitReservationsForBooking({ bookingId: booking(n), actor: 'webhook' })).toMatchObject({ success: true });
    }

    expect((await checkNow()).failedAutoDeduction).toEqual({ ok: true, count: 0, examples: [] });
  });

  it('reports a booking staff recorded by hand and then undid', async () => {
    const recorded = await recordForBooking(2);
    expect(recorded.success).toBe(true);
    await pay(); // skips the city: staff already recorded this booking
    expect((await counts()).b).toBe(0);

    const [sale] = await rows<{ id: string }>("SELECT id FROM stock_movements WHERE movement_type = 'SALE'");
    expect((await reverseCityStockSale({ movementId: sale.id, actorUserId: STAFF })).success).toBe(true);

    expect((await checkNow()).failedAutoDeduction).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1001' }] });
  });

  it('suspects a walk-in sale recorded next to a paid booking, until it is undone', async () => {
    await pay();
    expect((await walkInSale()).success).toBe(true);

    const [recorded] = await rows<{ id: string }>("SELECT id FROM stock_movements WHERE booking_id IS NULL AND movement_type = 'SALE'");
    expect((await checkNow()).doubleRecording).toMatchObject({
      count: 1,
      examples: [{
        movementId: recorded.id, size: '205/55/R16', brand: 'Budget', bookingRef: 'TR-1001',
        manualQuantity: 1, bookingQuantity: 2, recordedBy: 'Sam',
      }],
    });

    expect((await reverseCityStockSale({ movementId: recorded.id, actorUserId: STAFF })).success).toBe(true);
    expect(await counts()).toEqual({ a: 0, b: 0, c: 0, d: 0, e: 0 });
  });

  it('drops the suspicion when the booking is refunded', async () => {
    await pay();
    await walkInSale();
    expect((await counts()).c).toBe(1);

    await refund();

    expect((await counts()).c).toBe(0);
  });

  it('reports a completed job until its tyres are taken off stock', async () => {
    await pg.query("UPDATE bookings SET status = 'completed', completed_at = NOW() WHERE id = $1", [booking(1)]);
    expect((await checkNow()).soldNotDeducted).toMatchObject({
      count: 1, examples: [{ bookingRef: 'TR-1001', quantity: 2, tyres: '2 x 205/55/R16 Budget' }],
    });

    await pay();

    expect(await counts()).toEqual({ a: 0, b: 0, c: 0, d: 0, e: 0 });
  });
});

describe('GET /api/cron/stock-watchdog', () => {
  const request = (secret: string | null, query = '') => new Request(
    `https://example.test/api/cron/stock-watchdog${query}`,
    secret === null ? undefined : { headers: { authorization: `Bearer ${secret}` } },
  );

  beforeEach(async () => {
    await addTyre(1, { stock: 4 });
    await addBalance(1, 6);
  });

  it('refuses callers without the cron secret, and reads nothing', async () => {
    vi.stubEnv('CRON_SECRET', '');
    expect((await GET(request('undefined'))).status).toBe(401);
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    expect((await GET(request(null))).status).toBe(401);
    expect((await GET(request('wrong'))).status).toBe(401);

    expect(state.statements).toEqual([]);
    expect(await notifications()).toEqual([]);
  });

  it('returns the full result and notifies the admins once', async () => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');

    const response = await GET(request('fixture-cron-secret'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(body).toMatchObject({
      ok: true, day: londonDayKey(new Date()), totalFindings: 1,
      checks: {
        counterMismatch: { ok: true, count: 1, differing: 1, examples: [{ size: '205/55/R16', totalStock: 4, cityStock: 6 }] },
        failedAutoDeduction: { ok: true, count: 0, examples: [] },
        doubleRecording: { ok: true, count: 0, examples: [] },
        soldNotDeducted: { ok: true, count: 0, examples: [] },
        newTyresToPrice: { ok: true, count: 0, examples: [] },
      },
      notification: { sent: true, title: 'Stock check: 1 thing to look at' },
    });

    const second = await (await GET(request('fixture-cron-secret'))).json();
    expect(second.notification).toMatchObject({ sent: false, reason: 'already_notified_today' });
    expect(await notifications()).toHaveLength(1);
  });

  it('runs without notifying anyone when asked for a dry run', async () => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');

    const response = await GET(request('fixture-cron-secret', '?dryRun=1'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ totalFindings: 1, notification: { sent: false, reason: 'dry_run' } });
    expect(await notifications()).toEqual([]);
  });

  it('answers 500 with what it did find when a check could not run', async () => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    state.failStatement = 'audit_logs';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(request('fixture-cron-secret'));
    const body = await response.json();
    logged.mockRestore();

    expect(response.status).toBe(500);
    expect(body).toMatchObject({
      ok: false, totalFindings: 1,
      checks: { counterMismatch: { ok: true, count: 1 }, newTyresToPrice: { ok: false, count: 0 } },
      notification: { sent: true },
    });
  });

  it('answers 500 without details when the run itself breaks', async () => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    state.failConnect = true;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(request('fixture-cron-secret'));
    const body = await response.text();
    logged.mockRestore();

    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toEqual({ ok: false, error: 'Stock watchdog failed' });
    expect(body).not.toContain('simulated connection failure');
  });

  it('is scheduled once a day, and only once', () => {
    const crons = JSON.parse(read('vercel.json')).crons as Array<{ path: string; schedule: string }>;

    expect(crons.filter((cron) => cron.path.includes('stock-watchdog'))).toEqual([
      { path: '/api/cron/stock-watchdog', schedule: '30 6 * * *' },
    ]);
  });
});
