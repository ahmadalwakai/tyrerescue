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
 *
 * The only rows it writes are its own: the day's notification, and one audit
 * row per run that says how far each check got. The next run reads those
 * rows and goes back to where the last good run stopped, so a check that
 * failed, or a day the cron missed, is looked at again instead of lost.
 */

import { Pool } from '@neondatabase/serverless';

import { getDefaultPriceString } from '@/lib/inventory/default-price-map';
import { publishAdminEvent } from '@/lib/notifications/publish-admin-event';
import { sendAdminOpsPush } from '@/lib/notifications/admin-ops-push';
import { sendWebPushToAll } from '@/lib/notifications/send-web-push';
import { NOTIFICATION_TYPES } from '@/lib/notifications/types';
import {
  BOOKING_RESTORE_REASON,
  BOOKING_SALE_REASON,
  CATALOGUE_SYNC_REASON,
  PRIMARY_STOCK_CITY_SQL,
  type StockQueryRunner,
} from '@/lib/stock/city-stock-mirror';

/** Paid bookings started coming off the city stock at this moment. */
export const BOOKING_CITY_DEDUCTION_LIVE_AT = '2026-12-13T03:19:00Z';
/** A daily run looks a little further back than a day, so jitter loses nothing. */
export const STOCK_WATCHDOG_LOOKBACK_HOURS = 26;
/** After a failed or missed run a check goes back to where it last got to, but never further than this. */
export const STOCK_WATCHDOG_MAX_LOOKBACK_HOURS = 7 * 24;
/** A hand-recorded sale this close to a booking sale of the same tyre is suspect. */
export const DOUBLE_RECORDING_WINDOW_HOURS = 12;
/** Examples kept per check in the result. */
export const STOCK_WATCHDOG_EXAMPLE_LIMIT = 10;
/** The audit action written by POST /api/stock/cities/[cityId]/tyres. */
export const STOCK_APP_ADD_TYRE_ACTION = 'stock_app_add_tyre';
/** The audit action of the row every real run leaves behind: how far each check got. */
export const STOCK_WATCHDOG_RUN_ACTION = 'stock_watchdog_run';

const RUN_ENTITY_TYPE = 'stock_watchdog';
const NOTIFICATION_LINK = '/admin/stock';
/** Five checks of at most 8 seconds each stay inside the route's 60 seconds. */
const CHECK_TIMEOUT = '8s';
/** The short statements around the checks: reading the last runs, saving the report. */
const BOOKKEEPING_TIMEOUT = '5s';
const NEW_TYRE_CANDIDATE_LIMIT = 500;
const DOUBLE_RECORDING_PAIR_LIMIT = 2000;
const EXAMPLES_IN_MESSAGE = 2;
/** The stock numbers are the one finding where the list of tyres is the job. */
const TYRES_IN_MESSAGE = 5;
/** The whole run must be over before the route's 60 seconds are. */
const RUN_BUDGET_MS = 55_000;
const PUSH_WAIT_MS = 8_000;
const HOUR_MS = 60 * 60 * 1000;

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
  /** When the booking came off stock by itself: the moment it was paid. */
  bookingAt: string;
  recordedBy: string | null;
  /** True when the sale was recorded by the driver who has the booking. */
  byDriver: boolean;
  /** What the hand-recorded sale was close to: the payment, or the job itself. */
  matchedOn: 'payment' | 'job';
  /** That moment: the payment, or the booked, started or finished time of the job. */
  matchedAt: string;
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

export type StockWatchdogCheckName = keyof StockWatchdogChecks;
/** The checks that look back over a window. The counter check is a snapshot. */
export type StockWatchdogWindowedCheck = Exclude<StockWatchdogCheckName, 'counterMismatch'>;
/** ISO time each windowed check looks back to. */
export type StockWatchdogWindows = Record<StockWatchdogWindowedCheck, string>;

const CHECK_NAMES: readonly StockWatchdogCheckName[] = [
  'counterMismatch', 'failedAutoDeduction', 'doubleRecording', 'soldNotDeducted', 'newTyresToPrice',
];
const WINDOWED_CHECKS: readonly StockWatchdogWindowedCheck[] = [
  'failedAutoDeduction', 'doubleRecording', 'soldNotDeducted', 'newTyresToPrice',
];

export type StockWatchdogSkipReason =
  | 'nothing_found'
  | 'dry_run'
  | 'already_notified_today'
  | 'save_failed';

