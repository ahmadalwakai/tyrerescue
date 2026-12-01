import { buildCustomerBookingTrackingUrl } from '@/lib/customer-booking-access';
import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { getOutboundUrl } from '@/lib/config/site';
import { db } from '@/lib/db';
import { bookings, notifications } from '@/lib/db/schema';
import { and, gte, lte, inArray } from 'drizzle-orm';
import { sendEmail } from '@/lib/email/resend';
import { escapeHtml } from '@/lib/html-escape';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Find bookings scheduled in the next 24 hours that are paid
  const now = new Date();
  const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const upcoming = await db
    .select({
      id: bookings.id,
      refNumber: bookings.refNumber,
      customerName: bookings.customerName,
      customerEmail: bookings.customerEmail,
      scheduledAt: bookings.scheduledAt,
      serviceType: bookings.serviceType,
      addressLine: bookings.addressLine,
      userId: bookings.userId,
    })
    .from(bookings)
    .where(
      and(
        // Every booking that is still going ahead, not only fully paid ones
        // nobody has been assigned to yet.
        inArray(bookings.status, ['paid', 'deposit_paid', 'driver_assigned']),
        gte(bookings.scheduledAt, now),
        lte(bookings.scheduledAt, in24h)
      )
    );

  let sent = 0;
  // Customer-facing tracking link — always production URL.
  const siteUrl = getOutboundUrl();

  for (const booking of upcoming) {
    const trackingUrl = await buildCustomerBookingTrackingUrl(siteUrl, booking);
    // Create notification record
    const [notification] = await db
      .insert(notifications)
      .values({
        userId: booking.userId,
        bookingId: booking.id,
        type: 'booking_reminder',
        channel: 'email',
        status: 'pending',
      })
      .returning({ id: notifications.id });

    const scheduledTime = booking.scheduledAt
      ? new Date(booking.scheduledAt).toLocaleString('en-GB', {
          dateStyle: 'full',
          timeStyle: 'short',
          timeZone: 'Europe/London',
        })
      : 'your scheduled time';

    await sendEmail({
      to: booking.customerEmail,
      subject: `Reminder: Your Tyre Rescue booking ${booking.refNumber}`,
      html: `
        <h2>Booking Reminder</h2>
        <p>Hi ${escapeHtml(booking.customerName)},</p>
        <p>This is a reminder that your Tyre Rescue booking is scheduled for <strong>${scheduledTime}</strong>.</p>
        <p><strong>Location:</strong> ${escapeHtml(booking.addressLine)}</p>
        <p><strong>Reference:</strong> ${booking.refNumber}</p>
        <p>You can track your driver on the day at: ${trackingUrl}</p>
        <p>Thanks,<br/>Tyre Rescue</p>
      `,
      notificationId: notification.id,
    });

    sent++;
  }

  return NextResponse.json({ reminders: sent });
}
