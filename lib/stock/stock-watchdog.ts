/**
 * Daily stock watchdog.
 *
 * Tyre stock has two counters: `tyre_products.stock_new` (one total per tyre:
 * website, Assisted Chat "Stock") and `stock_inventory_balances` (one count
 * per city: the Stock app). Edits and paid bookings keep them in step, but
 * the city side of a booking only logs to the console when it fails, and
 * nothing notices a sale that staff also record by hand.
 *
 * Once a day this reads both ledgers and tells the admins, in one
 * notification, what does not add up. It only reads stock: every check runs
 * in a READ ONLY transaction, so it cannot change stock even by mistake.
 */

import { Pool } from '@neondatabase/serverless';

import { getDefaultPriceString } from '@/lib/inventory/default-price-map';
import { createAdminNotification } from '@/lib/notifications/create-admin-notification';
import { NOTIFICATION_TYPES } from '@/lib/notifications/types';
import {
  BOOKING_RESTORE_REASON,
  BOOKING_SALE_REASON,
  PRIMARY_STOCK_CITY_SQL,
  type StockQueryRunner,
} from '@/lib/stock/city-stock-mirror';

/** Paid bookings started coming off the city stock at this moment. */
export const BOOKING_CITY_DEDUCTION_LIVE_AT = '2026-12-13T03:19:00Z';
/** A daily run looks a little further back than a day, so jitter loses nothing. */
export const STOCK_WATCHDOG_LOOKBACK_HOURS = 26;
/** A hand-recorded sale this close to a booking sale of the same tyre is suspect. */
export const DOUBLE_RECORDING_WINDOW_HOURS = 12;
/** Examples kept per check in the result. */
export const STOCK_WATCHDOG_EXAMPLE_LIMIT = 10;
/** The audit action written by POST /api/stock/cities/[cityId]/tyres. */
export const STOCK_APP_ADD_TYRE_ACTION = 'stock_app_add_tyre';

const NOTIFICATION_LINK = '/admin/stock';
/** Five checks of at most 8 seconds each stay inside the route's 60 seconds. */
const CHECK_TIMEOUT = '8s';
const NEW_TYRE_CANDIDATE_LIMIT = 500;
const EXAMPLES_IN_MESSAGE = 2;

// ── Result types ───────────────────────────────────────

interface WatchdogCheck<Example> {
  /** False when the check itself could not run; `error` says why. */
  ok: boolean;
  count: number;
  examples: Example[];
  error?: string;
}

export interface CounterMismatchExample {
  tyreProductId: string;
  size: string;
  brand: string;
  /** `tyre_products.stock_new`: what the website shows. */
  totalStock: number;
  /** Sum of the city balances (the Stock app). Null when no city holds the tyre. */
  cityStock: number | null;
}

export interface CounterMismatchCheck extends WatchdogCheck<CounterMismatchExample> {
  /** Tyres a city holds whose two counters disagree. */
  differing: number;
  /** Tyres with no balance in any city. */
  notInAnyCity: number;
}

export interface FailedDeductionExample {
  bookingId: string;
  bookingRef: string;
  soldAt: string;
  quantity: number;
  /** For example "2 x 205/55/R16 Budget". */
  tyres: string;
}

export interface DoubleRecordingExample {
  /** The hand-recorded Stock-app sale. */
  movementId: string;
  size: string;
  brand: string;
  bookingRef: string;
  manualQuantity: number;
  bookingQuantity: number;
  manualAt: string;
  bookingAt: string;
  recordedBy: string | null;
}

export interface SoldNotDeductedExample {
  bookingId: string;
  bookingRef: string;
  completedAt: string;
  quantity: number;
  tyres: string;
  hasPreOrderItems: boolean;
}

export interface NewTyreToPriceExample {
  tyreProductId: string;
  size: string;
  brand: string;
  /** Null when the tyre has no price at all. */
  price: number | null;
  addedAt: string;
  addedBy: string | null;
}

export type FailedDeductionCheck = WatchdogCheck<FailedDeductionExample>;
export type DoubleRecordingCheck = WatchdogCheck<DoubleRecordingExample>;
export type SoldNotDeductedCheck = WatchdogCheck<SoldNotDeductedExample>;
export type NewTyreToPriceCheck = WatchdogCheck<NewTyreToPriceExample>;

