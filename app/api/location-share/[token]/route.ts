import { NextResponse } from 'next/server';
import { readQuickBookWorkspace, withQuickBookWorkspace } from '@/lib/quick-book-workspace';
import { readQuickBookSchedule, resolveQuickBookPricingContext, validateQuickBookSchedule, QuickBookScheduleError } from '@/lib/quick-book-schedule';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';
import { resolveDistance } from '@/lib/mapbox';
import { db } from '@/lib/db';
import { quickBookings } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { distanceResultToKm, resolveQuickBookDistance } from '@/lib/quick-book-distance';
import {
  calculateQuickBookPricing,
  extractQuickBookTyreLineSelections,
  extractQuickBookTyreSnapshot,
  tyreLineInputsFromSelections,
  type QuickBookServiceType,
} from '@/lib/quick-book-pricing';
import type { PricingContext } from '@/lib/pricing-engine';
import { getWeatherPricingContext, type WeatherPricingContext } from '@/lib/weather';
import {
  checkRateLimit,
  getClientIp,
  logSecurityRejection,
  RATE_LIMITS,
  rateLimitedResponse,
} from '@/lib/security';
import { sendAdminOpsPushInBackground } from '@/lib/notifications/admin-ops-push';
import { customerPriceStep } from '@/lib/location-share/customer-price';
import { customerPricePageState } from '@/lib/location-share/customer-price-state';
import { normalizePostcode, validateUkPostcode } from '@/lib/postcode';
import { customerJobNeedsTyreSize, customerTyreStep, withCustomerTyreReport } from '@/lib/location-share/customer-tyre-size';
import { greetingName } from '@/lib/quick-book-message-templates';
import {
  appliedCustomerService,
  CUSTOMER_SERVICES,
  customerCanChooseService,
  customerForStaff,
  customerServicePhrase,
  keepsAdjustmentThroughServiceChange,
  lateServiceChoicePush,
  recordCustomerServiceChoice,
  serviceKeptOverLateChoice,
  withCustomerServiceChoice,
  type CustomerService,
} from '@/lib/location-share/customer-service';
import { expireSavedQuotesForNewJob } from '@/lib/location-share/expire-saved-quotes';

const submitSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  address: z.string().max(300).optional(),
  // A new tyre or a puncture repair, chosen on the page before sharing (customer-service.ts).
  service: z.enum(CUSTOMER_SERVICES).optional(),
});

const PRICING_CONTEXTS = new Set<PricingContext>([
  'scheduled_mobile_fitting',
  'scheduled_garage_fitting',
  'emergency_mobile_fitting',
  'admin_quick_book',
  'assisted_chat',
  'manual_quote',
]);

function isPricingContext(value: unknown): value is PricingContext {
  return typeof value === 'string' && PRICING_CONTEXTS.has(value as PricingContext);
}

function resolvePricingContext(
  booking: typeof quickBookings.$inferSelect,
  breakdown: Record<string, unknown> | null,
): PricingContext {
  if (isPricingContext(breakdown?.pricingContext)) {
    return breakdown.pricingContext;
  }

  // Legacy quick-book rows predate canonical context storage. They were admin
  // or assisted phone flows, not public emergency checkout, so keep them out of
  // the emergency context unless it was explicitly stored above.
  if (
    booking.serviceType === 'fit' ||
    booking.serviceType === 'repair' ||
    booking.serviceType === 'assess' ||
    booking.serviceType === 'locking_nut'
  ) {
    return 'admin_quick_book';
  }

  return 'admin_quick_book';
}

const UK_POSTCODE_IN_TEXT = /\b([A-Z]{1,2}[0-9][A-Z0-9]?)\s*([0-9][A-Z]{2})\b/gi;

/**
 * The postcode inside an address, if it has one. An address ends with its
 * postcode, and text before it can look like one ("A82 1st lay-by"), so the
 * last valid match wins.
 */
function postcodeIn(text: string | null | undefined): string | null {
  let found: string | null = null;
  for (const match of text?.matchAll(UK_POSTCODE_IN_TEXT) ?? []) {
    const postcode = `${match[1]} ${match[2]}`;
    if (validateUkPostcode(postcode)) found = normalizePostcode(postcode);
  }
  return found;
}

/**
 * What staff see on the lock screen: the customer, and the postcode that
 * tells them which job it is. A lock screen can be read by anyone nearby, so
 * the street address is never shown.
 *
 * A GPS share sends no address. The postcode on the quote is then the one the
 * admin typed, which can be far from where the customer is now, so it is
 * labelled as the quote's and never as "near".
 */
