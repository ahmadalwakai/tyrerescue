import { NextResponse } from 'next/server';
import { Pool } from '@neondatabase/serverless';
import type Stripe from 'stripe';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { stripe } from '@/lib/stripe';
import { stripePaymentIdentity } from '@/lib/payments/stripe-webhook';
import { persistStripeWebhook } from '@/lib/payments/stripe-webhook-store';
import { notifySuccessfulPayment, settleStockAfterPayment } from '@/lib/payments/payment-success-notifications';
import { releaseReservations } from '@/lib/inventory/stock-service';
import { lapsedPublicCheckoutSql, UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES } from '@/lib/bookings/unpaid-checkout';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const BATCH_SIZE = 40;
/** Stripe is still working on these; the customer may yet complete payment. */
const IN_FLIGHT_STATUSES: ReadonlySet<Stripe.PaymentIntent.Status> = new Set([
  'processing',
  'requires_action',
  'requires_capture',
]);

interface Candidate {
  id: string;
  ref_number: string;
  stripe_pi_id: string | null;
}

/**
 * GET /api/cron/expire-unpaid-checkouts
 *
 * Website checkouts that were never paid release their slot and stock hold.
 * Stripe is always asked first: a payment that succeeded but was never
 * recorded (webhook missed, tab closed) is recovered and confirmed instead of
 * being cancelled.
 */
export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const counts = { checked: 0, expired: 0, recovered: 0, inFlight: 0, failed: 0 };

  try {
    const { rows } = await pool.query<Candidate>(
      `SELECT b.id, b.ref_number, b.stripe_pi_id
         FROM bookings b
        WHERE b.status = 'awaiting_payment'
          AND b.driver_id IS NULL
          AND ${lapsedPublicCheckoutSql('b', UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES)}
          AND NOT EXISTS (SELECT 1 FROM payments p
                           WHERE p.booking_id = b.id AND p.status IN ('pending', 'succeeded', 'paid'))
        ORDER BY b.created_at ASC
        LIMIT ${BATCH_SIZE}`,
    );

    for (const booking of rows) {
      counts.checked += 1;
      try {
        const outcome = await settleCandidate(pool, booking);
        counts[outcome] += 1;
      } catch (error) {
        counts.failed += 1;
        console.error('[cron/expire-unpaid-checkouts] booking failed', {
          bookingId: booking.id,
          errorType: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    }
  } finally {
    await pool.end();
  }

  return NextResponse.json(counts);
}

async function settleCandidate(
  pool: Pool,
  booking: Candidate,
): Promise<'expired' | 'recovered' | 'inFlight'> {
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
        [booking.id, `Website checkout not paid within ${UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES} minutes; slot and stock hold released`],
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
  booking: Candidate,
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