export interface StockWatchdogChecks {
  counterMismatch: CounterMismatchCheck;
  failedAutoDeduction: FailedDeductionCheck;
  doubleRecording: DoubleRecordingCheck;
  soldNotDeducted: SoldNotDeductedCheck;
  newTyresToPrice: NewTyreToPriceCheck;
}

export type StockWatchdogSkipReason =
  | 'nothing_found'
  | 'dry_run'
  | 'already_notified_today'
  | 'save_failed';

export interface StockWatchdogResult {
  /** False when a check could not run or the notification could not be saved. */
  ok: boolean;
  ranAt: string;
  /** Start of the look-back window used by every check except the snapshot. */
  windowStart: string;
  /** London calendar day: at most one notification is sent per day. */
  day: string;
  totalFindings: number;
  checks: StockWatchdogChecks;
  notification: {
    sent: boolean;
    reason?: StockWatchdogSkipReason;
    id?: string;
    title?: string;
    body?: string;
  };
}

export interface StockWatchdogScope {
  now: Date;
  /** ISO time: start of the look-back window. */
  windowStart: string;
  /** Maximum examples returned per check. */
  limit: number;
}

// ── Row helpers ────────────────────────────────────────

type Row = Record<string, unknown>;

function int(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : `${value}`;
}

function nullableText(value: unknown): string | null {
  const trimmed = text(value);
  return trimmed ? trimmed : null;
}

function flag(value: unknown): boolean {
  return value === true || value === 't' || value === 'true';
}

const isoUtc = (expression: string) =>
  `to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** True for a city sale that nobody has undone or returned. */
const UNREVERSED = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM stock_movements reversal WHERE reversal.reverses_movement_id = ${alias}.id)`;

export function stockWatchdogScope(now: Date, limit = STOCK_WATCHDOG_EXAMPLE_LIMIT): StockWatchdogScope {
  return {
    now,
    windowStart: new Date(now.getTime() - STOCK_WATCHDOG_LOOKBACK_HOURS * 60 * 60 * 1000).toISOString(),
    limit,
  };
}

/** The London calendar day of a moment, as YYYY-MM-DD. */
export function londonDayKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

// ── a. Counter mismatch (snapshot) ─────────────────────

const COUNTER_MISMATCH_SQL = `
WITH city_totals AS (
  SELECT tyre_product_id, COALESCE(SUM(current_stock), 0)::int AS city_total
    FROM stock_inventory_balances
   GROUP BY tyre_product_id
),
flagged AS (
  SELECT p.id, btrim(p.brand) AS brand, btrim(p.size_display) AS size_display,
         COALESCE(p.stock_new, 0)::int AS stock_new,
         t.city_total,
         (t.tyre_product_id IS NULL) AS unplaced
    FROM tyre_products p
    LEFT JOIN city_totals t ON t.tyre_product_id = p.id
   WHERE t.tyre_product_id IS NULL
      OR COALESCE(p.stock_new, 0) <> t.city_total
),
ranked AS (
  SELECT f.*,
         (COUNT(*) OVER (PARTITION BY f.unplaced))::int AS group_total,
         ROW_NUMBER() OVER (
           PARTITION BY f.unplaced
           ORDER BY ABS(f.stock_new - COALESCE(f.city_total, 0)) DESC, f.size_display ASC, f.brand ASC, f.id ASC
         ) AS position
    FROM flagged f
)
SELECT id, brand, size_display, stock_new, city_total, unplaced, group_total
  FROM ranked
 WHERE position <= $1::int
 ORDER BY unplaced ASC, position ASC`;

/**
 * Tyres whose total differs from the sum of their city balances, and tyres
 * no city holds at all. One statement, so both counters are read at the same
 * instant and a stock change in flight can never look like a mismatch.
 *
 * The biggest differences come first. Up to `limit` examples are returned
 * for each of the two kinds.
 */
