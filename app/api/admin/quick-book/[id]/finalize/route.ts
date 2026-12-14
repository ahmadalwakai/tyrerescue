import { NextResponse } from 'next/server';
import { QuickBookWorkspaceError, resolveQuickBookWorkspace, withQuickBookWorkspace } from '@/lib/quick-book-workspace';
import { withCustomerTyreReport } from '@/lib/location-share/customer-tyre-size';
import { buildCustomerBookingTrackingUrl } from '@/lib/customer-booking-access';
import { getAppOrigin, getOutboundUrl } from '@/lib/config/site';
import { requireAdminMobile } from '@/lib/auth';
import { db } from '@/lib/db';
import {
  quickBookings,
  bookings,
  bookingTyres,
  bookingStatusHistory,
  invoices,
  invoiceItems,
  payments,
  tyreProducts,
} from '@/lib/db/schema';
import { eq, sql } from 'drizzle-orm';
import { createWithInvoiceNumber, lockInvoiceNumbering } from '@/lib/invoices/invoice-number';
import { QuickBookScheduleError, resolveQuickBookSchedule, resolveQuickBookPricingContext, validateQuickBookSchedule, type QuickBookSchedule } from '@/lib/quick-book-schedule';
import { generateRefNumber } from '@/lib/utils';
import {
  calculateQuickBookPricing,
  extractQuickBookTyreLineSelections,
  extractQuickBookTyreSnapshot,
  QuickBookPricingError,
  type QuickBookTyreLineInput,
  type QuickBookServiceType,
} from '@/lib/quick-book-pricing';
import type { PricingContext } from '@/lib/pricing-engine';
import { v4 as uuidv4 } from 'uuid';
import { createAdminNotification } from '@/lib/notifications';
import { sendUrgentBookingTopicPush } from '@/lib/notifications/urgent-booking-push';
import { createCheckoutSession, getStripePaymentSource, retireBookingStripePayment, StripePaymentConflict } from '@/lib/stripe';
import { resolveDistance } from '@/lib/mapbox';
import { loadAvailableDriverDistanceCandidates } from '@/lib/driver-distance-candidates';
import { GARAGE_ADDRESS } from '@/lib/garage';
import { commitReservationsForBooking } from '@/lib/inventory/stock-service';
import { settleBookingStock } from '@/lib/inventory/booking-stock-settlement';
import { ensureTrackingSession } from '@/lib/tracking-session';
import { getWeatherPricingContext, type WeatherPricingContext } from '@/lib/weather';
import { validateRecipientEmail } from '@/lib/email/validate-recipient';
import { sendBookingEmailOnce } from '@/lib/email/resend';
import { bookingConfirmed } from '@/lib/email/templates';
import type { CustomerEmailMode } from '@/app/api/admin/quick-book/route';
import { recordPaymentEvent } from '@/lib/payments/payment-summary';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';
import { drizzle } from 'drizzle-orm/neon-serverless';

const SERVICE_MAP: Record<string, string> = {
  fit: 'tyre_replacement',
  repair: 'puncture_repair',
  assess: 'locking_nut_removal',
  locking_nut: 'locking_nut_removal',
};

// عنوان احتياطي لعملاء walk-in الذين لا يملكون بريدًا إلكترونيًا حقيقيًا
// يُستخدم فقط لإلزامية حقل customer_email في قاعدة البيانات — لا يُرسَل إليه بريد أبدًا
const WALK_IN_DB_EMAIL = 'phone-booking@tyrerescue.uk';

const COMPANY = {
  name: 'Tyre Rescue',
  address: GARAGE_ADDRESS,
  phone: '0333 015 2519',
  email: 'support@tyrerescue.uk',
};

const MIN_STRIPE_CHECKOUT_AMOUNT_PENCE = 30;

class FinalizeCheckoutError extends Error {
  constructor(message: string, public readonly code: string, public readonly status: number) { super(message); }
}

function formatPence(amountPence: number): string {
  return `£${(amountPence / 100).toFixed(2)}`;
}

