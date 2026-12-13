/**
 * Booking stock settlement.
 *
 * A tyre sold through a booking must come off stock exactly once, however the
 * booking was paid. A payment confirmed by Stripe and a cash quick-booking
 * deduct stock when they are saved. Every other way a booking becomes paid or
 * completed comes through here: a payment staff recorded by hand, a status
 * staff set by hand, and a job the driver or the office completed. Before
 * this, such bookings ended "completed" with their tyres still in stock.
 *
 * Best effort by design. The status change or the payment is already saved
 * when this runs, so nothing here may throw. The deduction itself is
 * commitReservationsForBooking: one sale per booking (a sale marker read
 * under a row lock), never below zero, both stock counters.
 *
 * When it cannot deduct, staff are told, and what they are told depends on
 * whether anything will try again:
 *   - Before the job is done, the deduction is tried again when the job is
 *     completed. Staff hear only about stock that is short, and are asked to
 *     fix the count, not to record the sale by hand (the later automatic
 *     deduction would then take the tyres off twice).
 *   - Once the job is done, nothing here tries again. Staff get one last
 *     notification asking them to correct the count by hand.
 */

import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { adminNotifications, bookings, bookingTyres, inventoryMovements, tyreProducts } from '@/lib/db/schema';
import {
  commitReservationsForBooking,
  restoreBookingStock,
  type CommitReservationsResult,
} from '@/lib/inventory/stock-service';
import { createAdminNotification } from '@/lib/notifications';
import { sendAdminOpsPushInBackground } from '@/lib/notifications/admin-ops-push';

/** A booking that reaches one of these statuses has sold its tyres. */
const SOLD_STATUSES: ReadonlySet<string> = new Set(['paid', 'deposit_paid', 'completed']);

/** A booking that is off. Its tyres were not sold, whatever called us. */
const CLOSED_STATUSES: ReadonlySet<string> = new Set(['cancelled', 'cancelled_refund_pending', 'refunded']);

/** The job has been carried out: no later status change tries the deduction again. */
const JOB_DONE_STATUSES: ReadonlySet<string> = new Set(['completed', 'refunded_partial']);

/** A failed deduction is tried once more only if it failed this quickly. */
const RETRY_WITHIN_MS = 3_000;

/** `metadata.stockStage` of an alert: raised before the job was done, or once it was. */
const ALERT_STAGE_BEFORE_JOB = 'before_job_done';
const ALERT_STAGE_JOB_DONE = 'job_done';

export type BookingStockOutcome =
  /** The status does not sell tyres, or the booking is cancelled or refunded. */
  | 'not_applicable'
  /** Nothing to deduct, a repair for example. */
  | 'no_tyres'
  /** Stock was already deducted for this booking. */
  | 'already_deducted'
  | 'deducted'
  /** Stock could not be deducted. Staff were told, except for a database error before the job is done. */
  | 'failed';

interface TyreLine {
  tyreId: string;
  quantity: number;
  /** "205/55R16 Brand Pattern", as staff know the tyre. */
  label: string;
  stockNew: number | null;
}

interface BookingTyres {
  refNumber: string;
  status: string;
  lines: TyreLine[];
}

interface SettleInput {
  bookingId: string;
  /** Why the tyres count as sold now, as a short phrase for the stock log ("completed"). */
  reason: string;
  actorUserId?: string | null;
  /** The status the caller has just saved, when that is why it settles. */
  status?: string;
}

/**
 * Call after a booking's status has changed. Does nothing unless the new
 * status means the tyres are sold. Never throws.
 */
export async function settleBookingStockOnStatus(input: {
  bookingId: string;
  status: string;
  actorUserId?: string | null;
}): Promise<BookingStockOutcome> {
  if (!SOLD_STATUSES.has(input.status)) return 'not_applicable';
  return settleSafely({
    bookingId: input.bookingId,
    reason: input.status.replace(/_/g, ' '),
    actorUserId: input.actorUserId,
    status: input.status,
  });
}

/**
 * Take a booking's tyres off stock now, unless that was already done.
 * Safe to call any number of times, from any number of places. Never throws.
 *
 * Do not call it for a job that is already completed just because something
 * else happened to the booking (a late payment, an edit): its tyres were
 * settled, or staff were asked to correct the count, when it completed.
 */
export async function settleBookingStock(input: {
  bookingId: string;
  /** Why the tyres count as sold now, as a short phrase for the stock log ("completed"). */
  reason: string;
  actorUserId?: string | null;
}): Promise<BookingStockOutcome> {
  return settleSafely({ bookingId: input.bookingId, reason: input.reason, actorUserId: input.actorUserId });
}

async function settleSafely(input: SettleInput): Promise<BookingStockOutcome> {
  try {
    return await settle(input);
  } catch (error) {
    console.error('[booking-stock] could not settle stock', {
      bookingId: input.bookingId,
      error: error instanceof Error ? error.message : 'unknown error',
    });
    return 'failed';
  }
}