export async function checkCounterMismatch(
  runner: StockQueryRunner,
  scope: StockWatchdogScope,
): Promise<CounterMismatchCheck> {
  const { rows } = await runner.query(COUNTER_MISMATCH_SQL, [scope.limit]);

  let differing = 0;
  let notInAnyCity = 0;
  const examples: CounterMismatchExample[] = [];
  for (const row of rows as Row[]) {
    const unplaced = flag(row.unplaced);
    if (unplaced) notInAnyCity = int(row.group_total);
    else differing = int(row.group_total);
    examples.push({
      tyreProductId: text(row.id),
      size: text(row.size_display),
      brand: text(row.brand),
      totalStock: int(row.stock_new),
      cityStock: unplaced ? null : int(row.city_total),
    });
  }
  return { ok: true, count: differing + notInAnyCity, differing, notInAnyCity, examples };
}

// ── b. Failed automatic deduction ──────────────────────

const FAILED_AUTO_DEDUCTION_SQL = `
WITH primary_city AS (
  ${PRIMARY_STOCK_CITY_SQL}
),
sales AS (
  SELECT im.booking_id, im.tyre_id,
         MIN(im.created_at) AS sold_at,
         SUM(ABS(im.quantity_delta))::int AS quantity
    FROM inventory_movements im
   WHERE im.movement_type = 'sale'
     AND im.booking_id IS NOT NULL
     AND im.tyre_id IS NOT NULL
     AND im.created_at > $1::timestamptz
     AND im.created_at >= $2::timestamptz
   GROUP BY im.booking_id, im.tyre_id
),
missed AS (
  SELECT s.booking_id, s.tyre_id, s.sold_at, s.quantity
    FROM sales s
   CROSS JOIN primary_city city
    JOIN stock_inventory_balances balance
      ON balance.city_id = city.id
     AND balance.tyre_product_id = s.tyre_id
     AND balance.created_at <= s.sold_at
    LEFT JOIN LATERAL (
           SELECT m.resulting_balance
             FROM stock_movements m
            WHERE m.city_id = city.id AND m.tyre_product_id = s.tyre_id AND m.created_at <= s.sold_at
            ORDER BY m.created_at DESC, m.id DESC
            LIMIT 1
         ) before_sale ON true
    LEFT JOIN LATERAL (
           SELECT m.previous_balance
             FROM stock_movements m
            WHERE m.city_id = city.id AND m.tyre_product_id = s.tyre_id AND m.created_at > s.sold_at
            ORDER BY m.created_at ASC, m.id ASC
            LIMIT 1
         ) after_sale ON true
   WHERE COALESCE(before_sale.resulting_balance, after_sale.previous_balance, balance.current_stock) > 0
     AND NOT EXISTS (
           SELECT 1 FROM stock_movements m
            WHERE m.booking_id = s.booking_id AND m.tyre_product_id = s.tyre_id
              AND m.movement_type = 'SALE' AND ${UNREVERSED('m')})
     AND NOT EXISTS (
           SELECT 1 FROM stock_movements returned
            WHERE returned.booking_id = s.booking_id AND returned.tyre_product_id = s.tyre_id
              AND returned.movement_type = 'SALE_REVERSAL' AND returned.reason = $3)
     AND NOT EXISTS (
           SELECT 1 FROM inventory_movements restored
            WHERE restored.booking_id = s.booking_id AND restored.tyre_id = s.tyre_id
              AND restored.movement_type IN ('refund-restore', 'cancel-restore'))
)
SELECT b.id AS booking_id, b.ref_number,
       ${isoUtc('MIN(x.sold_at)')} AS sold_at,
       SUM(x.quantity)::int AS quantity,
       string_agg(x.quantity::text || ' x ' || btrim(p.size_display) || ' ' || btrim(p.brand), ', '
                  ORDER BY p.size_display, p.brand) AS tyres,
       (COUNT(*) OVER ())::int AS total
  FROM missed x
  JOIN bookings b ON b.id = x.booking_id
  JOIN tyre_products p ON p.id = x.tyre_id
 GROUP BY b.id, b.ref_number
 ORDER BY MIN(x.sold_at) DESC, b.ref_number ASC
 LIMIT $4::int`;

