import { eq } from 'drizzle-orm';
import { db, users } from '@/lib/db';
import { drivers } from '@/lib/db/schema';
import { createNotificationAndSend } from '@/lib/email/resend';
import { jobCancelled, refundIssued } from '@/lib/email/templates';
import { bookingCancelled } from '@/lib/email/templates/booking-cancelled';
import { bookingRescheduled } from '@/lib/email/templates/booking-rescheduled';
import { buildCustomerBookingTrackingUrl } from '@/lib/customer-booking-access';
import { getCustomerTrackingOrigin } from '@/lib/config/message-brand';
import { createAdminNotification } from '@/lib/notifications';
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';
import { notifyDriverStatusUpdate } from '@/lib/notifications/driver-push';
import type { RefundResult } from '@/lib/payments/booking-refund';

export type JobRemovalKind = 'cancelled' | 'refunded' | 'unassigned' | 'reassigned';

const REMOVAL_PUSH: Record<JobRemovalKind, { title: string; body: (ref: string) => string }> = {
  cancelled: { title: 'Job cancelled', body: (ref) => `Job ${ref} has been cancelled. Do not attend.` },
  refunded: { title: 'Job cancelled', body: (ref) => `Job ${ref} has been cancelled and refunded. Do not attend.` },
  unassigned: { title: 'Job removed', body: (ref) => `Job ${ref} is no longer assigned to you.` },
  reassigned: { title: 'Job reassigned', body: (ref) => `Job ${ref} has been given to another driver.` },
};

/**
 * Tell a driver that a job is no longer theirs.
 *
 * Until now a cancelled, refunded or reassigned job only disappeared from the
 * list (at best an email arrived), so a driver already travelling found out
 * when the app refused their next status update. Never throws: the booking
 * change it follows has already been saved.
 */
export async function notifyDriverJobRemoved(params: {
  driverId: string | null | undefined;
  bookingId: string;
  refNumber: string;
  addressLine?: string | null;
  kind: JobRemovalKind;
  reason?: string | null;
  /** Also email the driver. Off where the caller already sends its own email. */
  email?: boolean;
}): Promise<void> {
  if (!params.driverId) return;
  const copy = REMOVAL_PUSH[params.kind];
  try {
    await notifyDriverStatusUpdate(params.driverId, params.refNumber, copy.title, copy.body(params.refNumber));
  } catch {
    console.error('[job-change] driver push failed', { bookingId: params.bookingId });
  }
  if (!params.email) return;
  try {
    const [driver] = await db.select({ userId: drivers.userId }).from(drivers)
      .where(eq(drivers.id, params.driverId)).limit(1);
    if (!driver?.userId) return;
    const [driverUser] = await db.select({ name: users.name, email: users.email }).from(users)
      .where(eq(users.id, driver.userId)).limit(1);
    if (!driverUser?.email) return;
    const emailData = jobCancelled({
      driverName: driverUser.name || 'Driver',
      refNumber: params.refNumber,
      customerAddress: params.addressLine ?? '',
      reason: params.reason || undefined,
    });
    await createNotificationAndSend({
      to: driverUser.email,
      subject: emailData.subject,
      html: emailData.html,
      type: 'job-cancelled',
      userId: driver.userId,
      bookingId: params.bookingId,
    });
  } catch {
    console.error('[job-change] driver email failed', { bookingId: params.bookingId });
  }
}

const CLOSED_STATUSES = new Set([
  'completed', 'cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial',
]);

function ukDateTime(value: Date): string {
  return value.toLocaleString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
    timeZone: 'Europe/London',
  });
}

/**
 * After staff edit a booking: if the appointment time moved, tell the customer
 * (email and app) and the assigned driver. Staff could move a booking to
 * another day and the customer heard nothing; a driver who had not yet
 * accepted the job heard nothing either.
 */
export async function notifyIfRescheduled(params: {
  booking: {
    id: string;
    refNumber: string;
    status: string;
    userId: string | null;
    driverId: string | null;
    customerName: string | null;
    customerEmail: string | null;
    scheduledAt: Date | null;
    sourceApp?: string | null;
  };
  /** The edit that was just saved. */
  updates: Record<string, unknown>;
}): Promise<boolean> {
  const { booking, updates } = params;
  if (!Object.prototype.hasOwnProperty.call(updates, 'scheduledAt')) return false;
  const raw = updates.scheduledAt;
  const next = raw instanceof Date ? raw : typeof raw === 'string' ? new Date(raw) : null;
  if (!next || Number.isNaN(next.getTime())) return false;
  if (booking.scheduledAt && booking.scheduledAt.getTime() === next.getTime()) return false;
  if (CLOSED_STATUSES.has(booking.status)) return false;

  const newTime = ukDateTime(next);
  const previousTime = booking.scheduledAt ? ukDateTime(booking.scheduledAt) : null;

  if (booking.customerEmail) {
    try {
      let trackingUrl: string | null = null;
      try {
        trackingUrl = await buildCustomerBookingTrackingUrl(getCustomerTrackingOrigin(booking.sourceApp), booking);
      } catch {
        // The email is still worth sending without the button.
      }
      const email = bookingRescheduled({
        customerName: booking.customerName ?? 'Customer',
        refNumber: booking.refNumber,
        previousTime,
        newTime,
        trackingUrl,
        sourceApp: booking.sourceApp,
      });
      await createNotificationAndSend({
        to: booking.customerEmail,
        subject: email.subject,
        html: email.html,
        sender: email.sender,
        type: 'booking_rescheduled',
        userId: booking.userId ?? undefined,
        bookingId: booking.id,
      });
    } catch {
      console.error('[job-change] reschedule email failed', { bookingId: booking.id });
    }
  }

  await notifyCustomerBookingStatus({
    bookingId: booking.id,
    status: booking.status,
    title: 'Appointment time changed',
    body: `Booking ${booking.refNumber} is now ${newTime}.`,
  }).catch(() => false);

  if (booking.driverId) {
    try {
      await notifyDriverStatusUpdate(
        booking.driverId,
        booking.refNumber,
        'Job time changed',
        `Job ${booking.refNumber} is now ${newTime}.`,
      );
    } catch {
      console.error('[job-change] driver reschedule push failed', { bookingId: booking.id });
    }
  }
  return true;
}