/**
 * Put a booking's tyres back when staff close it by hand somewhere that did
 * not do so before: "refund pending" on the staff screens (a job that is off,
 * like a cancellation), and any closing status set through the admin
 * assistant. A booking paid by hand now has its tyres deducted, and "refund
 * pending" used to leave them deducted for good. (A card-paid booking reaches
 * "refund pending" through the refund flow, which restores stock itself.)
 *
 * Only what was deducted comes back, once: restoreBookingStock needs the sale
 * marker and writes its own. Best effort, never throws. True when the restore
 * ran (also when there was nothing to put back).
 */
export async function restoreStockForClosedBooking(input: {
  bookingId: string;
  refNumber: string;
  actorUserId?: string | null;
}): Promise<boolean> {
  try {
    const result = await restoreBookingStock({
      bookingId: input.bookingId,
      reason: 'cancel',
      actor: 'admin',
      actorUserId: input.actorUserId ?? null,
      note: `Booking ${input.refNumber} cancelled: stock restored`,
    });
    if (!result.success) {
      console.error('[booking-stock] stock restore failed', { bookingId: input.bookingId, error: result.error });
    }
    return result.success;
  } catch (error) {
    console.error('[booking-stock] stock restore failed', {
      bookingId: input.bookingId,
      error: error instanceof Error ? error.message : 'unknown error',
    });
    return false;
  }
}

async function settle(input: SettleInput): Promise<BookingStockOutcome> {
  // A quick look first, so a repair or an already-settled booking costs one
  // or two reads instead of a locked transaction.
  let booking: BookingTyres | null = null;
  try {
    booking = await loadBookingTyres(input.bookingId);
    if (!booking) return 'no_tyres';
    if (CLOSED_STATUSES.has(booking.status)) return 'not_applicable';
    if (await hasSaleMarker(input.bookingId)) return 'already_deducted';
  } catch (error) {
    // Only the shortcut failed. The commit reads the sale marker again under
    // its lock. It does not read the status: that is checked after it, below.
    console.error('[booking-stock] pre-check failed; committing anyway', {
      bookingId: input.bookingId,
      error: error instanceof Error ? error.message : 'unknown error',
    });
  }

  const params = {
    bookingId: input.bookingId,
    actor: 'system' as const,
    actorUserId: input.actorUserId ?? null,
    note: `Booking ${booking?.refNumber ?? input.bookingId} ${input.reason}: stock deducted`,
  };
  const startedAt = Date.now();
  let result = await commitSafely(params);
  // A dropped connection can hide a commit that went through. Asking once
  // more is safe (the sale marker makes it a no-op) and settles most blips.
  // Not after a slow failure: someone is waiting on the request we run in.
  if (!result.success && result.code === 'DB_ERROR' && Date.now() - startedAt < RETRY_WITHIN_MS) {
    result = await commitSafely(params);
  }

  if (result.success) {
    if (result.alreadyCommitted) return 'already_deducted';
    if (result.committedTyres.length === 0) return 'no_tyres';
    // The status above was read before the commit took its lock, and the
    // commit never looks at it. A booking cancelled in between has already
    // run its own stock restore, which found nothing to put back.
    return (await returnTyresIfClosed(input)) ? 'not_applicable' : 'deducted';
  }

  const jobDone = JOB_DONE_STATUSES.has(input.status ?? '') || JOB_DONE_STATUSES.has(booking?.status ?? '');
  await alertStockNotDeducted({ bookingId: input.bookingId, known: booking, code: result.code, jobDone });
  return 'failed';
}

/**
 * After a deduction: put the tyres straight back if the booking has been
 * cancelled or refunded meanwhile. True when it had, and the tyres are back.
 *
 * Every route that closes a paid or dispatched booking restores its stock
 * after saving the new status. So either it was closed before this read, and
 * the tyres go back here, or it is closed later, and that route's own restore
 * finds the deduction. The restore is the usual one: once per booking, both
 * counters.
 */
async function returnTyresIfClosed(input: SettleInput): Promise<boolean> {
  let current: { status: string; refNumber: string } | undefined;
  try {
    [current] = await db
      .select({ status: bookings.status, refNumber: bookings.refNumber })
      .from(bookings)
      .where(eq(bookings.id, input.bookingId))
      .limit(1);
  } catch (error) {
    console.error('[booking-stock] could not re-check the booking after deducting', {
      bookingId: input.bookingId,
      error: error instanceof Error ? error.message : 'unknown error',
    });
    return false;
  }
  if (!current || !CLOSED_STATUSES.has(current.status)) return false;
  return restoreStockForClosedBooking({
    bookingId: input.bookingId,
    refNumber: current.refNumber,
    actorUserId: input.actorUserId,
  });
}

async function commitSafely(
  params: Parameters<typeof commitReservationsForBooking>[0],
): Promise<CommitReservationsResult> {
  try {
    return await commitReservationsForBooking(params);
  } catch (error) {
    // The service opens its connection before its own error handling starts.
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown DB error',
      code: 'DB_ERROR',
    };
  }
}