/**
 * Paid bookings whose tyres left the total but not the city stock.
 *
 * The booking commit writes an `inventory_movements` 'sale' row and, in a
 * savepoint, a city `stock_movements` SALE. When that savepoint fails only
 * the console hears about it. A booking is reported when no city sale stands
 * for it although the primary city held the tyre at that moment.
 *
 * Not reported, because nothing was lost:
 *   - the primary city did not hold the tyre (no balance row at that time),
 *   - its balance was zero, so the automatic path had nothing to take and
 *     wrote no movement (read back from the city ledger, not from today's
 *     balance),
 *   - staff recorded the sale for that booking in the Stock app (and did not
 *     undo it),
 *   - the booking was refunded or cancelled since: the total went back up and
 *     the city never went down.
 */
export async function checkFailedAutoDeduction(
  runner: StockQueryRunner,
  scope: StockWatchdogScope,
): Promise<FailedDeductionCheck> {
  const { rows } = await runner.query(FAILED_AUTO_DEDUCTION_SQL, [
    BOOKING_CITY_DEDUCTION_LIVE_AT,
    scope.windowStart,
    BOOKING_RESTORE_REASON,
    scope.limit,
  ]);
  const examples = rows.map((row) => ({
    bookingId: text(row.booking_id),
    bookingRef: text(row.ref_number),
    soldAt: text(row.sold_at),
    quantity: int(row.quantity),
    tyres: text(row.tyres),
  }));
  return { ok: true, count: rows[0] ? int(rows[0].total) : 0, examples };
}

// ── c. Suspected double recording ──────────────────────

const DOUBLE_RECORDING_SQL = `
WITH suspects AS (
  SELECT hand.id, hand.tyre_product_id, hand.quantity_delta, hand.occurred_at, hand.actor_user_id,
         booking_sale.booking_id,
         booking_sale.quantity_delta AS booking_delta,
         booking_sale.occurred_at AS booking_at
    FROM stock_movements hand
    JOIN LATERAL (
           SELECT booked.booking_id, booked.quantity_delta, booked.occurred_at
             FROM stock_movements booked
            WHERE booked.movement_type = 'SALE'
              AND booked.reason = $1
              AND booked.booking_id IS NOT NULL
              AND booked.tyre_product_id = hand.tyre_product_id
              AND booked.occurred_at >= hand.occurred_at - make_interval(hours => $2::int)
              AND booked.occurred_at <= hand.occurred_at + make_interval(hours => $2::int)
              AND (hand.created_at >= $3::timestamptz OR booked.occurred_at >= $3::timestamptz)
              AND ${UNREVERSED('booked')}
            ORDER BY ABS(EXTRACT(EPOCH FROM (booked.occurred_at - hand.occurred_at))) ASC, booked.id ASC
            LIMIT 1
         ) booking_sale ON true
   WHERE hand.movement_type = 'SALE'
     AND hand.booking_id IS NULL
     AND (hand.created_at >= $3::timestamptz
          OR hand.occurred_at >= $3::timestamptz - make_interval(hours => $2::int))
     AND ${UNREVERSED('hand')}
)
SELECT x.id, btrim(p.brand) AS brand, btrim(p.size_display) AS size_display, b.ref_number,
       ABS(x.quantity_delta)::int AS manual_quantity,
       ABS(x.booking_delta)::int AS booking_quantity,
       ${isoUtc('x.occurred_at')} AS manual_at,
       ${isoUtc('x.booking_at')} AS booking_at,
       u.name AS recorded_by,
       (COUNT(*) OVER ())::int AS total
  FROM suspects x
  JOIN tyre_products p ON p.id = x.tyre_product_id
  JOIN bookings b ON b.id = x.booking_id
  LEFT JOIN users u ON u.id = x.actor_user_id
 ORDER BY x.occurred_at DESC, x.id ASC
 LIMIT $4::int`;

/**
 * Hand-recorded Stock-app sales (no booking attached) of a tyre that a paid
 * booking also took off stock within 12 hours either side. Staff were told
 * to stop recording booking jobs by hand; when they still do, the tyre is
 * deducted twice. A sale that was undone, or a booking sale that was
 * returned, is not a deduction any more and is left out.
 *
 * Each hand-recorded sale is counted once, with the nearest booking. A pair
 * is reported when the hand-recorded sale was written inside the look-back
 * window or the booking sale happened inside it, so a pair is caught
 * whichever half came last. Only hand-recorded sales recent enough to form
 * such a pair are looked at, which keeps the check quick as the ledger grows.
 */
