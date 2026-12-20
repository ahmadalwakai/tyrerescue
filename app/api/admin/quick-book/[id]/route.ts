import { NextResponse } from 'next/server';
import { QuickBookWorkspaceError, resolveQuickBookWorkspace, withQuickBookWorkspace } from '@/lib/quick-book-workspace';
import { withCustomerTyreReport } from '@/lib/location-share/customer-tyre-size';
import { keepCustomerLinkThroughReprice } from '@/lib/location-share/staff-reprice';
import { CUSTOMER_SERVICE_KEY, checkStaffServiceChange, withCustomerServiceChoice } from '@/lib/location-share/customer-service';
import { sendAdminOpsPushInBackground } from '@/lib/notifications/admin-ops-push';
import { quoteTyreCount } from '@/lib/quick-book-tyre-count';
import { QuickBookScheduleError, readQuickBookSchedule, resolveQuickBookSchedule, resolveQuickBookPricingContext, validateQuickBookSchedule, withQuickBookSchedule } from '@/lib/quick-book-schedule';
import { requireAdminMobile } from '@/lib/auth';
import { db } from '@/lib/db';
import { quickBookings, adminQuoteDrafts } from '@/lib/db/schema';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { normalizeTyreSize } from '@/lib/inventory/tyre-size';
import {
  calculateQuickBookPricing,
  extractQuickBookTyreLineSelections,
  extractQuickBookTyreSnapshot,
  QuickBookPricingError,
  type QuickBookTyreLineInput,
  type QuickBookServiceType,
} from '@/lib/quick-book-pricing';
import type { PricingContext } from '@/lib/pricing-engine';
import { getWeatherPricingContext, type WeatherPricingContext } from '@/lib/weather';
import { distanceResultToKm, resolveQuickBookDistance } from '@/lib/quick-book-distance';
import { GARAGE_ADDRESS } from '@/lib/garage';
import { resolveDistance } from '@/lib/mapbox';
import { ASSISTED_CHAT_AUTO_PRICING_MAX_MILES } from '@/lib/fitting-location-pricing';
import { normalizeCustomerPhoneInput, normalizeRecipientEmailInput } from '@/lib/contact-normalization';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';

function normalizeOptionalEmailInput(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  return normalizeRecipientEmailInput(input);
}

const tyreLineSchema = z.object({
  id: z.string().optional(),
  size: z.string().max(30),
  quantity: z.number().int().min(1).max(10),
  axle: z.string().max(20).nullable().optional(),
  loadIndex: z.string().max(8).nullable().optional(),
  speedIndex: z.string().max(8).nullable().optional(),
  runFlat: z.boolean().nullable().optional(),
  xl: z.boolean().nullable().optional(),
  commercial: z.boolean().nullable().optional(),
  brand: z.string().nullable().optional(),
  pattern: z.string().nullable().optional(),
  season: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  price: z.number().nullable().optional(),
});

const updateSchema = z.object({
  bookingType: z.enum(['emergency', 'scheduled']).optional(),
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
  customerName: z.string().min(1).max(255).optional(),
  customerPhone: z.preprocess(normalizeCustomerPhoneInput, z.string().min(5).max(20)).optional(),
  customerEmail: z.preprocess(
    normalizeOptionalEmailInput,
    z.string().email().optional().or(z.literal('')),
  ),
  locationLat: z.number().nullable().optional(),
  locationLng: z.number().nullable().optional(),
  locationAddress: z.string().nullable().optional(),
  locationPostcode: z.string().nullable().optional(),
  distanceKm: z.number().nullable().optional(),
  serviceType: z.enum(['fit', 'repair', 'assess', 'locking_nut']).optional(),
  // Staff change the service knowing the customer chose another on their link.
  overrideCustomerService: z.boolean().optional(),
  tyreSize: z.string().max(20).nullable().optional(),
  tyreCount: z.number().int().min(1).max(10).optional(),
  tyreLines: z.array(tyreLineSchema).optional(),
  items: z.array(tyreLineSchema).optional(),
  vehicle: z.object({
    registrationNumber: z.string().max(10),
    make: z.string().max(100),
    model: z.string().max(100).nullable().optional(),
  }).nullable().optional(),
  basePrice: z.number().optional(),
  surchargePercent: z.number().optional(),
  totalPrice: z.number().optional(),
  status: z.string().optional(),
  notes: z.string().nullable().optional(),
  bookingId: z.string().uuid().optional(),
  adminAdjustmentAmount: z.number().optional(),
  adminAdjustmentReason: z.string().max(500).nullable().optional(),
  adminDistanceLimitMiles: z.number().int().min(1).max(ASSISTED_CHAT_AUTO_PRICING_MAX_MILES).optional(),
  pricingContext: z.enum([
    'scheduled_mobile_fitting',
    'scheduled_garage_fitting',
    'emergency_mobile_fitting',
    'admin_quick_book',
    'assisted_chat',
    'manual_quote',
  ]).optional(),
});