export interface StockWatchdogResult {
  /** False when a check could not run or the notification could not be saved. */
  ok: boolean;
  ranAt: string;
  /** The usual start of the look-back: 26 hours before the run. */
  windowStart: string;
  /** Where each check really started: earlier than usual after a failed or missed run. */
  windows: StockWatchdogWindows;
  /** London calendar day: at most one notification is saved per day. */
  day: string;
  totalFindings: number;
  /** The checks that could not run. Their findings are missing from this result. */
  failedChecks: StockWatchdogCheckName[];
  checks: StockWatchdogChecks;
  notification: {
    sent: boolean;
    reason?: StockWatchdogSkipReason;
    id?: string;
    title?: string;
    body?: string;
    /** 'warning' when something is new since yesterday's notification, 'info' for a reminder. */
    severity?: 'warning' | 'info';
    /**
     * Phones are only buzzed for a 'warning'. 'sent' says the push call
     * finished in time, not that a device received it: with no subscribed
     * device it reaches nobody.
     */
    push?: 'sent' | 'failed' | 'timed_out' | 'not_needed';
    /** Staff iPhones the push relay accepted the alert for. */
    phones?: number;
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

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A jsonb column arrives parsed; a driver that hands it over as text is tolerated. */
function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return record(value);
  try {
    return record(JSON.parse(value));
  } catch {
    return null;
  }
}

const isoUtc = (expression: string) =>
  `to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** True for a city sale that nobody has undone or returned. */
const UNREVERSED = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM stock_movements reversal WHERE reversal.reverses_movement_id = ${alias}.id)`;

export function stockWatchdogScope(now: Date, limit = STOCK_WATCHDOG_EXAMPLE_LIMIT): StockWatchdogScope {
  return {
    now,
    windowStart: new Date(now.getTime() - STOCK_WATCHDOG_LOOKBACK_HOURS * HOUR_MS).toISOString(),
    limit,
  };
}

/**
 * Where each windowed check starts looking. Normally 26 hours back: a day,
 * plus two hours of overlap with the run before. `coveredUntil` says how far
 * a check got last time; when that is more than a day ago (the check failed,
 * or the cron missed a day) the check goes back to it, with the same overlap,
 * but never further than seven days.
 */
export function stockWatchdogWindows(
  now: Date,
  coveredUntil: Partial<Record<StockWatchdogWindowedCheck, string | null>> = {},
): StockWatchdogWindows {
  const usual = now.getTime() - STOCK_WATCHDOG_LOOKBACK_HOURS * HOUR_MS;
  const earliest = now.getTime() - STOCK_WATCHDOG_MAX_LOOKBACK_HOURS * HOUR_MS;
  const overlap = (STOCK_WATCHDOG_LOOKBACK_HOURS - 24) * HOUR_MS;
  const start = (name: StockWatchdogWindowedCheck) => {
    const covered = Date.parse(coveredUntil[name] ?? '');
    const from = Number.isFinite(covered) ? Math.min(usual, covered - overlap) : usual;
    return new Date(Math.max(earliest, from)).toISOString();
  };
  return {
    failedAutoDeduction: start('failedAutoDeduction'),
    doubleRecording: start('doubleRecording'),
    soldNotDeducted: start('soldNotDeducted'),
    newTyresToPrice: start('newTyresToPrice'),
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

/**
 * Movements written by one transaction carry the same time. The only two a
 * transaction writes for one tyre are the row that places a tyre in the city
 * and the booking sale that follows it, so at equal times the placement is
 * the earlier of the two. Without this the order would be left to chance.
 */
const IS_PLACEMENT = `(m.reason IS NOT DISTINCT FROM '${CATALOGUE_SYNC_REASON}')`;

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
            ORDER BY m.created_at DESC, ${IS_PLACEMENT} ASC, m.id DESC
            LIMIT 1
         ) before_sale ON true
    LEFT JOIN LATERAL (
           SELECT m.previous_balance
             FROM stock_movements m
            WHERE m.city_id = city.id AND m.tyre_product_id = s.tyre_id AND m.created_at > s.sold_at
            ORDER BY m.created_at ASC, ${IS_PLACEMENT} DESC, m.id ASC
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
WITH hand AS (
  SELECT h.id, h.tyre_product_id, ABS(h.quantity_delta)::int AS quantity,
         h.occurred_at, h.created_at, h.actor_user_id
    FROM stock_movements h
   WHERE h.movement_type = 'SALE'
     AND h.booking_id IS NULL
     AND ${UNREVERSED('h')}
),
booked AS (
  SELECT s.id, s.tyre_product_id, ABS(s.quantity_delta)::int AS quantity, s.occurred_at,
         b.ref_number, b.scheduled_at, b.in_progress_at, b.completed_at,
         driver.user_id AS driver_user_id
    FROM stock_movements s
    JOIN bookings b ON b.id = s.booking_id
    LEFT JOIN drivers driver ON driver.id = b.driver_id
   WHERE s.movement_type = 'SALE'
     AND s.reason = $1
     AND ${UNREVERSED('s')}
),
pairs AS (
  SELECT h.id AS hand_id, s.id AS sale_id
    FROM hand h
    JOIN booked s ON s.tyre_product_id = h.tyre_product_id
   WHERE h.created_at >= $3::timestamptz
  UNION
  SELECT h.id, s.id
    FROM booked s
    JOIN hand h ON h.tyre_product_id = s.tyre_product_id
   WHERE s.occurred_at >= $3::timestamptz
)
SELECT h.id AS hand_id, h.quantity AS hand_quantity, ${isoUtc('h.occurred_at')} AS hand_at,
       s.id AS sale_id, s.quantity AS sale_quantity, ${isoUtc('s.occurred_at')} AS sale_at,
       s.ref_number, btrim(p.brand) AS brand, btrim(p.size_display) AS size_display,
       u.name AS recorded_by,
       (h.actor_user_id IS NOT NULL AND h.actor_user_id = s.driver_user_id) AS by_driver,
       nearest.anchor AS matched_on, ${isoUtc('nearest.at')} AS matched_at
  FROM pairs
  JOIN hand h ON h.id = pairs.hand_id
  JOIN booked s ON s.id = pairs.sale_id
 CROSS JOIN LATERAL (
         SELECT moment.anchor, moment.at,
                ABS(EXTRACT(EPOCH FROM (h.occurred_at - moment.at))) AS seconds
           FROM (VALUES ('payment', s.occurred_at),
                        ('job', s.scheduled_at),
                        ('job', s.in_progress_at),
                        ('job', s.completed_at)) AS moment(anchor, at)
          WHERE moment.at IS NOT NULL
          ORDER BY 3 ASC, 1 DESC
          LIMIT 1
       ) nearest
  JOIN tyre_products p ON p.id = h.tyre_product_id
  LEFT JOIN users u ON u.id = h.actor_user_id
 WHERE nearest.seconds <= $2::int * 3600
 ORDER BY by_driver DESC, nearest.seconds ASC, h.occurred_at DESC, h.id ASC, s.id ASC
 LIMIT $4::int`;

/**
 * Hand-recorded Stock-app sales (no booking attached) of a tyre that a paid
 * booking also took off stock. Staff were told to stop recording booking
 * jobs by hand; when they still do, the tyre is deducted twice, both
 * counters drop together and no other check can see it. A sale that was
 * undone, or a booking sale that was returned, is not a deduction any more
 * and is left out.
 *
 * A booking comes off stock when it is paid, which for a scheduled job is
 * days before the tyre is fitted and the fitter reaches for the Stock app.
 * So a hand-recorded sale is suspect within 12 hours either side of the
 * payment or of the job itself: its booked, started or finished time.
 *
 * A booking explains at most as many tyres as it sold: five walk-in sales of
 * a popular size next to a one-tyre booking are one suspect, not five. Pairs
 * are settled best first: a sale recorded by the booking's own driver, then
 * the closest in time. A hand-recorded sale is held against one booking only.
 *
 * A pair is reported when either half was written inside the look-back
 * window, so it is caught whichever half came last and reported once. The
 * one pair this misses: a sale recorded hours before a run for a job that
 * only starts after that run, close to the real start but more than 12
 * hours from the booked time.
 */
export async function checkDoubleRecording(
  runner: StockQueryRunner,
  scope: StockWatchdogScope,
): Promise<DoubleRecordingCheck> {
  const { rows } = await runner.query(DOUBLE_RECORDING_SQL, [
    BOOKING_SALE_REASON,
    DOUBLE_RECORDING_WINDOW_HOURS,
    scope.windowStart,
    DOUBLE_RECORDING_PAIR_LIMIT,
  ]);

  const settled = new Set<string>();
  const unexplained = new Map<string, number>();
  const suspects: DoubleRecordingExample[] = [];
  for (const row of rows as Row[]) {
    const handId = text(row.hand_id);
    const saleId = text(row.sale_id);
    if (settled.has(handId)) continue;
    const left = unexplained.get(saleId) ?? int(row.sale_quantity);
    if (left <= 0) continue;
    settled.add(handId);
    unexplained.set(saleId, left - Math.max(1, int(row.hand_quantity)));
    suspects.push({
      movementId: handId,
      size: text(row.size_display),
      brand: text(row.brand),
      bookingRef: text(row.ref_number),
      manualQuantity: int(row.hand_quantity),
      bookingQuantity: int(row.sale_quantity),
      manualAt: text(row.hand_at),
      bookingAt: text(row.sale_at),
      recordedBy: nullableText(row.recorded_by),
      byDriver: flag(row.by_driver),
      matchedOn: text(row.matched_on) === 'job' ? 'job' : 'payment',
      matchedAt: text(row.matched_at),
    });
  }
  // Newest first, like the other checks.
  suspects.sort((a, b) => b.manualAt.localeCompare(a.manualAt) || a.movementId.localeCompare(b.movementId));
  return { ok: true, count: suspects.length, examples: suspects.slice(0, scope.limit) };
}

// ── d. Sold but never deducted ─────────────────────────

const SOLD_NOT_DEDUCTED_SQL = `
SELECT b.id AS booking_id, b.ref_number,
       ${isoUtc('done.completed_at')} AS completed_at,
       COALESCE(b.has_pre_order_items, false) AS has_pre_order_items,
       held.tyres, held.quantity,
       (COUNT(*) OVER ())::int AS total
  FROM bookings b
  LEFT JOIN (
         SELECT h.booking_id, MAX(h.created_at) AS completed_at
           FROM booking_status_history h
          WHERE h.to_status = 'completed'
          GROUP BY h.booking_id
       ) history ON history.booking_id = b.id
 CROSS JOIN LATERAL (
         SELECT COALESCE(b.completed_at, history.completed_at, b.updated_at) AS completed_at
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
 * status history, then the last update. The history is read once for all
 * bookings: a look-up per booking has no index to use and would grow with
 * every job ever done until the check ran out of time.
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
 * Run a piece of work in its own READ ONLY transaction: the database then
 * refuses any write, and a slow query is cut off.
 */
async function readOnly<Result>(
  runner: StockQueryRunner,
  timeout: string,
  work: () => Promise<Result>,
): Promise<Result> {
  try {
    await runner.query('BEGIN TRANSACTION READ ONLY');
    await runner.query(`SET LOCAL statement_timeout = '${timeout}'`);
    const result = await work();
    await runner.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await runner.query('ROLLBACK');
    } catch {
      // The connection is gone; there is nothing left to roll back.
    }
    throw err;
  }
}

/**
 * Run one check on its own. A check that fails is reported as failed, with
 * nothing found, and does not take the other checks down with it.
 */
async function runCheck<Check extends WatchdogCheck<unknown>>(
  runner: StockQueryRunner,
  label: string,
  empty: Check,
  work: () => Promise<Check>,
): Promise<Check> {
  try {
    return await readOnly(runner, CHECK_TIMEOUT, work);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[stock-watchdog] check "${label}" failed:`, message);
    return { ...empty, ok: false, error: message.slice(0, 300) };
  }
}

/** Every check marked as failed: what a run that could not reach the database reports. */
function noCheckRan(error: string): StockWatchdogChecks {
  const failed = { ok: false, count: 0, examples: [], error };
  return {
    counterMismatch: { ...failed, differing: 0, notInAnyCity: 0 },
    failedAutoDeduction: failed,
    doubleRecording: failed,
    soldNotDeducted: failed,
    newTyresToPrice: failed,
  };
}

/**
 * All five checks, one after the other, on one connection. Reads only.
 * `windows` says how far back each windowed check looks (26 hours unless a
 * run was missed).
 */
export async function runStockWatchdogChecks(
  runner: StockQueryRunner,
  now: Date,
  windows: StockWatchdogWindows = stockWatchdogWindows(now),
): Promise<StockWatchdogChecks> {
  const scope = stockWatchdogScope(now);
  const since = (name: StockWatchdogWindowedCheck): StockWatchdogScope => ({ ...scope, windowStart: windows[name] });
  const none = { ok: true, count: 0, examples: [] };

  const counterMismatch = await runCheck<CounterMismatchCheck>(
    runner, 'counter mismatch', { ...none, differing: 0, notInAnyCity: 0 },
    () => checkCounterMismatch(runner, scope),
  );
  const failedAutoDeduction = await runCheck<FailedDeductionCheck>(
    runner, 'failed automatic deduction', none,
    () => checkFailedAutoDeduction(runner, since('failedAutoDeduction')),
  );
  const doubleRecording = await runCheck<DoubleRecordingCheck>(
    runner, 'double recording', none, () => checkDoubleRecording(runner, since('doubleRecording')),
  );
  const soldNotDeducted = await runCheck<SoldNotDeductedCheck>(
    runner, 'sold but never deducted', none, () => checkSoldNotDeducted(runner, since('soldNotDeducted')),
  );
  const newTyresToPrice = await runCheck<NewTyreToPriceCheck>(
    runner, 'new tyres to price', none, () => checkNewTyresToPrice(runner, since('newTyresToPrice')),
  );

  return { counterMismatch, failedAutoDeduction, doubleRecording, soldNotDeducted, newTyresToPrice };
}

// ── Picking up where the last run stopped ──────────────

const RUN_RECORDS_SQL = `
SELECT after_json
  FROM audit_logs
 WHERE action = $1
   AND entity_type = $2
 ORDER BY created_at DESC
 LIMIT 30`;

/**
 * Where each windowed check has to start, read from the rows earlier runs
 * left behind (see `recordRun`). A check is done up to the latest run that
 * got through it and whose findings reached the admins. Before the first
 * run, and when the rows cannot be read, the checks look back the usual 26
 * hours.
 */
export async function readStockWatchdogWindows(runner: StockQueryRunner, now: Date): Promise<StockWatchdogWindows> {
  try {
    const { rows } = await readOnly(runner, BOOKKEEPING_TIMEOUT, () =>
      runner.query(RUN_RECORDS_SQL, [STOCK_WATCHDOG_RUN_ACTION, RUN_ENTITY_TYPE]));

    const coveredUntil: Partial<Record<StockWatchdogWindowedCheck, string>> = {};
    for (const row of rows) {
      const covered = record(jsonRecord(row.after_json)?.coveredUntil);
      if (!covered) continue;
      for (const name of WINDOWED_CHECKS) {
        const value = covered[name];
        if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) continue;
        const best = coveredUntil[name];
        if (!best || Date.parse(value) > Date.parse(best)) coveredUntil[name] = value;
      }
    }
    return stockWatchdogWindows(now, coveredUntil);
  } catch (err) {
    console.error('[stock-watchdog] could not read the earlier runs:', err instanceof Error ? err.message : err);
    return stockWatchdogWindows(now);
  }
}

// ── The message ────────────────────────────────────────

function countOf(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

function listed<Example>(
  examples: Example[],
  total: number,
  describe: (example: Example) => string,
  show = EXAMPLES_IN_MESSAGE,
): string {
  const shown = examples.slice(0, show).map(describe);
  const more = total - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

/** What each check looks at, in the words of the message. */
const CHECK_LABELS: Record<StockWatchdogCheckName, string> = {
  counterMismatch: 'the stock numbers',
  failedAutoDeduction: 'paid bookings',
  doubleRecording: 'sales recorded twice',
  soldNotDeducted: 'finished jobs',
  newTyresToPrice: 'new tyre prices',
};

function tyreName(size: string, brand: string): string {
  return `${size} ${brand}`.trim();
}

function pounds(price: number | null): string {
  if (price === null) return 'no price';
  return `£${Number.isInteger(price) ? price : price.toFixed(2)}`;
}

export interface StockWatchdogMessage {
  title: string;
  body: string;
}

/**
 * The one notification an admin reads. Null when there is nothing to say:
 * nothing was found and every check ran.
 *
 * Every list, and a phone's lock screen, shows only the first lines. So what
 * to do comes first, then what was found: the day's events before the
 * standing stock numbers. A check that could not run is named, so that a
 * short message is never taken for a clean one.
 *
 * `nothingNew` is for a day that only repeats what was already reported.
 */
export function buildStockWatchdogMessage(
  checks: StockWatchdogChecks,
  options: { nothingNew?: boolean } = {},
): StockWatchdogMessage | null {
  const { counterMismatch, failedAutoDeduction, doubleRecording, soldNotDeducted, newTyresToPrice } = checks;
  const total = CHECK_NAMES.reduce((sum, name) => sum + checks[name].count, 0);
  const failed = CHECK_NAMES.filter((name) => !checks[name].ok);
  if (total === 0 && failed.length === 0) return null;

  const sentences: string[] = [];

  // What to do, in one sentence short enough to be read in full where the
  // body is cut. A number corrected in the Stock app corrects the website
  // with it. Opening the stock list there is what places a tyre no city
  // holds yet, so counting covers that as well.
  const toCount = failedAutoDeduction.count + doubleRecording.count + soldNotDeducted.count + counterMismatch.differing > 0;
  const toPlace = counterMismatch.notInAnyCity > 0;
  const toPrice = newTyresToPrice.count > 0;
  const newTyres = `the new ${newTyresToPrice.count === 1 ? 'tyre' : 'tyres'}`;
  if (toCount) {
    sentences.push(toPrice
      ? `Count the tyres named here, correct the Stock app numbers and price ${newTyres}.`
      : 'Count the tyres named here and correct the numbers in the Stock app.');
  } else if (toPlace) {
    sentences.push(toPrice
      ? `Open the stock list in the Stock app to add the missing tyres, and price ${newTyres}.`
      : 'Open the stock list in the Stock app to add the missing tyres.');
  } else if (toPrice) {
    sentences.push(`Set the right price for ${newTyres}.`);
  }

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
        `${tyreName(e.size, e.brand)} (website ${e.totalStock}, Stock app ${e.cityStock})`, TYRES_IN_MESSAGE)}.`);
  }
  if (counterMismatch.notInAnyCity > 0) {
    const missing = counterMismatch.examples.filter((e) => e.cityStock === null);
    sentences.push(`${countOf(counterMismatch.notInAnyCity, 'tyre is', 'tyres are')} not in the Stock app yet: ${
      listed(missing, counterMismatch.notInAnyCity, (e) => tyreName(e.size, e.brand), TYRES_IN_MESSAGE)}.`);
  }
  if (newTyresToPrice.count > 0) {
    sentences.push(`${countOf(newTyresToPrice.count, 'new tyre still has', 'new tyres still have')} the starting price: ${
      listed(newTyresToPrice.examples, newTyresToPrice.count, (e) => `${tyreName(e.size, e.brand)} (${pounds(e.price)})`)}.`);
  }

  // True because the next run goes back to where each check last got to. A
  // check that fails day after day needs a person, and the owner is told who.
  const catchUp = "Tomorrow's check will catch up. If you see this again, tell your developer.";
  if (failed.length === CHECK_NAMES.length) {
    sentences.push(`Today's stock check did not run. ${catchUp}`);
  } else if (failed.length > 0) {
    sentences.push(`Not checked today: ${failed.map((name) => CHECK_LABELS[name]).join(', ')}. ${catchUp}`);
  }

  if (total === 0) return { title: 'Stock check could not finish', body: sentences.join(' ') };

  const things = `${countOf(total, 'thing', 'things')} ${options.nothingNew ? 'still open' : 'to look at'}`;
  return {
    title: failed.length > 0 ? `Stock check incomplete: ${things}` : `Stock check: ${things}`,
    body: sentences.join(' '),
  };
}

// ── What is new since the last report ──────────────────

/** The field that tells one finding of a check from another. */
const FINDING_ID: Record<StockWatchdogCheckName, string> = {
  counterMismatch: 'tyreProductId',
  failedAutoDeduction: 'bookingId',
  doubleRecording: 'movementId',
  soldNotDeducted: 'bookingId',
  newTyresToPrice: 'tyreProductId',
};

function reportCounts(checks: StockWatchdogChecks): Record<string, number> {
  return {
    stockNumbersDiffer: checks.counterMismatch.differing,
    notInAnyCity: checks.counterMismatch.notInAnyCity,
    failedAutoDeduction: checks.failedAutoDeduction.count,
    doubleRecording: checks.doubleRecording.count,
    soldNotDeducted: checks.soldNotDeducted.count,
    newTyresToPrice: checks.newTyresToPrice.count,
  };
}

function findingIds(examples: unknown, field: string): string[] {
  if (!Array.isArray(examples)) return [];
  return examples.map((example) => text(record(example)?.[field])).filter(Boolean);
}

/**
 * True when today's result holds something yesterday's notification did not:
 * a count that went up, a tyre, booking or sale it did not name, or a check
 * that has stopped running. `previous` is the metadata saved with that
 * notification; without one, everything is new.
 */
export function hasNewStockFindings(
  checks: StockWatchdogChecks,
  previous: Record<string, unknown> | null,
): boolean {
  if (!previous) return true;
  const countsBefore = record(previous.counts) ?? {};
  const examplesBefore = record(previous.examples) ?? {};
  const failedBefore: unknown[] = Array.isArray(previous.failedChecks) ? previous.failedChecks : [];

  for (const [kind, count] of Object.entries(reportCounts(checks))) {
    if (count > int(countsBefore[kind])) return true;
  }
  for (const name of CHECK_NAMES) {
    if (!checks[name].ok && !failedBefore.includes(name)) return true;
    const seen = new Set(findingIds(examplesBefore[name], FINDING_ID[name]));
    if (findingIds(checks[name].examples, FINDING_ID[name]).some((id) => !seen.has(id))) return true;
  }
  return false;
}

// ── The daily report ───────────────────────────────────

/** What is still open is pushed again this often, so that it is not forgotten. */
const REMIND_AFTER_DAYS = 7;

/** A London day key as a number of days, to count the days between two keys. NaN for anything else. */
function dayNumber(day: unknown): number {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
    ? Date.parse(`${day}T00:00:00Z`) / (24 * HOUR_MS)
    : Number.NaN;
}

const RECENT_REPORTS_SQL = `
SELECT entity_id, severity::text AS severity, metadata
  FROM admin_notifications
 WHERE type = $1
 ORDER BY created_at DESC
 LIMIT 14`;

const SAVE_REPORT_SQL = `
INSERT INTO admin_notifications (type, title, body, entity_type, entity_id, severity, link, metadata, created_by)
VALUES ($1, $2, $3, 'stock', $4, $5::notification_severity, $6, $7::jsonb, 'cron')
RETURNING id, ${isoUtc('created_at')} AS created_at`;

const RECORD_RUN_SQL = `
INSERT INTO audit_logs (actor_role, entity_type, action, after_json, created_at)
VALUES ('system', $1, $2, $3::jsonb, $4::timestamptz)`;

type ReportOutcome =
  | { outcome: 'nothing_found' }
  | { outcome: 'already_notified_today' }
  | {
      outcome: 'saved';
      id: string;
      createdAt: string;
      message: StockWatchdogMessage;
      /** 'warning' is pushed to phones, 'info' only joins the list. */
      severity: 'warning' | 'info';
      metadata: Record<string, unknown>;
    };

function reportMetadata(result: StockWatchdogResult, somethingNew: boolean): Record<string, unknown> {
  const { checks } = result;
  return {
    adminPath: NOTIFICATION_LINK,
    day: result.day,
    ranAt: result.ranAt,
    windowStart: result.windowStart,
    windows: result.windows,
    somethingNew,
    counts: reportCounts(checks),
    checksOk: {
      counterMismatch: checks.counterMismatch.ok,
      failedAutoDeduction: checks.failedAutoDeduction.ok,
      doubleRecording: checks.doubleRecording.ok,
      soldNotDeducted: checks.soldNotDeducted.ok,
      newTyresToPrice: checks.newTyresToPrice.ok,
    },
    failedChecks: result.failedChecks,
    examples: {
      counterMismatch: checks.counterMismatch.examples,
      failedAutoDeduction: checks.failedAutoDeduction.examples,
      doubleRecording: checks.doubleRecording.examples,
      soldNotDeducted: checks.soldNotDeducted.examples,
      newTyresToPrice: checks.newTyresToPrice.examples,
    },
  };
}

/**
 * Save the day's notification, unless the day already has one.
 *
 * A cron event can be delivered twice, and two runs must not both find "no
 * notification yet" and both save one. So the transaction first takes a lock
 * named after the day: the second run waits there, then finds the first
 * run's notification.
 *
 * The same list every morning teaches people to ignore it. A day that only
 * repeats yesterday's notification is saved quietly ('info': it joins the
 * list, no phone is buzzed), except once a week as a reminder. Anything new
 * is a 'warning', which is pushed as an ordinary notification; 'critical'
 * would be an urgent alert that stays on screen, which a daily report must
 * never be.
 */
async function saveDailyNotification(
  runner: StockQueryRunner,
  result: StockWatchdogResult,
  draft: StockWatchdogMessage,
): Promise<ReportOutcome> {
  await runner.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`stock-watchdog:${result.day}`]);
  const { rows } = await runner.query(RECENT_REPORTS_SQL, [NOTIFICATION_TYPES.STOCK_WATCHDOG]);