export async function checkDoubleRecording(
  runner: StockQueryRunner,
  scope: StockWatchdogScope,
): Promise<DoubleRecordingCheck> {
  const { rows } = await runner.query(DOUBLE_RECORDING_SQL, [
    BOOKING_SALE_REASON,
    DOUBLE_RECORDING_WINDOW_HOURS,
    scope.windowStart,
    scope.limit,
  ]);
  const examples = rows.map((row) => ({
    movementId: text(row.id),
    size: text(row.size_display),
    brand: text(row.brand),
    bookingRef: text(row.ref_number),
    manualQuantity: int(row.manual_quantity),
    bookingQuantity: int(row.booking_quantity),
    manualAt: text(row.manual_at),
    bookingAt: text(row.booking_at),
    recordedBy: nullableText(row.recorded_by),
  }));
  return { ok: true, count: rows[0] ? int(rows[0].total) : 0, examples };
}

// ── d. Sold but never deducted ─────────────────────────

const SOLD_NOT_DEDUCTED_SQL = `
SELECT b.id AS booking_id, b.ref_number,
       ${isoUtc('done.completed_at')} AS completed_at,
       COALESCE(b.has_pre_order_items, false) AS has_pre_order_items,
       held.tyres, held.quantity,
       (COUNT(*) OVER ())::int AS total
  FROM bookings b
 CROSS JOIN LATERAL (
         SELECT COALESCE(
                  b.completed_at,
                  (SELECT MAX(h.created_at)
                     FROM booking_status_history h
                    WHERE h.booking_id = b.id AND h.to_status = 'completed'),
                  b.updated_at
                ) AS completed_at
       ) done
  JOIN LATERAL (
         SELECT string_agg(bt.quantity::text || ' x ' || btrim(p.size_display) || ' ' || btrim(p.brand), ', '
                           ORDER BY p.size_display, p.brand) AS tyres,
                COALESCE(SUM(bt.quantity), 0)::int AS quantity
           FROM booking_tyres bt
           JOIN tyre_products p ON p.id = bt.tyre_id
          WHERE bt.booking_id = b.id
            AND bt.quantity > 0
            AND NOT EXISTS (
                  SELECT 1 FROM stock_movements m
                   WHERE m.booking_id = b.id AND m.tyre_product_id = bt.tyre_id
                     AND m.movement_type = 'SALE' AND ${UNREVERSED('m')})
       ) held ON held.quantity > 0
 WHERE b.status = 'completed'
   AND done.completed_at >= $1::timestamptz
   AND NOT EXISTS (
         SELECT 1 FROM inventory_movements im
          WHERE im.booking_id = b.id AND im.movement_type = 'sale')
 ORDER BY done.completed_at DESC, b.ref_number ASC
 LIMIT $2::int`;

/**
 * Bookings completed in the look-back window that hold tyres but never took
 * them off stock (no 'sale' row in the total's ledger). A tyre that staff
 * recorded against the booking in the Stock app did come off stock and is
 * not counted.
 *
 * The completion time is `completed_at`; for an old row without it, the
 * status history, then the last update.
 */
export async function checkSoldNotDeducted(
  runner: StockQueryRunner,
  scope: StockWatchdogScope,
): Promise<SoldNotDeductedCheck> {
  const { rows } = await runner.query(SOLD_NOT_DEDUCTED_SQL, [scope.windowStart, scope.limit]);
  const examples = rows.map((row) => ({
    bookingId: text(row.booking_id),
    bookingRef: text(row.ref_number),
    completedAt: text(row.completed_at),
    quantity: int(row.quantity),
    tyres: text(row.tyres),
    hasPreOrderItems: flag(row.has_pre_order_items),
  }));
  return { ok: true, count: rows[0] ? int(rows[0].total) : 0, examples };
}

// ── e. New tyres to price ──────────────────────────────

