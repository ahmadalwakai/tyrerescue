import { NextResponse } from 'next/server';
import { Pool } from '@neondatabase/serverless';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { withCronMonitoring } from '@/lib/cron/monitor';
import { lapsedPublicCheckoutSql, UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES } from '@/lib/bookings/unpaid-checkout';
import { expireUnpaidCheckout, type UnpaidCheckout } from '@/lib/bookings/expire-unpaid-checkout';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const BATCH_SIZE = 40;

/**
 * GET /api/cron/expire-unpaid-checkouts
 *
 * Website checkouts that were never paid release their slot and stock hold.
 * Stripe is always asked first: a payment that succeeded but was never
 * recorded (webhook missed, tab closed) is recovered and confirmed instead of
 * being cancelled.
 */
export const GET = withCronMonitoring('expire-unpaid-checkouts', async (request: Request) => {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const counts = { checked: 0, expired: 0, recovered: 0, inFlight: 0, failed: 0 };

  try {
    const { rows } = await pool.query<UnpaidCheckout>(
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
        const outcome = await expireUnpaidCheckout(pool, booking);
        counts[outcome] += 1;
        if (outcome === 'inFlight') {
          // Look again after another full window. Left untouched, these rows
          // stay oldest-first at the head of every run and, once a batch of
          // them builds up, no newer checkout is ever reached.
          await pool.query(
            `UPDATE bookings SET updated_at = NOW() WHERE id = $1 AND status = 'awaiting_payment'`,
            [booking.id],
          );
        }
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
});
