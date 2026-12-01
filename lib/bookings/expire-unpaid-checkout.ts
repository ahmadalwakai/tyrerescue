import type { Pool } from '@neondatabase/serverless';
import type Stripe from 'stripe';
import { stripe } from '@/lib/stripe';
import { stripePaymentIdentity } from '@/lib/payments/stripe-webhook';
import { persistStripeWebhook } from '@/lib/payments/stripe-webhook-store';
import { notifySuccessfulPayment, settleStockAfterPayment } from '@/lib/payments/payment-success-notifications';
import { releaseReservations } from '@/lib/inventory/stock-service';
import { UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES } from '@/lib/bookings/unpaid-checkout';

/**
 * Stripe is still working on these; the money may yet arrive.
 *
 * `requires_action` is deliberately not here. A bank (3-D Secure) prompt still
 * unanswered when the checkout window has passed was abandoned, and Stripe
 * leaves such an intent open indefinitely: treating it as in flight kept the
 * booking, its slot and a payable intent alive forever.
 */
const IN_FLIGHT_STATUSES: ReadonlySet<Stripe.PaymentIntent.Status> = new Set([
  'processing',
  'requires_capture',
]);

export interface UnpaidCheckout {
  id: string;
  ref_number: string;
  stripe_pi_id: string | null;
}

export type UnpaidCheckoutOutcome = 'expired' | 'recovered' | 'inFlight';

/**
 * Close an unpaid website checkout safely. Stripe is asked first:
 * - a payment that succeeded is recovered and confirmed (`recovered`);
 * - a payment Stripe is still processing is left alone (`inFlight`), and so
 *   is anything that cannot safely be closed right now;
 * - otherwise the PaymentIntent is cancelled, then the booking, and its stock
 *   hold is released (`expired`).
 */
export async function expireUnpaidCheckout(
  pool: Pool,
  booking: UnpaidCheckout,
  reason = `Website checkout not paid within ${UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES} minutes; slot and stock hold released`,
): Promise<UnpaidCheckoutOutcome> {
  if (booking.stripe_pi_id?.startsWith('pi_')) {
    let intent = await stripe.paymentIntents.retrieve(booking.stripe_pi_id);

    if (intent.status === 'succeeded') return recoverPayment(booking, intent);
    if (IN_FLIGHT_STATUSES.has(intent.status)) return 'inFlight';

    if (intent.status !== 'canceled') {
      try {
        intent = await stripe.paymentIntents.cancel(intent.id, { cancellation_reason: 'abandoned' });
      } catch {
        // The customer may have paid in the meantime. Leave it for the next run.
        return 'inFlight';
      }
      if (intent.status !== 'canceled') return 'inFlight';
    }
  }

  const client = await pool.connect();
  let cancelled = false;
  try {
    await client.query('BEGIN');
    const update = await client.query(
      `UPDATE bookings SET status = 'cancelled', updated_at = NOW()
        WHERE id = $1 AND status = 'awaiting_payment' AND driver_id IS NULL
        RETURNING id`,
      [booking.id],
    );
    cancelled = (update.rowCount ?? 0) > 0;
    if (cancelled) {
      await client.query(
        `INSERT INTO booking_status_history (booking_id, from_status, to_status, actor_role, note)
         VALUES ($1, 'awaiting_payment', 'cancelled', 'system', $2)`,
        [booking.id, reason],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  if (!cancelled) return 'inFlight';

  // Quote holds never deducted physical stock, so nothing is restored.
  await releaseReservations({
    bookingId: booking.id,
    restoreStock: false,
    reason: 'quote-release',
    actor: 'cron',
    note: `Unpaid checkout ${booking.ref_number} expired`,
  });
  return 'expired';
}

async function recoverPayment(
  booking: UnpaidCheckout,
  intent: Stripe.PaymentIntent,
): Promise<'recovered' | 'inFlight'> {
  const identity = stripePaymentIdentity(intent);
  if (!identity || identity.bookingId !== booking.id || intent.amount_received !== identity.amountPence) {
    // Not provably this booking's payment: leave it for staff, never cancel it.
    console.error('[cron/expire-unpaid-checkouts] succeeded intent does not match booking', {
      bookingId: booking.id,
    });
    return 'inFlight';
  }

  const saved = await persistStripeWebhook({
    eventId: `reconcile:expiry:${intent.id}:succeeded`,
    eventType: 'server_reconciliation.payment_intent.succeeded',
    source: 'system',
    createdAt: new Date(),
    outcome: 'succeeded',
    payment: identity,
  });
  if (saved.state === 'ignored' || saved.state === 'needs_checking') return 'inFlight';

  await notifySuccessfulPayment(identity, saved.state === 'applied').catch(() => {
    console.error('[cron/expire-unpaid-checkouts] payment recovered; notification delivery failed');
  });
  await settleStockAfterPayment({
    bookingId: booking.id,
    refNumber: booking.ref_number,
    actor: 'cron',
    note: `Recovered Stripe payment: ${intent.id}`,
  });
  return 'recovered';
}
