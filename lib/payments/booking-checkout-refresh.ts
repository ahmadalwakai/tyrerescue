import { eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { db } from '@/lib/db';
import { bookings, payments } from '@/lib/db/schema';
import { createCheckoutSession, type StripePaymentSource } from '@/lib/stripe';
import { recordPaymentEvent } from '@/lib/payments/payment-summary';

type Booking = typeof bookings.$inferSelect;

export type BookingCheckoutRefresh =
  | { ok: true; checkoutUrl: string | null; sessionId: string }
  | { ok: false; status: number; error: string; code?: string };

/**
 * A Stripe Checkout URL for a booking still awaiting its full card payment.
 * An open session is reused as it is; otherwise a new one is made and recorded.
 * Call inside `withStripePaymentLock(booking.id)` with the booking read there.
 */
export async function refreshBookingCheckout(
  booking: Booking,
  options: {
    successUrl: string;
    cancelUrl: string;
    source: StripePaymentSource;
    /** Kept on the payment row and event, e.g. 'quick_book_checkout_retry'. */
    kind: string;
    /** False: an open session reused as it is writes nothing. Default true. */
    recordWhenReused?: boolean;
  },
): Promise<BookingCheckoutRefresh> {
  if (booking.paymentType !== 'full' && booking.paymentType !== 'stripe') {
    return { ok: false, status: 400, error: `Booking is not configured for full Stripe payment (paymentType: ${booking.paymentType})` };
  }
  if (!['awaiting_payment', 'payment_failed'].includes(booking.status)) {
    return { ok: false, status: 409, error: `Cannot retry payment in status: ${booking.status}` };
  }

  const customerEmail = booking.customerEmail || 'phone-booking@tyrerescue.uk';
  const checkout = await createCheckoutSession(
    Number(booking.totalAmount),
    { bookingId: booking.id, refNumber: booking.refNumber, customerEmail, source: options.source },
    { existingStripeRef: booking.stripePiId, successUrl: options.successUrl, cancelUrl: options.cancelUrl },
  );
  const expectedAmountPence = Math.round(Number(booking.totalAmount) * 100);
  if (checkout.amountInPence !== expectedAmountPence) {
    return { ok: false, status: 500, error: 'Payment amount mismatch', code: 'PAYMENT_AMOUNT_MISMATCH' };
  }
  const reused = Boolean(booking.stripePiId)
    && (checkout.sessionId === booking.stripePiId || checkout.paymentIntentId === booking.stripePiId);
  if (reused && options.recordWhenReused === false) {
    return { ok: true, checkoutUrl: checkout.checkoutUrl, sessionId: checkout.sessionId };
  }

  await db
    .update(bookings)
    .set({ stripePiId: checkout.paymentIntentId || checkout.sessionId })
    .where(eq(bookings.id, booking.id));

  await db.insert(payments).values({
    id: uuidv4(),
    bookingId: booking.id,
    stripePiId: checkout.paymentIntentId || checkout.sessionId,
    amount: Number(booking.totalAmount).toFixed(2),
    currency: 'gbp',
    status: 'pending',
    stripePayload: {
      kind: options.kind,
      sessionId: checkout.sessionId,
      checkoutUrl: checkout.checkoutUrl,
      amountPence: checkout.amountInPence,
    },
  }).onConflictDoNothing();

  await recordPaymentEvent({
    bookingId: booking.id,
    bookingRef: booking.refNumber,
    eventType: 'link_sent',
    paymentMethod: 'card_link',
    linkStatus: 'sent',
    amountPence: checkout.amountInPence,
    currency: 'gbp',
    stripeSessionId: checkout.sessionId,
    stripePaymentIntentId: checkout.paymentIntentId,
    stripeCheckoutUrl: checkout.checkoutUrl,
    source: 'quick_book',
    status: 'pending',
    expiresAt: checkout.expiresAt,
    metadata: { kind: options.kind },
  });

  return { ok: true, checkoutUrl: checkout.checkoutUrl, sessionId: checkout.sessionId };
}
