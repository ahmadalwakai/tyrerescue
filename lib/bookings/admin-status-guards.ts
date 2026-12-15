import { and, eq, inArray } from 'drizzle-orm';
import { db, bookings, bookingStatusHistory } from '@/lib/db';
import { payments } from '@/lib/db/schema';
import { stripe } from '@/lib/stripe';
import { settleBookingStockOnStatus } from '@/lib/inventory/booking-stock-settlement';

export type GuardResult = { ok: true } | { ok: false; status: number; error: string };

// Also when the payment was taken but not recorded (the webhook set it aside):
// refreshing never clears that, the refund flow does.
const PAID_JUST_NOW = 'A card payment for this booking has been taken. Refresh; if it still shows as unpaid, cancel it with a refund so the customer gets their money back.';
const PAYMENT_PROCESSING = 'A card payment for this booking is being processed. Try again in a few minutes.';
const PAYMENT_NOT_STOPPED = 'The pending card payment could not be stopped. Refresh and try again.';
const refuse = (error: string): GuardResult => ({ ok: false, status: 409, error });
/** Stripe has no such object (another account or mode): nobody can pay it. */
const isMissing = (error: unknown) => (error as { code?: unknown } | null)?.code === 'resource_missing';

/** An unpaid PaymentIntent of its own (the website checkout): cancelled so it cannot charge. */
async function stopUnpaidIntent(id: string): Promise<GuardResult> {
  let intent;
  try {
    intent = await stripe.paymentIntents.retrieve(id);
  } catch (error) {
    if (isMissing(error)) return { ok: true };
    throw error;
  }
  if (intent.status === 'succeeded') return refuse(PAID_JUST_NOW);
  if (intent.status === 'processing') return refuse(PAYMENT_PROCESSING);
  if (intent.status !== 'canceled') {
    try {
      intent = await stripe.paymentIntents.cancel(intent.id, { cancellation_reason: 'requested_by_customer' });
    } catch {
      intent = await stripe.paymentIntents.retrieve(id);
    }
    if (intent.status !== 'canceled') return refuse(PAYMENT_NOT_STOPPED);
  }
  return { ok: true };
}

/**
 * A Stripe payment page sent to the customer as a link (a quick booking, or
 * the customer's own location link). It stays open for 24 hours, so a
 * cancelled booking could still be paid: it is closed (expired) first.
 */
async function stopUnpaidCheckout(id: string): Promise<GuardResult> {
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(id);
  } catch (error) {
    if (isMissing(error)) return { ok: true };
    throw error;
  }
  if (session.status === 'open') {
    try {
      session = await stripe.checkout.sessions.expire(id);
    } catch {
      session = await stripe.checkout.sessions.retrieve(id);
    }
  }
  // Complete and unpaid: a bank payment Stripe is still waiting on.
  if (session.status === 'complete') return refuse(session.payment_status === 'paid' ? PAID_JUST_NOW : PAYMENT_PROCESSING);
  if (session.status !== 'expired') return refuse(PAYMENT_NOT_STOPPED);
  return { ok: true };
}

/**
 * Stops whatever can still take a payment through a saved Stripe reference: a
 * payment page (`cs_`) is closed, a PaymentIntent (`pi_`) cancelled. A
 * PaymentIntent that belongs to a payment page (saved when an open page was
 * sent again) is stopped by closing its page: Stripe refuses to cancel it
 * on its own. Refused while a payment is in progress or has been taken.
 */
export async function stopUnpaidStripePayment(reference: string | null | undefined): Promise<GuardResult> {
  if (reference?.startsWith('cs_')) return stopUnpaidCheckout(reference);
  if (!reference?.startsWith('pi_')) return { ok: true };
  let pages;
  try {
    pages = (await stripe.checkout.sessions.list({ payment_intent: reference, limit: 3 })).data;
  } catch (error) {
    if (isMissing(error)) return { ok: true };
    throw error;
  }
  for (const page of pages) {
    const stopped = await stopUnpaidCheckout(page.id);
    if (!stopped.ok) return stopped;
  }
  return pages.length > 0 ? { ok: true } : stopUnpaidIntent(reference);
}

/**
 * Checks before staff cancel a booking.
 *
 * - A booking that has taken a card payment must be cancelled through the
 *   refund flow, or the customer keeps paying for a job that will never come.
 * - An unpaid booking may still have a way to pay: a website checkout's
 *   PaymentIntent, or a payment page sent as a link (also for a job already
 *   dispatched unpaid). Each is stopped first so the customer cannot pay for a
 *   cancelled booking; if Stripe says a payment has just succeeded or is in
 *   progress, the cancel is refused.
 */
export async function guardAdminCancellation(booking: {
  id: string;
  status: string;
  stripePiId: string | null;
  stripeDepositPiId?: string | null;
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

  for (const reference of [booking.stripePiId, booking.stripeDepositPiId ?? null]) {
    const stopped = await stopUnpaidStripePayment(reference);
    if (!stopped.ok) return stopped;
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
