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
  /** What that failure says. */
  failMessage: 'simulated query failure',
  /** Makes this many of the next pooled connections fail. */
  failConnects: 0,
  /** Makes the pool itself impossible to create. */
  failPool: false,
  /**
   * PGlite is one session. With this on, a connection that opens a
   * transaction keeps the session until it ends it, and every other
   * connection waits, the way separate connections wait on a lock.
   */
  serialize: false,
  session: Promise.resolve() as Promise<void>,
  /** Every statement sent through a pooled connection. */
  statements: [] as string[],
  /** The parameters of those statements. */
  parameters: [] as unknown[][],
  push: vi.fn<(payload: Record<string, unknown>) => Promise<void>>(async () => {}),
  /** The alert to the staff iPhones. */
  phonePush: vi.fn(async (): Promise<{ accepted: number }> => ({ accepted: 2 })),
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
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPush: state.phonePush }));
vi.mock('@/lib/email/sender', () => ({ sendWithFallback: state.email }));

// The watchdog, the booking code and the Stock app each open their own pooled
// connection; hand them the isolated database.
vi.mock('@neondatabase/serverless', () => ({
  Pool: vi.fn(function MockPool() {
    if (state.failPool) throw new Error('simulated pool failure');
    return {
      connect: async () => {
        if (state.failConnects > 0) {
          state.failConnects -= 1;
          throw new Error('simulated connection failure');
        }
        /** Set while this connection holds the session; hands it to the next in line. */
        const held = { handBack: null as (() => void) | null };
        const handBack = () => {
          held.handBack?.();
          held.handBack = null;
        };
        const run = async (text: string, params?: unknown[]) => {
          state.statements.push(text);
          state.parameters.push(params ?? []);
          if (state.failMirror && text.includes('INSERT INTO stock_movements')) {
            throw new Error('simulated stock_movements failure');
          }
          if (state.failStatement && text.includes(state.failStatement)) {
            throw new Error(state.failMessage);
          }
          return (state.pg as PGlite).query(text, params as unknown[]);
        };
        return {
          query: async (text: string, params?: unknown[]) => {
            if (!state.serialize) return run(text, params);
            if (/^BEGIN\b/.test(text) && !held.handBack) {
              const waited = state.session;
              state.session = new Promise<void>((resolve) => { held.handBack = resolve; });
              await waited;
            }
            try {
              return await run(text, params);
            } finally {
              if (/^(COMMIT|ROLLBACK)$/.test(text)) handBack();
            }
          },
          release: handBack,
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
  STOCK_WATCHDOG_RUN_ACTION,
  buildStockWatchdogMessage,
  checkSoldNotDeducted,
  hasNewStockFindings,
  londonDayKey,
  runStockWatchdog,
  runStockWatchdogChecks,
  stockWatchdogScope,
  stockWatchdogWindows,
  type StockWatchdogChecks,
} from '@/lib/stock/stock-watchdog';
import { GET } from '../../app/api/cron/stock-watchdog/route';

const GLASGOW = '20000000-0000-4000-8000-000000000001';
const EDINBURGH = '20000000-0000-4000-8000-000000000002';
const STAFF = '10000000-0000-4000-8000-000000000001';
/** A fitter: a user of the Stock app who is also the driver of some bookings. */
const FITTER = '10000000-0000-4000-8000-000000000002';
const FITTER_AS_DRIVER = '70000000-0000-4000-8000-000000000001';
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
/** What the owner is told when a check could not run. */
const CATCH_UP = "Tomorrow's check will catch up. If you see this again, tell your developer.";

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
  options: {
    status?: string; completedAt?: string | null; updatedAt?: string; preOrder?: boolean;
    /** The time the job is booked for. */
    scheduledAt?: string | null;
    /** When the driver started the job. */
    inProgressAt?: string | null;
    /** The driver who has the job (a row of `drivers`). */
    driver?: string | null;
  } = {},
) {
  await pg.query(
    `INSERT INTO bookings
       (id, ref_number, status, has_pre_order_items, completed_at, created_at, updated_at,
        scheduled_at, in_progress_at, driver_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [booking(n), ref(n), options.status ?? 'paid', options.preOrder ?? false, options.completedAt ?? null,
      LONG_AGO, options.updatedAt ?? LONG_AGO,
      options.scheduledAt ?? null, options.inProgressAt ?? null, options.driver ?? null],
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
  /** Only to pin the order of two rows written at the same instant. */
  id?: string;
}

/** A row of the city ledger. Returns its id. */
async function cityMovement(m: CityMovement): Promise<string> {
  const [row] = await rows<{ id: string }>(
    `INSERT INTO stock_movements
       (city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance,
        actor_user_id, booking_id, sale_channel, reason, occurred_at, created_at, id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, COALESCE($12::uuid, gen_random_uuid()))
     RETURNING id`,
    [
      m.city ?? GLASGOW, tyre(m.tyre), m.type ?? 'SALE', m.delta, m.before, m.before + m.delta,
      m.actor ?? null, m.booking == null ? null : booking(m.booking), m.channel ?? null, m.reason ?? null, m.at,
      m.id ?? null,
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
const handSale = (tyreNumber: number, quantity: number, at: string, before = 10, actor: string = STAFF) =>
  cityMovement({ tyre: tyreNumber, delta: -quantity, before, at, channel: 'GARAGE', actor });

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

/** The row every real run leaves behind: how far each check got. Oldest run first. */
const runRecords = async () => (await rows<{
  actor_role: string | null; entity_type: string | null; entity_id: string | null;
  after_json: {
    day: string; ranAt: string; totalFindings: number; failedChecks: string[]; notification: string;
    windows: Record<string, string>; coveredUntil: Record<string, string>;
  };
}>(
  'SELECT actor_role, entity_type, entity_id, after_json FROM audit_logs WHERE action = $1 ORDER BY created_at, id',
  [STOCK_WATCHDOG_RUN_ACTION],
));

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
    // Its own run records are the one thing the watchdog adds here.
    audit: await rows('SELECT * FROM audit_logs WHERE action IS DISTINCT FROM $1 ORDER BY id', [STOCK_WATCHDOG_RUN_ACTION]),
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
    CREATE TABLE drivers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      user_id uuid REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE bookings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      ref_number varchar(20) NOT NULL UNIQUE,
      status text DEFAULT 'draft' NOT NULL,
      driver_id uuid REFERENCES drivers(id),
      scheduled_at timestamptz,
      has_pre_order_items boolean DEFAULT false,
      in_progress_at timestamptz,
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

    INSERT INTO users (id, email, name, role) VALUES
      ('${STAFF}', 'sam@example.test', 'Sam', 'admin'),
      ('${FITTER}', 'dana@example.test', 'Dana', 'driver');
  `);
}, 30_000);

afterAll(async () => { await pg.close(); });

beforeEach(async () => {
  state.failMirror = false;
  state.failStatement = null;
  state.failMessage = 'simulated query failure';
  state.failConnects = 0;
  state.failPool = false;
  state.serialize = false;
  state.session = Promise.resolve();
  state.statements.length = 0;
  state.parameters.length = 0;
  state.push.mockReset();
  state.push.mockImplementation(async () => {});
  state.phonePush.mockClear();
  state.email.mockClear();
  await pg.exec(`
    DELETE FROM stock_movements; DELETE FROM inventory_movements; DELETE FROM inventory_reservations;
    DELETE FROM booking_status_history; DELETE FROM booking_tyres; DELETE FROM audit_logs;
    DELETE FROM admin_notifications; DELETE FROM stock_inventory_balances; DELETE FROM stock_shifts;
    DELETE FROM bookings; DELETE FROM drivers; DELETE FROM tyre_products; DELETE FROM stock_cities;
    INSERT INTO stock_cities (id, slug, name, is_active, created_at) VALUES
      ('${EDINBURGH}', 'edinburgh', 'Edinburgh', true, '2026-06-01'),
      ('${GLASGOW}', 'glasgow', 'Glasgow', true, '2026-03-01');
    INSERT INTO stock_shifts (id, user_id, city_id) VALUES ('${SHIFT}', '${STAFF}', '${GLASGOW}');
    INSERT INTO drivers (id, user_id) VALUES ('${FITTER_AS_DRIVER}', '${FITTER}');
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

  it('goes back to where a check last got to after a failed or missed run, seven days at most', () => {
    const usual = '2027-01-19T04:30:00.000Z';
    const from = (coveredUntil: string) => stockWatchdogWindows(NOW, { soldNotDeducted: coveredUntil });

    expect(stockWatchdogWindows(NOW)).toEqual({
      failedAutoDeduction: usual, doubleRecording: usual, soldNotDeducted: usual, newTyresToPrice: usual,
    });
    // The run before was yesterday: the usual 26 hours.
    expect(from(hoursAgo(24)).soldNotDeducted).toBe(usual);
    // Yesterday's run was missed, or this check failed in it: back to the run
    // before, with the same two hours of overlap.
    expect(from(hoursAgo(48)).soldNotDeducted).toBe(hoursAgo(50));
    // Each check keeps its own place.
    expect(from(hoursAgo(48)).doubleRecording).toBe(usual);
    // Never further than seven days.
    expect(from(hoursAgo(30 * 24)).soldNotDeducted).toBe(hoursAgo(7 * 24));
    // Never later than the usual start, whatever the record says.
    expect(from(hoursAgo(-5)).soldNotDeducted).toBe(usual);
    expect(from('not a date').soldNotDeducted).toBe(usual);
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

  it('reads two movements written at the same instant in the order they happened', async () => {
    // One transaction can place a tyre in the city and sell it: both rows
    // then carry the same time, and their ids are random. The ids here are
    // pinned the wrong way round, so only the real order gives the answer.
    const low = (n: number) => `00000000-0000-4000-8000-${pad(n)}`;
    const high = (n: number) => `ffffffff-ffff-4fff-bfff-${pad(n)}`;
    // An earlier booking placed the tyre and took the only one. The city had none after it.
    await addTyre(2, { stock: 3 });
    await addBalance(2, 0, { createdAt: hoursAgo(10) });
    await addBooking(8, [[2, 1]]);
    await ledger(8, 2, 1, hoursAgo(10));
    await cityMovement({
      tyre: 2, delta: 1, before: 0, at: hoursAgo(10), type: 'CORRECTION', reason: 'catalogue_sync', id: high(1),
    });
    await cityMovement({
      tyre: 2, delta: -1, before: 1, at: hoursAgo(10), booking: 8, reason: 'booking_sale', channel: 'EMERGENCY_CALL_OUT', id: low(1),
    });
    await paidBooking(2, [[2, 1]], hoursAgo(5));
    // Nothing logged before the booking; the first two rows after it share a time.
    await addTyre(3, { stock: 2 });
    await addBalance(3, 2);
    await paidBooking(3, [[3, 1]], hoursAgo(5));
    await cityMovement({
      tyre: 3, delta: 3, before: 0, at: hoursAgo(2), type: 'CORRECTION', reason: 'catalogue_sync', id: high(2),
    });
    await cityMovement({ tyre: 3, delta: -1, before: 3, at: hoursAgo(2), channel: 'GARAGE', actor: STAFF, id: low(2) });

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
        byDriver: false, matchedOn: 'payment', matchedAt: stamp(5),
      }],
    });
  });

  it('catches a scheduled job: paid days before, recorded by hand when the tyre is fitted', async () => {
    // Paid on Monday evening for Wednesday morning. The booking came off stock
    // when it was paid, 38 hours before the fitter recorded the same tyres.
    await addTyre(2, { stock: 7 });
    await addBalance(2, 7);
    await addBooking(2, [[2, 2]], { scheduledAt: hoursAgo(4) });
    await bookingSale(2, 2, 2, hoursAgo(42));
    const recorded = await handSale(2, 2, hoursAgo(3.75), 8);

    expect(await doubled()).toEqual({
      ok: true, count: 1,
      examples: [{
        movementId: recorded, size: '215/55/R16', brand: 'Budget', bookingRef: 'TR-1002',
        manualQuantity: 2, bookingQuantity: 2, manualAt: stamp(3.75), bookingAt: stamp(42), recordedBy: 'Sam',
        byDriver: false, matchedOn: 'job', matchedAt: stamp(4),
      }],
    });
  });

  it('goes by when the job was really done, whatever time it was booked for', async () => {
    // Booked for last week, started yesterday evening and finished an hour later.
    await addTyre(2, { stock: 7 });
    await addBalance(2, 7);
    await addBooking(2, [[2, 1]], {
      status: 'completed', scheduledAt: hoursAgo(170), inProgressAt: hoursAgo(15), completedAt: hoursAgo(14),
    });
    await ledger(2, 2, 1, hoursAgo(200));
    await bookingSale(2, 2, 1, hoursAgo(200));
    const recorded = await handSale(2, 1, hoursAgo(3), 8); // 11 hours after the job was finished

    expect(await doubled()).toMatchObject({
      count: 1,
      examples: [{ movementId: recorded, bookingRef: 'TR-1002', matchedOn: 'job', matchedAt: stamp(14) }],
    });
  });

  it('is quiet for a walk-in sale more than 12 hours from the payment and from the job', async () => {
    await addBooking(2, [[1, 1]], {
      status: 'completed', scheduledAt: hoursAgo(60), inProgressAt: hoursAgo(59), completedAt: hoursAgo(58),
    });
    await bookingSale(2, 1, 1, hoursAgo(90));
    await handSale(1, 1, hoursAgo(20), 8); // 38 hours after the job, 70 after the payment

    expect(await doubled()).toEqual(quiet);
  });

  it('a booking explains only as many tyres as it sold: five walk-ins by a one-tyre booking are one suspect', async () => {
    await addBooking(2, [[1, 1]]);
    await bookingSale(2, 1, 1, hoursAgo(6));
    await handSale(1, 1, hoursAgo(10));
    await handSale(1, 1, hoursAgo(8));
    const nearest = await handSale(1, 1, hoursAgo(5.5));
    await handSale(1, 1, hoursAgo(3));
    await handSale(1, 1, hoursAgo(1));

    expect(await doubled()).toMatchObject({ count: 1, examples: [{ movementId: nearest, bookingRef: 'TR-1002' }] });
  });

  it('a four-tyre walk-in next to a two-tyre booking is one suspect, and uses the booking up', async () => {
    await bookingSale(1, 1, 2, hoursAgo(6));
    const four = await handSale(1, 4, hoursAgo(5));
    await handSale(1, 1, hoursAgo(2));

    expect(await doubled()).toMatchObject({ count: 1, examples: [{ movementId: four, manualQuantity: 4, bookingQuantity: 2 }] });
  });

  it("puts the booking's own driver first, before a closer sale by someone else", async () => {
    await addBooking(2, [[1, 1]], { driver: FITTER_AS_DRIVER });
    await bookingSale(2, 1, 1, hoursAgo(6));
    await handSale(1, 1, hoursAgo(5.9)); // Sam, six minutes later
    const fitters = await handSale(1, 1, hoursAgo(2), 10, FITTER); // Dana, who has the job, four hours later

    expect(await doubled()).toMatchObject({
      count: 1, examples: [{ movementId: fitters, bookingRef: 'TR-1002', recordedBy: 'Dana', byDriver: true }],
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

  it('keeps the full count and caps the examples at ten, newest first', async () => {
    await bookingSale(1, 1, 12, hoursAgo(6), 20); // a fleet job: twelve tyres
    const recorded: string[] = [];
    for (let n = 1; n <= 11; n += 1) recorded.push(await handSale(1, 1, hoursAgo(n / 2)));

    const result = await doubled();

    expect(result.count).toBe(11);
    expect(result.examples.map((example) => example.movementId)).toEqual(recorded.slice(0, 10));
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

  it('stays quick however many old jobs have no completion time', async () => {
    // Jobs finished before completion times were kept are dated from the
    // status history, which has no index on the booking.
    await pg.exec(`
      INSERT INTO bookings (ref_number, status, completed_at, created_at, updated_at)
      SELECT 'OLD-' || n, 'completed', NULL, '2026-06-01', '2026-06-01' FROM generate_series(1, 4000) n;
      INSERT INTO booking_status_history (booking_id, from_status, to_status, created_at)
      SELECT b.id, 'step-' || k, CASE WHEN k = 6 THEN 'completed' ELSE 'step-' || k END, '2026-06-01'
        FROM bookings b CROSS JOIN generate_series(1, 6) k;
      INSERT INTO booking_tyres (booking_id, tyre_id, quantity, unit_price, service)
      SELECT b.id, '${tyre(1)}', 1, '58.00', 'fit' FROM bookings b;
    `);
    await addBooking(1, [[1, 1]], { status: 'completed' });
    await statusHistory(1, 'completed', hoursAgo(3));

    const started = performance.now();
    const result = await checkSoldNotDeducted(runner, stockWatchdogScope(NOW));
    const took = performance.now() - started;

    expect(result).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1001', completedAt: stamp(3) }] });
    // One pass over the history takes some tens of milliseconds. Looking it
    // up booking by booking took 6 seconds for these 4,000 jobs, four times
    // what it took for 2,000: a little more and the check runs into its 8
    // second limit every day.
    expect(took).toBeLessThan(1_000);
  }, 30_000);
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

  const finishedJob = (n: number, special = false) => ({
    bookingId: booking(n), bookingRef: ref(n), completedAt: stamp(n), quantity: 1,
    tyres: `1 x ${size(n)} Budget`, hasPreOrderItems: special,
  });
  const failed = { ok: false, count: 0, examples: [], error: 'simulated query failure' };

  it('tells the owner to count when stock numbers are wrong, before anything else', () => {
    const checks = nothing();
    checks.counterMismatch = { ok: true, count: 1, differing: 1, notInAnyCity: 0, examples: [differing(1)] };

    expect(buildStockWatchdogMessage(checks)).toEqual({
      title: 'Stock check: 1 thing to look at',
      body: 'Count the tyres named here and correct the numbers in the Stock app. '
        + 'The website and the Stock app show different numbers for 1 tyre: 205/55/R16 Budget (website 4, Stock app 6).',
    });
  });

  it('names two of the day\'s events and five of the tyres to count, and says how many more there are', () => {
    const checks = nothing();
    checks.counterMismatch = {
      ok: true, count: 20, differing: 17, notInAnyCity: 3,
      examples: [...[1, 2, 3, 4, 5, 6, 7].map(differing), ...[8, 9, 10].map(unplaced)],
    };
    checks.soldNotDeducted = { ok: true, count: 4, examples: [finishedJob(1, true), finishedJob(2), finishedJob(3)] };

    expect(buildStockWatchdogMessage(checks)).toEqual({
      title: 'Stock check: 24 things to look at',
      body: 'Count the tyres named here and correct the numbers in the Stock app. '
        + '4 finished jobs were never taken off stock: TR-1001 (1 x 205/55/R16 Budget, special order), TR-1002 (1 x 215/55/R16 Budget) and 2 more. '
        + 'The website and the Stock app show different numbers for 17 tyres: 205/55/R16 Budget (website 4, Stock app 6), '
        + '215/55/R16 Budget (website 4, Stock app 6), 225/55/R16 Budget (website 4, Stock app 6), '
        + '235/55/R16 Budget (website 4, Stock app 6), 245/55/R16 Budget (website 4, Stock app 6) and 12 more. '
        + '3 tyres are not in the Stock app yet: 275/55/R16 Budget, 285/55/R16 Budget, 295/55/R16 Budget.',
    });
  });

  it('tells the owner what to do when tyres only need placing or pricing', () => {
    const placing = nothing();
    placing.counterMismatch = { ok: true, count: 2, differing: 0, notInAnyCity: 2, examples: [unplaced(1), unplaced(2)] };
    expect(buildStockWatchdogMessage(placing)?.body).toBe(
      'Open the stock list in the Stock app to add the missing tyres. '
      + '2 tyres are not in the Stock app yet: 205/55/R16 Budget, 215/55/R16 Budget.',
    );

    const pricing = nothing();
    pricing.newTyresToPrice = { ok: true, count: 2, examples: [newTyre(1, 59.5), newTyre(2, null)] };
    expect(buildStockWatchdogMessage(pricing)?.body).toBe(
      'Set the right price for the new tyres. '
      + '2 new tyres still have the starting price: 205/55/R16 Budget (£59.50), 215/55/R16 Budget (no price).',
    );

    const both = nothing();
    both.counterMismatch = { ok: true, count: 1, differing: 0, notInAnyCity: 1, examples: [unplaced(1)] };
    both.newTyresToPrice = { ok: true, count: 1, examples: [newTyre(2, 58)] };
    expect(buildStockWatchdogMessage(both)).toEqual({
      title: 'Stock check: 2 things to look at',
      body: 'Open the stock list in the Stock app to add the missing tyres, and price the new tyre. '
        + '1 tyre is not in the Stock app yet: 205/55/R16 Budget. '
        + '1 new tyre still has the starting price: 215/55/R16 Budget (£58).',
    });
  });

  it('puts what to do first and keeps it short, whatever was found', () => {
    // The admin lists, the toast and the admin app cut the body after two
    // lines, and a lock screen shows about four. What is cut must not be the
    // one sentence that says what to do.
    const kinds: Array<(checks: StockWatchdogChecks) => void> = [
      (checks) => { checks.failedAutoDeduction = { ok: true, count: 1, examples: [{ bookingId: booking(1), bookingRef: 'TR-1001', soldAt: stamp(1), quantity: 2, tyres: '2 x 205/55/R16 Budget' }] }; },
      (checks) => {
        checks.doubleRecording = {
          ok: true, count: 1,
          examples: [{
            movementId: 'm', size: size(1), brand: 'Budget', bookingRef: 'TR-1002', manualQuantity: 1, bookingQuantity: 1,
            manualAt: stamp(1), bookingAt: stamp(2), recordedBy: 'Sam', byDriver: false, matchedOn: 'payment', matchedAt: stamp(2),
          }],
        };
      },
      (checks) => { checks.soldNotDeducted = { ok: true, count: 1, examples: [finishedJob(3)] }; },
      (checks) => {
        checks.counterMismatch = {
          ...checks.counterMismatch, differing: 1, count: checks.counterMismatch.count + 1,
          examples: [...checks.counterMismatch.examples, differing(1)],
        };
      },
      (checks) => {
        checks.counterMismatch = {
          ...checks.counterMismatch, notInAnyCity: 1, count: checks.counterMismatch.count + 1,
          examples: [...checks.counterMismatch.examples, unplaced(2)],
        };
      },
      (checks) => { checks.newTyresToPrice = { ok: true, count: 2, examples: [newTyre(1, 58), newTyre(2, 58)] }; },
    ];

    for (let mix = 1; mix < 2 ** kinds.length; mix += 1) {
      const checks = nothing();
      kinds.forEach((add, bit) => { if (mix & (2 ** bit)) add(checks); });

      const message = buildStockWatchdogMessage(checks);
      const first = message?.body.slice(0, (message?.body.indexOf('.') ?? 0) + 1) ?? '';

      expect(first).toMatch(/^(Count the tyres named here|Open the stock list in the Stock app to add the missing tyres|Set the right price for the new tyres)\b/);
      expect(first.length).toBeLessThanOrEqual(90);
    }
  });

  it('says which checks could not run, so a short message is never taken for a clean one', () => {
    const partly = nothing();
    partly.counterMismatch = { ok: true, count: 1, differing: 1, notInAnyCity: 0, examples: [differing(1)] };
    partly.soldNotDeducted = failed;
    expect(buildStockWatchdogMessage(partly)).toEqual({
      title: 'Stock check incomplete: 1 thing to look at',
      body: 'Count the tyres named here and correct the numbers in the Stock app. '
        + 'The website and the Stock app show different numbers for 1 tyre: 205/55/R16 Budget (website 4, Stock app 6). '
        + `Not checked today: finished jobs. ${CATCH_UP}`,
    });

    // Nothing was found, but two checks did not look.
    const blind = nothing();
    blind.failedAutoDeduction = failed;
    blind.newTyresToPrice = failed;
    expect(buildStockWatchdogMessage(blind)).toEqual({
      title: 'Stock check could not finish',
      body: `Not checked today: paid bookings, new tyre prices. ${CATCH_UP}`,
    });

    const dead = nothing();
    dead.counterMismatch = { ...failed, differing: 0, notInAnyCity: 0 };
    dead.failedAutoDeduction = failed;
    dead.doubleRecording = failed;
    dead.soldNotDeducted = failed;
    dead.newTyresToPrice = failed;
    expect(buildStockWatchdogMessage(dead)).toEqual({
      title: 'Stock check could not finish',
      body: `Today's stock check did not run. ${CATCH_UP}`,
    });
  });

  it('calls a day that only repeats the last report "still open"', () => {
    const checks = nothing();
    checks.counterMismatch = { ok: true, count: 3, differing: 3, notInAnyCity: 0, examples: [1, 2, 3].map(differing) };

    expect(buildStockWatchdogMessage(checks, { nothingNew: true })?.title).toBe('Stock check: 3 things still open');
    checks.doubleRecording = failed;
    expect(buildStockWatchdogMessage(checks, { nothingNew: true })?.title).toBe('Stock check incomplete: 3 things still open');
    expect(buildStockWatchdogMessage(checks)?.title).toBe('Stock check incomplete: 3 things to look at');
  });
});

describe('what counts as new since the last report', () => {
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
  const withDiffering = (...numbers: number[]) => {
    const checks = nothing();
    checks.counterMismatch = {
      ok: true, count: numbers.length, differing: numbers.length, notInAnyCity: 0, examples: numbers.map(differing),
    };
    return checks;
  };
  /** What the watchdog saved with yesterday's notification. */
  const savedWith = (checks: StockWatchdogChecks, failedChecks: string[] = []) => ({
    counts: {
      stockNumbersDiffer: checks.counterMismatch.differing, notInAnyCity: checks.counterMismatch.notInAnyCity,
      failedAutoDeduction: checks.failedAutoDeduction.count, doubleRecording: checks.doubleRecording.count,
      soldNotDeducted: checks.soldNotDeducted.count, newTyresToPrice: checks.newTyresToPrice.count,
    },
    failedChecks,
    examples: {
      counterMismatch: checks.counterMismatch.examples, failedAutoDeduction: checks.failedAutoDeduction.examples,
      doubleRecording: checks.doubleRecording.examples, soldNotDeducted: checks.soldNotDeducted.examples,
      newTyresToPrice: checks.newTyresToPrice.examples,
    },
  });

  it('is everything when there was no report yesterday', () => {
    expect(hasNewStockFindings(withDiffering(1), null)).toBe(true);
  });

  it('is nothing when the same tyres are still wrong, or fewer of them', () => {
    const yesterday = savedWith(withDiffering(1, 2, 3));

    expect(hasNewStockFindings(withDiffering(1, 2, 3), yesterday)).toBe(false);
    expect(hasNewStockFindings(withDiffering(3, 1), yesterday)).toBe(false);
  });

  it('is a tyre, booking or sale the last report did not name', () => {
    const yesterday = savedWith(withDiffering(1, 2, 3));
    expect(hasNewStockFindings(withDiffering(1, 2, 4), yesterday)).toBe(true);

    const today = withDiffering(1, 2, 3);
    today.soldNotDeducted = {
      ok: true, count: 1,
      examples: [{ bookingId: booking(1), bookingRef: 'TR-1001', completedAt: stamp(1), quantity: 1, tyres: '1 x 205/55/R16 Budget', hasPreOrderItems: false }],
    };
    expect(hasNewStockFindings(today, yesterday)).toBe(true);
    // The same job seen again a day later, through the overlap of the two windows.
    expect(hasNewStockFindings(today, savedWith(today))).toBe(false);
  });

  it('is a count that went up, even when the named examples are the same', () => {
    const yesterday = savedWith(withDiffering(1, 2, 3));
    const more = withDiffering(1, 2, 3);
    more.counterMismatch.differing = 14;
    more.counterMismatch.count = 14;

    expect(hasNewStockFindings(more, yesterday)).toBe(true);
  });

  it('is a check that has stopped running, once', () => {
    const today = withDiffering(1);
    today.soldNotDeducted = { ok: false, count: 0, examples: [], error: 'simulated query failure' };

    expect(hasNewStockFindings(today, savedWith(withDiffering(1)))).toBe(true);
    expect(hasNewStockFindings(today, savedWith(withDiffering(1), ['soldNotDeducted']))).toBe(false);
  });

  it('treats a report it cannot read as one that named nothing', () => {
    expect(hasNewStockFindings(withDiffering(1), {})).toBe(true);
    expect(hasNewStockFindings(withDiffering(1), { counts: 'x', examples: [1, 2], failedChecks: 'no' })).toBe(true);
    expect(hasNewStockFindings(nothing(), {})).toBe(false);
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
  body: 'Count the tyres named here, correct the Stock app numbers and price the new tyre. '
    + '1 paid booking was not taken off the Stock app: TR-1001 (2 x 225/55/R16 Budget). '
    + '1 sale may have been taken off stock twice: 235/55/R16 Budget (booking TR-1002, also recorded by hand by Sam). '
    + '1 finished job was never taken off stock: TR-1003 (2 x 245/55/R16 Budget). '
    + 'The website and the Stock app show different numbers for 1 tyre: 205/55/R16 Budget (website 4, Stock app 6). '
    + '1 tyre is not in the Stock app yet: 215/55/R16 Budget. '
    + '1 new tyre still has the starting price: 255/55/R17 Budget (£72).',
};

/** A run this many days after NOW, at the same hour. */
const onDay = (days: number, options: { dryRun?: boolean } = {}) =>
  runStockWatchdog({ now: new Date(NOW.getTime() + days * 24 * 3_600_000), ...options });
/** One of each check's statements, to make that check fail. */
const STATEMENT_OF = {
  counterMismatch: 'city_totals',
  failedAutoDeduction: 'primary_city',
  doubleRecording: 'pairs AS',
  soldNotDeducted: 'booking_status_history',
  newTyresToPrice: 'DISTINCT ON (p.id)',
};
const USUAL = (days = 0) => hoursAgo(26 - days * 24);
const quietly = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('the daily run', () => {
  it('notifies nobody when nothing is wrong, and leaves a record of the run', async () => {
    await addTyre(1, { stock: 5 });
    await addBalance(1, 5);
    await addBooking(1, [[1, 2]], { status: 'completed', completedAt: hoursAgo(4) });
    await ledger(1, 1, 2, hoursAgo(6));
    await bookingSale(1, 1, 2, hoursAgo(6), 7);

    const result = await runStockWatchdog({ now: NOW });

    expect(result).toMatchObject({
      ok: true, ranAt: '2027-01-20T06:30:00.000Z', windowStart: '2027-01-19T04:30:00.000Z', day: '2027-01-20',
      windows: { failedAutoDeduction: USUAL(), doubleRecording: USUAL(), soldNotDeducted: USUAL(), newTyresToPrice: USUAL() },
      totalFindings: 0, failedChecks: [], notification: { sent: false, reason: 'nothing_found' },
    });
    expect(await notifications()).toEqual([]);
    expect(state.push).not.toHaveBeenCalled();
    expect(state.statements.some((statement) => statement.includes('admin_notifications'))).toBe(false);

    // The next run reads this to know where each check has got to.
    const at = NOW.toISOString();
    expect(await runRecords()).toEqual([{
      actor_role: 'system', entity_type: 'stock_watchdog', entity_id: null,
      after_json: expect.objectContaining({
        day: '2027-01-20', ranAt: at, totalFindings: 0, failedChecks: [], notification: 'nothing_found',
        coveredUntil: { failedAutoDeduction: at, doubleRecording: at, soldNotDeducted: at, newTyresToPrice: at },
      }),
    }]);
  });

  it('sends one plain notification with counts, examples and what to do', async () => {
    vi.stubEnv('ZEPTOMAIL_API_KEY', 'fixture-key');
    await somethingInEveryCheck();

    const result = await runStockWatchdog({ now: NOW });

    expect(result).toMatchObject({
      ok: true, day: '2027-01-20', totalFindings: 6, failedChecks: [],
      notification: { sent: true, ...SIX_THINGS, severity: 'warning', push: 'sent' },
    });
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
      adminPath: '/admin/stock', day: '2027-01-20', somethingNew: true,
      counts: {
        stockNumbersDiffer: 1, notInAnyCity: 1, failedAutoDeduction: 1,
        doubleRecording: 1, soldNotDeducted: 1, newTyresToPrice: 1,
      },
      checksOk: {
        counterMismatch: true, failedAutoDeduction: true, doubleRecording: true, soldNotDeducted: true, newTyresToPrice: true,
      },
      failedChecks: [],
      examples: { failedAutoDeduction: [{ bookingRef: 'TR-1001' }], soldNotDeducted: [{ bookingRef: 'TR-1003' }] },
    });
    expect(result.notification.id).toEqual(expect.any(String));
    expect((await runRecords()).map((run) => run.after_json.notification)).toEqual(['saved']);
  });

  it('reaches phones as an ordinary notification, never as an emergency alert, and sends no email', async () => {
    vi.stubEnv('ZEPTOMAIL_API_KEY', 'fixture-key');
    await somethingInEveryCheck();

    const result = await runStockWatchdog({ now: NOW });

    // The staff iPhones get the same words, once.
    expect(state.phonePush).toHaveBeenCalledTimes(1);
    expect(state.phonePush).toHaveBeenCalledWith({ kind: 'stock_watchdog', ...SIX_THINGS });
    expect(result.notification).toMatchObject({ phones: 2 });
    expect(state.push).toHaveBeenCalledTimes(1);
    expect(state.push.mock.calls[0][0]).toEqual({
      ...SIX_THINGS, url: '/admin/stock', tag: 'stock-watchdog', icon: '/icon.png', badge: '/icon.png',
      urgency: 'normal', requireInteraction: false, actions: [{ action: 'open', title: 'View' }],
    });
    expect(state.email).not.toHaveBeenCalled();
  });

  it('waits until the push has left before it answers', async () => {
    // A serverless function can be frozen as soon as it has answered.
    await somethingInEveryCheck();
    let left = false;
    state.push.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      left = true;
    });

    const result = await runStockWatchdog({ now: NOW });

    expect(left).toBe(true);
    expect(result.notification).toMatchObject({ sent: true, push: 'sent' });
  });

  it('does not wait for ever on a push that hangs, and a push that fails does not fail the run', async () => {
    await somethingInEveryCheck();
    state.push.mockImplementation(() => new Promise<void>(() => {}));

    const hung = await runStockWatchdog({ now: NOW, pushWaitMs: 30 });

    expect(hung).toMatchObject({ ok: true, notification: { sent: true, push: 'timed_out' } });
    expect(await notifications()).toHaveLength(1);

    await addTyre(7, { stock: 9 }); // something new the next day, so that phones are buzzed again
    await addBalance(7, 1);
    state.push.mockImplementation(async () => { throw new Error('push service down'); });
    const logged = quietly();

    const failed = await onDay(1);

    expect(failed).toMatchObject({ ok: true, notification: { sent: true, push: 'failed' } });
    expect(await notifications()).toHaveLength(2);
    expect(logged).toHaveBeenCalledWith('[stock-watchdog] push failed:', 'push service down');
    logged.mockRestore();
  });

  it('does not notify a second time on the same day', async () => {
    await somethingInEveryCheck();

    const first = await runStockWatchdog({ now: NOW });
    const again = await runStockWatchdog({ now: new Date(NOW.getTime() + 3 * 3_600_000) });

    expect(first.notification.sent).toBe(true);
    expect(again).toMatchObject({
      ok: true, totalFindings: 6, notification: { sent: false, reason: 'already_notified_today', ...SIX_THINGS },
    });
    expect(await notifications()).toHaveLength(1);
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it('two runs at the same moment save one notification and push once', async () => {
    // Vercel can deliver one cron event twice.
    await somethingInEveryCheck();
    state.serialize = true;

    const results = await Promise.all([runStockWatchdog({ now: NOW }), runStockWatchdog({ now: NOW })]);

    expect(results.map((result) => result.notification.reason ?? 'saved').sort()).toEqual(['already_notified_today', 'saved']);
    expect(await notifications()).toHaveLength(1);
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it('takes a lock named after the day before it looks for the day\'s notification', async () => {
    // Two connections do not see each other's unfinished work: only the lock
    // makes the second run wait for the first. One session cannot show that,
    // so the order of the statements is pinned here.
    await somethingInEveryCheck();

    await runStockWatchdog({ now: NOW });

    const lock = state.statements.findIndex((statement) => statement.includes('pg_advisory_xact_lock'));
    const begin = state.statements.lastIndexOf('BEGIN', lock);
    const look = state.statements.findIndex((statement) => /FROM admin_notifications/.test(statement));
    const save = state.statements.findIndex((statement) => statement.includes('INSERT INTO admin_notifications'));
    const commit = state.statements.indexOf('COMMIT', save);

    expect(state.statements[lock]).toBe('SELECT pg_advisory_xact_lock(hashtext($1))');
    expect(state.parameters[lock]).toEqual(['stock-watchdog:2027-01-20']);
    expect(begin).toBeGreaterThanOrEqual(0);
    expect([begin < lock, lock < look, look < save, save < commit]).toEqual([true, true, true, true]);
    // Nothing ends that transaction between the lock and the save.
    expect(state.statements.slice(begin + 1, save).filter((statement) => /^(BEGIN|COMMIT|ROLLBACK)\b/.test(statement))).toEqual([]);
  });

  it('saves a day that only repeats the last report quietly, without buzzing a phone', async () => {
    await somethingInEveryCheck();
    await onDay(0);

    // A day later only the snapshot still applies: the same two counter findings.
    const nextDay = await onDay(1);

    expect(nextDay).toMatchObject({
      day: '2027-01-21', totalFindings: 2,
      notification: { sent: true, title: 'Stock check: 2 things still open', severity: 'info', push: 'not_needed' },
    });
    expect((await notifications()).map((row) => [row.entity_id, row.severity, row.metadata?.somethingNew])).toEqual([
      ['2027-01-20', 'warning', true],
      ['2027-01-21', 'info', false],
    ]);
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it('buzzes phones again for something new, and once a week for what is still open', async () => {
    await somethingInEveryCheck();
    const days: Array<[string | undefined, string | undefined]> = [];

    for (let day = 0; day <= 9; day += 1) {
      if (day === 2) {
        await addTyre(7, { stock: 9 }); // one more tyre goes wrong on the third day
        await addBalance(7, 1);
      }
      const { notification } = await onDay(day);
      days.push([notification.severity, notification.title]);
    }

    expect(days).toEqual([
      ['warning', 'Stock check: 6 things to look at'],
      ['info', 'Stock check: 2 things still open'],
      ['warning', 'Stock check: 3 things to look at'],
      ['info', 'Stock check: 3 things still open'],
      ['info', 'Stock check: 3 things still open'],
      ['info', 'Stock check: 3 things still open'],
      ['info', 'Stock check: 3 things still open'],
      ['info', 'Stock check: 3 things still open'],
      ['info', 'Stock check: 3 things still open'],
      ['warning', 'Stock check: 3 things still open'], // a week after the last push
    ]);
    expect(state.push).toHaveBeenCalledTimes(3);
  });

  it('tells the admins again after a clean day, even when the same tyre is wrong again', async () => {
    await addTyre(1, { stock: 4 });
    await addBalance(1, 6);
    await onDay(0);
    await pg.exec('UPDATE stock_inventory_balances SET current_stock = 4');
    expect((await onDay(1)).notification).toEqual({ sent: false, reason: 'nothing_found' });
    await pg.exec('UPDATE stock_inventory_balances SET current_stock = 6');

    expect((await onDay(2)).notification).toMatchObject({
      sent: true, title: 'Stock check: 1 thing to look at', severity: 'warning', push: 'sent',
    });
  });

  it('a dry run reports everything, notifies nobody and leaves no record', async () => {
    await somethingInEveryCheck();

    const dry = await runStockWatchdog({ now: NOW, dryRun: true });

    expect(dry).toMatchObject({ ok: true, totalFindings: 6, notification: { sent: false, reason: 'dry_run', ...SIX_THINGS } });
    expect(await notifications()).toEqual([]);
    expect(await runRecords()).toEqual([]);
    expect(state.push).not.toHaveBeenCalled();
    expect(state.statements.filter((statement) => /\b(INSERT|UPDATE|DELETE)\b/.test(statement))).toEqual([]);

    expect((await runStockWatchdog({ now: NOW })).notification.sent).toBe(true);
  });

  it('still runs the other checks when one fails, and says which one did not run', async () => {
    await somethingInEveryCheck();
    state.failStatement = STATEMENT_OF.counterMismatch;
    const logged = quietly();

    const result = await runStockWatchdog({ now: NOW });

    expect(result.ok).toBe(false);
    expect(result.failedChecks).toEqual(['counterMismatch']);
    expect(result.checks.counterMismatch).toEqual({
      ok: false, count: 0, differing: 0, notInAnyCity: 0, examples: [], error: 'simulated query failure',
    });
    expect(result.totalFindings).toBe(4);
    expect(result.notification).toMatchObject({ sent: true, title: 'Stock check incomplete: 4 things to look at' });
    expect(result.notification.body?.endsWith(` Not checked today: the stock numbers. ${CATCH_UP}`)).toBe(true);
    const [saved] = await notifications();
    expect(saved.metadata).toMatchObject({
      failedChecks: ['counterMismatch'],
      checksOk: { counterMismatch: false, failedAutoDeduction: true, doubleRecording: true, soldNotDeducted: true, newTyresToPrice: true },
    });
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('tells the admins when a check could not run, even if nothing else was found', async () => {
    await addTyre(1, { stock: 5 });
    await addBalance(1, 5);
    state.failStatement = STATEMENT_OF.soldNotDeducted;
    state.failMessage = 'canceling statement due to statement timeout';
    const logged = quietly();

    const result = await runStockWatchdog({ now: NOW });
    logged.mockRestore();

    expect(result).toMatchObject({
      ok: false, totalFindings: 0, failedChecks: ['soldNotDeducted'],
      checks: { soldNotDeducted: { ok: false, error: 'canceling statement due to statement timeout' } },
      notification: {
        sent: true, severity: 'warning', push: 'sent',
        title: 'Stock check could not finish',
        body: `Not checked today: finished jobs. ${CATCH_UP}`,
      },
    });
    expect(result.notification.reason).toBeUndefined();
    expect(await notifications()).toHaveLength(1);
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it('goes back, the next day, over what a failed check did not look at', async () => {
    // Finished 20 hours before the first run, never taken off stock. That
    // run's check times out. The next run is 44 hours after the job: outside
    // the usual 26 hours, and both counters agree, so nothing else would
    // ever notice it.
    await addTyre(1, { stock: 5 });
    await addBalance(1, 5);
    await addBooking(1, [[1, 2]], { status: 'completed', completedAt: hoursAgo(20) });
    state.failStatement = STATEMENT_OF.soldNotDeducted;
    state.failMessage = 'canceling statement due to statement timeout';
    const logged = quietly();
    expect((await onDay(0)).failedChecks).toEqual(['soldNotDeducted']);
    logged.mockRestore();
    state.failStatement = null;

    const nextDay = await onDay(1);

    // Only the check that failed goes back; the others look at their usual day.
    expect(nextDay.windows).toEqual({
      failedAutoDeduction: USUAL(1), doubleRecording: USUAL(1), soldNotDeducted: USUAL(0), newTyresToPrice: USUAL(1),
    });
    expect(nextDay).toMatchObject({
      ok: true, totalFindings: 1,
      checks: { soldNotDeducted: { count: 1, examples: [{ bookingRef: 'TR-1001' }] } },
      notification: { sent: true, title: 'Stock check: 1 thing to look at', severity: 'warning' },
    });
    expect((await runRecords()).map((run) => run.after_json.coveredUntil.soldNotDeducted)).toEqual([
      hoursAgo(24), // the failed run leaves the check where it was
      hoursAgo(-24),
    ]);

    // Reported once: a day later the check is back to its usual 26 hours.
    expect(await onDay(2)).toMatchObject({
      totalFindings: 0, windows: { soldNotDeducted: USUAL(2) }, notification: { sent: false, reason: 'nothing_found' },
    });
  });

  it('makes up for a day the cron did not run', async () => {
    await addTyre(1, { stock: 8 });
    await addBalance(1, 8);
    expect((await onDay(0)).notification.reason).toBe('nothing_found');
    // Ten hours later a paid booking leaves the website total but not the
    // city, and both are then set to the same number by hand. No run on day one.
    await addBooking(1, [[1, 2]]);
    await ledger(1, 1, 2, hoursAgo(-10));

    const late = await onDay(2); // 38 hours after the sale

    expect(late.windows.failedAutoDeduction).toBe(hoursAgo(2));
    expect(late.checks.failedAutoDeduction).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1001' }] });
  });

  it('a second run the same day does not count what it found as told', async () => {
    await addTyre(1, { stock: 4 });
    await addBalance(1, 6);
    await addTyre(2, { stock: 8 });
    await addBalance(2, 8);
    await onDay(0); // tells the admins about the first tyre
    // Half an hour later a paid booking does not come off the city. A second
    // run that day finds it, but the day already has its notification.
    await addBooking(1, [[2, 2]]);
    await ledger(1, 2, 2, hoursAgo(-0.5));
    const again = await runStockWatchdog({ now: new Date(NOW.getTime() + 3 * 3_600_000) });
    expect(again).toMatchObject({
      checks: { failedAutoDeduction: { count: 1 } }, notification: { sent: false, reason: 'already_notified_today' },
    });

    const late = await onDay(2); // day one is missed

    expect(late.windows.failedAutoDeduction).toBe(hoursAgo(2));
    expect(late.checks.failedAutoDeduction).toMatchObject({ count: 1, examples: [{ bookingRef: 'TR-1001' }] });
    expect(late.notification).toMatchObject({ sent: true, severity: 'warning' });
  });

  it('never goes back further than seven days', async () => {
    await addTyre(1, { stock: 5 });
    await addBalance(1, 5);
    await onDay(0);

    const muchLater = await onDay(30);

    expect(muchLater.windows.soldNotDeducted).toBe(hoursAgo(-23 * 24));
    expect(muchLater.windowStart).toBe(USUAL(30));
  });

  it('runs over the usual 26 hours when the record of earlier runs cannot be read', async () => {
    await addTyre(1, { stock: 5 });
    await addBalance(1, 5);
    await onDay(0);
    await pg.exec("UPDATE audit_logs SET after_json = '\"not a record\"'::jsonb");

    expect((await onDay(3)).windows.soldNotDeducted).toBe(USUAL(3));

    state.failStatement = 'SELECT after_json';
    const logged = quietly();
    const blind = await onDay(6);

    // The checks still run.
    expect(blind).toMatchObject({ ok: true, windows: { soldNotDeducted: USUAL(6) } });
    expect(logged).toHaveBeenCalledWith('[stock-watchdog] could not read the earlier runs:', 'simulated query failure');
    logged.mockRestore();
  });

  it('reports that nothing ran when the database cannot be reached for the checks', async () => {
    await somethingInEveryCheck();
    state.failConnects = 1; // the checks' connection; the report gets its own
    const logged = quietly();

    const result = await runStockWatchdog({ now: NOW });
    logged.mockRestore();

    expect(result).toMatchObject({
      ok: false, totalFindings: 0,
      failedChecks: ['counterMismatch', 'failedAutoDeduction', 'doubleRecording', 'soldNotDeducted', 'newTyresToPrice'],
      notification: {
        sent: true, title: 'Stock check could not finish',
        body: `Today's stock check did not run. ${CATCH_UP}`,
      },
    });
    expect(JSON.stringify(result)).not.toContain('simulated connection failure');
    // Nothing is marked as looked at.
    expect((await runRecords())[0].after_json.coveredUntil).toEqual({
      failedAutoDeduction: hoursAgo(24), doubleRecording: hoursAgo(24), soldNotDeducted: hoursAgo(24), newTyresToPrice: hoursAgo(24),
    });
  });

  it('says so when the notification could not be saved, and marks nothing as told', async () => {
    await somethingInEveryCheck();
    await pg.exec("ALTER TABLE admin_notifications ADD CONSTRAINT refuse_watchdog CHECK (type <> 'stock.watchdog')");
    const logged = quietly();

    try {
      const result = await runStockWatchdog({ now: NOW });

      expect(result).toMatchObject({ ok: false, totalFindings: 6, notification: { sent: false, reason: 'save_failed', ...SIX_THINGS } });
      expect(await notifications()).toEqual([]);
      expect(await runRecords()).toEqual([]);
      expect(state.push).not.toHaveBeenCalled();
    } finally {
      await pg.exec('ALTER TABLE admin_notifications DROP CONSTRAINT refuse_watchdog');
      logged.mockRestore();
    }
  });

  it('keeps the notification when only the record of the run cannot be saved', async () => {
    await somethingInEveryCheck();
    await pg.exec("ALTER TABLE audit_logs ADD CONSTRAINT refuse_run CHECK (action <> 'stock_watchdog_run')");
    const logged = quietly();

    try {
      const result = await runStockWatchdog({ now: NOW });

      expect(result).toMatchObject({ ok: true, notification: { sent: true, ...SIX_THINGS } });
      expect(await notifications()).toHaveLength(1);
      expect(await runRecords()).toEqual([]);
      expect(logged).toHaveBeenCalledWith('[stock-watchdog] could not record the run:', expect.stringContaining('refuse_run'));
    } finally {
      await pg.exec('ALTER TABLE audit_logs DROP CONSTRAINT refuse_run');
      logged.mockRestore();
    }
  });

  it('never says a notification was saved when the transaction that held it was lost', async () => {
    // The record of the run fails for real, and the transaction cannot be
    // brought back to its savepoint. A COMMIT would then answer without an
    // error and save nothing.
    await somethingInEveryCheck();
    await pg.exec("ALTER TABLE audit_logs ADD CONSTRAINT refuse_run CHECK (action <> 'stock_watchdog_run')");
    state.failStatement = 'ROLLBACK TO SAVEPOINT';
    const logged = quietly();

    try {
      const result = await runStockWatchdog({ now: NOW });

      expect(await notifications()).toEqual([]);
      expect(result).toMatchObject({ ok: false, notification: { sent: false, reason: 'save_failed' } });
      expect(state.push).not.toHaveBeenCalled();
    } finally {
      state.failStatement = null;
      await pg.exec('ROLLBACK').catch(() => {});
      await pg.exec('ALTER TABLE audit_logs DROP CONSTRAINT refuse_run');
      logged.mockRestore();
    }
  });

  it('only reads stock: stock, bookings and ledgers are exactly as they were', async () => {
    await somethingInEveryCheck();
    const before = await stockSnapshot();

    await runStockWatchdog({ now: NOW });

    expect(await stockSnapshot()).toBe(before);
    // The earlier runs and each of the five checks are read inside a
    // read-only transaction of their own...
    const report = state.statements.lastIndexOf('BEGIN');
    const reading = state.statements.slice(0, report);
    expect(reading.filter((statement) => statement === 'BEGIN TRANSACTION READ ONLY')).toHaveLength(6);
    expect(reading.filter((statement) => statement === 'COMMIT')).toHaveLength(6);
    expect(reading.filter((statement) => /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/.test(statement))).toEqual([]);
    // ...and all the watchdog ever writes is its own notification and the record of its run.
    const written = state.statements.slice(report)
      .filter((statement) => /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/.test(statement))
      .map((statement) => statement.trim().split('\n')[0].replace(/\s*\(.*$/, ''));
    expect(written).toEqual(['INSERT INTO admin_notifications', 'INSERT INTO audit_logs']);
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
    state.failStatement = STATEMENT_OF.newTyresToPrice;
    const logged = quietly();

    const response = await GET(request('fixture-cron-secret'));
    const body = await response.json();
    logged.mockRestore();

    expect(response.status).toBe(500);
    expect(body).toMatchObject({
      ok: false, totalFindings: 1, failedChecks: ['newTyresToPrice'],
      checks: { counterMismatch: { ok: true, count: 1 }, newTyresToPrice: { ok: false, count: 0 } },
      notification: { sent: true, title: 'Stock check incomplete: 1 thing to look at' },
    });
  });

  it('answers 500 with the whole result when the database cannot be reached at all', async () => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    state.failConnects = 2; // the checks, then the report
    const logged = quietly();

    const response = await GET(request('fixture-cron-secret'));
    const body = await response.text();
    logged.mockRestore();

    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toMatchObject({
      ok: false, totalFindings: 0,
      failedChecks: ['counterMismatch', 'failedAutoDeduction', 'doubleRecording', 'soldNotDeducted', 'newTyresToPrice'],
      notification: { sent: false, reason: 'save_failed', title: 'Stock check could not finish' },
    });
    expect(body).not.toContain('simulated connection failure');
    expect(await notifications()).toEqual([]);
  });

  it('answers 500 without details when the run itself breaks', async () => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    state.failPool = true;
    const logged = quietly();

    const response = await GET(request('fixture-cron-secret'));
    const body = await response.text();
    logged.mockRestore();

    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toEqual({ ok: false, error: 'Stock watchdog failed' });
    expect(body).not.toContain('simulated pool failure');
  });

  it('is scheduled once a day, and only once, when the shop is open', () => {
    const crons = JSON.parse(read('vercel.json')).crons as Array<{ path: string; schedule: string }>;

    // 08:00 UTC is 08:00 in winter and 09:00 in summer in Glasgow: a push at
    // this hour wakes nobody.
    expect(crons.filter((cron) => cron.path.includes('stock-watchdog'))).toEqual([
      { path: '/api/cron/stock-watchdog', schedule: '0 8 * * *' },
    ]);
  });
});
