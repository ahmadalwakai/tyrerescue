import { NextResponse } from 'next/server';
import { and, desc, eq, isNull } from 'drizzle-orm';
import {
  db,
  bookings,
  bookingTyres,
  bookingStatusHistory,
  invoices,
  tyreProducts,
  drivers,
  users,
} from '@/lib/db';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { executeTransition, getValidNextStates, isValidTransition, type BookingStatus } from '@/lib/state-machine';
import {
  guardAdminCancellation,
  guardManualStatus,
  hasSucceededCardPayment,
  isRefundOnlyStatus,
  overrideBookingStatus,
} from '@/lib/bookings/admin-status-guards';
import {
  getBookingPaymentSummary,
  isPaymentFullySettledForInvoice,
  recordPaymentEvent,
} from '@/lib/payments/payment-summary';
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';
import { sendAdminOpsPushInBackground } from '@/lib/notifications/admin-ops-push';
import { notifyBookingCancelled, notifyIfRescheduled } from '@/lib/bookings/job-change-notifications';
import { restoreBookingStock } from '@/lib/inventory/stock-service';
import { restoreStockForClosedBooking } from '@/lib/inventory/booking-stock-settlement';
import { haversineDistanceMiles } from '@/lib/mapbox';
import { GARAGE_LOCATION } from '@/lib/garage';
import { buildBookingTimeline, deriveBookingInformation } from '@/lib/bookings/booking-audit';
import { applyBookingEditAndSyncInvoices, synchronizeBookingInvoices } from '@/lib/invoices/booking-invoice-sync';
import { InvoiceDomainError } from '@/lib/invoices/invoice-domain';
import {
  calculateDriverSituation,
  estimateUrbanDriveMinutesFromMiles,
} from '@/lib/admin/driverSituation';
import {
  formatTyreDisplayLine,
  resolveBookingTyreDisplay,
  totalTyreLineQuantity,
} from '@/lib/bookings/tyre-line-display';

interface Props {
  params: Promise<{ ref: string }>;
}

const DIRECT_AMOUNT_FIELDS = ['subtotal', 'vatAmount', 'totalAmount'] as const;
const PRICING_INPUT_FIELDS = ['tyreSizeDisplay', 'quantity', 'serviceType', 'bookingType', 'scheduledAt'] as const;