  const today = dayNumber(result.day);
  let yesterday: Record<string, unknown> | null = null;
  let daysSincePush = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const age = today - dayNumber(row.entity_id);
    if (age === 0) return { outcome: 'already_notified_today' };
    if (!(age > 0)) continue;
    if (age === 1 && !yesterday) yesterday = jsonRecord(row.metadata) ?? {};
    const severity = text(row.severity);
    if (severity === 'warning' || severity === 'critical') daysSincePush = Math.min(daysSincePush, age);
  }

  const somethingNew = hasNewStockFindings(result.checks, yesterday);
  const push = somethingNew || daysSincePush >= REMIND_AFTER_DAYS;
  const message = buildStockWatchdogMessage(result.checks, { nothingNew: !somethingNew }) ?? draft;
  const severity = push ? 'warning' : 'info';
  const metadata = reportMetadata(result, somethingNew);

  const saved = await runner.query(SAVE_REPORT_SQL, [
    NOTIFICATION_TYPES.STOCK_WATCHDOG,
    message.title,
    message.body,
    result.day,
    severity,
    NOTIFICATION_LINK,
    JSON.stringify(metadata),
  ]);
  const row = saved.rows[0];
  if (!row) throw new Error('The notification was not saved');
  return { outcome: 'saved', id: text(row.id), createdAt: text(row.created_at), message, severity, metadata };
}

