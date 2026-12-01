import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { db, bookings } from '@/lib/db';
import { eq } from 'drizzle-orm';
import {
  parseRefundAmountPence,
  parseRefundRequestId,
  refundBookingCardPayments,
} from '@/lib/payments/booking-refund';
import { notifyRefundIssued } from '@/lib/bookings/job-change-notifications';

interface Props {
  params: Promise<{ ref: string }>;
}

/**
 * POST /api/admin/bookings/[ref]/refund
 * Body: { reason: string, amount?: number } (amount in pounds; omit for everything left)
 */
export async function POST(request: Request, { params }: Props) {
  try {
    const session = await requireAdmin();
    const { ref } = await params;
    const body = await request.json().catch(() => ({}));
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';

    if (!reason) {
      return NextResponse.json({ error: 'Refund reason is required' }, { status: 400 });
    }
    const amount = parseRefundAmountPence(body?.amount);
    if (!amount.ok) {
      return NextResponse.json({ error: amount.error }, { status: 400 });
    }

    const [booking] = await db.select().from(bookings).where(eq(bookings.refNumber, ref)).limit(1);
    if (!booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }

    const result = await refundBookingCardPayments({
      booking,
      reason,
      amountPence: amount.pence,
      requestId: parseRefundRequestId(body?.requestId),
      actorUserId: session.user.id,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    await notifyRefundIssued({ booking, result, reason });

    return NextResponse.json({
      success: true,
      refundId: result.refundIds[0] ?? null,
      refundIds: result.refundIds,
      amount: result.refundedPence / 100,
      totalRefunded: result.totalRefundedPence / 100,
      remainingRefundable: result.remainingRefundablePence / 100,
      status: result.finalStatus,
    });
  } catch (error) {
    console.error('Error processing refund:', error instanceof Error ? error.name : 'UnknownError');
    if (error instanceof Error && error.message.includes('Forbidden')) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }
    return NextResponse.json({ error: 'Failed to process refund' }, { status: 500 });
  }
}
