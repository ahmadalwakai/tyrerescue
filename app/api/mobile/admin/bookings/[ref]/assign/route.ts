import { buildCustomerBookingTrackingUrl } from '@/lib/customer-booking-access';
import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { notifyDriverJobRemoved } from '@/lib/bookings/job-change-notifications';
import { db, bookings, drivers, bookingStatusHistory, tyreProducts, bookingTyres, users } from '@/lib/db';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { executeTransition, type BookingStatus } from '@/lib/state-machine';
import { notifyDriverNewJob, notifyDriverReassignment } from '@/lib/notifications/driver-push';
import { sendAdminStatusUpdatePush } from '@/lib/notifications/admin-status-push';
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';
import { getBookingPaymentSummary } from '@/lib/payments/payment-summary';
import { getCustomerTrackingOrigin } from '@/lib/config/message-brand';
import { createNotificationAndSend } from '@/lib/email/resend';
import { driverAssigned, jobAssigned } from '@/lib/email/templates';
import {
  canAssignDriverFromStatus,
  getStatusAfterDriverUnassignment,
  isActiveAssignmentStatus,
} from '@/lib/bookings/assignment-status';
import {
  formatTyreDisplayLine,
  resolveBookingTyreDisplay,
  totalTyreLineQuantity,
} from '@/lib/bookings/tyre-line-display';

interface Props {
  params: Promise<{ ref: string }>;
}