/**
 * Leave the row the next run reads: how far each windowed check got. A check
 * is done up to now when it ran and what it found reached the admins (or it
 * found nothing). Otherwise it stays where it was, and the next run goes
 * back over the same ground.
 *
 * In a savepoint: a run that cannot be recorded only makes the next one look
 * further back. It must not undo the notification saved beside it.
 */
async function recordRun(
  runner: StockQueryRunner,
  result: StockWatchdogResult,
  outcome: ReportOutcome['outcome'],
): Promise<void> {
  const overlap = (STOCK_WATCHDOG_LOOKBACK_HOURS - 24) * HOUR_MS;
  const until = (name: StockWatchdogWindowedCheck) => {
    const check = result.checks[name];
    return check.ok && (check.count === 0 || outcome === 'saved')
      ? result.ranAt
      : new Date(Date.parse(result.windows[name]) + overlap).toISOString();
  };
  const coveredUntil: StockWatchdogWindows = {
    failedAutoDeduction: until('failedAutoDeduction'),
    doubleRecording: until('doubleRecording'),
    soldNotDeducted: until('soldNotDeducted'),
    newTyresToPrice: until('newTyresToPrice'),
  };
  const summary = {
    day: result.day,
    ranAt: result.ranAt,
    totalFindings: result.totalFindings,
    counts: reportCounts(result.checks),
    failedChecks: result.failedChecks,
    windows: result.windows,
    coveredUntil,
    notification: outcome,
  };

  try {
    await runner.query('SAVEPOINT stock_watchdog_run');
    await runner.query(RECORD_RUN_SQL, [RUN_ENTITY_TYPE, STOCK_WATCHDOG_RUN_ACTION, JSON.stringify(summary), result.ranAt]);
    await runner.query('RELEASE SAVEPOINT stock_watchdog_run');
  } catch (err) {
    console.error('[stock-watchdog] could not record the run:', err instanceof Error ? err.message : err);
    // Not caught on purpose. If the transaction cannot be brought back to the
    // savepoint it is lost, and a COMMIT would quietly roll the notification
    // back with it: the caller must hear of it and report that nothing was saved.
    await runner.query('ROLLBACK TO SAVEPOINT stock_watchdog_run');
  }
}

