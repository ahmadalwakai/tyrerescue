import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { quickBookings } from '@/lib/db/schema';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';
import {
  checkRateLimit,
  getClientIp,
  logSecurityRejection,
  RATE_LIMITS,
  rateLimitedResponse,
} from '@/lib/security';
import { sendAdminOpsPushInBackground } from '@/lib/notifications/admin-ops-push';
import {
  calculateQuickBookPricing,
  QuickBookPricingError,
  type QuickBookServiceType,
} from '@/lib/quick-book-pricing';
import { readQuickBookSchedule, resolveQuickBookPricingContext } from '@/lib/quick-book-schedule';
import type { PricingContext } from '@/lib/pricing-engine';
import { normalizeTyreSize } from '@/lib/inventory/tyre-size';
import { finalizeQuickBookingLocked } from '@/lib/quick-book-finalize';
import { customerPricePageState } from '@/lib/location-share/customer-price-state';
import {
  CUSTOMER_QUOTE_TTL_MS,
  customerNeedsPricePush,
  customerPriceStep,
  customerPriceSummary,
  liveCustomerQuote,
  withCustomerQuote,
  type CustomerQuote,
} from '@/lib/location-share/customer-price';
import { vanTyreSize } from '@/lib/location-share/customer-tyre-size';

const PRICE_REQUEST_KEY = 'customerPriceRequestAt';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * POST /api/location-share/[token]/quote
 *
 * "Get price" on the customer's location link. The price is worked out by the
 * finalize code without writing a booking, so paying charges this amount, and
 * kept on the quote for CUSTOMER_QUOTE_TTL_MS. A job the page cannot price by
 * itself tells the staff iPhones, once, to call the customer with a price.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`location-share-quote:${ip}`, RATE_LIMITS.locationShare);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/location-share/quote', status: 429, routeKey: 'location-share-quote' });
    return rateLimitedResponse(rl);
  }

  const { token } = await params;
  if (!token || token.length !== 64) {
    return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  }

  const [initial] = await db
    .select({ id: quickBookings.id })
    .from(quickBookings)
    .where(eq(quickBookings.locationLinkToken, token))
    .limit(1);
  if (!initial) return NextResponse.json({ error: 'Invalid link' }, { status: 404 });

  try {
    // The admin's edits and finalize hold this lock while they price and write.
    return await withStripePaymentLock(`quick-book:${initial.id}`, async (lockClient) => {
      const [booking] = await db.select().from(quickBookings).where(eq(quickBookings.id, initial.id)).limit(1);
      if (!booking || booking.locationLinkToken !== token) {
        return NextResponse.json({ error: 'Invalid link' }, { status: 404 });
      }
      const now = new Date();
      // The quote as saved so far in this request.
      let current: Record<string, unknown> = asRecord(booking.priceBreakdown) ?? {};

      const needsStaff = async () => {
        // One alert per quote: a customer tapping again must not ring the phones again.
        if (!current[PRICE_REQUEST_KEY]) {
          current = { ...current, [PRICE_REQUEST_KEY]: now.toISOString() };
          await db
            .update(quickBookings)
            .set({ priceBreakdown: current })
            .where(eq(quickBookings.id, booking.id));
          sendAdminOpsPushInBackground({
            kind: 'customer_needs_price',
            ...customerNeedsPricePush(booking.customerName),
            data: { quickBookingId: booking.id },
          });
        }
        return NextResponse.json({ priced: false, reason: 'manual' });
      };

      const step = customerPriceStep(booking, now);
      if (!step.offer) {
        switch (step.reason) {
          case 'finalized':
            // The page shows the booking instead: its price to pay, or where it stands.
            return NextResponse.json({
              error: 'This booking is already made.', code: 'FINALIZED', state: await customerPricePageState(booking, now),
            }, { status: 409 });
          case 'location_first':
            return NextResponse.json({ error: 'Please share your location first.', code: 'LOCATION_FIRST' }, { status: 409 });
          case 'size_first':
            return NextResponse.json({ error: 'Please send your tyre size first.', code: 'SIZE_FIRST' }, { status: 409 });
          case 'closed':
            return NextResponse.json({ error: 'This link has closed. Please call us on 0333 015 2519.', code: 'CLOSED' }, { status: 409 });
          default:
            return needsStaff();
        }
      }

      // The same price again while it can still be paid.
      const live = liveCustomerQuote(booking.priceBreakdown, now);
      const liveSummary = live ? customerPriceSummary(booking.priceBreakdown, live) : null;
      if (liveSummary) return NextResponse.json({ priced: true, price: liveSummary });

      const schedule = readQuickBookSchedule(booking.priceBreakdown);
      let restoreTyres: (() => Promise<void>) | null = null;

      if (step.size) {
        // The customer's size on a quote with no tyres yet: choose its tyre the
        // way the admin's "Get price" does (budget first for an emergency).
        const quantity = Math.max(1, booking.tyreCount ?? 1);
        // The catalogue's own form (205/55/R16): the tyre lookup matches it exactly,
        // and a display form such as "205/55 R16" finds nothing.
        const typed = normalizeTyreSize(step.size);
        // A size typed without its C ("235/65 R16") with no tyre of its own:
        // the van tyre of that size (lib/location-share/customer-tyre-size.ts).
        const van = vanTyreSize(typed);
        const pricingContext = resolveQuickBookPricingContext(schedule,
          typeof current.pricingContext === 'string' ? current.pricingContext as PricingContext : undefined);
        let chosen: Awaited<ReturnType<typeof calculateQuickBookPricing>> | null = null;
        let size = typed;
        for (const candidate of van ? [typed, van] : [typed]) {
          size = candidate;
          try {
            chosen = await calculateQuickBookPricing({
              serviceType: (booking.serviceType ?? 'fit') as QuickBookServiceType,
              bookingDate: schedule.scheduledAt ? new Date(schedule.scheduledAt) : undefined,
              tyreSize: size,
              tyreCount: quantity,
              tyreLines: [{ id: 'tyre-1', size, quantity }],
              // Only the tyre is taken from this; the price is worked out below.
              distanceMiles: booking.distanceKm ? Number(booking.distanceKm) * 0.621371 : 5,
              resolveTyreFromSize: true,
              requireTyreForFit: true,
              pricingContext,
            });
            break;
          } catch (error) {
            if (error instanceof QuickBookPricingError && error.code === 'NO_TYRE' && van && candidate === typed) continue;
            if (!(error instanceof QuickBookPricingError)) console.error('[location-share:quote] tyre choice failed', error);
            return needsStaff();
          }
        }
        if (!chosen) return needsStaff();
        // Put back as it was if this price cannot be worked out.
        const before = {
          tyreSize: booking.tyreSize,
          tyreCount: booking.tyreCount,
          selectedTyreProductId: booking.selectedTyreProductId,
          selectedTyreUnitPrice: booking.selectedTyreUnitPrice,
          selectedTyreBrand: booking.selectedTyreBrand,
          selectedTyrePattern: booking.selectedTyrePattern,
        };
        const beforeBreakdown = current;
        restoreTyres = async () => {
          current = beforeBreakdown;
          await db.update(quickBookings).set({ ...before, priceBreakdown: current }).where(eq(quickBookings.id, booking.id));
        };
        current = { ...current, tyreLines: chosen.tyreLineSelections };
        await db
          .update(quickBookings)
          .set({
            tyreSize: chosen.normalizedTyreSize ?? size,
            tyreCount: quantity,
            selectedTyreProductId: chosen.selectedTyreSnapshot?.productId ?? null,
            selectedTyreUnitPrice: chosen.selectedTyreSnapshot?.unitPrice != null
              ? chosen.selectedTyreSnapshot.unitPrice.toFixed(2)
              : null,
            selectedTyreBrand: chosen.selectedTyreSnapshot?.brand ?? null,
            selectedTyrePattern: chosen.selectedTyreSnapshot?.pattern ?? null,
            priceBreakdown: current,
          })
          .where(eq(quickBookings.id, booking.id));
      }

      const priced = await finalizeQuickBookingLocked({
        id: booking.id,
        lockClient,
        // Without the caller's headers: a public page must not choose the workspace.
        request: new Request(request.url, { method: 'POST' }),
        actor: { userId: null, role: 'customer' },
        paymentMethod: 'stripe',
        depositPercent: 0.2,
        customerEmailMode: 'walk_in_customer',
        bodyTyreLines: null,
        bodyTiming: schedule,
        dryRun: true,
      });
      const pricedBreakdown = asRecord(priced.body.breakdown);
      const totalPence = priced.body.totalPence;
      if (priced.status !== 200 || priced.body.dryRun !== true || !pricedBreakdown
        || typeof totalPence !== 'number' || !Number.isSafeInteger(totalPence)) {
        await restoreTyres?.();
        if (priced.status === 409 && priced.body.error === 'Already finalized') {
          return NextResponse.json({ error: 'This booking is already made.', code: 'FINALIZED' }, { status: 409 });
        }
        if (priced.status >= 500) console.error('[location-share:quote] pricing failed', priced.body);
        return needsStaff();
      }

      const etaMinutes = typeof priced.body.etaMinutes === 'number' && schedule.bookingType === 'emergency'
        ? Math.round(priced.body.etaMinutes)
        : null;
      const quote: CustomerQuote = {
        totalPence,
        quotedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + CUSTOMER_QUOTE_TTL_MS).toISOString(),
        etaMinutes,
      };
      // The finalize breakdown, with what it does not rebuild (the map origin
      // the app shows) kept from before. Saved as a finalize would save it, so
      // paying works the price out again from the same stored inputs.
      const savedBreakdown = withCustomerQuote({ ...current, ...pricedBreakdown }, quote);
      const snapshot = asRecord(priced.body.selectedTyreSnapshot);
      const distanceKm = typeof priced.body.distanceKm === 'number' ? priced.body.distanceKm : null;
      await db
        .update(quickBookings)
        .set({
          totalPrice: (totalPence / 100).toFixed(2),
          basePrice: typeof pricedBreakdown.subtotal === 'number' ? pricedBreakdown.subtotal.toFixed(2) : booking.basePrice,
          ...(distanceKm != null ? { distanceKm: distanceKm.toFixed(2) } : {}),
          ...(snapshot ? {
            selectedTyreProductId: typeof snapshot.productId === 'string' ? snapshot.productId : null,
            selectedTyreUnitPrice: typeof snapshot.unitPrice === 'number' ? snapshot.unitPrice.toFixed(2) : null,
            selectedTyreBrand: typeof snapshot.brand === 'string' ? snapshot.brand : null,
            selectedTyrePattern: typeof snapshot.pattern === 'string' ? snapshot.pattern : null,
          } : {}),
          priceBreakdown: savedBreakdown,
          // The quote's price was worked out again: a saved scheduled quote of
          // the admin's is marked for review (lib/admin-quotes.ts).
          updatedAt: now,
        })
        .where(eq(quickBookings.id, booking.id));

      const price = customerPriceSummary(savedBreakdown, quote);
      if (!price) return needsStaff();
      return NextResponse.json({ priced: true, price });
    });
  } catch (error) {
    console.error('[location-share:quote] failed', error);
    return NextResponse.json({ error: 'We could not work out your price. Please try again.' }, { status: 503 });
  }
}
