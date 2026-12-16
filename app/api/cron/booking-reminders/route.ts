import { buildCustomerBookingTrackingUrl } from '@/lib/customer-booking-access';
import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { withCronMonitoring } from '@/lib/cron/monitor';
import { getCustomerTrackingOrigin, getMessageBrand, getMessageSender } from '@/lib/config/message-brand';
import { db } from '@/lib/db';
import { bookings, notifications } from '@/lib/db/schema';
import { and, eq, gte, lte, inArray } from 'drizzle-orm';
import { sendEmail } from '@/lib/email/resend';
import { escapeHtml } from '@/lib/html-escape';
import { emailGreetingName } from '@/lib/customer-greeting';

export const dynamic = 'force-dynamic';

/** The job runs once a day; a second run inside this window is a repeat. */
const REMINDER_REPEAT_WINDOW_MS = 20 * 60 * 60 * 1000;

export const GET = withCronMonitoring('booking-reminders', async (request: Request) => {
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
      sourceApp: bookings.sourceApp,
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
  let failed = 0;
  let alreadyReminded = 0;
  for (const booking of upcoming) {
    // A repeated run, or a retry of the job, must not remind the customer twice.
    const [earlier] = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.bookingId, booking.id),
          eq(notifications.type, 'booking_reminder'),
          inArray(notifications.status, ['pending', 'sent']),
          gte(notifications.createdAt, new Date(now.getTime() - REMINDER_REPEAT_WINDOW_MS)),
        ),
      )
      .limit(1);
    if (earlier) {
      alreadyReminded++;
      continue;
    }

    // Customer-facing tracking link: always a production URL, on the site the customer booked with.
    const brandName = getMessageBrand(booking.sourceApp).name;
    const trackingUrl = await buildCustomerBookingTrackingUrl(getCustomerTrackingOrigin(booking.sourceApp), booking);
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

    const result = await sendEmail({
      to: booking.customerEmail,
      subject: `Reminder: Your ${brandName} booking ${booking.refNumber}`,
      html: `
        <h2>Booking Reminder</h2>
        <p>Hi ${escapeHtml(emailGreetingName(booking.customerName))},</p>
        <p>This is a reminder that your ${brandName} booking is scheduled for <strong>${scheduledTime}</strong>.</p>
        <p><strong>Location:</strong> ${escapeHtml(booking.addressLine)}</p>
        <p><strong>Reference:</strong> ${escapeHtml(booking.refNumber)}</p>
        <p>You can track your driver on the day at: ${escapeHtml(trackingUrl)}</p>
        <p>Thanks,<br/>${brandName}</p>
      `,
      notificationId: notification.id,
      sender: getMessageSender(booking.sourceApp),
    });

    if (result.success) sent++;
    else failed++;
  }

  return NextResponse.json({ reminders: sent, failed, alreadyReminded });
});
