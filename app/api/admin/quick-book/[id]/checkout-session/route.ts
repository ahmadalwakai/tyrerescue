import { NextResponse } from 'next/server';
import { getAppOrigin } from '@/lib/config/site';
import { requireAdminMobile } from '@/lib/auth';
import { db } from '@/lib/db';
import { quickBookings, bookings } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { getStripePaymentSource, StripePaymentConflict } from '@/lib/stripe';
import { refreshBookingCheckout } from '@/lib/payments/booking-checkout-refresh';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';

/**
 * POST /api/admin/quick-book/[id]/checkout-session
 *
 * Regenerates a fresh Stripe Checkout URL for a finalized quick booking that
 * is still awaiting full Stripe payment. Used when the admin cancels Stripe
 * Checkout and clicks "Retry Stripe Payment".
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    await requireAdminMobile(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const [qb] = await db
    .select()
    .from(quickBookings)
    .where(eq(quickBookings.id, id))
    .limit(1);

  if (!qb || !qb.bookingId) {
    return NextResponse.json({ error: 'Quick booking not finalized' }, { status: 404 });
  }

  let [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, qb.bookingId))
    .limit(1);

  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }

  return withStripePaymentLock(booking.id, async () => {
  [booking] = await db.select().from(bookings).where(eq(bookings.id, booking.id)).limit(1);
  if (!booking) return NextResponse.json({ error: 'Booking not found' }, { status: 404 });

  const baseUrl = getAppOrigin();
  const refreshed = await refreshBookingCheckout(booking, {
    successUrl: `${baseUrl}/admin/bookings/${booking.refNumber}?stripe=success`,
    cancelUrl: `${baseUrl}/admin/bookings/${booking.refNumber}?stripe=cancelled`,
    source: getStripePaymentSource(request),
    kind: 'quick_book_checkout_retry',
  });
  if (!refreshed.ok) {
    return NextResponse.json(
      { error: refreshed.error, ...(refreshed.code ? { code: refreshed.code } : {}) },
      { status: refreshed.status },
    );
  }

  return NextResponse.json({
    checkoutUrl: refreshed.checkoutUrl,
    sessionId: refreshed.sessionId,
  });
  }).catch((error: unknown) => {
    if (error instanceof StripePaymentConflict) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    throw error;
  });
}
