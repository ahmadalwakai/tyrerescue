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
import { customerPricePageState, discountStateFor } from '@/lib/location-share/customer-price-state';
import { discountCallPromised } from '@/lib/location-share/price-discount';
import { checkCustomerPrice, customerPriceRowUpdate } from '@/lib/location-share/customer-price-check';
import {
  CONFIRMED_KEY,
  confirmationAdjustmentToUndo,
  priceConfirmPush,
  priceDeclined,
  proposalOverdue,
  proposalStale,
  proposalTyreLabels,
  readPriceProposal,
  withPriceProposal,
  type PriceProposal,
} from '@/lib/location-share/price-confirmation';
import { adminPriceConfirmationReady, markCustomerPageSeen } from '@/lib/location-share/price-confirmation-store';
import {
  CUSTOMER_QUOTE_TTL_MS,
  customerNeedsPricePush,
  customerPriceStep,
  customerPriceSummary,
  liveCustomerQuote,
  withCustomerQuote,
  withoutCustomerQuote,
  type CustomerQuote,
} from '@/lib/location-share/customer-price';
import { vanTyreSize } from '@/lib/location-share/customer-tyre-size';

const PRICE_REQUEST_KEY = 'customerPriceRequestAt';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * GET /api/location-share/[token]/quote
 *
 * Where the price stands, for a page waiting while staff confirm it. Asking
 * also notes that the page is open (a confirmed price then needs no text).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`location-share-poll:${ip}`, RATE_LIMITS.locationSharePoll);
  if (!rl.ok) return rateLimitedResponse(rl);

  const { token } = await params;
  if (!token || token.length !== 64) {
    return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  }
  const [booking] = await db.select().from(quickBookings).where(eq(quickBookings.locationLinkToken, token)).limit(1);
  if (!booking || !booking.locationLinkUsed) return NextResponse.json({ error: 'Invalid link' }, { status: 404 });
  const now = new Date();
  const priceStep = await customerPricePageState(booking, now);
  if (priceStep?.state === 'confirming' || priceStep?.state === 'discount') {
    await markCustomerPageSeen(booking.id, booking.priceBreakdown, now);
  }
  return NextResponse.json({ priceStep }, { headers: { 'Cache-Control': 'no-store' } });
}

/**
 * POST /api/location-share/[token]/quote
 *
 * "Get price" on the customer's location link. The price is worked out by the
 * finalize code without writing a booking, so paying charges this amount.
 * Once staff can confirm prices from Assisted Chat, it waits for them
 * (lib/location-share/price-confirmation.ts) and the page shows it when they
 * do; until then it is kept on the quote for CUSTOMER_QUOTE_TTL_MS and shown
 * at once. A job the page cannot price by itself tells the staff iPhones,
 * once, to call the customer with a price.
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
            return NextResponse.json({ error: 'This link has closed. Please call us on 0131 287 7618.', code: 'CLOSED' }, { status: 409 });
          default:
            return needsStaff();
        }
      }

      const live = liveCustomerQuote(booking.priceBreakdown, now);
      const liveSummary = live ? customerPriceSummary(booking.priceBreakdown, live) : null;
      const waiting = readPriceProposal(current);
      const waitingNow = waiting && !proposalStale(waiting, now) ? waiting : null;

      // A discount staff are deciding on: the page keeps waiting for it, with
      // the price shown before still payable.
      if (waitingNow?.discount) {
        await markCustomerPageSeen(booking.id, booking.priceBreakdown, now);
        return NextResponse.json({
          priced: false,
          reason: 'discount',
          overdue: proposalOverdue(waitingNow, now),
          budgetPence: waitingNow.discount.budgetPence,
          price: liveSummary,
        });
      }

      // The same price again while it can still be paid.
      if (liveSummary) {
        return NextResponse.json({ priced: true, price: liveSummary, ...discountStateFor(booking.priceBreakdown, liveSummary.totalPence) });
      }

      // A price waiting for staff: the page keeps waiting, and nothing is sent again.
      if (waitingNow) {
        await markCustomerPageSeen(booking.id, booking.priceBreakdown, now);
        return NextResponse.json({ priced: false, reason: 'confirming', overdue: proposalOverdue(waitingNow, now) });
      }
      // Staff chose to call the customer instead of sending a price.
      // So did staff who answered a discount request with a call, once the
      // price the customer had is gone: no new price goes out behind the call.
      if (priceDeclined(current) || discountCallPromised(current)) return NextResponse.json({ priced: false, reason: 'manual' });

      // Asked before anything is written. If it cannot be known, the customer is
      // asked to try again (503 below) rather than shown a price nobody confirmed.
      const confirmFirst = await adminPriceConfirmationReady(now);

      // A total an earlier confirmation set was for that price only: this one
      // is worked out without it, unless staff have changed it since.
      const undo = confirmationAdjustmentToUndo(current, booking);
      if (undo || current[CONFIRMED_KEY]) {
        const rest = { ...current };
        delete rest[CONFIRMED_KEY];
        current = rest;
        await db.update(quickBookings)
          .set({ ...(undo ?? {}), priceBreakdown: current })
          .where(eq(quickBookings.id, booking.id));
      }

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

      const checked = await checkCustomerPrice({ quickBookingId: booking.id, lockClient, requestUrl: request.url, schedule });
      if (!checked.ok) {
        await restoreTyres?.();
        if (checked.status === 409 && checked.body.error === 'Already finalized') {
          return NextResponse.json({ error: 'This booking is already made.', code: 'FINALIZED' }, { status: 409 });
        }
        if (checked.status >= 500) console.error('[location-share:quote] pricing failed', checked.body);
        return needsStaff();
      }
      const { check } = checked;
      // The finalize breakdown, with what it does not rebuild (the map origin
      // the app shows) kept from before. Saved as a finalize would save it, so
      // paying works the price out again from the same stored inputs.
      const priced = { ...withoutCustomerQuote(current), ...check.breakdown };

      if (confirmFirst) {
        // Staff confirm it first; the customer sees nothing of it until then.
        if (!customerPriceSummary(priced, { totalPence: check.totalPence, etaMinutes: check.etaMinutes, expiresAt: null })) {
          return needsStaff();
        }
        const proposal: PriceProposal = {
          totalPence: check.totalPence, proposedAt: now.toISOString(), etaMinutes: check.etaMinutes, remindedAt: null, discount: null,
        };
        const savedBreakdown = withPriceProposal(priced, proposal);
        await db.update(quickBookings)
          .set(customerPriceRowUpdate(booking, check, savedBreakdown, now))
          .where(eq(quickBookings.id, booking.id));
        sendAdminOpsPushInBackground({
          kind: 'price_needs_confirm',
          ...priceConfirmPush(booking.customerName, check.totalPence, proposalTyreLabels(savedBreakdown, booking.serviceType)),
          data: { quickBookingId: booking.id, proposedAt: proposal.proposedAt },
        });
        await markCustomerPageSeen(booking.id, savedBreakdown, now);
        return NextResponse.json({ priced: false, reason: 'confirming', overdue: false });
      }

      const quote: CustomerQuote = {
        totalPence: check.totalPence,
        quotedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + CUSTOMER_QUOTE_TTL_MS).toISOString(),
        etaMinutes: check.etaMinutes,
      };
      const savedBreakdown = withCustomerQuote(priced, quote);
      await db.update(quickBookings)
        .set(customerPriceRowUpdate(booking, check, savedBreakdown, now))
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