function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function hasOwn(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

function numericSnapshotValue(snapshot: unknown, key: 'subtotal' | 'vatAmount' | 'total'): number | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const value = (snapshot as Record<string, unknown>)[key];
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function GET(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();

  const { ref } = await params;
  const [booking] = await db.select().from(bookings).where(eq(bookings.refNumber, ref)).limit(1);

  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }

  const [tyres, statusHistory, availableDrivers, invoice] = await Promise.all([
    db
      .select({
        id: bookingTyres.id,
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
      .where(eq(bookingTyres.bookingId, booking.id)),
    db
      .select({
        id: bookingStatusHistory.id,
        fromStatus: bookingStatusHistory.fromStatus,
        toStatus: bookingStatusHistory.toStatus,
        actorUserId: bookingStatusHistory.actorUserId,
        actorRole: bookingStatusHistory.actorRole,
        actorName: users.name,
        actorEmail: users.email,
        note: bookingStatusHistory.note,
        createdAt: bookingStatusHistory.createdAt,
      })
      .from(bookingStatusHistory)
      .leftJoin(users, eq(bookingStatusHistory.actorUserId, users.id))
      .where(eq(bookingStatusHistory.bookingId, booking.id))
      .orderBy(desc(bookingStatusHistory.createdAt)),
    db
      .select({ id: drivers.id, name: users.name, isOnline: drivers.isOnline, status: drivers.status })
      .from(drivers)
      .innerJoin(users, eq(drivers.userId, users.id)),
    db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        status: invoices.status,
        totalAmount: invoices.totalAmount,
      })
      .from(invoices)
      .where(and(eq(invoices.bookingId, booking.id), isNull(invoices.deletedAt)))
      .orderBy(desc(invoices.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null),
  ]);

  let assignedDriver: {
    id: string;
    name: string;
    email: string;
    phone: string | null;
    status: string | null;
    isOnline: boolean | null;
    currentLat: string | null;
    currentLng: string | null;
    locationAt: string | null;
  } | null = null;

  if (booking.driverId) {
    const [driver] = await db
      .select({
        id: drivers.id,
        name: users.name,
        email: users.email,
        phone: users.phone,
        status: drivers.status,
        isOnline: drivers.isOnline,
        currentLat: drivers.currentLat,
        currentLng: drivers.currentLng,
        locationAt: drivers.locationAt,
      })
      .from(drivers)
      .innerJoin(users, eq(drivers.userId, users.id))
      .where(eq(drivers.id, booking.driverId))
      .limit(1);

    if (driver) {
      assignedDriver = {
        ...driver,
        currentLat: driver.currentLat?.toString() ?? null,
        currentLng: driver.currentLng?.toString() ?? null,
        locationAt: driver.locationAt?.toISOString() ?? null,
      };
    }
  }

  const cardPaid = await hasSucceededCardPayment(booking.id);
  const paymentSummary = await getBookingPaymentSummary({
    id: booking.id,
    refNumber: booking.refNumber,
    status: booking.status,
    paymentType: booking.paymentType,
    totalAmount: booking.totalAmount.toString(),
    subtotal: booking.subtotal.toString(),
    vatAmount: booking.vatAmount.toString(),
    depositAmountPence: booking.depositAmountPence,
    remainingBalancePence: booking.remainingBalancePence,
    depositPaidAt: booking.depositPaidAt,
    stripePiId: booking.stripePiId,
    stripeDepositPiId: booking.stripeDepositPiId,
  });

  const customerLat = toNumber(booking.lat);
  const customerLng = toNumber(booking.lng);
  const driverLat = toNumber(assignedDriver?.currentLat);
  const driverLng = toNumber(assignedDriver?.currentLng);
  const outboundMinutes =
    customerLat != null && customerLng != null && driverLat != null && driverLng != null
      ? estimateUrbanDriveMinutesFromMiles(
          haversineDistanceMiles(
            { lat: driverLat, lng: driverLng },
            { lat: customerLat, lng: customerLng },
          ),
        )
      : null;
  const returnMinutes =
    customerLat != null && customerLng != null
      ? estimateUrbanDriveMinutesFromMiles(
          haversineDistanceMiles(
            { lat: customerLat, lng: customerLng },
            { lat: GARAGE_LOCATION.lat, lng: GARAGE_LOCATION.lng },
          ),
        )
      : null;
  const tyreRows = tyres.map((item) => ({
    brand: item.brand,
    pattern: item.pattern,
    sizeDisplay: item.sizeDisplay,
    width: item.width,
    aspect: item.aspect,
    rim: item.rim,
    quantity: item.quantity,
    unitPrice: item.unitPrice.toString(),
    service: item.service,
  }));
  const tyreDisplay = resolveBookingTyreDisplay({
    priceSnapshot: booking.priceSnapshot,
    tyreRows,
    tyreSizeDisplay: booking.tyreSizeDisplay,
    quantity: booking.quantity,
  });
  const tyreQuantity = totalTyreLineQuantity(tyreDisplay.lines) || booking.quantity;
  const driverSituation = calculateDriverSituation({
    jobRef: booking.refNumber,
    driverId: booking.driverId ?? null,
    bookingStatus: booking.status,
    driverIsOnline: assignedDriver?.isOnline ?? false,
    driverStatus: assignedDriver?.status ?? null,
    lastLocationAt: assignedDriver?.locationAt ?? null,
    outboundMinutes,
    returnMinutes,
    serviceType: booking.serviceType,
    tyreCount: tyreQuantity,
    paymentStatus: booking.paymentType,
    returnEstimateAvailable: returnMinutes != null,
    routeAvailable: outboundMinutes != null,
    garageConfigured: true,
  });
  const timeline = buildBookingTimeline(statusHistory);
  const bookingInformation = deriveBookingInformation({
    timeline,
    bookingCreatedAt: booking.createdAt,
    bookingUpdatedAt: booking.updatedAt,
  });

  return NextResponse.json({
    booking: {
      ...booking,
      quantity: tyreQuantity,
      tyreSizeDisplay: tyreDisplay.lines[0]?.size ?? booking.tyreSizeDisplay,
      tyreLines: tyreDisplay.lines,
      tyreDisplayLines: tyreDisplay.lines.map(formatTyreDisplayLine),
      tyreLineSource: tyreDisplay.source,
      lat: booking.lat.toString(),
      lng: booking.lng.toString(),
      distanceMiles: booking.distanceMiles?.toString() ?? null,
      subtotal: booking.subtotal.toString(),
      vatAmount: booking.vatAmount.toString(),
      totalAmount: booking.totalAmount.toString(),
      scheduledAt: booking.scheduledAt?.toISOString() ?? null,
      createdAt: booking.createdAt?.toISOString() ?? null,
      updatedAt: booking.updatedAt?.toISOString() ?? null,
      assignedAt: booking.assignedAt?.toISOString() ?? null,
      acceptedAt: booking.acceptedAt?.toISOString() ?? null,
      enRouteAt: booking.enRouteAt?.toISOString() ?? null,
      arrivedAt: booking.arrivedAt?.toISOString() ?? null,
      inProgressAt: booking.inProgressAt?.toISOString() ?? null,
      completedAt: booking.completedAt?.toISOString() ?? null,
    },
    tyres: tyres.map((item) => ({
      ...item,
      unitPrice: item.unitPrice.toString(),
    })),
    bookingInformation,
    statusHistory: timeline,
    assignedDriver,
    availableDrivers,
    // On a card-paid booking the refund statuses are reached through the
    // refund action, never by hand.
    validNextStatuses: getValidNextStates(booking.status as BookingStatus)
      .filter((status) => !(cardPaid && isRefundOnlyStatus(status))),
    paymentSummary: {
      ...paymentSummary,
      isFullyPaid: isPaymentFullySettledForInvoice(paymentSummary, booking.status),
    },
    invoice: invoice
      ? {
          ...invoice,
          totalAmount: invoice.totalAmount?.toString() ?? null,
        }
      : null,
    driverSituation,
  });
}

export async function PUT(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();

  const { ref } = await params;
  const [booking] = await db.select().from(bookings).where(eq(bookings.refNumber, ref)).limit(1);

  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }

  const TERMINAL = new Set(['completed', 'cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending']);
  if (TERMINAL.has(booking.status)) {
    return NextResponse.json({ error: `Cannot edit booking in ${booking.status} status` }, { status: 400 });
  }

  const body = await request.json();
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const bodyRecord = body as Record<string, unknown>;
  const directAmountEdit = DIRECT_AMOUNT_FIELDS.find((field) => hasOwn(bodyRecord, field));
  if (directAmountEdit) {
    return NextResponse.json(
      {
        error:
          `${directAmountEdit} is derived from priceSnapshot. Use the canonical pricing/manual-adjustment flow for price changes.`,
      },
      { status: 400 },
    );
  }

  const pricingInputEdit = PRICING_INPUT_FIELDS.find((field) => hasOwn(bodyRecord, field));
  if (pricingInputEdit) {
    return NextResponse.json(
      {
        error:
          `${pricingInputEdit} affects pricing and cannot be edited from mobile admin without backend repricing.`,
      },
      { status: 400 },
    );
  }

  const updates: Record<string, unknown> = {};

  if (body.customerName !== undefined) {
    const v = String(body.customerName || '').trim();
    if (v.length < 2) return NextResponse.json({ error: 'Customer name too short' }, { status: 400 });
    updates.customerName = v;
  }
  if (body.customerEmail !== undefined) {
    const v = String(body.customerEmail || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))
      return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    updates.customerEmail = v;
  }
  if (body.customerPhone !== undefined) {
    const v = String(body.customerPhone || '').trim();
    if (v.length < 5) return NextResponse.json({ error: 'Invalid phone number' }, { status: 400 });
    updates.customerPhone = v;
  }
  if (body.addressLine !== undefined) updates.addressLine = String(body.addressLine || '').trim();
  if (body.notes !== undefined) updates.notes = body.notes ? String(body.notes).trim() : null;
  if (body.vehicleReg !== undefined) updates.vehicleReg = body.vehicleReg ? String(body.vehicleReg).trim().toUpperCase() : null;
  if (body.vehicleMake !== undefined) updates.vehicleMake = body.vehicleMake ? String(body.vehicleMake).trim() : null;
  if (body.vehicleModel !== undefined) updates.vehicleModel = body.vehicleModel ? String(body.vehicleModel).trim() : null;
  if (body.lockingNutStatus !== undefined) {
    const allowed = ['standard', 'has_key', 'no_key'];
    if (allowed.includes(body.lockingNutStatus)) updates.lockingNutStatus = body.lockingNutStatus;
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No updates provided' }, { status: 400 });
  }

  const editedFields = Object.keys(updates);
  updates.updatedAt = new Date();
  const snapshotTotal = numericSnapshotValue(booking.priceSnapshot, 'total');
  if (snapshotTotal != null) {
    const snapshotSubtotal = numericSnapshotValue(booking.priceSnapshot, 'subtotal');
    const snapshotVatAmount = numericSnapshotValue(booking.priceSnapshot, 'vatAmount') ?? 0;
    updates.totalAmount = snapshotTotal.toFixed(2);
    if (snapshotSubtotal != null) updates.subtotal = snapshotSubtotal.toFixed(2);
    updates.vatAmount = snapshotVatAmount.toFixed(2);
  }

  try {
    await applyBookingEditAndSyncInvoices(booking.id, updates, {
      actorUserId: user.id, expectedUpdatedAt: booking.updatedAt, reason: 'mobile_booking_edit',
    });
  } catch (error) {
    if (error instanceof InvoiceDomainError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }

  await db.insert(bookingStatusHistory).values({
    bookingId: booking.id,
    fromStatus: booking.status,
    toStatus: booking.status,
    actorUserId: user.id,
    actorRole: 'admin',
    note: `Booking edited via mobile admin app: ${editedFields.join(', ')}`,
  });

  // A moved appointment is told to the customer and the driver.
  await notifyIfRescheduled({ booking, updates });

  return NextResponse.json({ success: true });
}