export async function PATCH(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();

  const { ref } = await params;
  const body = await request.json();
  const driverId = String(body?.driverId || '');

  if (!driverId) {
    return NextResponse.json({ error: 'driverId is required' }, { status: 400 });
  }

  const [driver] = await db.select().from(drivers).where(eq(drivers.id, driverId)).limit(1);
  if (!driver) {
    return NextResponse.json({ error: 'Driver not found' }, { status: 404 });
  }

  // Driver user details (email/name/phone) for assignment emails.
  const [driverUser] = driver.userId
    ? await db.select().from(users).where(eq(users.id, driver.userId)).limit(1)
    : [undefined];
  if (driverUser?.staffSuspendedAt) {
    return NextResponse.json({ error: 'This driver is suspended. Reactivate them before assigning jobs.' }, { status: 409 });
  }

  const [booking] = await db.select().from(bookings).where(eq(bookings.refNumber, ref)).limit(1);
  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }

  const currentStatus = booking.status as BookingStatus;
  if (!isActiveAssignmentStatus(currentStatus) && !canAssignDriverFromStatus(currentStatus)) {
    return NextResponse.json(
      { error: `Cannot assign driver to booking in status: ${currentStatus}` },
      { status: 400 },
    );
  }

  const now = new Date();
  await db
    .update(bookings)
    .set({
      driverId,
      assignedAt: now,
      acceptedAt: null,
      acceptanceDeadline: new Date(now.getTime() + 10 * 60 * 1000),
      updatedAt: now,
    })
    .where(eq(bookings.id, booking.id));

  // The driver who had the job is told it is no longer theirs.
  if (booking.driverId && booking.driverId !== driverId) {
    await notifyDriverJobRemoved({
      driverId: booking.driverId,
      bookingId: booking.id,
      refNumber: booking.refNumber,
      addressLine: booking.addressLine,
      kind: 'reassigned',
    });
  }

  if (!isActiveAssignmentStatus(currentStatus)) {
    const result = await executeTransition(
      booking.id,
      'driver_assigned',
      { userId: user.id, role: 'admin' },
      'Driver assigned by mobile admin app',
    );

    if (!result.success) {
      return NextResponse.json({ error: result.error || 'Unable to assign driver' }, { status: 400 });
    }

    const newJobPayment = await getBookingPaymentSummary({
      id: booking.id,
      refNumber: booking.refNumber,
      status: 'driver_assigned',
      paymentType: booking.paymentType,
      totalAmount: booking.totalAmount?.toString() ?? null,
      subtotal: booking.subtotal?.toString() ?? null,
      vatAmount: booking.vatAmount?.toString() ?? null,
      depositAmountPence: booking.depositAmountPence,
      remainingBalancePence: booking.remainingBalancePence,
      depositPaidAt: booking.depositPaidAt,
      stripePiId: booking.stripePiId,
      stripeDepositPiId: booking.stripeDepositPiId,
    });

    // Wake the driver app with a full-screen job alert (FCM). Retry once on a
    // transient failure; never re-send on success to avoid duplicate alerts.
    try {
      const firstResult = await notifyDriverNewJob(
        driverId,
        booking.refNumber,
        booking.addressLine,
        newJobPayment,
        booking.id,
      );
      if (!firstResult) {
        console.error(
          `[mobile-assign] driver push first attempt failed driverId=${driverId} ref=${booking.refNumber}`,
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 1500));
        const retryResult = await notifyDriverNewJob(
          driverId,
          booking.refNumber,
          booking.addressLine,
          newJobPayment,
          booking.id,
        );
        console.warn(
          `[mobile-assign] driver push retry driverId=${driverId} ref=${booking.refNumber} success=${retryResult}`,
        );
      }
    } catch (pushError) {
      console.error('[mobile-assign] Failed to send new-job push to driver:', pushError);
    }

    // Notification emails — outbound customer link must always be production URL.
    const trackingUrl = await buildCustomerBookingTrackingUrl(getCustomerTrackingOrigin(booking.sourceApp), booking);

    const tyreRows = await db
      .select({
        quantity: bookingTyres.quantity,
        unitPrice: bookingTyres.unitPrice,
        service: bookingTyres.service,
        brand: tyreProducts.brand,
        pattern: tyreProducts.pattern,
        sizeDisplay: tyreProducts.sizeDisplay,
        width: tyreProducts.width,
        aspect: tyreProducts.aspect,
        rim: tyreProducts.rim,
      })
      .from(bookingTyres)
      .leftJoin(tyreProducts, eq(bookingTyres.tyreId, tyreProducts.id))
      .where(eq(bookingTyres.bookingId, booking.id));
    const tyreDisplay = resolveBookingTyreDisplay({
      priceSnapshot: booking.priceSnapshot,
      tyreRows,
      tyreSizeDisplay: booking.tyreSizeDisplay,
      quantity: booking.quantity,
    });
    const tyreDisplayLines = tyreDisplay.lines.map(formatTyreDisplayLine);
    const totalTyreQuantity = totalTyreLineQuantity(tyreDisplay.lines) || booking.quantity;

    // Customer email — "driver assigned".
    try {
      const customerEmail = driverAssigned({
        customerName: booking.customerName,
        driverName: driverUser?.name || 'Your driver',
        driverPhone: driverUser?.phone || '0333 015 2519',
        etaMinutes: booking.bookingType === 'emergency' ? 45 : undefined,
        scheduledFor: booking.bookingType !== 'emergency' && booking.scheduledAt
          ? new Date(booking.scheduledAt).toLocaleString('en-GB', {
              weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
              timeZone: 'Europe/London',
            })
          : undefined,
        trackingUrl,
        refNumber: booking.refNumber,
        sourceApp: booking.sourceApp,
      });
      await createNotificationAndSend({
        to: booking.customerEmail,
        subject: customerEmail.subject,
        html: customerEmail.html,
        sender: customerEmail.sender,
        type: 'driver-assigned',
        userId: booking.userId,
        bookingId: booking.id,
      });
    } catch (emailError) {
      console.error('[mobile-assign] Failed to send driver assigned email to customer:', emailError);
    }

    await notifyCustomerBookingStatus({
      bookingId: booking.id,
      status: 'driver_assigned',
    });

    // Driver email — "job assigned".
    if (driverUser?.email) {
      try {
        const driverEmail = jobAssigned({
          driverName: driverUser.name || 'Driver',
          refNumber: booking.refNumber,
          customerAddress: booking.addressLine,
          customerLat: parseFloat(booking.lat),
          customerLng: parseFloat(booking.lng),
          tyreSizeDisplay: tyreDisplay.lines[0]?.size ?? booking.tyreSizeDisplay ?? 'N/A',
          quantity: totalTyreQuantity,
          tyreLines: tyreDisplayLines,
          totalTyreQuantity,
          serviceType: booking.serviceType,
          customerPhone: booking.customerPhone,
          lockingNutStatus: booking.lockingNutStatus,
        });
        await createNotificationAndSend({
          to: driverUser.email,
          subject: driverEmail.subject,
          html: driverEmail.html,
          type: 'job-assigned',
          userId: driver.userId,
          bookingId: booking.id,
        });
      } catch (emailError) {
        console.error('[mobile-assign] Failed to send job assigned email to driver:', emailError);
      }
    }
  } else {
    // Build the payment summary so the driver app can render "Collect £X"
    // inline from the FCM data payload without a follow-up fetch.
    const driverPayment = await getBookingPaymentSummary({
      id: booking.id,
      refNumber: booking.refNumber,
      status: currentStatus,
      paymentType: booking.paymentType,
      totalAmount: booking.totalAmount?.toString() ?? null,
      subtotal: booking.subtotal?.toString() ?? null,
      vatAmount: booking.vatAmount?.toString() ?? null,
      depositAmountPence: booking.depositAmountPence,
      remainingBalancePence: booking.remainingBalancePence,
      depositPaidAt: booking.depositPaidAt,
      stripePiId: booking.stripePiId,
      stripeDepositPiId: booking.stripeDepositPiId,
    });

    await db.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: booking.status,
      toStatus: booking.status,
      actorUserId: user.id,
      actorRole: 'admin',
      note: 'Driver reassigned by mobile admin app',
    });

    // Notify the newly assigned driver of the reassignment (FCM), retry once.
    try {
      const firstResult = await notifyDriverReassignment(
        driverId,
        booking.refNumber,
        booking.addressLine,
        driverPayment,
        booking.id,
      );
      if (!firstResult) {
        console.error(
          `[mobile-assign] driver reassignment push first attempt failed driverId=${driverId} ref=${booking.refNumber}`,
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 1500));
        const retryResult = await notifyDriverReassignment(
          driverId,
          booking.refNumber,
          booking.addressLine,
          driverPayment,
          booking.id,
        );
        console.warn(
          `[mobile-assign] driver reassignment push retry driverId=${driverId} ref=${booking.refNumber} success=${retryResult}`,
        );
      }
    } catch (pushError) {
      console.error('[mobile-assign] Failed to send reassignment push to driver:', pushError);
    }

    await notifyCustomerBookingStatus({
      bookingId: booking.id,
      status: currentStatus,
      title: 'Driver updated',
      body: `Your assigned driver has been updated for booking ${booking.refNumber}.`,
    });
  }

  // Notify other admin devices that a driver was assigned/reassigned
  const sourceTag = booking.sourceLabel ? `[${booking.sourceLabel}] ` : '';
  sendAdminStatusUpdatePush({
    bookingId: booking.id,
    refNumber: booking.refNumber,
    title: `${sourceTag}Driver assigned`,
    body: `${booking.refNumber} → ${driverUser?.name ?? 'Driver'}`,
    type: 'booking_update',
    sourceLabel: booking.sourceLabel ?? null,
  }).catch(console.error);

  return NextResponse.json({ success: true });
}

