import { NextResponse, after } from 'next/server';
import { getOutboundUrl } from '@/lib/config/site';
import { requireDriverMobile } from '@/lib/auth';
import { db, drivers, bookings, bookingStatusHistory, wheelNutConsents } from '@/lib/db';
import { and, desc, eq } from 'drizzle-orm';
import { BookingStatus } from '@/lib/state-machine';
import { createNotificationAndSend } from '@/lib/email/resend';
import { jobComplete } from '@/lib/email/templates';
import { createAdminNotification } from '@/lib/notifications';
import { sendDriverPushNotification } from '@/lib/notifications/driver-push';
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';
import { sendAdminStatusUpdatePush } from '@/lib/notifications/admin-status-push';
import { settleBookingStockOnStatus } from '@/lib/inventory/booking-stock-settlement';
import { callCustomerOnTheWay, onTheWayCallsOn } from '@/lib/phone/update-call';
import {
  bookingRequiresWheelNutConsent,
  isValidWheelNutConsent,
} from '@/lib/wheel-nut-consent';

interface Props {
  params: Promise<{ ref: string }>;
}

// Completing a job starts a stock step that can outlive the driver's answer
// (see `after` below). Room for it to finish, as on the driver location route.
export const maxDuration = 60;

// Valid driver transitions for each status
const DRIVER_TRANSITIONS: Record<string, string> = {
  driver_assigned: 'en_route',
  en_route: 'arrived',
  arrived: 'in_progress',
  in_progress: 'completed',
};

