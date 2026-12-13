import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin, requireAdminMobile } from '@/lib/auth';
import { db, bookings, bookingStatusHistory, drivers, users } from '@/lib/db';
import { bookingTyres, tyreProducts } from '@/lib/db/schema';
import { and, eq, desc } from 'drizzle-orm';
import { executeTransition, BookingStatus, getValidNextStates, isValidTransition } from '@/lib/state-machine';
import { createNotificationAndSend } from '@/lib/email/resend';
import { bookingCancelled } from '@/lib/email/templates/booking-cancelled';
import { jobCancelled, jobUpdated } from '@/lib/email/templates';
import { restoreBookingStock } from '@/lib/inventory/stock-service';
import { restoreStockForClosedBooking } from '@/lib/inventory/booking-stock-settlement';
import {
  guardAdminCancellation,
  guardManualStatus,
  overrideBookingStatus,
} from '@/lib/bookings/admin-status-guards';
import { createAdminNotification } from '@/lib/notifications';
import { validateScheduledSlotForBooking } from '@/lib/availability';
import { getBookingPaymentSummary, recordPaymentEvent } from '@/lib/payments/payment-summary';
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';
import { notifyDriverJobRemoved, notifyIfRescheduled } from '@/lib/bookings/job-change-notifications';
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
  applyPrimaryTyreEditToSnapshot,
  formatTyreDisplayLine,
  resolveBookingTyreDisplay,
  totalTyreLineQuantity,
} from '@/lib/bookings/tyre-line-display';

interface Props {
  params: Promise<{ ref: string }>;
}

// Fields that need confirmation after driver accepts (address, pricing, scope)
const RESTRICTED_AFTER_ACCEPT = new Set([
  'addressLine', 'serviceType', 'bookingType',
  'tyreSizeDisplay', 'quantity', 'lockingNutStatus',
  'subtotal', 'vatAmount', 'totalAmount',
]);

// Terminal statuses — no edits allowed
const TERMINAL_STATUSES = new Set([
  'completed', 'cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending',
]);

function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

type EditableSnapshotLineItem = {
  label: string;
  amount: number;
  type: string;
  quantity?: number;
  unitPrice?: number;
};

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function toFiniteNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function normalizeLineItems(raw: unknown): EditableSnapshotLineItem[] {
  if (!Array.isArray(raw)) return [];

  const items: EditableSnapshotLineItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;

    const record = item as Record<string, unknown>;
    const label = typeof record.label === 'string' ? record.label : '';
    const type = typeof record.type === 'string' ? record.type : 'service';
    const amount = toFiniteNumber(record.amount, NaN);

    if (!label || !Number.isFinite(amount)) continue;

    const normalized: EditableSnapshotLineItem = {
      label,
      amount: roundMoney(amount),
      type,
    };

    if (typeof record.quantity === 'number' && Number.isFinite(record.quantity)) {
      normalized.quantity = Math.trunc(record.quantity);
    }
    if (typeof record.unitPrice === 'number' && Number.isFinite(record.unitPrice)) {
      normalized.unitPrice = roundMoney(record.unitPrice);
    }

    items.push(normalized);
  }

  return items;
}

function buildSyncedPriceSnapshot(
  existingSnapshot: unknown,
  subtotal: number,
  vatAmount: number,
  totalAmount: number,
): Record<string, unknown> {
  const base =
    existingSnapshot && typeof existingSnapshot === 'object'
      ? (existingSnapshot as Record<string, unknown>)
      : {};

  const cleanedLineItems = normalizeLineItems(base.lineItems).filter((line) => {
    const isAdminAdjustment =
      line.label === 'Admin adjustment' || line.label.startsWith('Admin adjustment - ');
    return !isAdminAdjustment && line.type !== 'subtotal' && line.type !== 'total';
  });

  const impliedBaseTotal = roundMoney(subtotal + vatAmount);
  const adminAdjustment = roundMoney(totalAmount - impliedBaseTotal);

  if (adminAdjustment !== 0) {
    cleanedLineItems.push({
      label: 'Admin adjustment',
      amount: adminAdjustment,
      type: adminAdjustment >= 0 ? 'surcharge' : 'discount',
    });
  }

  cleanedLineItems.push({
    label: 'Subtotal',
    amount: subtotal,
    type: 'subtotal',
  });

  cleanedLineItems.push({
    label: 'Total',
    amount: totalAmount,
    type: 'total',
  });

  const totalSurcharges = roundMoney(
    cleanedLineItems
      .filter((line) => line.type === 'surcharge')
      .reduce((sum, line) => sum + Math.max(0, line.amount), 0)
  );

  const discountAmount = roundMoney(
    cleanedLineItems
      .filter((line) => line.type === 'discount')
      .reduce((sum, line) => sum + Math.abs(Math.min(0, line.amount)), 0)
  );

  return {
    ...base,
    lineItems: cleanedLineItems,
    subtotal,
    vatAmount,
    total: totalAmount,
    totalSurcharges,
    discountAmount,
    isValid: true,
  };
}