/** The day's writes, in one transaction on a connection of their own. */
async function saveReport(
  pool: Pool,
  result: StockWatchdogResult,
  draft: StockWatchdogMessage | null,
): Promise<ReportOutcome> {
  const client = await pool.connect();
  try {
    const runner = client as unknown as StockQueryRunner;
    await runner.query('BEGIN');
    try {
      await runner.query(`SET LOCAL statement_timeout = '${BOOKKEEPING_TIMEOUT}'`);
      const report: ReportOutcome = draft
        ? await saveDailyNotification(runner, result, draft)
        : { outcome: 'nothing_found' };
      await recordRun(runner, result, report.outcome);
      await runner.query('COMMIT');
      return report;
    } catch (err) {
      try {
        await runner.query('ROLLBACK');
      } catch {
        // The connection is gone; there is nothing left to roll back.
      }
      throw err;
    }
  } finally {
    client.release();
  }
}

/**
 * Buzz the admins' phones, and wait until the push has left: a serverless
 * function can be frozen the moment its response is sent, so a push that is
 * only started may never go. The wait is bounded, because a push service
 * that hangs must not hold the cron open.
 *
 * One tag for every day: a new report replaces the old one on the phone
 * instead of piling up beside it.
 */
async function pushToAdmins(message: StockWatchdogMessage, waitMs: number): Promise<'sent' | 'failed' | 'timed_out'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sending = Promise.resolve()
    .then(() => sendWebPushToAll({
      title: message.title,
      body: message.body,
      url: NOTIFICATION_LINK,
      tag: 'stock-watchdog',
      icon: '/icon.png',
      badge: '/icon.png',
      urgency: 'normal',
      requireInteraction: false,
      actions: [{ action: 'open', title: 'View' }],
    }))
    .then(() => 'sent' as const, (err: unknown) => {
      console.error('[stock-watchdog] push failed:', err instanceof Error ? err.message : err);
      return 'failed' as const;
    });
  const givingUp = new Promise<'timed_out'>((resolve) => {
    timer = setTimeout(() => resolve('timed_out'), Math.max(0, waitMs));
  });
  try {
    return await Promise.race([sending, givingUp]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The staff iPhones: no browser has push turned on and the inbox is rarely
 * opened, so this is where the alert is actually seen. Waited for like the web
 * push, with the same bound. A push that cannot be sent does not fail the run.
 */
async function pushToPhones(message: StockWatchdogMessage, waitMs: number): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const givingUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, waitMs));
  });
  try {
    const sent = await Promise.race([
      sendAdminOpsPush({ kind: 'stock_watchdog', title: message.title, body: message.body }),
      givingUp,
    ]);
    return sent?.accepted ?? 0;
  } finally {
    clearTimeout(timer);
  }
}