function locationSharedBody(
  customerName: string | null,
  sharedPostcode: string | null,
  quotePostcode: string | null,
  chosen: CustomerService | null = null,
): string {
  const who = customerForStaff(customerName);
  const where = sharedPostcode
    ? ` near ${sharedPostcode}`
    : quotePostcode ? ` (quote postcode ${quotePostcode})` : '';
  const what = chosen ? ` and chose ${customerServicePhrase(chosen)}` : '';
  return `${who} shared their location${where}${what}. Open Assisted Chat to continue.`;
}

function getStoredDurationMinutes(breakdown: Record<string, unknown> | null): number | null {
  const serviceOrigin = breakdown?.serviceOrigin as { etaMinutes?: unknown } | undefined;
  return typeof serviceOrigin?.etaMinutes === 'number' && Number.isFinite(serviceOrigin.etaMinutes)
    ? serviceOrigin.etaMinutes
    : null;
}

function getStoredAdminDistanceLimitMiles(breakdown: Record<string, unknown> | null): number | undefined {
  const value = breakdown?.adminDistanceLimitMiles;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;

  if (!token || token.length !== 64) {
    return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  }

  const [booking] = await db
    .select({
      id: quickBookings.id,
      customerName: quickBookings.customerName,
      locationLinkExpiry: quickBookings.locationLinkExpiry,
      locationLinkUsed: quickBookings.locationLinkUsed,
      locationLat: quickBookings.locationLat,
      locationLng: quickBookings.locationLng,
      serviceType: quickBookings.serviceType,
      bookingId: quickBookings.bookingId,
      status: quickBookings.status,
      tyreSize: quickBookings.tyreSize,
      tyreCount: quickBookings.tyreCount,
      priceBreakdown: quickBookings.priceBreakdown,
    })
    .from(quickBookings)
    .where(eq(quickBookings.locationLinkToken, token))
    .limit(1);

  if (!booking) {
    return NextResponse.json({ error: 'Invalid link' }, { status: 404 });
  }

  // A customer who shared their location and comes back is asked for the tyre
  // size if they have not given it yet, then shown the price step. Once the
  // link is over, a used link says nothing about the customer.
  // The page greets by first name only ("there" for a placeholder such as
  // "Walk-in customer"), and draws the size step only for jobs that ask it.
  const customerName = greetingName(booking.customerName);
  const needsSize = customerJobNeedsTyreSize(booking.serviceType);
  if (booking.locationLinkUsed) {
    // The job the link is for goes with the steps: a page whose choice was not
    // applied (its share failed after another page's) says what it is booked for.
    const service = customerCanChooseService(booking.serviceType) ? { service: booking.serviceType ?? 'fit' } : {};
    const tyreStep = customerTyreStep(booking);
    // A repair customer who could not find the size is past that step: the
    // repair is priced without it, and the price staff confirm is texted with
    // this link.
    if (tyreStep.ask && !customerPriceStep(booking).offer) {
      return NextResponse.json({ status: 'already_shared', customerName, needsSize, tyreStep, ...service });
    }
    const priceStep = await customerPricePageState(booking);
    return NextResponse.json(priceStep
      ? { status: 'already_shared', customerName, needsSize, priceStep, ...service }
      : { status: 'already_shared' });
  }

  if (booking.locationLinkExpiry && new Date() > new Date(booking.locationLinkExpiry)) {
    return NextResponse.json({ status: 'expired' });
  }

  return NextResponse.json({
    status: 'pending',
    customerName,
    needsSize,
    // The page asks "a new tyre or a puncture repair?" before the location.
    chooseService: customerCanChooseService(booking.serviceType),
  });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  // Per-IP rate limit to slow brute-forcing of share tokens.
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`location-share:${ip}`, RATE_LIMITS.locationShare);
  if (!rl.ok) {
    logSecurityRejection({
      req: request,
      reason: 'rate_limited',
      route: '/api/location-share',
      status: 429,
      routeKey: 'location-share',
    });
    return rateLimitedResponse(rl);
  }

  const { token } = await params;

  if (!token || token.length !== 64) {
    return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  }

  const body = await request.json();
  const parsed = submitSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const [initialBooking] = await db
    .select()
    .from(quickBookings)
    .where(eq(quickBookings.locationLinkToken, token))
    .limit(1);

  if (!initialBooking) {
    return NextResponse.json({ error: 'Invalid link' }, { status: 404 });
  }

  try {
    return await withStripePaymentLock(`quick-book:${initialBooking.id}`, async () => {
      const [booking] = await db.select().from(quickBookings).where(eq(quickBookings.id, initialBooking.id)).limit(1);
      if (!booking || booking.locationLinkToken !== token) return NextResponse.json({ error: 'Invalid link' }, { status: 404 });
      if (booking.bookingId || booking.status === 'dispatched') {
        // The booking is made, so nothing sent now is saved, the location
        // included. A different choice is not applied either: the page says
        // what the booking is for, and staff are told of it.
        const bookedService = serviceKeptOverLateChoice(booking.serviceType, parsed.data.service);
        if (bookedService && parsed.data.service) {
          sendAdminOpsPushInBackground({
            kind: 'customer_service_choice',
            ...lateServiceChoicePush(booking.customerName, parsed.data.service, bookedService, true),
            data: { quickBookingId: booking.id },
          });
        }
        return NextResponse.json(
          {
            error: 'This booking has already been created.',
            code: 'ALREADY_BOOKED',
            ...(bookedService ? { bookedService } : {}),
          },
          { status: 409 },
        );
      }
      if (booking.locationLinkUsed) {
        // A retry after a lost response lands here, before the appointment is
        // checked again: the location is saved, and the page goes on to the tyre size.
        // So does a second page left open on the choice: a different choice
        // is not applied, the page says what the booking is for, and staff are told.
        const bookedService = serviceKeptOverLateChoice(booking.serviceType, parsed.data.service);
        if (bookedService && parsed.data.service) {
          sendAdminOpsPushInBackground({
            kind: 'customer_service_choice',
            ...lateServiceChoicePush(booking.customerName, parsed.data.service, bookedService),
            data: { quickBookingId: booking.id },
          });
        }
        return NextResponse.json(
          {
            error: 'Location already shared',
            code: 'ALREADY_SHARED',
            tyreStep: customerTyreStep(booking),
            ...(bookedService ? { bookedService } : {}),
          },
          { status: 409 },
        );
      }
      const schedule = readQuickBookSchedule(booking.priceBreakdown);
      await validateQuickBookSchedule(schedule);

      if (booking.locationLinkExpiry && new Date() > new Date(booking.locationLinkExpiry)) {
        return NextResponse.json({ error: 'Link expired' }, { status: 410 });
      }

      // Calculate distance from nearest available driver, fallback to garage.
      let distanceKm: number | null = null;
      let serviceOriginLat: number | null = null;
      let serviceOriginLng: number | null = null;
      let serviceOriginSource: 'driver' | 'garage' | null = null;
      let serviceOriginDriverId: string | null = null;
      let durationMinutes: number | null = null;
      let serviceDistanceMiles: number | null = null;
      let pricingDistanceMiles: number | null = null;
      let pricingDurationMinutes: number | null = null;
      let garageDistanceMiles: number | null = null;
      let pricingDistanceSource: 'driver' | 'garage' | 'garage_floor' | null = null;
      let distanceFloorApplied: boolean | null = null;

      try {
        const customerLocation = { lat: parsed.data.lat, lng: parsed.data.lng };
        const result = schedule.bookingType === 'scheduled'
          ? await resolveDistance(customerLocation, [])
          : await resolveQuickBookDistance(customerLocation);
        distanceKm = distanceResultToKm(result);
        serviceDistanceMiles = result.distanceMiles;
        pricingDistanceMiles = result.pricingDistanceMiles;
        pricingDurationMinutes = result.distanceFloorApplied
          ? result.garageDurationMinutes ?? result.durationMinutes ?? null
          : result.durationMinutes ?? null;
        garageDistanceMiles = result.garageDistanceMiles;
        pricingDistanceSource = result.pricingDistanceSource;
        distanceFloorApplied = result.distanceFloorApplied;
        serviceOriginLat = result.originLat;
        serviceOriginLng = result.originLng;
        serviceOriginSource = result.distanceSource as 'driver' | 'garage';
        serviceOriginDriverId = result.selectedDriverId ?? null;
        durationMinutes = result.durationMinutes ?? null;
      } catch {
        // Keep null; pricing falls back safely.
      }

      // Recalculate pricing with actual distance
      let basePrice: number | null = booking.basePrice ? Number(booking.basePrice) : null;
      let totalPrice: number | null = booking.totalPrice ? Number(booking.totalPrice) : null;
      let priceBreakdown: Record<string, unknown> | null = booking.priceBreakdown as Record<string, unknown> | null;

      const distanceMiles = pricingDistanceMiles ?? (distanceKm != null ? distanceKm * 0.621371 : 5);
      // The customer's choice becomes the quote's service before it is priced.
      const chosenService = appliedCustomerService(booking.serviceType, parsed.data.service);
      const serviceType = (chosenService ?? booking.serviceType ?? 'fit') as QuickBookServiceType;
      const isServiceOnly = serviceType === 'assess' || serviceType === 'locking_nut';
      const serviceChanged = chosenService != null && chosenService !== booking.serviceType;
      // A quote the customer turns into the other job is priced for one tyre:
      // its tyre lines and quantity were counted for the job staff quoted (new
      // tyres, or punctures), and the page offers a new tyre or a repair.
      // Staff who need more set them in Assisted Chat.
      const oneTyre = serviceChanged;
      // A price staff set by hand was for the other job (a locking wheel nut charge stays).
      const adjustmentAmount = Number(booking.adminAdjustmentAmount ?? 0);
      const dropAdjustment = serviceChanged && adjustmentAmount !== 0
        && !keepsAdjustmentThroughServiceChange(booking.adminAdjustmentReason);
      const pricingContext = resolveQuickBookPricingContext(schedule, resolvePricingContext(booking, priceBreakdown));
      const adminDistanceLimitMiles = getStoredAdminDistanceLimitMiles(priceBreakdown);
      if (durationMinutes == null) {
        durationMinutes = getStoredDurationMinutes(priceBreakdown);
      }
      if (pricingDurationMinutes == null) {
        pricingDurationMinutes = durationMinutes;
      }

      let weatherContext: WeatherPricingContext | null = null;
      try {
        weatherContext = schedule.bookingType === 'scheduled' ? null : await getWeatherPricingContext({
          latitude: parsed.data.lat,
          longitude: parsed.data.lng,
        });
      } catch {
        weatherContext = null;
      }

      try {
        const tyreSnapshot = extractQuickBookTyreSnapshot({
          selectedTyreProductId: booking.selectedTyreProductId,
          selectedTyreUnitPrice: booking.selectedTyreUnitPrice,
          selectedTyreBrand: booking.selectedTyreBrand,
          selectedTyrePattern: booking.selectedTyrePattern,
          selectedTyreSizeDisplay: booking.tyreSize,
        });

        // A draft already priced with tyre lines keeps them: a shared location
        // changes the distance, not the tyres. Pricing from the size and count
        // alone dropped every line after the first.
        const storedLines = isServiceOnly || oneTyre
          ? []
          : extractQuickBookTyreLineSelections({ priceBreakdown: booking.priceBreakdown });

        const priced = await calculateQuickBookPricing({
          serviceType,
          tyreSize: isServiceOnly ? null : booking.tyreSize ?? null,
          tyreCount: isServiceOnly || oneTyre ? 1 : booking.tyreCount ?? 1,
          distanceMiles,
          ...(storedLines.length > 0
            ? {
                tyreLines: tyreLineInputsFromSelections(storedLines),
                selectedTyreSnapshots: storedLines,
                resolveTyreFromSize: false,
              }
            : {
                selectedTyreSnapshot: isServiceOnly ? null : tyreSnapshot,
                resolveTyreFromSize: !isServiceOnly && !tyreSnapshot && Boolean(booking.tyreSize?.trim()),
              }),
          requireTyreForFit: false, // Don't fail if tyre not found - keep existing pricing
          adminAdjustmentAmount: dropAdjustment ? 0 : adjustmentAmount,
          adminAdjustmentReason: dropAdjustment ? null : booking.adminAdjustmentReason,
          adminDistanceLimitMiles,
          pricingContext,
          durationMinutes: schedule.bookingType === 'scheduled' ? null : pricingDurationMinutes,
          weatherContext,
          bookingDate: schedule.scheduledAt ? new Date(schedule.scheduledAt) : undefined,
        });

        basePrice = priced.breakdown.subtotal;
        totalPrice = priced.breakdown.total;
        const vehicle = (booking.priceBreakdown as { vehicle?: unknown } | null)?.vehicle;
        priceBreakdown = {
          ...priced.breakdown,
          ...(priced.tyreLineSelections.length > 0 ? { tyreLines: priced.tyreLineSelections } : {}),
          // The customer's vehicle is kept on the quote; finalize copies it onto the booking.
          ...(vehicle ? { vehicle } : {}),
          ...schedule,
          pricingContext,
          ...(adminDistanceLimitMiles != null ? { adminDistanceLimitMiles } : {}),
          weatherContext,
          durationMinutes: pricingDurationMinutes,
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
            etaMinutes: durationMinutes,
          } : null,
        };
      } catch (pricingError) {
        console.error('[location-share] pricing error, keeping existing price', pricingError);
        // Keep existing price but update service origin
        if (priceBreakdown) {
          priceBreakdown = {
            ...priceBreakdown,
            // The tyres of the job the customer changed are not kept: paying
            // (finalize) would count each of them for the new job.
            ...(oneTyre ? { tyreLines: [] } : {}),
            ...schedule,
            pricingContext,
            ...(adminDistanceLimitMiles != null ? { adminDistanceLimitMiles } : {}),
            weatherContext,
            durationMinutes: pricingDurationMinutes,
            serviceDistanceMiles,
            pricingDistanceMiles: priceBreakdown.pricingDistanceMiles ?? pricingDistanceMiles,
            pricingDurationMinutes,
            garageDistanceMiles,
            pricingDistanceSource,
            distanceFloorApplied,
            serviceOrigin: serviceOriginLat && serviceOriginLng ? {
              lat: serviceOriginLat,
              lng: serviceOriginLng,
              source: serviceOriginSource,
              driverId: serviceOriginDriverId,
              etaMinutes: durationMinutes,
            } : null,
          };
        }
      }

      const keptBreakdown = withCustomerTyreReport(
        withQuickBookWorkspace(priceBreakdown ?? {}, readQuickBookWorkspace(booking.priceBreakdown)),
        booking.priceBreakdown,
      );
      // A choice that changes the job is kept on the quote, so a staff edit
      // cannot undo it unnoticed. A customer who keeps the job staff quoted
      // leaves nothing to undo: staff can change it as before.
      const savedBreakdown = chosenService && serviceChanged
        ? recordCustomerServiceChoice(keptBreakdown, chosenService, new Date())
        : withCustomerServiceChoice(keptBreakdown, booking.priceBreakdown);
      // A quote saved for the other job is not confirmed or texted as it is.
      // Before the change is saved: a failure here leaves the job unchanged.
      if (serviceChanged) await expireSavedQuotesForNewJob(booking.id, new Date());
      await db
        .update(quickBookings)
        .set({
          locationLat: String(parsed.data.lat),
          locationLng: String(parsed.data.lng),
          locationAddress: parsed.data.address ?? null,
          locationLinkUsed: true,
          ...(chosenService && serviceChanged ? { serviceType: chosenService } : {}),
          // Saved with the price, so paying (finalize) works it out from the same inputs.
          ...(oneTyre ? { tyreCount: 1 } : {}),
          ...(dropAdjustment ? { adminAdjustmentAmount: '0.00', adminAdjustmentReason: null } : {}),
          distanceKm: distanceKm != null ? String(distanceKm) : null,
          basePrice: basePrice != null ? basePrice.toFixed(2) : booking.basePrice,
          totalPrice: totalPrice != null ? totalPrice.toFixed(2) : booking.totalPrice,
          priceBreakdown: savedBreakdown,
          status: 'location_received',
          updatedAt: new Date(),
        })
        .where(eq(quickBookings.id, booking.id));

      // The admin who sent the link is waiting for this; tell the staff iPhones.
      // A link is used once, so one share makes one alert.
      sendAdminOpsPushInBackground({
        kind: 'location_shared',
        title: 'Customer location received',
        body: locationSharedBody(booking.customerName, postcodeIn(parsed.data.address), postcodeIn(booking.locationPostcode), chosenService),
        data: { quickBookingId: booking.id },
      });

      // The page goes on to ask for the tyre size when the job needs it, or
      // straight to the price for a job without a tyre.
      const saved = {
        ...booking,
        serviceType,
        ...(oneTyre ? { tyreCount: 1 } : {}),
        priceBreakdown: savedBreakdown,
        locationLinkUsed: true,
        locationLat: String(parsed.data.lat),
        locationLng: String(parsed.data.lng),
      };
      const tyreStep = customerTyreStep(saved);
      const priceStep = tyreStep.ask ? null : customerPriceStep(saved);
      return NextResponse.json({ success: true, distanceKm, ...schedule, tyreStep, priceStep: { offer: priceStep?.offer === true } });
    });
  } catch (error) {
    if (error instanceof QuickBookScheduleError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    console.error('[location-share] update failed', error);
    return NextResponse.json({ error: 'Could not save this location. Please try again.' }, { status: 503 });
  }
}