const NEW_TYRES_SQL = `
SELECT added.id, added.brand, added.size_display, added.rim, added.price_new, added.added_by,
       ${isoUtc('added.added_at')} AS added_at
  FROM (
         SELECT DISTINCT ON (p.id)
                p.id, btrim(p.brand) AS brand, btrim(p.size_display) AS size_display, p.rim,
                p.price_new::float8 AS price_new, a.created_at AS added_at, u.name AS added_by
           FROM audit_logs a
           JOIN tyre_products p ON p.id = a.entity_id
           LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE a.action = $1
            AND a.entity_type = 'tyre_product'
            AND a.created_at >= $2::timestamptz
          ORDER BY p.id, a.created_at DESC
       ) added
 ORDER BY added.added_at DESC, added.id ASC
 LIMIT $3::int`;

/**
 * Tyres a manager added from the Stock app in the look-back window that
 * still carry the price they were published with: the default for their rim
 * size (or no price at all).
 */
export async function checkNewTyresToPrice(
  runner: StockQueryRunner,
  scope: StockWatchdogScope,
): Promise<NewTyreToPriceCheck> {
  const { rows } = await runner.query(NEW_TYRES_SQL, [
    STOCK_APP_ADD_TYRE_ACTION,
    scope.windowStart,
    NEW_TYRE_CANDIDATE_LIMIT,
  ]);

  const unpriced: NewTyreToPriceExample[] = [];
  for (const row of rows as Row[]) {
    const price = row.price_new == null ? null : Number(row.price_new);
    const defaultPrice = Number(getDefaultPriceString(int(row.rim)));
    const stillDefault = price === null || !Number.isFinite(price) || Math.abs(price - defaultPrice) < 0.005;
    if (!stillDefault) continue;
    unpriced.push({
      tyreProductId: text(row.id),
      size: text(row.size_display),
      brand: text(row.brand),
      price: price !== null && Number.isFinite(price) ? price : null,
      addedAt: text(row.added_at),
      addedBy: nullableText(row.added_by),
    });
  }
  return { ok: true, count: unpriced.length, examples: unpriced.slice(0, scope.limit) };
}

// ── Running the checks ─────────────────────────────────

/**
 * Run one check in its own READ ONLY transaction. The database then refuses
 * any write, a slow query is cut off, and a check that fails is reported
 * without taking the other checks down with it.
 */