// PUT /api/admin/bookings/[ref] — edit booking fields
export async function PUT(request: NextRequest, { params }: Props) {
  try {
    const session = await requireAdmin();
    const { ref } = await params;
    const body = await request.json();

    // Fetch booking
    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.refNumber, ref))
      .limit(1);

    if (!booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }

    const currentStatus = booking.status as string;

    // Block edits on terminal statuses
    if (TERMINAL_STATUSES.has(currentStatus)) {
      return NextResponse.json(
        { error: `Cannot edit booking in ${currentStatus} status` },
        { status: 400 }
      );
    }

    // Determine which fields are allowed based on acceptance state
    const driverAccepted = !!booking.acceptedAt;
    const driverActive = ['en_route', 'arrived', 'in_progress'].includes(currentStatus);

    // Build update object from allowed fields
    const updates: Record<string, unknown> = {};

    // Customer details
    if (body.customerName !== undefined) {
      const name = String(body.customerName).trim();
      if (name.length < 2) return NextResponse.json({ error: 'Customer name too short' }, { status: 400 });
      updates.customerName = name;
    }
    if (body.customerEmail !== undefined) {
      const email = String(body.customerEmail).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
      }
      updates.customerEmail = email;
    }
    if (body.customerPhone !== undefined) {
      const phone = String(body.customerPhone).trim();
      if (phone.length < 5) return NextResponse.json({ error: 'Invalid phone number' }, { status: 400 });
      updates.customerPhone = phone;
    }

    // Vehicle details
    if (body.vehicleReg !== undefined) updates.vehicleReg = body.vehicleReg ? String(body.vehicleReg).trim().toUpperCase() : null;
    if (body.vehicleMake !== undefined) updates.vehicleMake = body.vehicleMake ? String(body.vehicleMake).trim() : null;
    if (body.vehicleModel !== undefined) updates.vehicleModel = body.vehicleModel ? String(body.vehicleModel).trim() : null;

    // Address
    if (body.addressLine !== undefined) {
      const addr = String(body.addressLine).trim();
      if (addr.length < 5) return NextResponse.json({ error: 'Address too short' }, { status: 400 });
      updates.addressLine = addr;
    }

    // Schedule
    if (body.scheduledAt !== undefined) {
      if (!body.scheduledAt) {
        updates.scheduledAt = null;
      } else {
        const parsedScheduledAt = new Date(body.scheduledAt);
        if (Number.isNaN(parsedScheduledAt.getTime())) {
          return NextResponse.json({ error: 'Invalid scheduled service time' }, { status: 400 });
        }
        updates.scheduledAt = parsedScheduledAt;
      }
    }

    // Notes
    if (body.notes !== undefined) {
      updates.notes = body.notes ? String(body.notes).trim() : null;
    }

    // Service type
    if (body.serviceType !== undefined) {
      const validServices = ['tyre_replacement', 'puncture_repair', 'locking_nut_removal'];
      if (!validServices.includes(body.serviceType)) {
        return NextResponse.json({ error: 'Invalid service type' }, { status: 400 });
      }
      updates.serviceType = body.serviceType;
    }

    // Booking type
    if (body.bookingType !== undefined) {
      const validTypes = ['emergency', 'scheduled'];
      if (!validTypes.includes(body.bookingType)) {
        return NextResponse.json({ error: 'Invalid booking type' }, { status: 400 });
      }
      updates.bookingType = body.bookingType;
    }

    // Tyre details
    let tyreSizeEdit: string | null | undefined;
    let quantityEdit: number | undefined;
    if (body.tyreSizeDisplay !== undefined) {
      tyreSizeEdit = body.tyreSizeDisplay ? String(body.tyreSizeDisplay).trim() : null;
    }
    if (body.quantity !== undefined) {
      const qty = parseInt(body.quantity, 10);
      if (isNaN(qty) || qty < 1 || qty > 20) {
        return NextResponse.json({ error: 'Quantity must be between 1 and 20' }, { status: 400 });
      }
      quantityEdit = qty;
    }
    if (body.tyreSizeDisplay !== undefined || body.quantity !== undefined) {
      const snapshotEdit = applyPrimaryTyreEditToSnapshot(booking.priceSnapshot, {
        tyreSizeDisplay: tyreSizeEdit,
        quantity: quantityEdit,
      });

      if (snapshotEdit.usedCanonical && snapshotEdit.priceSnapshot) {
        updates.priceSnapshot = snapshotEdit.priceSnapshot;
        updates.tyreSizeDisplay = snapshotEdit.tyreSizeDisplay ?? tyreSizeEdit ?? null;
        if (snapshotEdit.quantity !== undefined) {
          updates.quantity = snapshotEdit.quantity;
        }
      } else {
        if (body.tyreSizeDisplay !== undefined) updates.tyreSizeDisplay = tyreSizeEdit ?? null;
        if (quantityEdit !== undefined) updates.quantity = quantityEdit;
      }
    }
    if (body.lockingNutStatus !== undefined) {
      const validLock = ['standard', 'has_key', 'no_key'];
      if (body.lockingNutStatus && !validLock.includes(body.lockingNutStatus)) {
        return NextResponse.json({ error: 'Invalid locking nut status' }, { status: 400 });
      }
      updates.lockingNutStatus = body.lockingNutStatus || null;
    }

    // Pricing (admin override)
    let pricingEdited = false;
    let requestedSubtotal: number | null = null;
    let requestedVatAmount: number | null = null;
    let requestedTotalAmount: number | null = null;

    if (body.subtotal !== undefined) {
      const sub = parseFloat(body.subtotal);
      if (isNaN(sub) || sub < 0) return NextResponse.json({ error: 'Invalid subtotal' }, { status: 400 });
      requestedSubtotal = sub;
      pricingEdited = true;
    }
    if (body.vatAmount !== undefined) {
      const vat = parseFloat(body.vatAmount);
      if (isNaN(vat) || vat !== 0) {
        return NextResponse.json({ error: 'VAT is disabled and must remain 0' }, { status: 400 });
      }
      requestedVatAmount = 0;
      pricingEdited = true;
    }
    if (body.totalAmount !== undefined) {
      const total = parseFloat(body.totalAmount);
      if (isNaN(total) || total < 0) return NextResponse.json({ error: 'Invalid total amount' }, { status: 400 });
      requestedTotalAmount = total;
      pricingEdited = true;
    }

    if (pricingEdited) {
      const currentSubtotal = toFiniteNumber(booking.subtotal, 0);
      const currentVatAmount = 0;
      const currentTotalAmount = toFiniteNumber(booking.totalAmount, 0);

      const existingAdjustment = roundMoney(currentTotalAmount - (currentSubtotal + currentVatAmount));

      const nextSubtotal = roundMoney(requestedSubtotal ?? currentSubtotal);
      const nextVatAmount = roundMoney(requestedVatAmount ?? currentVatAmount);

      const nextTotalAmount = requestedTotalAmount != null
        ? roundMoney(requestedTotalAmount)
        : roundMoney(nextSubtotal + nextVatAmount + existingAdjustment);

      if (nextSubtotal < 0) {
        return NextResponse.json({ error: 'Subtotal must be 0 or greater' }, { status: 400 });
      }
      if (nextVatAmount !== 0) {
        return NextResponse.json({ error: 'VAT is disabled and must remain 0' }, { status: 400 });
      }
      if (nextTotalAmount < 0) {
        return NextResponse.json({ error: 'Total amount must be 0 or greater' }, { status: 400 });
      }

      updates.subtotal = nextSubtotal.toFixed(2);
      updates.vatAmount = nextVatAmount.toFixed(2);
      updates.totalAmount = nextTotalAmount.toFixed(2);
      updates.priceSnapshot = buildSyncedPriceSnapshot(
        updates.priceSnapshot ?? booking.priceSnapshot,
        nextSubtotal,
        nextVatAmount,
        nextTotalAmount,
      );
    }

    const nextBookingType =
      (updates.bookingType as string | undefined) ?? booking.bookingType;
    const nextScheduledAt =
      updates.scheduledAt !== undefined
        ? (updates.scheduledAt as Date | null)
        : booking.scheduledAt;

    if (nextBookingType === 'scheduled') {
      if (!nextScheduledAt) {
        return NextResponse.json(
          {
            error: 'Scheduled bookings require a scheduled service time.',
            code: 'SCHEDULED_TIME_REQUIRED',
          },
          { status: 400 },
        );
      }

      // Check the slot only when the appointment itself is being moved.
      // Checked on every save, a booking whose slot had already started (or
      // an off-grid time staff agreed by phone) could no longer be edited at
      // all: not its phone number, address or price.
      const scheduleChanged =
        nextBookingType !== booking.bookingType ||
        new Date(nextScheduledAt).getTime() !== (booking.scheduledAt?.getTime() ?? null);

      if (scheduleChanged) {
        const slotValidation = await validateScheduledSlotForBooking(nextScheduledAt, {
          excludeBookingId: booking.id,
        });

        if (!slotValidation.ok) {
          return NextResponse.json(
            {
              error: slotValidation.message,
              code: slotValidation.code,
            },
            { status: 409 },
          );
        }
      }
    }

    if (body.bookingType === 'emergency' && body.scheduledAt === undefined && booking.scheduledAt) {
      updates.scheduledAt = null;
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
    }

    // Block restricted fields when driver is active (en_route/arrived/in_progress)
    // unless explicitly confirmed
    const restrictedEdited = Object.keys(updates).filter((k) => k !== 'updatedAt' && RESTRICTED_AFTER_ACCEPT.has(k));
    if (driverActive && restrictedEdited.length > 0 && !body.confirmRestricted) {
      return NextResponse.json(
        { error: `Driver is ${currentStatus}. Editing ${restrictedEdited.join(', ')} requires confirmation.`, requiresConfirmation: true, restrictedFields: restrictedEdited },
        { status: 409 }
      );
    }

    updates.updatedAt = new Date();

    await applyBookingEditAndSyncInvoices(booking.id, updates, {
      actorUserId: session.user.id, expectedUpdatedAt: booking.updatedAt, reason: 'web_booking_edit',
    });

    // Log the edit in status history as a note
    const editedFieldList = Object.keys(updates).filter((k) => k !== 'updatedAt');
    const editedFields = editedFieldList.join(', ');
    await db.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: booking.status,
      toStatus: booking.status,
      actorUserId: session.user.id,
      actorRole: 'admin',
      note: `Booking edited: ${editedFields}`,
    });

    const importantEditFields = new Set([
      'addressLine',
      'scheduledAt',
      'serviceType',
      'bookingType',
      'tyreSizeDisplay',
      'quantity',
      'subtotal',
      'vatAmount',
      'totalAmount',
      'priceSnapshot',
    ]);

    const importantUpdate = editedFieldList.some((field) => importantEditFields.has(field));

    createAdminNotification({
      type: 'booking.updated',
      title: 'Booking Updated',
      body: `Booking ${booking.refNumber} edited: ${editedFields}`,
      entityType: 'booking',
      entityId: booking.id,
      link: `/admin/bookings/${booking.refNumber}`,
      severity: importantUpdate ? 'warning' : 'info',
      createdBy: session.user.id,
      metadata: {
        refNumber: booking.refNumber,
        bookingType: booking.bookingType,
        serviceType: booking.serviceType,
        scheduledAt: booking.scheduledAt ? booking.scheduledAt.toISOString() : null,
        customerName: updates.customerName ? String(updates.customerName) : booking.customerName,
        customerPhone: updates.customerPhone ? String(updates.customerPhone) : booking.customerPhone,
        statusFrom: booking.status,
        statusTo: booking.status,
        updateType: 'admin_update',
        important: importantUpdate,
        adminPath: `/admin/bookings/${booking.refNumber}`,
        editedFields: editedFieldList,
      },
    }).catch((notificationErr) => {
      console.error('Failed to create admin booking update notification:', notificationErr);
    });

    // A moved appointment is told to the customer and the driver.
    await notifyIfRescheduled({ booking, updates });

    // Notify assigned driver of changes if driver has been assigned
    if (booking.driverId && (driverAccepted || driverActive)) {
      try {
        const [driver] = await db.select().from(drivers).where(eq(drivers.id, booking.driverId)).limit(1);
        if (driver?.userId) {
          const [driverUser] = await db.select().from(users).where(eq(users.id, driver.userId)).limit(1);
          if (driverUser?.email) {
            const emailData = jobUpdated({
              driverName: driverUser.name || 'Driver',
              refNumber: booking.refNumber,
              changedFields: editedFields,
              customerAddress: (updates.addressLine as string) || booking.addressLine,
              customerPhone: (updates.customerPhone as string) || booking.customerPhone,
            });
            await createNotificationAndSend({
              to: driverUser.email,
              subject: emailData.subject,
              html: emailData.html,
              type: 'job-updated',
              userId: driver.userId,
              bookingId: booking.id,
            });
          }
        }
      } catch (emailErr) {
        console.error('Failed to notify driver of booking edit:', emailErr);
      }
    }

    return NextResponse.json({ success: true, updatedFields: editedFields });
  } catch (error) {
    if (error instanceof InvoiceDomainError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('Admin booking update error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// GET /api/admin/bookings/[ref] — fetch full booking detail (mobile-compatible)
export async function GET(request: NextRequest, { params }: Props) {
  try {
    await requireAdminMobile(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { ref } = await params;

  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.refNumber, ref))
    .limit(1);

  if (!booking) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const tyres = await db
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
    .where(eq(bookingTyres.bookingId, booking.id));

  const statusHistory = await db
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
    .orderBy(desc(bookingStatusHistory.createdAt));

  let assignedDriver = null;
  if (booking.driverId) {
    const [driver] = await db
      .select({
        id: drivers.id,
        name: users.name,
        email: users.email,
        phone: users.phone,
        isOnline: drivers.isOnline,
        status: drivers.status,
        currentLat: drivers.currentLat,
        currentLng: drivers.currentLng,
        locationAt: drivers.locationAt,
      })
      .from(drivers)
      .innerJoin(users, eq(drivers.userId, users.id))
      .where(eq(drivers.id, booking.driverId))
      .limit(1);
    assignedDriver = driver
      ? {
          ...driver,
          currentLat: driver.currentLat?.toString() ?? null,
          currentLng: driver.currentLng?.toString() ?? null,
          locationAt: driver.locationAt?.toISOString() ?? null,
        }
      : null;
  }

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
  const tyreRows = tyres.map((t) => ({
    brand: t.brand,
    pattern: t.pattern,
    sizeDisplay: t.sizeDisplay,
    width: t.width,
    aspect: t.aspect,
    rim: t.rim,
    quantity: t.quantity,
    unitPrice: t.unitPrice.toString(),
    service: t.service,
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
      id: booking.id,
      refNumber: booking.refNumber,
      status: booking.status,
      bookingType: booking.bookingType,
      serviceType: booking.serviceType,
      addressLine: booking.addressLine,
      lat: booking.lat.toString(),
      lng: booking.lng.toString(),
      distanceMiles: booking.distanceMiles?.toString() ?? null,
      distanceSource: booking.distanceSource ?? null,
      quantity: tyreQuantity,
      tyreSizeDisplay: tyreDisplay.lines[0]?.size ?? booking.tyreSizeDisplay,
      tyreLines: tyreDisplay.lines,
      tyreDisplayLines: tyreDisplay.lines.map(formatTyreDisplayLine),
      tyreLineSource: tyreDisplay.source,
      vehicleReg: booking.vehicleReg,
      vehicleMake: booking.vehicleMake,
      vehicleModel: booking.vehicleModel,
      tyrePhotoUrl: booking.tyrePhotoUrl,
      lockingNutStatus: booking.lockingNutStatus,
      customerName: booking.customerName,
      customerEmail: booking.customerEmail,
      customerPhone: booking.customerPhone,
      scheduledAt: booking.scheduledAt?.toISOString() ?? null,
      priceSnapshot: booking.priceSnapshot,
      subtotal: booking.subtotal.toString(),
      vatAmount: booking.vatAmount.toString(),
      totalAmount: booking.totalAmount.toString(),
      stripePiId: booking.stripePiId,
      notes: booking.notes,
      paymentType: booking.paymentType,
      utmSource: booking.utmSource ?? null,
      utmMedium: booking.utmMedium ?? null,
      utmCampaign: booking.utmCampaign ?? null,
      utmTerm: booking.utmTerm ?? null,
      utmContent: booking.utmContent ?? null,
      gclid: booking.gclid ?? null,
      landingPage: booking.landingPage ?? null,
      referrer: booking.referrer ?? null,
      createdAt: booking.createdAt?.toISOString() ?? null,
      assignedAt: booking.assignedAt?.toISOString() ?? null,
      acceptedAt: booking.acceptedAt?.toISOString() ?? null,
      acceptanceDeadline: booking.acceptanceDeadline?.toISOString() ?? null,
      enRouteAt: booking.enRouteAt?.toISOString() ?? null,
      arrivedAt: booking.arrivedAt?.toISOString() ?? null,
      inProgressAt: booking.inProgressAt?.toISOString() ?? null,
      completedAt: booking.completedAt?.toISOString() ?? null,
    },
    tyres: tyres.map((t) => ({
      id: t.id,
      quantity: t.quantity,
      unitPrice: t.unitPrice.toString(),
      service: t.service,
      brand: t.brand,
      pattern: t.pattern,
      sizeDisplay: t.sizeDisplay,
      width: t.width,
      aspect: t.aspect,
      rim: t.rim,
    })),
    bookingInformation,
    statusHistory: timeline,
    assignedDriver,
    paymentSummary,
    driverSituation,
  });
}

// PATCH /api/admin/bookings/[ref] — change booking status (admin override)
export async function PATCH(request: NextRequest, { params }: Props) {
  try {
    const session = await requireAdmin();
    const { ref } = await params;
    const body = await request.json();
    const { status: newStatus, note } = body;

    if (!newStatus) {
      return NextResponse.json({ error: 'Status is required' }, { status: 400 });
    }

    // Fetch booking
    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.refNumber, ref))
      .limit(1);

    if (!booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }

    const currentStatus = booking.status as BookingStatus;

    // Admin can force transitions that are normally valid
    // Plus admin can cancel from most statuses and advance through workflow
    const adminAllowed = [
      ...getValidNextStates(currentStatus),
      // Admin can cancel from any non-terminal status
      ...(
        !['completed', 'cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending'].includes(currentStatus)
          ? ['cancelled' as BookingStatus]
          : []
      ),
    ];

    if (!adminAllowed.includes(newStatus as BookingStatus)) {
      return NextResponse.json(
        {
          error: `Cannot transition from '${currentStatus}' to '${newStatus}'`,
          validTransitions: adminAllowed,
        },
        { status: 400 },
      );
    }

    const manualStatus = await guardManualStatus(booking.id, String(newStatus));
    if (!manualStatus.ok) {
      return NextResponse.json({ error: manualStatus.error }, { status: manualStatus.status });
    }

    // Require cancellation reason
    if (newStatus === 'cancelled' && (!note || !note.trim())) {
      return NextResponse.json({ error: 'Cancellation reason is required' }, { status: 400 });
    }

    if (newStatus === 'cancelled') {
      const guard = await guardAdminCancellation(booking);
      if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status });
    }

    // Use state machine for normal transitions, manual for admin overrides
    if (isValidTransition(currentStatus, newStatus as BookingStatus)) {
      const result = await executeTransition(
        booking.id,
        newStatus as BookingStatus,
        { userId: session.user.id, role: 'admin' },
        note || `Status changed by admin`,
      );
      if (!result.success) {
        return NextResponse.json({ error: result.error }, { status: 400 });
      }
    } else {
      // Admin override (e.g., direct cancel)
      const changed = await overrideBookingStatus({
        bookingId: booking.id,
        fromStatus: currentStatus,
        toStatus: newStatus,
        actorUserId: session.user.id,
        note: note || `Admin override: status changed`,
      });
      if (!changed) {
        return NextResponse.json(
          { error: 'The booking changed while this update was being made. Refresh and try again.' },
          { status: 409 },
        );
      }
    }

    if (newStatus === 'completed' && !booking.completedAt) {
      await db.update(bookings).set({ completedAt: new Date() })
        .where(and(eq(bookings.id, booking.id), eq(bookings.status, 'completed')));
    }

    // Restore stock on cancellation
    if (newStatus === 'cancelled') {
      const stockResult = await restoreBookingStock({
        bookingId: booking.id,
        reason: 'cancel',
        actor: 'admin',
        actorUserId: session.user.id,
        note: `Booking ${booking.refNumber} cancelled: stock restored`,
      });
      if (!stockResult.success) {
        console.error('[cancel] stock restore failed:', stockResult.error);
      }
    }

    // "Refund pending" chosen by hand is a cancelled job too: its tyres go back.
    if (newStatus === 'cancelled_refund_pending') {
      await restoreStockForClosedBooking({
        bookingId: booking.id,
        refNumber: booking.refNumber,
        actorUserId: session.user.id,
      });
    }

    if (newStatus === 'paid') {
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
          note: typeof note === 'string' ? note : null,
          previousStatus: currentStatus,
        },
      });
      try {
        await synchronizeBookingInvoices(booking.id, { actorUserId: session.user.id, reason: 'admin_payment_confirmed' });
      } catch (syncError) {
        // Payment evidence is already committed. Read/PDF generation heals a
        // failed sync; do not ask the administrator to repeat a payment action.
        console.error('Invoice sync after confirmed admin payment failed:', syncError);
      }
    }

    // Admin notification for status change
    await createAdminNotification({
      type: newStatus === 'cancelled' ? 'booking.cancelled' : 'booking.updated',
      title: newStatus === 'cancelled' ? 'Booking Cancelled' : `Booking ${newStatus}`,
      body: `Booking ${booking.refNumber} status changed to ${newStatus}`,
      entityType: 'booking',
      entityId: booking.id,
      link: `/admin/bookings/${booking.refNumber}`,
      severity: newStatus === 'cancelled' ? 'warning' : 'info',
      metadata: {
        refNumber: booking.refNumber,
        bookingType: booking.bookingType,
        serviceType: booking.serviceType,
        scheduledAt: booking.scheduledAt ? booking.scheduledAt.toISOString() : null,
        customerName: booking.customerName,
        customerPhone: booking.customerPhone,
        statusFrom: currentStatus,
        statusTo: newStatus,
        reason: typeof note === 'string' ? note : undefined,
        updateType: 'status_change',
        important: true,
        adminPath: `/admin/bookings/${booking.refNumber}`,
      },
    });

    // Send cancellation email to customer
    if (newStatus === 'cancelled' && booking.customerEmail) {
      try {
        const { subject, html, sender } = bookingCancelled({
          customerName: booking.customerName ?? 'Customer',
          refNumber: booking.refNumber,
          reason: note || undefined,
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
      } catch (emailErr) {
        console.error('Failed to send cancellation email:', emailErr);
      }

      // Notify assigned driver of cancellation: a push now, and the email below.
      await notifyDriverJobRemoved({
        driverId: booking.driverId,
        bookingId: booking.id,
        refNumber: booking.refNumber,
        addressLine: booking.addressLine,
        kind: 'cancelled',
        reason: typeof note === 'string' ? note : null,
      });
      if (booking.driverId) {
        try {
          const [driver] = await db.select().from(drivers).where(eq(drivers.id, booking.driverId)).limit(1);
          if (driver?.userId) {
            const [driverUser] = await db.select().from(users).where(eq(users.id, driver.userId)).limit(1);
            if (driverUser?.email) {
              const emailData = jobCancelled({
                driverName: driverUser.name || 'Driver',
                refNumber: booking.refNumber,
                customerAddress: booking.addressLine,
                reason: note || undefined,
              });
              await createNotificationAndSend({
                to: driverUser.email,
                subject: emailData.subject,
                html: emailData.html,
                type: 'job-cancelled',
                userId: driver.userId,
                bookingId: booking.id,
              });
            }
          }
        } catch (emailErr) {
          console.error('Failed to send cancellation email to driver:', emailErr);
        }
      }
    }

    await notifyCustomerBookingStatus({
      bookingId: booking.id,
      status: newStatus,
    });

    return NextResponse.json({ success: true, previousStatus: currentStatus, newStatus });
  } catch (error) {
    console.error('Admin booking status change error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
