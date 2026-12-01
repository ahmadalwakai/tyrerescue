import type Stripe from 'stripe';
import { eq } from 'drizzle-orm';
import { db, refunds } from '@/lib/db';
import { recordPaymentEvent, type PaymentEventSource } from './payment-summary';

/**
 * Stripe idempotency key for a full refund of one PaymentIntent. A retry of
 * the same refund (after a failed database write, a double tap, or a second
 * admin device) gets the original refund back instead of a new one.
 */
export function fullRefundIdempotencyKey(bookingId: string, paymentIntentId: string): string {
  return `tyrerescue:refund:${bookingId}:${paymentIntentId}:full`;
}

/**
 * Record a Stripe refund as both the legacy refunds row and a payment ledger
 * event, using the amount Stripe actually refunded (not the booking total).
 * Safe to call again for the same refund: the ledger event is keyed by the
 * Stripe refund id.
 */
export async function recordStripeRefund(input: {
  booking: { id: string; refNumber: string };
  refund: Pick<Stripe.Refund, 'id' | 'amount' | 'currency' | 'status' | 'payment_intent'>;
  reason: string;
  /** Null when the refund was made outside the app (Stripe dashboard). */
  actorUserId: string | null;
  source: PaymentEventSource;
}): Promise<{ amountPence: number }> {
  const { booking, refund } = input;
  const amountPence = refund.amount;
  const paymentIntentId = typeof refund.payment_intent === 'string'
    ? refund.payment_intent
    : refund.payment_intent?.id ?? null;

  // refunds.stripe_refund_id has no unique constraint yet (planned for the
  // ledger migration), so a retried request checks before inserting.
  const [existing] = await db.select({ id: refunds.id }).from(refunds)
    .where(eq(refunds.stripeRefundId, refund.id)).limit(1);
  if (!existing) {
    await db.insert(refunds).values({
      bookingId: booking.id,
      stripeRefundId: refund.id,
      amount: (amountPence / 100).toFixed(2),
      reason: input.reason,
      issuedBy: input.actorUserId,
    });
  }

  await recordPaymentEvent({
    bookingId: booking.id,
    bookingRef: booking.refNumber,
    // A refund Stripe has not completed yet must not reduce the paid amount.
    eventType: refund.status === 'succeeded' ? 'refund_succeeded' : 'refund_created',
    paymentMethod: 'card_link',
    amountPence,
    currency: refund.currency,
    stripePaymentIntentId: paymentIntentId,
    source: input.source,
    status: refund.status ?? null,
    metadata: {
      stripeRefundId: refund.id,
      reason: input.reason,
      actorUserId: input.actorUserId,
    },
  });

  return { amountPence };
}
