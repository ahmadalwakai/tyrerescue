import { NextResponse } from 'next/server';
import { requireAdminMobile } from '@/lib/auth';
import { db } from '@/lib/db';
import { quickBookings, bookings, bookingStatusHistory, invoices, payments } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { type QuickBookSchedule } from '@/lib/quick-book-schedule';
import { type QuickBookTyreLineInput } from '@/lib/quick-book-pricing';
import { retireBookingStripePayment, StripePaymentConflict } from '@/lib/stripe';
import type { CustomerEmailMode } from '@/app/api/admin/quick-book/route';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { finalizeQuickBookingLocked } from '@/lib/quick-book-finalize';

/**
 * A finalize can commit successfully even if the phone loses its response.
 * Recover the authoritative booking without repricing, stock writes, Stripe
 * calls, or sending the customer another confirmation.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    await requireAdminMobile(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
  }
  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ error: 'Invalid quick booking id' }, { status: 400, headers });
  }
  const [quickBooking] = await db.select({ bookingId: quickBookings.bookingId })
    .from(quickBookings).where(eq(quickBookings.id, id)).limit(1);
  if (!quickBooking) {
    return NextResponse.json({ error: 'Quick booking not found', code: 'QUICK_BOOKING_NOT_FOUND' }, { status: 404, headers });
  }
  if (!quickBooking.bookingId) return NextResponse.json({ finalized: false }, { headers });

  const [booking] = await db.select().from(bookings)
    .where(eq(bookings.id, quickBooking.bookingId)).limit(1);
  if (!booking) {
    return NextResponse.json({ error: 'The finalized booking could not be recovered. Open Bookings before retrying.', code: 'FINALIZED_BOOKING_NOT_FOUND' }, { status: 409, headers });
  }
  const total = Number(booking.totalAmount);
  const subtotal = Number(booking.subtotal);
  const vatAmount = Number(booking.vatAmount);
  const snapshot = booking.priceSnapshot && typeof booking.priceSnapshot === 'object' && !Array.isArray(booking.priceSnapshot)
    ? booking.priceSnapshot as Record<string, unknown> : {};
  if (![total, subtotal, vatAmount].every(Number.isFinite) || !['cash', 'deposit', 'full', 'stripe'].includes(booking.paymentType ?? '')) {
    return NextResponse.json({ error: 'The finalized booking needs review in Bookings.', code: 'FINALIZED_BOOKING_NEEDS_REVIEW' }, { status: 409, headers });
  }
  return NextResponse.json({
    finalized: true,
    canCollectPayment: ['awaiting_payment', 'payment_failed'].includes(booking.status) && !booking.depositPaidAt,
    response: {
      bookingId: booking.id,
      refNumber: booking.refNumber,
      bookingType: booking.bookingType,
      scheduledAt: booking.scheduledAt?.toISOString() ?? null,
      paymentMethod: booking.paymentType === 'full' ? 'stripe' : booking.paymentType,
      // A read never recreates or claims a Stripe session is still payable.
      // The existing checkout endpoints safely reuse or refresh it on retry.
      paymentUrl: null,
      stripeClientSecret: null,
      depositAmountPence: booking.depositAmountPence,
      remainingBalancePence: booking.remainingBalancePence,
      breakdown: {
        ...snapshot,
        subtotal,
        vatAmount,
        total,
        lineItems: Array.isArray(snapshot.lineItems) ? snapshot.lineItems : [],
      },
    },
  }, { headers });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let session: Awaited<ReturnType<typeof requireAdminMobile>>;
  try {
    session = await requireAdminMobile(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return withStripePaymentLock(`quick-book:${id}`, async (lockClient) => {
  // Parse body — paymentMethod defaults to 'stripe'
  let paymentMethod: 'stripe' | 'cash' | 'deposit' = 'stripe';
  let depositPercent = 0.20;
  let customerEmailMode: CustomerEmailMode = 'walk_in_customer';
  let bodyTyreLines: QuickBookTyreLineInput[] | null = null;
  let bodyTiming: Partial<QuickBookSchedule> | null = null;
  let timingInputInvalid = false;
  try {
    const body = await request.json();
    if (body && (Object.prototype.hasOwnProperty.call(body, 'bookingType') || Object.prototype.hasOwnProperty.call(body, 'scheduledAt'))) {
      timingInputInvalid = (body.bookingType !== undefined && body.bookingType !== 'emergency' && body.bookingType !== 'scheduled')
        || (body.scheduledAt !== undefined && body.scheduledAt !== null && typeof body.scheduledAt !== 'string');
      if (!timingInputInvalid) bodyTiming = { bookingType: body.bookingType, scheduledAt: body.scheduledAt };
    }
    if (body.paymentMethod === 'cash') paymentMethod = 'cash';
    if (body.paymentMethod === 'deposit') paymentMethod = 'deposit';
    if (typeof body.depositPercent === 'number' && Number.isFinite(body.depositPercent)) {
      const clamped = Math.min(0.5, Math.max(0.05, body.depositPercent));
      depositPercent = Math.round(clamped * 10000) / 10000;
    }
    if (body.customerEmailMode === 'send_customer_confirmation') {
      customerEmailMode = 'send_customer_confirmation';
    }
    const hasBodyTyreLines = Array.isArray(body.tyreLines) || Array.isArray(body.items);
    const rawLines = Array.isArray(body.tyreLines)
      ? body.tyreLines
      : Array.isArray(body.items)
      ? body.items
      : [];
    const parsedBodyTyreLines = rawLines.flatMap((line: unknown, index: number) => {
      if (!line || typeof line !== 'object') return [];
      const value = line as Record<string, unknown>;
      const size = typeof value.size === 'string' ? value.size.trim() : '';
      const quantity = Number(value.quantity);
      if (!size || !Number.isFinite(quantity) || quantity < 1) return [];
      return [{
        id: typeof value.id === 'string' ? value.id : `tyre-${index + 1}`,
        size,
        quantity: Math.max(1, Math.min(10, Math.round(quantity))),
        axle: typeof value.axle === 'string' && value.axle.trim() ? value.axle.trim() : null,
        loadIndex: typeof value.loadIndex === 'string' && value.loadIndex.trim() ? value.loadIndex.trim() : null,
        speedIndex: typeof value.speedIndex === 'string' && value.speedIndex.trim() ? value.speedIndex.trim() : null,
        runFlat: typeof value.runFlat === 'boolean' ? value.runFlat : null,
        xl: typeof value.xl === 'boolean' ? value.xl : null,
        commercial: typeof value.commercial === 'boolean' ? value.commercial : null,
        brand: typeof value.brand === 'string' ? value.brand : null,
        pattern: typeof value.pattern === 'string' ? value.pattern : null,
        season: typeof value.season === 'string' ? value.season : null,
        source: typeof value.source === 'string' ? value.source : null,
        price: typeof value.price === 'number' && Number.isFinite(value.price) ? value.price : null,
      }];
    });
    bodyTyreLines = hasBodyTyreLines ? parsedBodyTyreLines : null;
  } catch {
    // empty body → defaults
  }

  if (timingInputInvalid) return NextResponse.json({ error: 'Invalid booking timing.', code: 'INVALID_BOOKING_TIMING' }, { status: 400 });

  const finalized = await finalizeQuickBookingLocked({
    id,
    lockClient,
    request,
    actor: { userId: session.user.id, role: 'admin' },
    paymentMethod,
    depositPercent,
    customerEmailMode,
    bodyTyreLines,
    bodyTiming,
  });
  return NextResponse.json(finalized.body, { status: finalized.status });
  });
}

/**
 * DELETE /api/admin/quick-book/[id]/finalize
 *
 * Cancels (rolls back) a finalized quick booking that has not yet been paid.
 */