/**
 * What is still owed on a booking, in pence, or null when it is paid (or its
 * total is unknown).
 */
async function unpaidAmountPence(booking: typeof bookings.$inferSelect): Promise<number | null> {
  const summary = await getBookingPaymentSummary({
    id: booking.id,
    refNumber: booking.refNumber,
    status: booking.status,
    paymentType: booking.paymentType,
    totalAmount: booking.totalAmount.toString(),
    subtotal: booking.subtotal.toString(),
    vatAmount: booking.vatAmount.toString(),
    depositAmountPence: booking.depositAmountPence,
    remainingBalancePence: booking.remainingBalancePence,
    depositPaidAt: booking.depositPaidAt,
    stripePiId: booking.stripePiId,
    stripeDepositPiId: booking.stripeDepositPiId,
  });
  if (isPaymentFullySettledForInvoice(summary)) return null;
  const due = summary.amountToCollectPence
    ?? (summary.totalPence != null ? summary.totalPence - (summary.paidPence ?? 0) : null);
  return due != null && due > 1 ? due : null;
}

export async function PATCH(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();

  const { ref } = await params;
  const body = await request.json();
  const nextStatus = String(body?.status || '') as BookingStatus;
  const note = body?.note ? String(body.note) : undefined;

  if (!nextStatus) {
    return NextResponse.json({ error: 'Status is required' }, { status: 400 });
  }

  const [booking] = await db.select().from(bookings).where(eq(bookings.refNumber, ref)).limit(1);
  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }

  const manualStatus = await guardManualStatus(booking.id, nextStatus);
  if (!manualStatus.ok) {
    return NextResponse.json({ error: manualStatus.error }, { status: manualStatus.status });
  }
  // A closed booking is not cancelled again: that re-sent the cancellation
  // emails and could mark a finished job as cancelled.
  if (nextStatus === 'cancelled'
    && ['completed', 'cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending'].includes(booking.status)) {
    return NextResponse.json({ error: `A booking that is ${booking.status} cannot be cancelled.` }, { status: 400 });
  }

  const currentStatus = booking.status as BookingStatus;
  const allowed = getValidNextStates(currentStatus);
  const adminOneStepCompleteFrom = new Set<BookingStatus>([
    'paid',
    'deposit_paid',
    'driver_assigned',
    'en_route',
    'arrived',
    'in_progress',
  ]);
  const isAdminOneStepComplete =
    nextStatus === 'completed' && adminOneStepCompleteFrom.has(currentStatus);

  if (!allowed.includes(nextStatus) && nextStatus !== 'cancelled' && !isAdminOneStepComplete) {
    return NextResponse.json(
      { error: `Cannot transition from ${currentStatus} to ${nextStatus}`, validTransitions: allowed },
      { status: 400 },
    );
  }

  if (nextStatus === 'cancelled') {
    const guard = await guardAdminCancellation(booking);
    if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status });
  }

  // A job completed with no payment recorded left the books showing a finished
  // job and no money (five in a month, found 2026-12-15). The history says so,
  // and staff are told at once, unless the app has just asked how the customer
  // paid and they answered "not paid yet".
  const unpaidDue = nextStatus === 'completed' ? await unpaidAmountPence(booking) : null;
  const saidNotPaid = body?.unpaidAtCompletion === true;
  const statusNote = unpaidDue == null
    ? note || 'Status changed by mobile admin app'
    : `${note || 'Status changed by mobile admin app'} (${saidNotPaid ? 'customer has not paid yet' : 'no payment recorded'}: £${(unpaidDue / 100).toFixed(2)} due)`;

  if (isValidTransition(currentStatus, nextStatus)) {
    const result = await executeTransition(
      booking.id,
      nextStatus,
      { userId: user.id, role: 'admin' },
      statusNote,
    );

    if (!result.success) {
      return NextResponse.json({ error: result.error || 'Transition failed' }, { status: 400 });
    }
    if (nextStatus === 'completed') {
      await db.update(bookings).set({ completedAt: new Date(), updatedAt: new Date() }).where(eq(bookings.id, booking.id));
    }
  } else {
    const changed = await overrideBookingStatus({
      bookingId: booking.id,
      fromStatus: currentStatus,
      toStatus: nextStatus,
      actorUserId: user.id,
      note: statusNote,
      extra: nextStatus === 'completed' ? { completedAt: new Date() } : undefined,
    });
    if (!changed) {
      return NextResponse.json(
        { error: 'The booking changed while this update was being made. Refresh and try again.' },
        { status: 409 },
      );
    }
  }

  if (unpaidDue != null && !saidNotPaid) {
    sendAdminOpsPushInBackground({
      kind: 'job_completed_unpaid',
      title: 'Job completed with no payment',
      body: `${booking.refNumber} was marked completed, but no payment is recorded (£${(unpaidDue / 100).toFixed(2)} due). Record how the customer paid.`,
      data: { refNumber: booking.refNumber },
    });
  }

  if (nextStatus === 'cancelled') {
    // The same follow-up as a cancellation on the web admin: tyres go back on
    // the shelf, and the customer and any assigned driver are told. From the
    // phone none of this happened.
    const stockResult = await restoreBookingStock({
      bookingId: booking.id,
      reason: 'cancel',
      actor: 'admin',
      actorUserId: user.id,
      note: `Booking ${booking.refNumber} cancelled: stock restored`,
    });
    if (!stockResult.success) console.error('[cancel] stock restore failed', { bookingId: booking.id });
    await notifyBookingCancelled({ booking, reason: note || null });
  }

  // "Refund pending" chosen by hand is a cancelled job too: its tyres go back.
  if (nextStatus === 'cancelled_refund_pending') {
    await restoreStockForClosedBooking({ bookingId: booking.id, refNumber: booking.refNumber, actorUserId: user.id });
  }

  if (nextStatus === 'paid') {
    const amountPence = Number.isFinite(Number(booking.totalAmount))
      ? Math.round(Number(booking.totalAmount) * 100)
      : null;
    await recordPaymentEvent({
      bookingId: booking.id,
      bookingRef: booking.refNumber,
      eventType: 'manual_paid',
      paymentMethod: 'manual',
      paidVia: 'manual',
      amountPence,
      currency: 'gbp',
      source: 'admin',
      status: 'succeeded',
      metadata: {
        note: note ?? null,
        previousStatus: currentStatus,
        via: 'mobile_admin',
      },
    });
    try {
      await synchronizeBookingInvoices(booking.id, { actorUserId: user.id, reason: 'mobile_admin_payment_confirmed' });
    } catch (syncError) {
      // The receipt is committed; a later invoice read retries synchronization.
      console.error('Invoice sync after confirmed mobile admin payment failed:', syncError);
    }
  }

  await notifyCustomerBookingStatus({
    bookingId: booking.id,
    status: nextStatus,
  });

  return NextResponse.json({ success: true, previousStatus: currentStatus, status: nextStatus });
}