async function loadBookingTyres(bookingId: string): Promise<BookingTyres | null> {
  const rows = await db
    .select({
      refNumber: bookings.refNumber,
      status: bookings.status,
      tyreId: bookingTyres.tyreId,
      quantity: bookingTyres.quantity,
      sizeDisplay: tyreProducts.sizeDisplay,
      brand: tyreProducts.brand,
      pattern: tyreProducts.pattern,
      stockNew: tyreProducts.stockNew,
    })
    .from(bookingTyres)
    .innerJoin(bookings, eq(bookings.id, bookingTyres.bookingId))
    .leftJoin(tyreProducts, eq(tyreProducts.id, bookingTyres.tyreId))
    .where(and(eq(bookingTyres.bookingId, bookingId), isNotNull(bookingTyres.tyreId)));
  if (rows.length === 0) return null;

  // One line per tyre: a booking can hold the same tyre on two rows.
  const byTyre = new Map<string, TyreLine>();
  for (const row of rows) {
    if (!row.tyreId) continue;
    const line = byTyre.get(row.tyreId);
    if (line) {
      line.quantity += row.quantity;
      continue;
    }
    byTyre.set(row.tyreId, {
      tyreId: row.tyreId,
      quantity: row.quantity,
      label: [row.sizeDisplay, row.brand, row.pattern].filter(Boolean).join(' ') || `tyre ${row.tyreId}`,
      stockNew: row.stockNew ?? null,
    });
  }
  const lines = [...byTyre.values()].sort((a, b) => a.label.localeCompare(b.label));
  return { refNumber: rows[0].refNumber, status: rows[0].status, lines };
}

async function hasSaleMarker(bookingId: string): Promise<boolean> {
  const [sale] = await db
    .select({ id: inventoryMovements.id })
    .from(inventoryMovements)
    .where(and(eq(inventoryMovements.bookingId, bookingId), eq(inventoryMovements.movementType, 'sale')))
    .limit(1);
  return Boolean(sale);
}

async function alertStockNotDeducted(params: {
  bookingId: string;
  known: BookingTyres | null;
  code: string;
  /** The job has been carried out, so nothing will try the deduction again. */
  jobDone: boolean;
}): Promise<void> {
  const { bookingId, code, jobDone } = params;
  console.error('[booking-stock] tyres not taken off stock', { bookingId, code, jobDone });

  // Before the job is done the deduction is tried again when it completes. A
  // database error may well be gone by then, and an alert about it would sit
  // in the inbox saying "not taken off" after the tyres were taken off. Staff
  // hear now only about what does not fix itself: stock that is short.
  if (!jobDone && code === 'DB_ERROR') return;

  // At most one alert before the job is done (a repeat, another status or the
  // payment path may already have raised it) and one once it is done. The
  // earlier alert never hides the last one: it asked for something else.
  try {
    const raised = await db
      .select({ metadata: adminNotifications.metadata })
      .from(adminNotifications)
      .where(and(
        eq(adminNotifications.type, 'stock.low'),
        eq(adminNotifications.entityType, 'booking'),
        eq(adminNotifications.entityId, bookingId),
      ));
    const alreadyTold = jobDone
      ? raised.some((row) => row.metadata?.stockStage === ALERT_STAGE_JOB_DONE)
      : raised.length > 0;
    if (alreadyTold) return;
  } catch {
    // A repeated alert is better than none.
  }

  let booking = params.known;
  if (!booking) {
    try {
      booking = await loadBookingTyres(bookingId);
    } catch {
      booking = null;
    }
  }
  const ref = booking?.refNumber ?? bookingId;
  const tyres = booking?.lines.length
    ? booking.lines.map((line) => `${line.quantity} x ${line.label} (${line.stockNew ?? 0} in stock)`).join(', ')
    : 'its tyres';

  const message = jobDone
    ? {
        title: 'Booking tyres not taken off stock',
        body: `${ref} is completed but ${tyres} could not be taken off stock. Check the count in the Stock app and correct it by hand.`,
      }
    : {
        title: 'Booking tyres short in stock',
        body: `${ref} needs ${tyres}. Add the tyres to stock when they arrive, or correct the count. Do not record this sale by hand: it comes off stock when the job is completed.`,
      };

  await createAdminNotification({
    type: 'stock.low',
    ...message,
    entityType: 'booking',
    entityId: bookingId,
    link: booking ? `/admin/bookings/${booking.refNumber}` : undefined,
    // A warning is a normal push and an inbox entry. Critical is an urgent
    // push that stays on screen; a stock count to correct is not that.
    severity: 'warning',
    metadata: {
      refNumber: booking?.refNumber,
      stockCommitCode: code,
      stockStage: jobDone ? ALERT_STAGE_JOB_DONE : ALERT_STAGE_BEFORE_JOB,
      tyres: booking?.lines.map(({ tyreId, quantity, stockNew }) => ({ tyreId, quantity, stockNew })),
    },
  });
  // The inbox above is rarely opened and no browser has push on: the staff
  // iPhones are what gets read. The message holds no customer details.
  sendAdminOpsPushInBackground({ kind: 'booking_stock_alert', ...message, data: { refNumber: ref } });
}