// ── The daily run ──────────────────────────────────────

export interface RunStockWatchdogOptions {
  now?: Date;
  /** Run the checks and return the result without saving or notifying anything. */
  dryRun?: boolean;
  /** How long to wait for the push to leave, in milliseconds. */
  pushWaitMs?: number;
}

/**
 * Run every check and tell the admins: one notification a day, saved when
 * something was found or a check could not run. Phones are buzzed for what
 * is new, and once a week for what is still open. A second run on the same
 * London day finds the saved notification and stays quiet. When nothing is
 * found and every check ran, nobody is notified.
 */
export async function runStockWatchdog(options: RunStockWatchdogOptions = {}): Promise<StockWatchdogResult> {
  const startedAt = Date.now();
  const now = options.now ?? new Date();

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8_000 });
  try {
    let windows = stockWatchdogWindows(now);
    let checks: StockWatchdogChecks;
    try {
      const client = await pool.connect();
      try {
        const runner = client as unknown as StockQueryRunner;
        windows = await readStockWatchdogWindows(runner, now);
        checks = await runStockWatchdogChecks(runner, now, windows);
      } finally {
        client.release();
      }
    } catch (err) {
      // No connection is five checks that did not run. It is reported like
      // any other check that did not, on a connection of its own below.
      console.error('[stock-watchdog] could not reach the database:', err instanceof Error ? err.message : err);
      checks = noCheckRan('The database could not be reached');
    }

    const failedChecks = CHECK_NAMES.filter((name) => !checks[name].ok);
    const result: StockWatchdogResult = {
      ok: failedChecks.length === 0,
      ranAt: now.toISOString(),
      windowStart: stockWatchdogScope(now).windowStart,
      windows,
      day: londonDayKey(now),
      totalFindings: CHECK_NAMES.reduce((sum, name) => sum + checks[name].count, 0),
      failedChecks,
      checks,
      notification: { sent: false, reason: 'nothing_found' },
    };

    const draft = buildStockWatchdogMessage(checks);
    if (options.dryRun) {
      if (draft) result.notification = { sent: false, reason: 'dry_run', ...draft };
      return result;
    }

    let report: ReportOutcome;
    try {
      report = await saveReport(pool, result, draft);
    } catch (err) {
      console.error('[stock-watchdog] could not save the report:', err instanceof Error ? err.message : err);
      // With nothing to say, only the record of the run is lost: the next run
      // looks further back. With something to say, the run has failed.
      if (draft) {
        result.ok = false;
        result.notification = { sent: false, reason: 'save_failed', ...draft };
      }
      return result;
    }

    if (report.outcome === 'already_notified_today' && draft) {
      result.notification = { sent: false, reason: 'already_notified_today', ...draft };
    }
    if (report.outcome === 'saved') {
      result.notification = {
        sent: true, id: report.id, ...report.message, severity: report.severity, push: 'not_needed',
      };
      // Admin screens that are open right now.
      void publishAdminEvent({
        id: report.id,
        type: NOTIFICATION_TYPES.STOCK_WATCHDOG,
        title: report.message.title,
        body: report.message.body,
        severity: report.severity,
        entityType: 'stock',
        entityId: result.day,
        link: NOTIFICATION_LINK,
        createdAt: report.createdAt,
        metadata: report.metadata,
      }).catch(() => {});
      if (report.severity === 'warning') {
        const left = RUN_BUDGET_MS - (Date.now() - startedAt);
        const wait = Math.min(options.pushWaitMs ?? PUSH_WAIT_MS, left);
        const [web, phones] = await Promise.all([pushToAdmins(report.message, wait), pushToPhones(report.message, wait)]);
        result.notification.push = web;
        result.notification.phones = phones;
      }
    }
    return result;
  } finally {
    await pool.end().catch(() => {});
  }
}
