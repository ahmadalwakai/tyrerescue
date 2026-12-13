import { and, eq, inArray } from 'drizzle-orm';
import { db, bookings, bookingStatusHistory } from '@/lib/db';
import { payments } from '@/lib/db/schema';
import { stripe } from '@/lib/stripe';
import { settleBookingStockOnStatus } from '@/lib/inventory/booking-stock-settlement';

export type GuardResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Checks before staff cancel a booking.
 *
 * - A booking that has taken a card payment must be cancelled through the
 *   refund flow, or the customer keeps paying for a job that will never come.
 * - An unpaid website checkout still has a live PaymentIntent. It is cancelled
 *   first so the customer cannot pay for a cancelled booking; if Stripe says
 *   the payment has just succeeded or is in progress, the cancel is refused.
 */
export async function guardAdminCancellation(booking: {
  id: string;
  status: string;
  stripePiId: string | null;
}): Promise<GuardResult> {
  const [paid] = await db
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.bookingId, booking.id), inArray(payments.status, ['succeeded', 'paid'])))
    .limit(1);
  if (paid) {
    return {
      ok: false,
      status: 409,
      error: 'This booking has been paid by card. Cancel it with a refund so the customer gets their money back.',
    };
  }

  if (booking.status !== 'awaiting_payment' || !booking.stripePiId?.startsWith('pi_')) return { ok: true };

  let intent = await stripe.paymentIntents.retrieve(booking.stripePiId);
  if (intent.status === 'succeeded') {
    return { ok: false, status: 409, error: 'A card payment for this booking has just succeeded. Refresh before cancelling.' };
  }
  if (intent.status === 'processing') {
    return { ok: false, status: 409, error: 'A card payment for this booking is being processed. Try again in a few minutes.' };
  }
  if (intent.status !== 'canceled') {
    try {
      intent = await stripe.paymentIntents.cancel(intent.id, { cancellation_reason: 'requested_by_customer' });
    } catch {
      intent = await stripe.paymentIntents.retrieve(booking.stripePiId);
    }
    if (intent.status !== 'canceled') {
      return { ok: false, status: 409, error: 'The pending card payment could not be stopped. Refresh and try again.' };
    }
  }
  return { ok: true };
}

/**
 * Statuses that only the refund flow may set. Chosen by hand they moved no
 * money: the booking read "refunded" while the customer still waited, and the
 * real refund was then refused because of the status.
 */
export const REFUND_ONLY_STATUSES = ['cancelled_refund_pending', 'refunded', 'refunded_partial'] as const;

export function isRefundOnlyStatus(status: string): boolean {
  return (REFUND_ONLY_STATUSES as readonly string[]).includes(status);
}

export const REFUND_ONLY_STATUS_ERROR =
  'This booking was paid by card, so that status is set by issuing a refund. Use Refund: it returns the money and updates the booking.';

/** Has this booking taken a card payment (which a refund would return)? */
export async function hasSucceededCardPayment(bookingId: string): Promise<boolean> {
  const [paid] = await db
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.bookingId, bookingId), inArray(payments.status, ['succeeded', 'paid'])))
    .limit(1);
  return Boolean(paid);
}

/**
 * May staff set this status by hand? A refund status may be chosen only for a
 * booking with no card payment (a cash or bank-transfer job refunded outside
 * Stripe has no other way to be recorded). Where card money is held, the
 * refund action must be used so the money actually goes back.
 */
export async function guardManualStatus(bookingId: string, toStatus: string): Promise<GuardResult> {
  if (!isRefundOnlyStatus(toStatus)) return { ok: true };
  if (await hasSucceededCardPayment(bookingId)) {
    return { ok: false, status: 400, error: REFUND_ONLY_STATUS_ERROR };
  }
  return { ok: true };
}

/**
 * Staff override of a booking status outside the normal state machine.
 * Compare-and-set on the status the admin saw, so a webhook or driver update
 * that landed in between is never overwritten. Returns false if it changed.
 */
export async function overrideBookingStatus(params: {
  bookingId: string;
  fromStatus: string;
  toStatus: string;
  /** Null for a change the system makes itself (for example from a Stripe event). */
  actorUserId: string | null;
  note: string;
  extra?: Partial<typeof bookings.$inferInsert>;
}): Promise<boolean> {
  const updated = await db
    .update(bookings)
    .set({ ...params.extra, status: params.toStatus, updatedAt: new Date() })
    .where(and(eq(bookings.id, params.bookingId), eq(bookings.status, params.fromStatus)))
    .returning({ id: bookings.id });
  if (updated.length === 0) return false;
  await db.insert(bookingStatusHistory).values({
    bookingId: params.bookingId,
    fromStatus: params.fromStatus,
    toStatus: params.toStatus,
    actorUserId: params.actorUserId,
    actorRole: params.actorUserId ? 'admin' : 'system',
    note: params.note,
  });
  // Paid or completed by hand: the tyres come off stock unless a payment
  // already took them. Best effort, never throws; the status is saved.
  await settleBookingStockOnStatus({
    bookingId: params.bookingId,
    status: params.toStatus,
    actorUserId: params.actorUserId,
  });
  return true;
}