export async function PATCH(request: Request, { params }: Props) {
  try {
    const { user, driverId } = await requireDriverMobile(request);
    const { ref } = await params;
    const { status: newStatus } = await request.json();

    const driver = { id: driverId };

    if (!driver) {
      return NextResponse.json(
        { error: 'Driver record not found' },
        { status: 404 }
      );
    }

    // Get booking - must belong to this driver
    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.refNumber, ref))
      .limit(1);

    if (!booking) {
      return NextResponse.json(
        { error: 'Booking not found' },
        { status: 404 }
      );
    }

    if (booking.driverId !== driver.id) {
      return NextResponse.json(
        { error: 'This job is not assigned to you' },
        { status: 403 }
      );
    }

    const currentStatus = booking.status as BookingStatus;

    // Validate the transition
    const expectedNextStatus = DRIVER_TRANSITIONS[currentStatus];
    if (!expectedNextStatus) {
      return NextResponse.json(
        { error: `Cannot update status from ${currentStatus}` },
        { status: 400 }
      );
    }

    if (newStatus !== expectedNextStatus) {
      return NextResponse.json(
        { error: `Invalid status transition. Expected ${expectedNextStatus}, got ${newStatus}` },
        { status: 400 }
      );
    }

    if (newStatus === 'completed' && bookingRequiresWheelNutConsent(booking)) {
      const [latestConsent] = await db
        .select()
        .from(wheelNutConsents)
        .where(eq(wheelNutConsents.bookingId, booking.id))
        .orderBy(desc(wheelNutConsents.createdAt))
        .limit(1);

      if (!isValidWheelNutConsent(latestConsent)) {
        return NextResponse.json(
          {
            error: 'Wheel damage and locking wheel nut consent must be signed before completing this job.',
            code: 'WHEEL_NUT_CONSENT_REQUIRED',
          },
          { status: 409 },
        );
      }
    }

    // Perform the transition
    const now = new Date();
    const timestampField: Record<string, string> = {
      en_route: 'enRouteAt',
      arrived: 'arrivedAt',
      in_progress: 'inProgressAt',
      completed: 'completedAt',
    };
    const tsCol = timestampField[newStatus];

    // Compare-and-set: if staff cancelled or reassigned the job meanwhile,
    // the driver's update must not overwrite it.
    const updated = await db
      .update(bookings)
      .set({
        status: newStatus,
        updatedAt: now,
        ...(tsCol ? { [tsCol]: now } : {}),
      })
      .where(and(eq(bookings.id, booking.id), eq(bookings.status, currentStatus), eq(bookings.driverId, driver.id)))
      .returning({ id: bookings.id });
    if (updated.length === 0) {
      return NextResponse.json(
        { error: 'This job was changed by the office. Refresh your jobs.', code: 'JOB_CHANGED' },
        { status: 409 },
      );
    }

    // Log the transition
    await db.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: currentStatus,
      toStatus: newStatus,
      actorUserId: user.id,
      actorRole: 'driver',
    });

    // A finished job has used its tyres: take them off stock unless a payment
    // already did (a payment link left unpaid, cash handed to the driver).
    // Best effort, never throws; the job is completed either way. It starts
    // now and runs alongside the follow-ups below, and the driver's answer
    // does not wait for it: a slow stock database must not hold up "Complete".
    if (newStatus === 'completed') {
      const stockSettled = settleBookingStockOnStatus({ bookingId: booking.id, status: 'completed', actorUserId: user.id });
      try {
        // Keeps this request's function alive until the stock step has finished.
        after(() => stockSettled);
      } catch {
        // No request to outlive (a script or a test): wait for it here.
        await stockSettled;
      }
    }

    // Notify admin of status change
    createAdminNotification({
      type: 'booking.updated',
      title: `Booking ${newStatus.replace('_', ' ')}`,
      body: `Booking ${booking.refNumber} — driver status: ${newStatus}`,
      entityType: 'booking',
      entityId: booking.id,
      link: `/admin/bookings/${booking.refNumber}`,
      severity: newStatus === 'completed' ? 'success' : 'info',
      metadata: {
        refNumber: booking.refNumber,
        bookingType: booking.bookingType,
        serviceType: booking.serviceType,
        scheduledAt: booking.scheduledAt ? booking.scheduledAt.toISOString() : null,
        customerName: booking.customerName,
        customerPhone: booking.customerPhone,
        statusFrom: currentStatus,
        statusTo: newStatus,
        updateType: 'driver_progress',
        important: true,
        adminPath: `/admin/bookings/${booking.refNumber}`,
      },
    }).catch(console.error);

    // Push notification to all admin devices about driver progress
    const ADMIN_STATUS_TITLES: Record<string, string> = {
      en_route: 'Driver en route',
      arrived: 'Driver arrived',
      in_progress: 'Job in progress',
      completed: 'Job completed',
    };
    const sourceTag = booking.sourceLabel ? `[${booking.sourceLabel}] ` : '';
    sendAdminStatusUpdatePush({
      bookingId: booking.id,
      refNumber: booking.refNumber,
      title: `${sourceTag}${ADMIN_STATUS_TITLES[newStatus] ?? newStatus}`,
      body: `${booking.refNumber} — ${booking.customerName ?? 'Customer'}`,
      type: 'booking_update',
      sourceLabel: booking.sourceLabel ?? null,
    }).catch(console.error);

    // Persist to driver notification inbox
    const STATUS_LABELS: Record<string, string> = {
      en_route: 'You are en route',
      arrived: 'You have arrived',
      in_progress: 'Work in progress',
      completed: 'Job completed',
    };
    sendDriverPushNotification(
      driver.id,
      STATUS_LABELS[newStatus] || `Status: ${newStatus}`,
      `Job ${booking.refNumber} — ${newStatus.replace(/_/g, ' ')}`,
      { type: 'status_update', ref: booking.refNumber },
      'jobs',
    ).catch(console.error);

    await notifyCustomerBookingStatus({
      bookingId: booking.id,
      status: newStatus,
    });

    // The customer is rung to say their fitter is on the way (once the phone
    // line's AI receptionist is on for customers, and they gave a UK mobile).
    // Best effort, never throws, and the driver's answer does not wait for it.
    if (newStatus === 'en_route' && onTheWayCallsOn()) {
      const ringing = callCustomerOnTheWay({
        id: booking.id,
        customerName: booking.customerName,
        customerPhone: booking.customerPhone,
        sourceApp: booking.sourceApp ?? null,
      });
      try {
        after(() => ringing);
      } catch {
        await ringing;
      }
    }

    // If marking complete, update driver status to available
    if (newStatus === 'completed') {
      await db
        .update(drivers)
        .set({
          status: 'available',
        })
        .where(eq(drivers.id, driver.id));

      // Send job complete email to customer
      try {
        // There is no on-site review page; /review/<ref> was a dead link.
        const reviewUrl = 'https://uk.trustpilot.com/review/tyrerescue.uk';

        const completeEmail = jobComplete({
          customerName: booking.customerName,
          refNumber: booking.refNumber,
          reviewUrl,
          sourceApp: booking.sourceApp,
        });

        await createNotificationAndSend({
          to: booking.customerEmail,
          subject: completeEmail.subject,
          html: completeEmail.html,
          sender: completeEmail.sender,
          type: 'job-complete',
          userId: booking.userId,
          bookingId: booking.id,
        });
      } catch (emailError) {
        console.error('Failed to send job complete email:', emailError);
      }
    }

    return NextResponse.json({
      success: true,
      previousStatus: currentStatus,
      newStatus,
    });
  } catch (error) {
    console.error('Error updating job status:', error);
    if (error instanceof Error && error.message.includes('Forbidden')) {
      return NextResponse.json(
        { error: 'Driver access required' },
        { status: 403 }
      );
    }
    return NextResponse.json(
      { error: 'Failed to update job status' },
      { status: 500 }
    );
  }
}
