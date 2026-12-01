import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db, bookings } from '@/lib/db';
import {
  parseRefundAmountPence,
  parseRefundRequestId,
  refundBookingCardPayments,
} from '@/lib/payments/booking-refund';
import { notifyRefundIssued } from '@/lib/bookings/job-change-notifications';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';

interface Props {
  params: Promise<{ ref: string }>;
}

/**
 * POST /api/mobile/admin/bookings/[ref]/refund
 * Body: { reason: string, amount?: number } (amount in pounds; omit for everything left)
 *
 * Same refund as the web admin: every card payment on the booking, the same
 * status rules, and the same customer and driver notifications.
 */
export async function POST(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();

  const { ref } = await params;
  const body = await request.json().catch(() => ({}));
  const reason = String(body?.reason || '').trim();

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

  try {
    const result = await refundBookingCardPayments({
      booking,
      reason,
      amountPence: amount.pence,
      requestId: parseRefundRequestId(body?.requestId),
      actorUserId: user.id,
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
      status: result.finalStatus,
    });
  } catch {
    return NextResponse.json({ error: 'Failed to issue refund' }, { status: 500 });
  }
}
