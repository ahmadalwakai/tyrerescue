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
 * under a row lock), never below zero, both stock counters. When it cannot
 * deduct, staff get one notification that names the booking and its tyres.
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

/** A booking that reaches one of these statuses has sold its tyres. */
const SOLD_STATUSES: ReadonlySet<string> = new Set(['paid', 'deposit_paid', 'completed']);

/** A booking that is off. Its tyres were not sold, whatever called us. */
const CLOSED_STATUSES: ReadonlySet<string> = new Set(['cancelled', 'cancelled_refund_pending', 'refunded']);

/** A failed deduction is tried once more only if it failed this quickly. */
const RETRY_WITHIN_MS = 3_000;

export type BookingStockOutcome =
  /** The status does not sell tyres, or the booking is already cancelled. */
  | 'not_applicable'
  /** Nothing to deduct, a repair for example. */
  | 'no_tyres'
  /** Stock was already deducted for this booking. */
  | 'already_deducted'
  | 'deducted'
  /** Stock could not be deducted and staff were told. */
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
  return settleBookingStock({
    bookingId: input.bookingId,
    reason: input.status.replace(/_/g, ' '),
    actorUserId: input.actorUserId,
  });
}

/**
 * Take a booking's tyres off stock now, unless that was already done.
 * Safe to call any number of times, from any number of places. Never throws.
 */
export async function settleBookingStock(input: {
  bookingId: string;
  /** Why the tyres count as sold now, as a short phrase for the stock log ("completed"). */
  reason: string;
  actorUserId?: string | null;
}): Promise<BookingStockOutcome> {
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
 * marker and writes its own. Best effort, never throws.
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

async function settle(input: {
  bookingId: string;
  reason: string;
  actorUserId?: string | null;
}): Promise<BookingStockOutcome> {
  // A quick look first, so a repair or an already-settled booking costs one
  // or two reads instead of a locked transaction.
  let booking: BookingTyres | null = null;
  try {
    booking = await loadBookingTyres(input.bookingId);
    if (!booking) return 'no_tyres';
    if (CLOSED_STATUSES.has(booking.status)) return 'not_applicable';
    if (await hasSaleMarker(input.bookingId)) return 'already_deducted';
  } catch (error) {
    // Only the shortcut failed. The commit repeats both checks under its lock.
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
    return result.committedTyres.length > 0 ? 'deducted' : 'no_tyres';
  }

  await alertStockNotDeducted(input.bookingId, booking, result.code);
  return 'failed';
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

async function alertStockNotDeducted(
  bookingId: string,
  known: BookingTyres | null,
  code: string,
): Promise<void> {
  console.error('[booking-stock] tyres not taken off stock', { bookingId, code });

  // One alert per booking: a repeat, a later status or the payment path may
  // already have raised it.
  try {
    const [raised] = await db
      .select({ id: adminNotifications.id })
      .from(adminNotifications)
      .where(and(
        eq(adminNotifications.type, 'stock.low'),
        eq(adminNotifications.entityType, 'booking'),
        eq(adminNotifications.entityId, bookingId),
      ))
      .limit(1);
    if (raised) return;
  } catch {
    // A repeated alert is better than none.
  }

  let booking = known;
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

  await createAdminNotification({
    type: 'stock.low',
    title: 'Booking tyres not taken off stock',
    body: `${ref}: ${tyres} could not be taken off stock. Check the count in the Stock app.`,
    entityType: 'booking',
    entityId: bookingId,
    link: booking ? `/admin/bookings/${booking.refNumber}` : undefined,
    // A warning is a normal push and an inbox entry. Critical is an urgent
    // push that stays on screen; a stock count to correct is not that.
    severity: 'warning',
    metadata: {
      refNumber: booking?.refNumber,
      stockCommitCode: code,
      tyres: booking?.lines.map(({ tyreId, quantity, stockNew }) => ({ tyreId, quantity, stockNew })),
    },
  });
}