// DELETE /api/mobile/admin/bookings/[ref]/assign — remove assigned driver
export async function DELETE(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();

  const { ref } = await params;

  const [booking] = await db.select().from(bookings).where(eq(bookings.refNumber, ref)).limit(1);
  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }
  if (!booking.driverId) {
    return NextResponse.json({ error: 'No driver assigned' }, { status: 400 });
  }
  if (['en_route', 'arrived', 'in_progress'].includes(booking.status)) {
    return NextResponse.json(
      { error: `Cannot remove driver while job is ${booking.status}` },
      { status: 400 },
    );
  }
  // A finished or closed booking keeps its driver on record. Removing them
  // here would also rewrite the status, reopening a completed, cancelled or
  // refunded job as awaiting payment or paid.
  if (['completed', 'cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial'].includes(booking.status)) {
    return NextResponse.json(
      { error: `Cannot remove the driver from a booking that is ${booking.status}.` },
      { status: 400 },
    );
  }
  const previousDriverId = booking.driverId;

  const payment = await getBookingPaymentSummary({
    id: booking.id,
    refNumber: booking.refNumber,
    status: booking.status,
    paymentType: booking.paymentType,
    totalAmount: booking.totalAmount?.toString() ?? null,
    subtotal: booking.subtotal?.toString() ?? null,
    vatAmount: booking.vatAmount?.toString() ?? null,
    depositAmountPence: booking.depositAmountPence,
    remainingBalancePence: booking.remainingBalancePence,
    depositPaidAt: booking.depositPaidAt,
    stripePiId: booking.stripePiId,
    stripeDepositPiId: booking.stripeDepositPiId,
  });
  const unassignedStatus = getStatusAfterDriverUnassignment(payment);

  const unassigned = await db
    .update(bookings)
    .set({
      driverId: null,
      assignedAt: null,
      acceptedAt: null,
      acceptanceDeadline: null,
      status: unassignedStatus,
      updatedAt: new Date(),
    })
    // Only if nothing changed since the read above.
    .where(and(
      eq(bookings.id, booking.id),
      eq(bookings.status, booking.status),
      eq(bookings.driverId, previousDriverId),
    ))
    .returning({ id: bookings.id });
  if (unassigned.length === 0) {
    return NextResponse.json(
      { error: 'This booking changed while you were working. Refresh and try again.' },
      { status: 409 },
    );
  }

  await db.insert(bookingStatusHistory).values({
    bookingId: booking.id,
    fromStatus: booking.status,
    toStatus: unassignedStatus,
    actorUserId: user.id,
    actorRole: 'admin',
    note: 'Driver removed by mobile admin app',
  });

  await notifyDriverJobRemoved({
    driverId: previousDriverId,
    bookingId: booking.id,
    refNumber: booking.refNumber,
    addressLine: booking.addressLine,
    kind: 'unassigned',
    reason: 'Driver assignment removed by admin',
    email: true,
  });

  return NextResponse.json({ success: true });
}