async function runCheck<Check extends WatchdogCheck<unknown>>(
  runner: StockQueryRunner,
  label: string,
  empty: Check,
  work: () => Promise<Check>,
): Promise<Check> {
  try {
    await runner.query('BEGIN TRANSACTION READ ONLY');
    await runner.query(`SET LOCAL statement_timeout = '${CHECK_TIMEOUT}'`);
    const result = await work();
    await runner.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await runner.query('ROLLBACK');
    } catch {
      // The connection is gone; there is nothing left to roll back.
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[stock-watchdog] check "${label}" failed:`, message);
    return { ...empty, ok: false, error: message.slice(0, 300) };
  }
}

/** All five checks, one after the other, on one connection. Reads only. */
export async function runStockWatchdogChecks(
  runner: StockQueryRunner,
  now: Date,
): Promise<StockWatchdogChecks> {
  const scope = stockWatchdogScope(now);
  const none = { ok: true, count: 0, examples: [] };

  const counterMismatch = await runCheck<CounterMismatchCheck>(
    runner, 'counter mismatch', { ...none, differing: 0, notInAnyCity: 0 },
    () => checkCounterMismatch(runner, scope),
  );
  const failedAutoDeduction = await runCheck<FailedDeductionCheck>(
    runner, 'failed automatic deduction', none, () => checkFailedAutoDeduction(runner, scope),
  );
  const doubleRecording = await runCheck<DoubleRecordingCheck>(
    runner, 'double recording', none, () => checkDoubleRecording(runner, scope),
  );
  const soldNotDeducted = await runCheck<SoldNotDeductedCheck>(
    runner, 'sold but never deducted', none, () => checkSoldNotDeducted(runner, scope),
  );
  const newTyresToPrice = await runCheck<NewTyreToPriceCheck>(
    runner, 'new tyres to price', none, () => checkNewTyresToPrice(runner, scope),
  );

  return { counterMismatch, failedAutoDeduction, doubleRecording, soldNotDeducted, newTyresToPrice };
}

// ── The message ────────────────────────────────────────

function countOf(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

function listed<Example>(examples: Example[], total: number, describe: (example: Example) => string): string {
  const shown = examples.slice(0, EXAMPLES_IN_MESSAGE).map(describe);
  const more = total - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

function tyreName(size: string, brand: string): string {
  return `${size} ${brand}`.trim();
}

function pounds(price: number | null): string {
  if (price === null) return 'no price';
  return `£${Number.isInteger(price) ? price : price.toFixed(2)}`;
}

/**
 * The one notification an admin reads: what was found, a couple of examples
 * for each, and what to do. Null when there is nothing to say. New events
 * come first because the notification lists only show the first two lines.
 */
export function buildStockWatchdogMessage(checks: StockWatchdogChecks): { title: string; body: string } | null {
  const { counterMismatch, failedAutoDeduction, doubleRecording, soldNotDeducted, newTyresToPrice } = checks;
  const total = counterMismatch.count + failedAutoDeduction.count + doubleRecording.count
    + soldNotDeducted.count + newTyresToPrice.count;
  if (total === 0) return null;

  const sentences: string[] = [];

  if (failedAutoDeduction.count > 0) {
    sentences.push(`${countOf(failedAutoDeduction.count, 'paid booking was', 'paid bookings were')} not taken off the Stock app: ${
      listed(failedAutoDeduction.examples, failedAutoDeduction.count, (e) => `${e.bookingRef} (${e.tyres})`)}.`);
  }
  if (doubleRecording.count > 0) {
    sentences.push(`${countOf(doubleRecording.count, 'sale', 'sales')} may have been taken off stock twice: ${
      listed(doubleRecording.examples, doubleRecording.count, (e) =>
        `${tyreName(e.size, e.brand)} (booking ${e.bookingRef}, also recorded by hand${e.recordedBy ? ` by ${e.recordedBy}` : ''})`)}.`);
  }
  if (soldNotDeducted.count > 0) {
    sentences.push(`${countOf(soldNotDeducted.count, 'finished job was', 'finished jobs were')} never taken off stock: ${
      listed(soldNotDeducted.examples, soldNotDeducted.count, (e) =>
        `${e.bookingRef} (${e.tyres}${e.hasPreOrderItems ? ', special order' : ''})`)}.`);
  }
  if (counterMismatch.differing > 0) {
    const differing = counterMismatch.examples.filter((e) => e.cityStock !== null);
    sentences.push(`The website and the Stock app show different numbers for ${
      countOf(counterMismatch.differing, 'tyre', 'tyres')}: ${
      listed(differing, counterMismatch.differing, (e) =>
        `${tyreName(e.size, e.brand)} (website ${e.totalStock}, Stock app ${e.cityStock})`)}.`);
  }
  if (counterMismatch.notInAnyCity > 0) {
    const missing = counterMismatch.examples.filter((e) => e.cityStock === null);
    sentences.push(`${countOf(counterMismatch.notInAnyCity, 'tyre is', 'tyres are')} not in the Stock app yet: ${
      listed(missing, counterMismatch.notInAnyCity, (e) => tyreName(e.size, e.brand))}.`);
  }
  if (newTyresToPrice.count > 0) {
    sentences.push(`${countOf(newTyresToPrice.count, 'new tyre still has', 'new tyres still have')} the starting price: ${
      listed(newTyresToPrice.examples, newTyresToPrice.count, (e) => `${tyreName(e.size, e.brand)} (${pounds(e.price)})`)}.`);
  }

  // One sentence on what to do. Opening the stock list in the Stock app is
  // what places a tyre no city holds yet, so counting covers that as well.
  const toCount = failedAutoDeduction.count + doubleRecording.count + soldNotDeducted.count + counterMismatch.differing > 0;
  const toPlace = counterMismatch.notInAnyCity > 0;
  const toPrice = newTyresToPrice.count > 0;
  const priceThem = `set the right price for the new ${newTyresToPrice.count === 1 ? 'tyre' : 'tyres'}`;
  if (toCount) {
    sentences.push(toPrice
      ? `Count these tyres, correct the numbers in the Stock app and ${priceThem}.`
      : 'Count these tyres and correct the numbers in the Stock app.');
  } else if (toPlace) {
    sentences.push(toPrice
      ? `Open the stock list in the Stock app so they are added, and ${priceThem}.`
      : 'Open the stock list in the Stock app and they will be added.');
  } else {
    sentences.push(`${priceThem.charAt(0).toUpperCase()}${priceThem.slice(1)}.`);
  }

  return {
    title: `Stock check: ${countOf(total, 'thing', 'things')} to look at`,
    body: sentences.join(' '),
  };
}

// ── The daily run ──────────────────────────────────────

/** True when this London day already has its watchdog notification. */
async function alreadyNotified(runner: StockQueryRunner, day: string): Promise<boolean> {
  const { rows } = await runner.query(
    'SELECT id FROM admin_notifications WHERE type = $1 AND entity_id = $2 LIMIT 1',
    [NOTIFICATION_TYPES.STOCK_WATCHDOG, day],
  );
  return rows.length > 0;
}

export interface RunStockWatchdogOptions {
  now?: Date;
  /** Run the checks and return the result without notifying anyone. */
  dryRun?: boolean;
}

/**
 * Run every check and, when something was found, tell the admins once.
 * A second run on the same London day finds the saved notification and
 * stays quiet. When nothing is found nobody is notified.
 */
export async function runStockWatchdog(options: RunStockWatchdogOptions = {}): Promise<StockWatchdogResult> {
  const now = options.now ?? new Date();
  const day = londonDayKey(now);

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8_000 });
  let checks: StockWatchdogChecks;
  let message: { title: string; body: string } | null;
  let notifiedToday = false;
  try {
    const client = await pool.connect();
    try {
      const runner = client as unknown as StockQueryRunner;
      checks = await runStockWatchdogChecks(runner, now);
      message = buildStockWatchdogMessage(checks);
      if (message && !options.dryRun) notifiedToday = await alreadyNotified(runner, day);
    } finally {
      client.release();
    }
  } finally {
    await pool.end().catch(() => {});
  }

  const result: StockWatchdogResult = {
    ok: Object.values(checks).every((check) => check.ok),
    ranAt: now.toISOString(),
    windowStart: stockWatchdogScope(now).windowStart,
    day,
    totalFindings: Object.values(checks).reduce((sum, check) => sum + check.count, 0),
    checks,
    notification: { sent: false, reason: 'nothing_found' },
  };

  if (!message) return result;

  if (options.dryRun) {
    result.notification = { sent: false, reason: 'dry_run', ...message };
    return result;
  }
  if (notifiedToday) {
    result.notification = { sent: false, reason: 'already_notified_today', ...message };
    return result;
  }

  // 'warning' reaches the admins as an ordinary notification. 'critical'
  // would be pushed as an urgent alert that stays on screen, which a daily
  // report must never be.
  const saved = await createAdminNotification({
    type: NOTIFICATION_TYPES.STOCK_WATCHDOG,
    title: message.title,
    body: message.body,
    entityType: 'stock',
    entityId: day,
    severity: 'warning',
    link: NOTIFICATION_LINK,
    createdBy: 'cron',
    metadata: {
      adminPath: NOTIFICATION_LINK,
      day,
      ranAt: result.ranAt,
      windowStart: result.windowStart,
      counts: {
        stockNumbersDiffer: checks.counterMismatch.differing,
        notInAnyCity: checks.counterMismatch.notInAnyCity,
        failedAutoDeduction: checks.failedAutoDeduction.count,
        doubleRecording: checks.doubleRecording.count,
        soldNotDeducted: checks.soldNotDeducted.count,
        newTyresToPrice: checks.newTyresToPrice.count,
      },
      examples: {
        counterMismatch: checks.counterMismatch.examples,
        failedAutoDeduction: checks.failedAutoDeduction.examples,
        doubleRecording: checks.doubleRecording.examples,
        soldNotDeducted: checks.soldNotDeducted.examples,
        newTyresToPrice: checks.newTyresToPrice.examples,
      },
    },
  });

  if (saved) {
    result.notification = { sent: true, id: saved.id, ...message };
  } else {
    result.ok = false;
    result.notification = { sent: false, reason: 'save_failed', ...message };
  }
  return result;
}
