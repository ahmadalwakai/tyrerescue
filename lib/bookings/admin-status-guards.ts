import { and, eq, inArray } from 'drizzle-orm';
import { db, bookings, bookingStatusHistory } from '@/lib/db';
import { payments } from '@/lib/db/schema';
import { stripe } from '@/lib/stripe';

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
 * Staff override of a booking status outside the normal state machine.
 * Compare-and-set on the status the admin saw, so a webhook or driver update
 * that landed in between is never overwritten. Returns false if it changed.
 */
export async function overrideBookingStatus(params: {
  bookingId: string;
  fromStatus: string;
  toStatus: string;
  actorUserId: string;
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
    actorRole: 'admin',
    note: params.note,
  });
  return true;
}