export async function DELETE(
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

  if (!qb) {
    return NextResponse.json({ error: 'Quick booking not found' }, { status: 404 });
  }

  if (!qb.bookingId) {
    return NextResponse.json({ ok: true, alreadyReset: true });
  }

  let [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, qb.bookingId))
    .limit(1);

  return withStripePaymentLock(qb.bookingId, async (lockClient) => {
  const executor = drizzle(lockClient);
  [booking] = await db.select().from(bookings).where(eq(bookings.id, qb.bookingId!)).limit(1);
  if (booking) {
    if (booking.status !== 'awaiting_payment' && booking.status !== 'pending') {
      return NextResponse.json(
        { error: `Cannot cancel: booking status is "${booking.status}"` },
        { status: 409 }
      );
    }
    if (booking.depositPaidAt) {
      return NextResponse.json(
        { error: 'Cannot cancel: deposit has already been paid' },
        { status: 409 }
      );
    }
    const metadata = { bookingId: booking.id, refNumber: booking.refNumber, customerEmail: booking.customerEmail };
    try {
      await retireBookingStripePayment(booking.stripePiId, Number(booking.totalAmount), metadata);
      await retireBookingStripePayment(booking.stripeDepositPiId, (booking.depositAmountPence ?? 0) / 100, { ...metadata, type: 'deposit' });
    } catch (error) {
      if (error instanceof StripePaymentConflict) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
      }
      throw error;
    }
  }

  type BookingWriteExecutor = Pick<typeof executor, 'delete' | 'update'>;

  const performRollback = async (executor: BookingWriteExecutor) => {
    if (!qb.bookingId) return;

    await executor.delete(payments).where(eq(payments.bookingId, qb.bookingId));
    await executor
      .delete(bookingStatusHistory)
      .where(eq(bookingStatusHistory.bookingId, qb.bookingId));
    await executor.delete(invoices).where(eq(invoices.bookingId, qb.bookingId));
    await executor.delete(bookings).where(eq(bookings.id, qb.bookingId));

    await executor
      .update(quickBookings)
      .set({ bookingId: null, status: 'pending_location', updatedAt: new Date() })
      .where(eq(quickBookings.id, id));
  };

  try {
    await executor.transaction(async (tx) => {
      await performRollback(tx);
    });
  } catch (error) {
    console.error('[quick-book:cancel-finalize] failed', error);
    return NextResponse.json({ error: 'Failed to cancel booking' }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
  });
}