function readVehicleSnapshot(value: unknown): {
  registrationNumber: string;
  make: string;
  model: string | null;
} | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const registrationNumber =
    typeof record.registrationNumber === 'string'
      ? record.registrationNumber.trim().toUpperCase().replace(/\s+/g, '')
      : '';
  const make = typeof record.make === 'string' ? record.make.trim() : '';
  const model = typeof record.model === 'string' && record.model.trim() ? record.model.trim() : null;
  if (!registrationNumber || !make) return null;
  return { registrationNumber, make, model };
}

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
  const executor = drizzle(lockClient);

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

  // Load the quick booking
  const [qb] = await db
    .select()
    .from(quickBookings)
    .where(eq(quickBookings.id, id))
    .limit(1);

  if (!qb) {
    return NextResponse.json({ error: 'Quick booking not found' }, { status: 404 });
  }

  if (qb.bookingId) {
    return NextResponse.json(
      { error: 'Already finalized', bookingId: qb.bookingId },
      { status: 409 }
    );
  }

  let schedule: QuickBookSchedule;
  let workspace;
  try { workspace = resolveQuickBookWorkspace(request, qb.priceBreakdown); }
  catch (error) {
    if (error instanceof QuickBookWorkspaceError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    throw error;
  }
  let selectedSlot: { slotId: string } | null;
  try {
    schedule = resolveQuickBookSchedule({}, qb.priceBreakdown);
    if (bodyTiming) {
      const requested = resolveQuickBookSchedule(bodyTiming, qb.priceBreakdown);
      if (requested.bookingType !== schedule.bookingType || requested.scheduledAt !== schedule.scheduledAt) {
        throw new QuickBookScheduleError('The booking time changed. Refresh the price and review it before saving.', 'BOOKING_TIMING_CHANGED', 409);
      }
    }
    if (schedule.bookingType === 'scheduled' && (bodyTiming?.bookingType !== 'scheduled' || !bodyTiming.scheduledAt)) {
      throw new QuickBookScheduleError('Review the scheduled date and time in an updated app before saving.', 'BOOKING_TIMING_REQUIRED', 409);
    }
    selectedSlot = await validateQuickBookSchedule(schedule);
  } catch (error) {
    if (error instanceof QuickBookScheduleError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    throw error;
  }

  // Must have location to finalize
  if (!qb.locationLat || !qb.locationLng) {
    return NextResponse.json(
      { error: 'Location required before finalizing' },
      { status: 400 }
    );
  }

  // التحقق من البريد الإلكتروني إذا طُلب إرسال تأكيد للعميل
  let confirmedCustomerEmail: string | null = null;
  if (customerEmailMode === 'send_customer_confirmation') {
    const emailCheck = validateRecipientEmail(qb.customerEmail);
    if (!emailCheck.ok) {
      return NextResponse.json(
        { error: `Cannot send confirmation: ${emailCheck.reason}. Update the customer email and try again.` },
        { status: 400 },
      );
    }
    confirmedCustomerEmail = emailCheck.email;
  }

  const lat = Number(qb.locationLat);
  const lng = Number(qb.locationLng);

  const fallbackDistanceKm = qb.distanceKm ? Number(qb.distanceKm) : NaN;
  let resolvedServiceDistanceMiles = Number.isFinite(fallbackDistanceKm)
    ? fallbackDistanceKm * 0.621371
    : 5;
  let resolvedPricingDistanceMiles = resolvedServiceDistanceMiles;
  let resolvedDistanceSource: 'driver' | 'garage' = 'garage';
  let resolvedDurationMinutes: number | null = null;
  let resolvedPricingDurationMinutes: number | null = null;
  let resolvedGarageDistanceMiles: number | null = null;
  let resolvedPricingDistanceSource: 'driver' | 'garage' | 'garage_floor' = 'garage';
  let resolvedDistanceFloorApplied = false;
  let usedFreshDistanceResult = false;

  try {
    const driverCandidates = schedule.bookingType === 'scheduled' ? [] : await loadAvailableDriverDistanceCandidates();
    const distanceResult = await resolveDistance({ lat, lng }, driverCandidates);
    resolvedServiceDistanceMiles = distanceResult.distanceMiles;
    resolvedPricingDistanceMiles = distanceResult.pricingDistanceMiles;
    resolvedDistanceSource = distanceResult.distanceSource;
    resolvedDurationMinutes = distanceResult.durationMinutes ?? null;
    resolvedPricingDurationMinutes = distanceResult.distanceFloorApplied
      ? distanceResult.garageDurationMinutes ?? distanceResult.durationMinutes ?? null
      : distanceResult.durationMinutes ?? null;
    resolvedGarageDistanceMiles = distanceResult.garageDistanceMiles;
    resolvedPricingDistanceSource = distanceResult.pricingDistanceSource;
    resolvedDistanceFloorApplied = distanceResult.distanceFloorApplied;
    usedFreshDistanceResult = true;
  } catch (distanceError) {
    console.error('[quick-book:finalize] distance resolution fallback', distanceError);
  }

  const quickBreakdown = qb.priceBreakdown as Record<string, unknown> | null;
  const vehicleSnapshot = readVehicleSnapshot(quickBreakdown?.vehicle);
  if (
    !usedFreshDistanceResult &&
    typeof quickBreakdown?.pricingDistanceMiles === 'number' &&
    Number.isFinite(quickBreakdown.pricingDistanceMiles)
  ) {
    resolvedPricingDistanceMiles = quickBreakdown.pricingDistanceMiles;
  }
  if (resolvedDurationMinutes == null) {
    const existingEta = (quickBreakdown?.serviceOrigin as { etaMinutes?: unknown } | undefined)?.etaMinutes;
    resolvedDurationMinutes = typeof existingEta === 'number' && Number.isFinite(existingEta)
      ? existingEta
      : null;
  }
  if (resolvedPricingDurationMinutes == null) {
    resolvedPricingDurationMinutes =
      typeof quickBreakdown?.pricingDurationMinutes === 'number' && Number.isFinite(quickBreakdown.pricingDurationMinutes)
        ? quickBreakdown.pricingDurationMinutes
        : resolvedDurationMinutes;
  }
  if (resolvedGarageDistanceMiles == null) {
    resolvedGarageDistanceMiles =
      typeof quickBreakdown?.garageDistanceMiles === 'number' && Number.isFinite(quickBreakdown.garageDistanceMiles)
        ? quickBreakdown.garageDistanceMiles
        : null;
  }
  if (!usedFreshDistanceResult) {
    if (
      quickBreakdown?.pricingDistanceSource === 'driver' ||
      quickBreakdown?.pricingDistanceSource === 'garage' ||
      quickBreakdown?.pricingDistanceSource === 'garage_floor'
    ) {
      resolvedPricingDistanceSource = quickBreakdown.pricingDistanceSource as 'driver' | 'garage' | 'garage_floor';
    }
    if (typeof quickBreakdown?.distanceFloorApplied === 'boolean') {
      resolvedDistanceFloorApplied = quickBreakdown.distanceFloorApplied;
    }
  }

  let weatherContext: WeatherPricingContext | null = null;
  try {
    weatherContext = schedule.bookingType === 'scheduled' ? null : await getWeatherPricingContext({
      latitude: lat,
      longitude: lng,
    });
  } catch {
    weatherContext = null;
  }
  const pricingContext: PricingContext = resolveQuickBookPricingContext(schedule,
    typeof quickBreakdown?.pricingContext === 'string' ? quickBreakdown.pricingContext as PricingContext : undefined);
  const adminDistanceLimitMiles =
    typeof quickBreakdown?.adminDistanceLimitMiles === 'number' && Number.isFinite(quickBreakdown.adminDistanceLimitMiles)
      ? quickBreakdown.adminDistanceLimitMiles
      : undefined;

  const resolvedDistanceKm = Math.round(resolvedServiceDistanceMiles * 1.60934 * 100) / 100;

  const serviceType = qb.serviceType as QuickBookServiceType;
  const isServiceOnly = serviceType === 'assess' || serviceType === 'locking_nut';
  const quantity = isServiceOnly ? 1 : qb.tyreCount ?? 1;
  const storedTyreLineSelections = extractQuickBookTyreLineSelections({ priceBreakdown: qb.priceBreakdown });
  const fallbackTyreLines: QuickBookTyreLineInput[] = isServiceOnly
    ? []
    : bodyTyreLines !== null
    ? bodyTyreLines
    : storedTyreLineSelections.length > 0
    ? storedTyreLineSelections.map((line, index) => ({
        id: line.id || `tyre-${index + 1}`,
        size: line.normalizedSize ?? line.sizeDisplay ?? line.requestedSize,
        quantity: line.quantity,
        axle: line.axle ?? null,
        loadIndex: line.loadIndex ?? null,
        speedIndex: line.speedIndex ?? null,
        runFlat: line.runFlat ?? null,
        xl: line.xl ?? null,
        commercial: line.commercial ?? null,
        brand: line.brand,
        pattern: line.pattern,
        season: line.season ?? null,
        source: line.source ?? null,
        price: line.unitPrice,
      }))
    : qb.tyreSize
    ? [{ id: 'tyre-1', size: qb.tyreSize, quantity }]
    : [];
  const totalQuantity = fallbackTyreLines.reduce((sum, line) => sum + line.quantity, 0) || quantity;
  const primaryTyreSizeDisplay = isServiceOnly ? null : fallbackTyreLines[0]?.size ?? qb.tyreSize ?? null;

  const selectedTyreSnapshot = extractQuickBookTyreSnapshot({
    selectedTyreProductId: qb.selectedTyreProductId,
    selectedTyreUnitPrice: qb.selectedTyreUnitPrice,
    selectedTyreBrand: qb.selectedTyreBrand,
    selectedTyrePattern: qb.selectedTyrePattern,
    selectedTyreSizeDisplay: qb.tyreSize,
  });

  if (qb.selectedTyreProductId && !qb.selectedTyreUnitPrice) {
    return NextResponse.json(
      { error: 'Selected tyre product is missing a price snapshot' },
      { status: 400 }
    );
  }

  if (serviceType === 'fit' && !selectedTyreSnapshot && storedTyreLineSelections.length === 0) {
    return NextResponse.json(
      { error: 'Cannot finalize fit booking without a selected tyre product' },
      { status: 400 }
    );
  }

  let priced: Awaited<ReturnType<typeof calculateQuickBookPricing>>;
  try {
    priced = await calculateQuickBookPricing({
      serviceType,
      bookingDate: schedule.scheduledAt ? new Date(schedule.scheduledAt) : undefined,
      tyreSize: qb.tyreSize ?? null,
      tyreCount: totalQuantity,
      tyreLines: fallbackTyreLines,
      distanceMiles: resolvedPricingDistanceMiles,
      selectedTyreSnapshot: storedTyreLineSelections.length > 0 ? null : selectedTyreSnapshot,
      selectedTyreSnapshots: storedTyreLineSelections,
      resolveTyreFromSize: false,
      requireTyreForFit: serviceType === 'fit',
      adminAdjustmentAmount: Number(qb.adminAdjustmentAmount ?? 0),
      adminAdjustmentReason: qb.adminAdjustmentReason,
      adminDistanceLimitMiles,
      pricingContext,
      durationMinutes: schedule.bookingType === 'scheduled' ? null : resolvedPricingDurationMinutes,
      weatherContext,
    });
  } catch (error) {
    if (error instanceof QuickBookPricingError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('[quick-book:finalize] pricing error', error);
    return NextResponse.json({ error: 'Failed to calculate pricing' }, { status: 500 });
  }

  for (const selection of priced.tyreLineSelections) {
    const [existingTyre] = await db
      .select({ id: tyreProducts.id })
      .from(tyreProducts)
      .where(eq(tyreProducts.id, selection.productId))
      .limit(1);

    if (!existingTyre) {
      return NextResponse.json(
        { error: 'Selected tyre product no longer exists' },
        { status: 400 }
      );
    }
  }

  // The customer's tyre answer stays on the quote: a cancelled finalize reopens it.
  const breakdown = withCustomerTyreReport(withQuickBookWorkspace({
    ...priced.breakdown,
    ...schedule,
    pricingContext,
    tyreLines: priced.tyreLineSelections,
    ...(vehicleSnapshot ? { vehicle: vehicleSnapshot } : {}),
    ...(adminDistanceLimitMiles != null ? { adminDistanceLimitMiles } : {}),
    serviceDistanceMiles: resolvedServiceDistanceMiles,
    pricingDistanceMiles: priced.breakdown.distanceMiles,
    pricingDurationMinutes: resolvedPricingDurationMinutes,
    garageDistanceMiles: resolvedGarageDistanceMiles,
    pricingDistanceSource: resolvedPricingDistanceSource,
    distanceFloorApplied: resolvedDistanceFloorApplied,
  }, workspace), qb.priceBreakdown);
  const tyreSummaryLines = priced.tyreLineSelections.length > 0
    ? priced.tyreLineSelections.map((line) => {
        const size = line.sizeDisplay ?? line.normalizedSize ?? line.requestedSize ?? 'Tyre';
        return `${size} tyre x${line.quantity}`;
      })
    : fallbackTyreLines.map((line) => `${line.size ?? 'Tyre'} tyre x${line.quantity}`);
  const tyreSummary = tyreSummaryLines.length > 0
    ? tyreSummaryLines.join(', ')
    : `${SERVICE_MAP[serviceType] || 'Tyre service'} x${totalQuantity}`;

  const refNumber = generateRefNumber();
  const bookingId = uuidv4();

  // يُستخدم عنوان walk-in فقط لتلبية إلزامية العمود في قاعدة البيانات
  // لا يُرسَل إليه بريد إلكتروني في أي حال
  const dbCustomerEmail = qb.customerEmail || WALK_IN_DB_EMAIL;

  const addressLine = qb.locationAddress || qb.locationPostcode || `${lat}, ${lng}`;

  const initialStatus = 'awaiting_payment';
  let checkoutUrl: string | null = null;
  let checkoutSessionId: string | null = null;
  let checkoutPaymentIntentId: string | null = null;
  let checkoutExpiresAt: Date | null = null;

  const totalInPence = Math.round(breakdown.total * 100);
  const depositAmountPence = paymentMethod === 'deposit' ? Math.round(totalInPence * depositPercent) : null;
  const remainingBalancePence = depositAmountPence ? totalInPence - depositAmountPence : null;

  if (!Number.isFinite(totalInPence) || totalInPence <= 0) {
    return NextResponse.json(
      {
        error: 'Quote total must be greater than zero before finalizing.',
        code: 'INVALID_PAYMENT_AMOUNT',
        amountPence: Number.isFinite(totalInPence) ? totalInPence : null,
      },
      { status: 400 },
    );
  }

  if (
    (paymentMethod === 'stripe' || paymentMethod === 'deposit') &&
    totalInPence < MIN_STRIPE_CHECKOUT_AMOUNT_PENCE
  ) {
    return NextResponse.json(
      {
        error: `Payment links need a quote of at least ${formatPence(MIN_STRIPE_CHECKOUT_AMOUNT_PENCE)}. Current quote is ${formatPence(totalInPence)}.`,
        code: 'PAYMENT_AMOUNT_TOO_LOW',
        amountPence: totalInPence,
        minimumAmountPence: MIN_STRIPE_CHECKOUT_AMOUNT_PENCE,
      },
      { status: 400 },
    );
  }

  if (
    paymentMethod === 'deposit' &&
    depositAmountPence != null &&
    depositAmountPence < MIN_STRIPE_CHECKOUT_AMOUNT_PENCE
  ) {
    return NextResponse.json(
      {
        error: `Deposit payment links need a deposit of at least ${formatPence(MIN_STRIPE_CHECKOUT_AMOUNT_PENCE)}. Current deposit is ${formatPence(depositAmountPence)}.`,
        code: 'DEPOSIT_AMOUNT_TOO_LOW',
        amountPence: depositAmountPence,
        minimumAmountPence: MIN_STRIPE_CHECKOUT_AMOUNT_PENCE,
      },
      { status: 400 },
    );
  }

  // Allocated inside the booking transaction, under the shared numbering lock.
  let invoiceNumber: string | null = null;
  const issueDate = new Date();
  const dueDate = new Date(issueDate.getTime() + 7 * 24 * 60 * 60 * 1000);

  const invoiceItemsData = breakdown.lineItems
    .filter((line) => line.type !== 'subtotal' && line.type !== 'vat' && line.type !== 'total')
    .map((line) => ({
      description: line.label,
      quantity: line.quantity ?? 1,
      unitPrice: line.unitPrice ?? line.amount,
      totalPrice: line.amount,
    }));

  const invoiceStatus = 'issued';
  const statusNote = paymentMethod === 'stripe'
    ? 'Quick booking finalized by admin — awaiting Stripe payment'
    : paymentMethod === 'deposit'
    ? 'Quick booking finalized by admin — awaiting deposit payment'
    : 'Quick booking finalized by admin — cash to collect on arrival';

  const prepareCheckout = async () => {
    if (paymentMethod !== 'stripe') return;
    try {
      const baseUrl = getAppOrigin();
      const checkout = await createCheckoutSession(breakdown.total, {
        bookingId, refNumber, customerEmail: dbCustomerEmail, source: getStripePaymentSource(request),
      }, {
        successUrl: `${baseUrl}/admin/bookings/${refNumber}?stripe=success`,
        cancelUrl: `${baseUrl}/admin/bookings/${refNumber}?stripe=cancelled`,
      });
      checkoutUrl = checkout.checkoutUrl;
      checkoutSessionId = checkout.sessionId;
      checkoutPaymentIntentId = checkout.paymentIntentId;
      checkoutExpiresAt = checkout.expiresAt;
      if (checkout.amountInPence !== totalInPence) throw new FinalizeCheckoutError('Payment amount mismatch', 'PAYMENT_AMOUNT_MISMATCH', 500);
    } catch (error) {
      if (error instanceof FinalizeCheckoutError) throw error;
      console.error('[quick-book:finalize] Stripe checkout failed', error);
      throw new FinalizeCheckoutError('Stripe could not create the payment link. Check the quote amount and Stripe configuration, then try again.', 'STRIPE_CHECKOUT_FAILED', 502);
    }
  };

  type BookingWriteExecutor = Pick<typeof executor, 'insert' | 'update' | 'execute' | 'transaction'>;

  const persistFinalizeWrites = async (executor: BookingWriteExecutor) => {
    await executor.insert(bookings).values({
      id: bookingId,
      refNumber,
      sourceApp: workspace.app,
      sourceLabel: workspace.label,
      userId: null,
      status: initialStatus,
      paymentType: paymentMethod,
      depositAmountPence,
      remainingBalancePence,
      bookingType: schedule.bookingType,
      serviceType: SERVICE_MAP[serviceType] || 'puncture_repair',
      addressLine,
      lat: String(lat),
      lng: String(lng),
      distanceMiles: resolvedPricingDistanceMiles.toFixed(2),
      distanceSource: resolvedDistanceSource,
      quantity: totalQuantity,
      tyreSizeDisplay: primaryTyreSizeDisplay,
      vehicleReg: vehicleSnapshot?.registrationNumber ?? null,
      vehicleMake: vehicleSnapshot?.make ?? null,
      vehicleModel: vehicleSnapshot?.model ?? null,
      tyrePhotoUrl: null,
      customerName: qb.customerName,
      customerEmail: dbCustomerEmail,
      customerPhone: qb.customerPhone,
      scheduledAt: schedule.scheduledAt ? new Date(schedule.scheduledAt) : null,
      priceSnapshot: breakdown,
      subtotal: breakdown.subtotal.toFixed(2),
      vatAmount: breakdown.vatAmount.toFixed(2),
      totalAmount: breakdown.total.toFixed(2),
      quoteExpiresAt: null,
      lockingNutStatus: null,
      hasPreOrderItems: false,
      fulfillmentOption: null,
      notes: qb.notes || 'Admin quick booking (phone call)',
    });

    for (const selection of priced.tyreSelections) {
      await executor.insert(bookingTyres).values({
        id: uuidv4(),
        bookingId,
        tyreId: selection.tyreId,
        quantity: selection.quantity,
        unitPrice: selection.unitPrice.toFixed(2),
        service: selection.service,
      });
    }

    if (paymentMethod === 'stripe') {
      if (!checkoutSessionId || !checkoutUrl) {
        throw new Error('STRIPE_CHECKOUT_NOT_READY');
      }

      await executor
        .update(bookings)
        .set({ stripePiId: checkoutPaymentIntentId || checkoutSessionId })
        .where(eq(bookings.id, bookingId));

      await executor.insert(payments).values({
        id: uuidv4(),
        bookingId,
        stripePiId: checkoutPaymentIntentId || checkoutSessionId,
        amount: breakdown.total.toFixed(2),
        currency: 'gbp',
        status: 'pending',
        stripePayload: {
          kind: 'quick_book_checkout',
          sessionId: checkoutSessionId,
          checkoutUrl,
          amountPence: totalInPence,
        },
      });
    }

    await executor.insert(bookingStatusHistory).values({
      id: uuidv4(),
      bookingId,
      fromStatus: null,
      toStatus: initialStatus,
      actorUserId: session.user.id,
      actorRole: 'admin',
      note: statusNote,
    });

    // The number is the greatest one issued this year + 1, never a row count,
    // so a deleted invoice cannot make it clash. The savepoint keeps a clash
    // with an unlocked creator from aborting the booking: retry, then go on.
    await lockInvoiceNumbering(executor);
    const allocated = await createWithInvoiceNumber(executor, (candidate) => executor.transaction(async (savepoint) => {
      const [row] = await savepoint.insert(invoices).values({
        invoiceNumber: candidate,
        bookingId,
        userId: null,
        status: invoiceStatus,
        customerName: qb.customerName,
        customerEmail: dbCustomerEmail,
        customerPhone: qb.customerPhone,
        customerAddress: addressLine,
        companyName: COMPANY.name,
        companyAddress: COMPANY.address,
        companyPhone: COMPANY.phone,
        companyEmail: COMPANY.email,
        companyVatNumber: null,
        issueDate,
        dueDate,
        subtotal: breakdown.subtotal.toFixed(2),
        vatRate: '0.00',
        vatAmount: breakdown.vatAmount.toFixed(2),
        totalAmount: breakdown.total.toFixed(2),
        notes: `Quick booking ref ${refNumber}`,
        createdBy: session.user.id,
        updatedBy: session.user.id,
      }).returning();
      return row;
    }), { now: issueDate });
    invoiceNumber = allocated.invoiceNumber;
    const createdInvoice = allocated.created;

    if (invoiceItemsData.length > 0 && createdInvoice) {
      await executor.insert(invoiceItems).values(
        invoiceItemsData.map((line, index) => ({
          invoiceId: createdInvoice.id,
          description: line.description,
          quantity: line.quantity,
          unitPrice: line.unitPrice.toFixed(2),
          totalPrice: line.totalPrice.toFixed(2),
          sortOrder: index,
        }))
      );
    }

    await executor
      .update(quickBookings)
      .set({
        bookingId,
        status: 'finalized',
        totalPrice: breakdown.total.toFixed(2),
        basePrice: breakdown.subtotal.toFixed(2),
        distanceKm: resolvedDistanceKm.toFixed(2),
        selectedTyreProductId: priced.selectedTyreSnapshot?.productId ?? null,
        selectedTyreUnitPrice:
          priced.selectedTyreSnapshot?.unitPrice != null
            ? priced.selectedTyreSnapshot.unitPrice.toFixed(2)
            : null,
        selectedTyreBrand: priced.selectedTyreSnapshot?.brand ?? null,
        selectedTyrePattern: priced.selectedTyreSnapshot?.pattern ?? null,
        priceBreakdown: breakdown,
        updatedAt: new Date(),
      })
      .where(eq(quickBookings.id, id));
  };

  try {
    await executor.transaction(async (tx) => {
      if (selectedSlot) {
        // Public checkout locks this same row. Recheck after waiting for it,
        // and retain the lock through checkout setup and the booking insert.
        await tx.execute(sql`SELECT id FROM availability_slots WHERE id = ${selectedSlot.slotId}::uuid FOR UPDATE`);
        const liveSlot = await validateQuickBookSchedule(schedule);
        if (liveSlot?.slotId !== selectedSlot.slotId) throw new QuickBookScheduleError('The selected appointment changed. Choose another time.', 'SLOT_NOT_FOUND', 409);
      }
      await prepareCheckout();
      if (selectedSlot) await validateQuickBookSchedule(schedule);
      await persistFinalizeWrites(tx);
    });
  } catch (error) {
    // A failed transaction must not leave an undisclosed payable checkout.
    if (checkoutSessionId) {
      try { await retireBookingStripePayment(checkoutSessionId, breakdown.total, { bookingId, refNumber, customerEmail: dbCustomerEmail }); }
      catch (cleanupError) { console.error('[quick-book:finalize] unused checkout could not be retired', cleanupError); }
    }
    if (error instanceof QuickBookScheduleError || error instanceof FinalizeCheckoutError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof Error && error.message === 'PAYMENT_AMOUNT_MISMATCH') {
      return NextResponse.json(
        {
          error: 'Payment amount mismatch',
          code: 'PAYMENT_AMOUNT_MISMATCH',
        },
        { status: 500 },
      );
    }

    console.error('[quick-book:finalize] failed', error);
    return NextResponse.json({ error: 'Failed to finalize quick booking.', code: 'FINALIZE_FAILED' }, { status: 500 });
  }

  // Cash quick bookings are confirmed for dispatch, but not paid yet.
  if (paymentMethod === 'cash') {
    const commitResult = await commitReservationsForBooking({
      bookingId,
      actor: 'admin',
      actorUserId: session.user.id,
      note: `Quick booking ${refNumber}: cash to collect on arrival`,
    });
    if (!commitResult.success) {
      console.error(
        `[quick-book:finalize] stock commit failed for ${refNumber}:`,
        commitResult.error,
      );
      // Tries once more and, when the stock is short, tells staff. Never throws.
      await settleBookingStock({ bookingId, reason: 'cash to collect on arrival', actorUserId: session.user.id });
    }
  } else if (paymentMethod === 'stripe') {
    await recordPaymentEvent({
      bookingId,
      bookingRef: refNumber,
      eventType: 'link_sent',
      paymentMethod: 'card_link',
      linkStatus: 'sent',
      amountPence: totalInPence,
      currency: 'gbp',
      stripeSessionId: checkoutSessionId,
      stripePaymentIntentId: checkoutPaymentIntentId,
      stripeCheckoutUrl: checkoutUrl,
      source: 'quick_book',
      status: 'pending',
      expiresAt: checkoutExpiresAt,
      metadata: { kind: 'quick_book_checkout' },
    });
  }

  // إرسال تأكيد الحجز للعميل إذا طُلب ذلك صراحةً وكان البريد صالحًا
  // هذا fire-and-forget — لا يُعيق استجابة الـ API في حالة الفشل
  if (customerEmailMode === 'send_customer_confirmation' && confirmedCustomerEmail) {
    const siteUrl = getOutboundUrl();
    const trackingUrl = await buildCustomerBookingTrackingUrl(siteUrl, { id: bookingId, refNumber });
    void (async () => {
      try {
        const email = bookingConfirmed({
          customerName: qb.customerName,
          refNumber,
          bookingType: schedule.bookingType,
          scheduledAt: schedule.scheduledAt ? new Date(schedule.scheduledAt) : undefined,
          serviceType: SERVICE_MAP[serviceType] || 'Tyre service',
          address: addressLine,
          tyreSummary,
          quantity: totalQuantity,
          tyreLines: tyreSummaryLines,
          totalTyreQuantity: totalQuantity,
          trackingUrl,
        });
        await sendBookingEmailOnce({
          to: confirmedCustomerEmail!,
          subject: email.subject,
          html: email.html,
          type: 'booking-confirmed',
          bookingId,
        });
      } catch (err) {
        console.error('[quick-book:finalize] customer confirmation email failed:', err);
      }
    })();
  }

  // Assisted Chat created this booking in the foreground, so do not
  // interrupt the same operator with an urgent popup/push for their own work.
  if (schedule.bookingType === 'emergency' && pricingContext !== 'assisted_chat') {
    void sendUrgentBookingTopicPush({
      bookingId,
      customerPhone: qb.customerPhone,
      createdAt: new Date().toISOString(),
      title: 'Emergency booking received',
      body: `${qb.customerName} — ${paymentMethod === 'cash' ? 'cash on site' : 'awaiting payment'}`,
    }).catch((err: unknown) => console.error('[quick-book:finalize] urgent push failed:', err));
  }

  // Notify admin
  createAdminNotification({
    type: 'booking.created',
    title: 'Quick Booking Finalized',
    body: `${refNumber} — ${qb.customerName} — ${qb.customerPhone}`,
    entityType: 'booking',
    entityId: bookingId,
    link: `/admin/bookings/${refNumber}`,
    severity: 'info',
    createdBy: 'system',
    metadata: {
      refNumber,
      bookingType: schedule.bookingType,
      serviceType: SERVICE_MAP[serviceType] || 'puncture_repair',
      scheduledAt: schedule.scheduledAt,
      customerName: qb.customerName,
      customerPhone: qb.customerPhone,
      important: true,
      updateType: 'created',
      adminPath: `/admin/bookings/${refNumber}`,
    },
  }).catch(console.error);

  if (schedule.bookingType === 'emergency') {
    ensureTrackingSession(bookingId).catch((err) =>
      console.error('[finalize] ensureTracking failed:', err),
    );
  }

  const paymentUrl = checkoutUrl;

  return NextResponse.json({
    bookingId,
    refNumber,
    ...schedule,
    invoiceNumber,
    paymentMethod,
    paymentUrl,
    stripeClientSecret: null,
    depositAmountPence: paymentMethod === 'deposit' ? depositAmountPence : null,
    remainingBalancePence: paymentMethod === 'deposit' ? remainingBalancePence : null,
    breakdown: {
      subtotal: breakdown.subtotal,
      vatAmount: breakdown.vatAmount,
      total: breakdown.total,
      lineItems: breakdown.lineItems,
      distanceMiles: breakdown.distanceMiles,
      serviceDistanceMiles: breakdown.serviceDistanceMiles,
      pricingDistanceMiles: breakdown.pricingDistanceMiles,
      pricingDurationMinutes: breakdown.pricingDurationMinutes,
      garageDistanceMiles: breakdown.garageDistanceMiles,
      pricingDistanceSource: breakdown.pricingDistanceSource,
      distanceFloorApplied: breakdown.distanceFloorApplied,
      fittingPrice: breakdown.fittingPrice,
      tyrePrice: breakdown.tyrePrice,
      totalPrice: breakdown.totalPrice,
      tyreLines: breakdown.tyreLines,
      adminAdjustmentAmount: breakdown.adminAdjustmentAmount ?? null,
      adminAdjustmentReason: breakdown.adminAdjustmentReason ?? null,
    },
  });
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