/**
 * Tell the customer their booking was cancelled, and the driver if one was
 * assigned. The web admin did this inline; the mobile admin app told nobody.
 */
export async function notifyBookingCancelled(params: {
  booking: {
    id: string;
    refNumber: string;
    userId: string | null;
    driverId: string | null;
    customerName: string | null;
    customerEmail: string | null;
    addressLine: string | null;
    serviceType: string | null;
    scheduledAt: Date | null;
    sourceApp?: string | null;
  };
  reason?: string | null;
}): Promise<void> {
  const { booking } = params;
  if (booking.customerEmail) {
    try {
      const { subject, html, sender } = bookingCancelled({
        customerName: booking.customerName ?? 'Customer',
        refNumber: booking.refNumber,
        reason: params.reason || undefined,
        serviceType: booking.serviceType ?? 'tyre_replacement',
        scheduledAt: booking.scheduledAt ? booking.scheduledAt.toISOString() : null,
        sourceApp: booking.sourceApp,
      });
      await createNotificationAndSend({
        userId: booking.userId ?? undefined,
        bookingId: booking.id,
        type: 'booking_cancelled',
        to: booking.customerEmail,
        subject,
        html,
        sender,
      });
    } catch {
      console.error('[job-change] cancellation email failed', { bookingId: booking.id });
    }
  }
  await notifyDriverJobRemoved({
    driverId: booking.driverId,
    bookingId: booking.id,
    refNumber: booking.refNumber,
    addressLine: booking.addressLine,
    kind: 'cancelled',
    reason: params.reason,
    email: true,
  });
}

/**
 * Everything that follows a refund, shared by the web and mobile admin routes
 * (the mobile route used to tell nobody): the admin record, the customer's
 * refund email and app update, and the driver if the job is now cancelled.
 */
export async function notifyRefundIssued(params: {
  booking: {
    id: string;
    refNumber: string;
    userId: string | null;
    driverId: string | null;
    customerName: string;
    customerEmail: string | null;
    customerPhone: string | null;
    addressLine: string | null;
    bookingType: string | null;
    serviceType: string | null;
    scheduledAt: Date | null;
    sourceApp?: string | null;
  };
  result: Extract<RefundResult, { ok: true }>;
  reason: string;
}): Promise<void> {
  const { booking, result, reason } = params;
  // A refund that needed a second press (part of it failed the first time)
  // reports everything returned, not only the last part: the first press
  // ended in an error and told nobody.
  const finishedPending = result.previousStatus === 'cancelled_refund_pending'
    && result.finalStatus !== result.previousStatus;
  const reportedPence = finishedPending ? result.totalRefundedPence : result.refundedPence;
  const refundedAmount = reportedPence / 100;

  if (reportedPence > 0 && (result.refundedPence > 0 || finishedPending)) {
    await createAdminNotification({
      type: 'booking.updated',
      title: 'Refund Issued',
      body: `£${refundedAmount.toFixed(2)} refunded for ${booking.refNumber}`,
      entityType: 'booking',
      entityId: booking.id,
      link: `/admin/bookings/${booking.refNumber}`,
      severity: 'warning',
      metadata: {
        refNumber: booking.refNumber,
        bookingType: booking.bookingType ?? undefined,
        serviceType: booking.serviceType ?? undefined,
        scheduledAt: booking.scheduledAt ? booking.scheduledAt.toISOString() : null,
        customerName: booking.customerName,
        customerPhone: booking.customerPhone ?? undefined,
        statusFrom: result.previousStatus,
        statusTo: result.finalStatus,
        reason,
        updateType: 'refund',
        important: true,
        adminPath: `/admin/bookings/${booking.refNumber}`,
      },
    }).catch(() => {
      console.error('[refund] admin notification failed', { bookingId: booking.id });
    });

    if (booking.customerEmail) {
      try {
        const refundEmail = refundIssued({
          customerName: booking.customerName,
          amount: refundedAmount,
          refNumber: booking.refNumber,
          last4: result.last4 ?? '****',
          sourceApp: booking.sourceApp,
        });
        await createNotificationAndSend({
          to: booking.customerEmail,
          subject: refundEmail.subject,
          html: refundEmail.html,
          sender: refundEmail.sender,
          type: 'refund-issued',
          userId: booking.userId,
          bookingId: booking.id,
        });
      } catch {
        console.error('[refund] customer email failed', { bookingId: booking.id });
      }
    }
  }

  if (result.finalStatus !== result.previousStatus) {
    await notifyCustomerBookingStatus({ bookingId: booking.id, status: result.finalStatus }).catch(() => false);
  }

  if (result.jobCancelled) {
    await notifyDriverJobRemoved({
      driverId: booking.driverId,
      bookingId: booking.id,
      refNumber: booking.refNumber,
      addressLine: booking.addressLine,
      kind: 'refunded',
      reason,
      email: true,
    });
  }
}