type QuickBookVehicleSnapshot = {
  registrationNumber: string;
  make: string;
  model: string | null;
};

function normalizeVehicleSnapshot(vehicle: z.infer<typeof updateSchema>['vehicle']): QuickBookVehicleSnapshot | null {
  if (!vehicle) return null;
  const registrationNumber = vehicle.registrationNumber.trim().toUpperCase().replace(/\s+/g, '');
  const make = vehicle.make.trim();
  const model = vehicle.model?.trim() || null;
  if (!registrationNumber || !make) return null;
  return { registrationNumber, make, model };
}

function withVehicleSnapshot<T extends object>(
  breakdown: T,
  vehicle: QuickBookVehicleSnapshot | null,
): T & { vehicle?: QuickBookVehicleSnapshot } {
  return vehicle ? { ...breakdown, vehicle } : breakdown;
}

function emptyPriceBreakdown(pricingContext: PricingContext, tyreLines: QuickBookTyreLineInput[]) {
  return {
    lineItems: [],
    pricingContext,
    tyreLines,
    pricingEngineVersion: 'canonical-context-weather-traffic-v1',
    totalTyreCost: 0,
    totalServiceFee: 0,
    calloutFee: 0,
    totalSurcharges: 0,
    discountAmount: 0,
    surgeMultiplier: 1,
    subtotal: 0,
    vatAmount: 0,
    total: 0,
    quoteExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
    isValid: true,
    serviceOrigin: null,
  };
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    await requireAdminMobile(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const [booking] = await db
    .select()
    .from(quickBookings)
    .where(eq(quickBookings.id, id))
    .limit(1);

  if (!booking) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  return NextResponse.json({ booking: { ...booking, ...readQuickBookSchedule(booking.priceBreakdown) } });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let actorId: string | null;
  try {
    const auth = await requireAdminMobile(request);
    actorId = typeof auth?.user?.id === 'string' ? auth.user.id : null;
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const hasField = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(body as Record<string, unknown>, key);

  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  if (hasField('totalPrice')) {
    return NextResponse.json(
      {
        error:
          'totalPrice is derived from priceBreakdown.total. Use adminAdjustmentAmount/adminAdjustmentReason for manual price changes.',
      },
      { status: 400 },
    );
  }

  // Share finalization's lock across the complete read/reprice/write sequence.
  // A concurrent finalize must not commit in the middle of a price refresh.
  return withStripePaymentLock(`quick-book:${id}`, async (lockClient) => {
  const [existing] = await db
    .select()
    .from(quickBookings)
    .where(eq(quickBookings.id, id))
    .limit(1);

  if (!existing) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // A phone may have lost the successful finalize response. Never reprice
  // its finalized quick-book row; let the app recover the actual booking.
  if (existing.bookingId) {
    return NextResponse.json({ error: 'Already finalized', bookingId: existing.bookingId }, { status: 409 });
  }

  const data = parsed.data;
  const vehicleSnapshot = normalizeVehicleSnapshot(data.vehicle);
  const updateData: Record<string, unknown> = { updatedAt: new Date() };
  const existingBreakdown = existing.priceBreakdown as Record<string, unknown> | null;
  let workspace;
  try { workspace = resolveQuickBookWorkspace(request, existingBreakdown); }
  catch (error) {
    if (error instanceof QuickBookWorkspaceError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    throw error;
  }
  let schedule;
  try {
    schedule = resolveQuickBookSchedule(data, existingBreakdown);
    await validateQuickBookSchedule(schedule);
  } catch (error) {
    if (error instanceof QuickBookScheduleError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    throw error;
  }
  const previousSchedule = readQuickBookSchedule(existingBreakdown);
  const timingChanged = schedule.bookingType !== previousSchedule.bookingType || schedule.scheduledAt !== previousSchedule.scheduledAt;
  if (timingChanged) {
    const [paidQuote] = await db.select({ id: adminQuoteDrafts.id }).from(adminQuoteDrafts)
      .where(and(eq(adminQuoteDrafts.quickBookingId, id), eq(adminQuoteDrafts.quoteStatus, 'PAID'))).limit(1);
    if (paidQuote) return NextResponse.json({ error: 'A paid quote cannot be rescheduled from this draft.', code: 'PAID_QUOTE_LOCKED' }, { status: 409 });
  }

  const hasTyreLinesField = hasField('tyreLines') || hasField('items');
  const incomingTyreLines = hasField('tyreLines')
    ? data.tyreLines ?? []
    : hasField('items')
    ? data.items ?? []
    : null;

  // The customer chose the service on their link, and Assisted Chat does not
  // know: its draft sends the service it had when the link was sent. An edit
  // that would undo the choice is refused until one says staff meant it, and
  // staff are told what the customer chose (lib/location-share/customer-service.ts).
  const serviceCheck = checkStaffServiceChange({
    breakdown: existing.priceBreakdown,
    current: existing.serviceType,
    requested: data.serviceType,
    override: data.overrideCustomerService === true,
    now: new Date(),
    customerName: existing.customerName,
    actor: actorId,
    // The tyres the quote is for: its tyre lines, or its count for a repair, which keeps none.
    tyres: extractQuickBookTyreLineSelections({ priceBreakdown: existing.priceBreakdown })
      .reduce((sum, line) => sum + line.quantity, 0) || existing.tyreCount,
    // The tyres the edited draft lists, each with its own count in Tyre.
    cards: incomingTyreLines?.length ?? null,
  });
  if (!serviceCheck.ok) {
    if (serviceCheck.record) {
      // Kept so the same edit sent again does not ring the phones again. Nothing
      // else on the quote changes, and updatedAt is left alone.
      await db.execute(sql`
        UPDATE quick_bookings
        SET price_breakdown = jsonb_set(price_breakdown, ${`{${CUSTOMER_SERVICE_KEY}}`}::text[], ${JSON.stringify(serviceCheck.record)}::jsonb)
        WHERE id = ${id}::uuid
      `);
    }
    // Get Price in the released app shows the refusal only inside its closed breakdown.
    if (serviceCheck.broadcast) {
      sendAdminOpsPushInBackground({ kind: 'customer_service_choice', ...serviceCheck.broadcast, data: { quickBookingId: id } });
    } else if (serviceCheck.direct) {
      const { user, ...alert } = serviceCheck.direct;
      sendAdminOpsPushInBackground({ kind: 'customer_service_choice', ...alert, data: { quickBookingId: id }, recipientUserIds: [user] });
    }
    // 400, not 409: Quick entry in the released app adds "Pick another slot
    // under Booking time." to a 409, which would send staff to move the appointment.
    return NextResponse.json(
      { error: serviceCheck.message, code: 'CUSTOMER_CHOSE_SERVICE', customerService: serviceCheck.chosen },
      { status: 400 },
    );
  }

  if (data.customerName !== undefined) updateData.customerName = data.customerName;
  if (data.customerPhone !== undefined) updateData.customerPhone = data.customerPhone;
  if (data.customerEmail !== undefined) updateData.customerEmail = data.customerEmail || null;
  if (data.locationLat !== undefined) updateData.locationLat = data.locationLat != null ? String(data.locationLat) : null;
  if (data.locationLng !== undefined) updateData.locationLng = data.locationLng != null ? String(data.locationLng) : null;
  if (data.locationAddress !== undefined) updateData.locationAddress = data.locationAddress;
  if (data.locationPostcode !== undefined) updateData.locationPostcode = data.locationPostcode;
  if (data.distanceKm !== undefined) updateData.distanceKm = data.distanceKm != null ? String(data.distanceKm) : null;
  if (data.serviceType !== undefined) updateData.serviceType = data.serviceType;
  if (data.tyreSize !== undefined) updateData.tyreSize = data.tyreSize?.trim() ? data.tyreSize.trim() : null;
  if (data.tyreCount !== undefined) updateData.tyreCount = data.tyreCount;
  if (data.basePrice != null) updateData.basePrice = String(data.basePrice);
  if (data.surchargePercent != null) updateData.surchargePercent = String(data.surchargePercent);
  if (data.status) updateData.status = data.status;
  if (data.notes !== undefined) updateData.notes = data.notes;
  if (data.bookingId) updateData.bookingId = data.bookingId;
  if (data.adminAdjustmentAmount != null) updateData.adminAdjustmentAmount = String(data.adminAdjustmentAmount);
  if (data.adminAdjustmentReason !== undefined) updateData.adminAdjustmentReason = data.adminAdjustmentReason;

  const mergedServiceType = (data.serviceType ?? existing.serviceType) as QuickBookServiceType;
  const isServiceOnly = mergedServiceType === 'assess' || mergedServiceType === 'locking_nut';
  const existingTyreLineSelections = extractQuickBookTyreLineSelections({ priceBreakdown: existing.priceBreakdown });
  const mergedTyreCount = data.tyreCount ?? existing.tyreCount ?? 1;
  const mergedTyreSize =
    data.tyreSize !== undefined
      ? (data.tyreSize?.trim() || null)
      : (existing.tyreSize ?? null);
  // The web screens change the size or quantity with these two fields alone. On
  // a one-line draft they are that line; the stored line used to win, so the old
  // price came back. A draft with more lines is changed with tyreLines.
  const onlyLine = incomingTyreLines === null && existingTyreLineSelections.length === 1
    ? existingTyreLineSelections[0]
    : null;
  const sizeChanged = Boolean(onlyLine && data.tyreSize?.trim())
    && normalizeTyreSize(data.tyreSize!) !== normalizeTyreSize(
      onlyLine!.normalizedSize ?? onlyLine!.sizeDisplay ?? onlyLine!.requestedSize ?? '',
    );
  const quantityChanged = Boolean(onlyLine) && data.tyreCount != null && data.tyreCount !== onlyLine!.quantity;
  const mergedTyreLines: QuickBookTyreLineInput[] = isServiceOnly
    ? []
    : incomingTyreLines !== null
    ? incomingTyreLines.map((line, index) => ({
        id: line.id || `tyre-${index + 1}`,
        size: line.size.trim(),
        quantity: line.quantity,
        axle: line.axle ?? null,
        loadIndex: line.loadIndex ?? null,
        speedIndex: line.speedIndex ?? null,
        runFlat: line.runFlat ?? null,
        xl: line.xl ?? null,
        commercial: line.commercial ?? null,
        brand: line.brand ?? null,
        pattern: line.pattern ?? null,
        season: line.season ?? null,
        source: line.source ?? null,
        price: line.price ?? null,
      }))
    : sizeChanged
    ? [{ id: onlyLine!.id || 'tyre-1', size: mergedTyreSize as string, quantity: mergedTyreCount }]
    : existingTyreLineSelections.length > 0
    ? existingTyreLineSelections.map((line, index) => ({
        id: line.id || `tyre-${index + 1}`,
        size: line.normalizedSize ?? line.sizeDisplay ?? line.requestedSize,
        quantity: quantityChanged ? mergedTyreCount : line.quantity,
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
    : mergedTyreSize
    ? [{ id: 'tyre-1', size: mergedTyreSize, quantity: mergedTyreCount }]
    : [];
  const primaryTyreLine = mergedTyreLines[0] ?? null;
  const primaryTyreSize = isServiceOnly ? null : primaryTyreLine?.size ?? mergedTyreSize;
  const primaryTyreCount = quoteTyreCount(mergedServiceType, mergedTyreLines, mergedTyreCount);

  if (hasTyreLinesField || sizeChanged || quantityChanged || (isServiceOnly && hasField('serviceType'))) {
    updateData.tyreSize = primaryTyreSize;
    updateData.tyreCount = primaryTyreCount;
  }

  const mergedLat =
    data.locationLat !== undefined
      ? data.locationLat
      : (existing.locationLat ? Number(existing.locationLat) : null);
  const mergedLng =
    data.locationLng !== undefined
      ? data.locationLng
      : (existing.locationLng ? Number(existing.locationLng) : null);

  let mergedDistanceKm =
    data.distanceKm !== undefined
      ? data.distanceKm
      : (existing.distanceKm ? Number(existing.distanceKm) : null);

  // Track service origin for map display
  let serviceOriginLat: number | null = null;
  let serviceOriginLng: number | null = null;
  let serviceOriginSource: 'driver' | 'garage' | null = null;
  let serviceOriginDriverId: string | null = null;
  let durationMinutes: number | null = null;
  let serviceDistanceMiles: number | null =
    typeof existingBreakdown?.serviceDistanceMiles === 'number' && Number.isFinite(existingBreakdown.serviceDistanceMiles)
      ? existingBreakdown.serviceDistanceMiles
      : null;
  let pricingDistanceMiles: number | null =
    data.distanceKm !== undefined
      ? (data.distanceKm != null ? data.distanceKm * 0.621371 : null)
      : typeof existingBreakdown?.pricingDistanceMiles === 'number' && Number.isFinite(existingBreakdown.pricingDistanceMiles)
      ? existingBreakdown.pricingDistanceMiles
      : mergedDistanceKm != null
      ? mergedDistanceKm * 0.621371
      : null;
  let pricingDurationMinutes: number | null =
    typeof existingBreakdown?.pricingDurationMinutes === 'number' && Number.isFinite(existingBreakdown.pricingDurationMinutes)
      ? existingBreakdown.pricingDurationMinutes
      : null;
  let garageDistanceMiles: number | null =
    typeof existingBreakdown?.garageDistanceMiles === 'number' && Number.isFinite(existingBreakdown.garageDistanceMiles)
      ? existingBreakdown.garageDistanceMiles
      : null;
  let pricingDistanceSource: 'driver' | 'garage' | 'garage_floor' | null =
    existingBreakdown?.pricingDistanceSource === 'driver' ||
    existingBreakdown?.pricingDistanceSource === 'garage' ||
    existingBreakdown?.pricingDistanceSource === 'garage_floor'
      ? (existingBreakdown.pricingDistanceSource as 'driver' | 'garage' | 'garage_floor')
      : null;
  let distanceFloorApplied: boolean | null =
    typeof existingBreakdown?.distanceFloorApplied === 'boolean'
      ? existingBreakdown.distanceFloorApplied
      : null;

  if (mergedLat != null && mergedLng != null && data.distanceKm === undefined) {
    try {
      const distResult = schedule.bookingType === 'scheduled'
        ? await resolveDistance({ lat: mergedLat, lng: mergedLng }, [])
        : await resolveQuickBookDistance({ lat: mergedLat, lng: mergedLng });
      mergedDistanceKm = distanceResultToKm(distResult);
      updateData.distanceKm = mergedDistanceKm != null ? String(mergedDistanceKm) : null;
      serviceDistanceMiles = distResult.distanceMiles;
      pricingDistanceMiles = distResult.pricingDistanceMiles;
      pricingDurationMinutes = distResult.distanceFloorApplied
        ? distResult.garageDurationMinutes ?? distResult.durationMinutes ?? null
        : distResult.durationMinutes ?? null;
      garageDistanceMiles = distResult.garageDistanceMiles;
      pricingDistanceSource = distResult.pricingDistanceSource;
      distanceFloorApplied = distResult.distanceFloorApplied;
      serviceOriginLat = distResult.originLat;
      serviceOriginLng = distResult.originLng;
      serviceOriginSource = distResult.distanceSource as 'driver' | 'garage';
      serviceOriginDriverId = distResult.selectedDriverId ?? null;
      durationMinutes = distResult.durationMinutes ?? null;
    } catch {
      // Keep previous distance when recalculation fails.
    }
  }

  const mergedAdminAdjustmentAmount =
    data.adminAdjustmentAmount !== undefined
      ? data.adminAdjustmentAmount
      : Number(existing.adminAdjustmentAmount ?? 0);
  const mergedAdminAdjustmentReason =
    data.adminAdjustmentReason !== undefined
      ? data.adminAdjustmentReason
      : existing.adminAdjustmentReason;
  const mergedPricingContext = resolveQuickBookPricingContext(schedule,
    data.pricingContext ?? (typeof existingBreakdown?.pricingContext === 'string'
      ? existingBreakdown.pricingContext as PricingContext : undefined));
  const existingAdminDistanceLimitMiles =
    typeof existingBreakdown?.adminDistanceLimitMiles === 'number' && Number.isFinite(existingBreakdown.adminDistanceLimitMiles)
      ? existingBreakdown.adminDistanceLimitMiles
      : undefined;
  const mergedAdminDistanceLimitMiles = data.adminDistanceLimitMiles ?? existingAdminDistanceLimitMiles;

  if (durationMinutes == null) {
    const existingEta = (existingBreakdown?.serviceOrigin as { etaMinutes?: unknown } | undefined)?.etaMinutes;
    durationMinutes = typeof existingEta === 'number' && Number.isFinite(existingEta)
      ? existingEta
      : null;
  }
  if (pricingDurationMinutes == null) {
    pricingDurationMinutes = durationMinutes;
  }

  let weatherContext: WeatherPricingContext | null = null;
  if (mergedLat != null && mergedLng != null) {
    try {
      weatherContext = schedule.bookingType === 'scheduled' ? null : await getWeatherPricingContext({
        latitude: mergedLat,
        longitude: mergedLng,
      });
    } catch {
      weatherContext = null;
    }
  }

  const shouldRecalculate = [
    'tyreSize',
    'tyreCount',
    'tyreLines',
    'items',
    'serviceType',
    'locationLat',
    'locationLng',
    'distanceKm',
    'adminAdjustmentAmount',
    'adminDistanceLimitMiles',
    'pricingContext',
    'bookingType',
    'scheduledAt',
  ].some(hasField);

  if (shouldRecalculate) {
    const baseSnapshot = sizeChanged || ((hasField('tyreSize') || hasTyreLinesField) && !primaryTyreSize)
      ? null
      : extractQuickBookTyreSnapshot({
          selectedTyreProductId: existing.selectedTyreProductId,
          selectedTyreUnitPrice: existing.selectedTyreUnitPrice,
          selectedTyreBrand: existing.selectedTyreBrand,
          selectedTyrePattern: existing.selectedTyrePattern,
          selectedTyreSizeDisplay: existing.tyreSize,
        });

    try {
      const priced = await calculateQuickBookPricing({
        serviceType: mergedServiceType,
        bookingDate: schedule.scheduledAt ? new Date(schedule.scheduledAt) : undefined,
        tyreSize: primaryTyreSize,
        tyreCount: primaryTyreCount,
        tyreLines: mergedTyreLines,
        distanceMiles: pricingDistanceMiles ?? (mergedDistanceKm ?? 5) * 0.621371,
        selectedTyreSnapshot: baseSnapshot,
        selectedTyreSnapshots: hasTyreLinesField || sizeChanged ? null : existingTyreLineSelections,
        // A draft that moves from Scheduled to Emergency is picked again. Its
        // stored tyre was the automatic pick for a later booking (any type);
        // an emergency is quoted budget first.
        resolveTyreFromSize: hasTyreLinesField || sizeChanged || existingTyreLineSelections.length === 0
          || (schedule.bookingType === 'emergency' && previousSchedule.bookingType === 'scheduled'),
        requireTyreForFit: mergedServiceType === 'fit' && Boolean(primaryTyreSize),
        adminAdjustmentAmount: mergedAdminAdjustmentAmount,
        adminAdjustmentReason: mergedAdminAdjustmentReason,
        adminDistanceLimitMiles: mergedAdminDistanceLimitMiles,
        pricingContext: mergedPricingContext,
        durationMinutes: schedule.bookingType === 'scheduled' ? null : pricingDurationMinutes,
        weatherContext,
      });

      updateData.tyreSize = priced.normalizedTyreSize;
      updateData.tyreCount = primaryTyreCount;
      updateData.basePrice = priced.breakdown.subtotal.toFixed(2);
      updateData.totalPrice = priced.breakdown.total.toFixed(2);
      // Extend priceBreakdown with service origin info for map display
      updateData.priceBreakdown = withVehicleSnapshot({
        ...priced.breakdown,
        tyreLines: priced.tyreLineSelections,
        ...(mergedAdminDistanceLimitMiles != null
          ? { adminDistanceLimitMiles: mergedAdminDistanceLimitMiles }
          : {}),
        serviceDistanceMiles,
        pricingDistanceMiles: priced.breakdown.distanceMiles,
        pricingDurationMinutes,
        garageDistanceMiles,
        pricingDistanceSource,
        distanceFloorApplied,
        serviceOrigin: serviceOriginLat && serviceOriginLng ? {
          lat: serviceOriginLat,
          lng: serviceOriginLng,
          source: serviceOriginSource,
          driverId: serviceOriginDriverId,
          label: serviceOriginSource === 'garage' ? 'Garage' : 'Service origin',
          address: serviceOriginSource === 'garage' ? GARAGE_ADDRESS : null,
          etaMinutes: durationMinutes,
        } : existingBreakdown?.serviceOrigin ?? null,
      }, vehicleSnapshot ?? (
        existingBreakdown?.vehicle && typeof existingBreakdown.vehicle === 'object'
          ? existingBreakdown.vehicle as QuickBookVehicleSnapshot
          : null
      ));
      updateData.selectedTyreProductId = priced.selectedTyreSnapshot?.productId ?? null;
      updateData.selectedTyreUnitPrice =
        priced.selectedTyreSnapshot?.unitPrice != null
          ? priced.selectedTyreSnapshot.unitPrice.toFixed(2)
          : null;
      updateData.selectedTyreBrand = priced.selectedTyreSnapshot?.brand ?? null;
      updateData.selectedTyrePattern = priced.selectedTyreSnapshot?.pattern ?? null;
    } catch (error) {
      if (error instanceof QuickBookPricingError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      console.error('[quick-book:update] pricing error', error);
      return NextResponse.json({ error: 'Failed to recalculate pricing' }, { status: 500 });
    }
  }

  if (vehicleSnapshot && !updateData.priceBreakdown) {
    updateData.priceBreakdown = withVehicleSnapshot(
      existingBreakdown ?? emptyPriceBreakdown(mergedPricingContext, mergedTyreLines),
      vehicleSnapshot,
    );
  }

  // The customer's answers from the location link (tyre size, service) are kept through a reprice.
  updateData.priceBreakdown = withCustomerServiceChoice(withCustomerTyreReport(withQuickBookWorkspace(withQuickBookSchedule(
    (updateData.priceBreakdown ?? existingBreakdown ?? {}) as Record<string, unknown>, schedule,
  ), workspace), existingBreakdown), existingBreakdown);
  if (shouldRecalculate) {
    // So is the link's price, when it came out the same for the same job
    // (lib/location-share/staff-reprice.ts). Another time, service or place
    // starts the link again even at the same price: the customer is shown it.
    const sameNumber = (a: unknown, b: unknown) => (a == null && b == null) || (a != null && b != null && Number(a) === Number(b));
    const sameJob = !timingChanged
      && (updateData.serviceType === undefined || updateData.serviceType === existing.serviceType)
      && (updateData.locationLat === undefined || sameNumber(updateData.locationLat, existing.locationLat))
      && (updateData.locationLng === undefined || sameNumber(updateData.locationLng, existing.locationLng))
      && (updateData.locationAddress === undefined || (updateData.locationAddress ?? '') === (existing.locationAddress ?? ''));
    const newTotalPence = sameJob && typeof updateData.totalPrice === 'string' ? Math.round(Number(updateData.totalPrice) * 100) : null;
    updateData.priceBreakdown = keepCustomerLinkThroughReprice(
      updateData.priceBreakdown as Record<string, unknown>, existingBreakdown,
      newTotalPence != null && Number.isSafeInteger(newTotalPence) ? newTotalPence : null, new Date(),
    );
  }
  if (timingChanged) {
    await drizzle(lockClient).transaction(async (tx) => {
      await tx.update(quickBookings).set(updateData).where(eq(quickBookings.id, id));
      await tx.update(adminQuoteDrafts).set({ quoteStatus: 'EXPIRED', confirmedAt: null,
        selectedPaymentOption: null, confirmationMethod: null, expiresAt: new Date(), updatedAt: new Date() })
        .where(eq(adminQuoteDrafts.quickBookingId, id));
    });
  } else {
    await db.update(quickBookings).set(updateData).where(eq(quickBookings.id, id));
  }

  const [updated] = await db
    .select()
    .from(quickBookings)
    .where(eq(quickBookings.id, id))
    .limit(1);

  return NextResponse.json({ booking: { ...updated, ...schedule } });
  });
}
