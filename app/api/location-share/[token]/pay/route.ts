import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db';
import { bookings, quickBookings } from '@/lib/db/schema';
import { getAppOrigin } from '@/lib/config/site';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';
import { refreshBookingCheckout } from '@/lib/payments/booking-checkout-refresh';
import { StripePaymentConflict } from '@/lib/stripe';
import { signCustomerBookingAccessToken } from '@/lib/customer-booking-access';
import {
  checkRateLimit,
  getClientIp,
  logSecurityRejection,
  RATE_LIMITS,
  rateLimitedResponse,
} from '@/lib/security';
import { sendAdminOpsPushInBackground } from '@/lib/notifications/admin-ops-push';
import { readQuickBookSchedule } from '@/lib/quick-book-schedule';
import { finalizeQuickBookingLocked } from '@/lib/quick-book-finalize';
import {
  customerPayingPush,
  customerPaymentFailedPush,
  customerPriceStep,
  liveCustomerQuote,
} from '@/lib/location-share/customer-price';
import { bookingPageState, customerLinkClosed, withBookingLinks } from '@/lib/location-share/customer-price-state';

/** The amount the page showed. Never charged as sent: only compared. */
const bodySchema = z.object({ totalPence: z.number().int().positive() });

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const QUOTE_KEY = 'customerQuote';
const PAY_FAILED_KEY = 'customerPayFailedAt';

async function successUrl(booking: { bookingId: string; refNumber: string }): Promise<string> {
  // The success page shows the booking only to a browser holding its access token.
  const accessToken = await signCustomerBookingAccessToken(booking);
  return `${getAppOrigin()}/success/${encodeURIComponent(booking.refNumber)}?accessToken=${encodeURIComponent(accessToken)}`;
}

function cancelUrl(token: string): string {
  return `${getAppOrigin()}/locate/${token}?payment=cancelled`;
}

/**
 * POST /api/location-share/[token]/pay
 *
 * The customer accepts the price from "Get price" and is sent to Stripe.
 * The price is worked out again from the same stored inputs; if it is not the
 * amount the customer saw, nothing is created and the page shows the new one.
 * A quote already made into a booking (by the admin's payment link, or by an
 * earlier tap here) is paid through that booking, never a second one.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`location-share-pay:${ip}`, RATE_LIMITS.locationShare);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/location-share/pay', status: 429, routeKey: 'location-share-pay' });
    return rateLimitedResponse(rl);
  }

  const { token } = await params;
  if (!token || token.length !== 64) {
    return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  // No amount: the page shows the price again (or the booking's) before anything is paid.
  const shownPence = parsed.success ? parsed.data.totalPence : null;

  const [initial] = await db
    .select({
      id: quickBookings.id,
      bookingId: quickBookings.bookingId,
      customerName: quickBookings.customerName,
      locationLinkUsed: quickBookings.locationLinkUsed,
      locationLinkExpiry: quickBookings.locationLinkExpiry,
    })
    .from(quickBookings)
    .where(eq(quickBookings.locationLinkToken, token))
    .limit(1);
  if (!initial) return NextResponse.json({ error: 'Invalid link' }, { status: 404 });

  try {
    if (initial.bookingId) return await payExistingBooking(initial, initial.bookingId, token, shownPence);
    if (shownPence == null) {
      return NextResponse.json({ error: 'Please get your price first.', code: 'QUOTE_EXPIRED' }, { status: 409 });
    }

    type Locked = { response: NextResponse } | { existingBookingId: string };
    const created = await withStripePaymentLock(`quick-book:${initial.id}`, async (lockClient): Promise<Locked> => {
      const [booking] = await db.select().from(quickBookings).where(eq(quickBookings.id, initial.id)).limit(1);
      if (!booking || booking.locationLinkToken !== token) {
        return { response: NextResponse.json({ error: 'Invalid link' }, { status: 404 }) };
      }
      // Made into a booking while this request waited for the lock.
      if (booking.bookingId) return { existingBookingId: booking.bookingId };

      const now = new Date();
      const step = customerPriceStep(booking, now);
      if (!step.offer) {
        return { response: NextResponse.json({ error: 'This link cannot take a payment now. Please call us on 0131 287 7618.', code: 'CLOSED' }, { status: 409 }) };
      }
      const quote = liveCustomerQuote(booking.priceBreakdown, now);
      if (!quote) {
        return { response: NextResponse.json({ error: 'Your price has expired. Here is the latest price.', code: 'QUOTE_EXPIRED' }, { status: 409 }) };
      }
      if (quote.totalPence !== shownPence) {
        return { response: NextResponse.json({ error: 'The price has changed. Please check the new price.', code: 'PRICE_CHANGED' }, { status: 409 }) };
      }

      const finalized = await finalizeQuickBookingLocked({
        id: booking.id,
        lockClient,
        // Without the caller's headers: a public page must not choose the workspace.
        request: new Request(request.url, { method: 'POST' }),
        actor: { userId: null, role: 'customer' },
        paymentMethod: 'stripe',
        depositPercent: 0.2,
        customerEmailMode: 'walk_in_customer',
        bodyTyreLines: null,
        bodyTiming: readQuickBookSchedule(booking.priceBreakdown),
        useStoredDistance: true,
        expectedTotalPence: quote.totalPence,
        paymentSource: 'website',
        checkoutUrls: async (made) => ({ successUrl: await successUrl(made), cancelUrl: cancelUrl(token) }),
        statusNote: 'Customer accepted the price on the location link — awaiting Stripe payment',
        notificationTitle: 'Customer is paying online',
      });

      if (finalized.status === 409 && finalized.body.code === 'PRICE_CHANGED') {
        // Forget the old price, so "Get price" works it out again.
        const breakdown = { ...asRecord(booking.priceBreakdown) };
        delete breakdown[QUOTE_KEY];
        await db.update(quickBookings).set({ priceBreakdown: breakdown }).where(eq(quickBookings.id, booking.id));
        return { response: NextResponse.json({ error: 'The price has changed. Please check the new price.', code: 'PRICE_CHANGED' }, { status: 409 }) };
      }
      const paymentUrl = finalized.body.paymentUrl;
      if (finalized.status !== 200 || typeof paymentUrl !== 'string' || !paymentUrl) {
        console.error('[location-share:pay] finalize refused', { status: finalized.status, code: finalized.body.code, error: finalized.body.error });
        // The customer was ready to pay: staff call them, once per quote.
        const breakdown = asRecord(booking.priceBreakdown) ?? {};
        if (!breakdown[PAY_FAILED_KEY]) {
          await db.update(quickBookings)
            .set({ priceBreakdown: { ...breakdown, [PAY_FAILED_KEY]: now.toISOString() } })
            .where(eq(quickBookings.id, booking.id));
          sendAdminOpsPushInBackground({
            kind: 'customer_needs_price',
            ...customerPaymentFailedPush(booking.customerName),
            data: { quickBookingId: booking.id },
          });
        }
        return { response: NextResponse.json({ error: 'We could not start the payment. Please call us on 0131 287 7618.', code: 'PAYMENT_UNAVAILABLE' }, { status: 502 }) };
      }

      sendAdminOpsPushInBackground({
        kind: 'customer_paying',
        ...customerPayingPush(booking.customerName, quote.totalPence),
        data: { quickBookingId: booking.id, ...(typeof finalized.body.bookingId === 'string' ? { bookingId: finalized.body.bookingId } : {}) },
      });
      return { response: NextResponse.json({ checkoutUrl: paymentUrl }) };
    });

    if ('existingBookingId' in created) return await payExistingBooking(initial, created.existingBookingId, token, shownPence);
    return created.response;
  } catch (error) {
    if (error instanceof StripePaymentConflict) {
      return NextResponse.json({ error: 'Your payment is being checked. Please wait a moment and reload this page.', code: 'PAYMENT_IN_PROGRESS' }, { status: 409 });
    }
    console.error('[location-share:pay] failed', error);
    return NextResponse.json({ error: 'We could not start the payment. Please try again.' }, { status: 503 });
  }
}

/**
 * The quote is already a booking (the admin's payment link, or an earlier tap
 * here): its own payment page at its own amount, which the page must have
 * shown, or where it stands. Only while the link is open, as for the rest.
 */
async function payExistingBooking(
  link: { locationLinkUsed: boolean | null; locationLinkExpiry: Date | null },
  bookingId: string,
  token: string,
  shownPence: number | null,
): Promise<NextResponse> {
  if (!link.locationLinkUsed || customerLinkClosed(link, new Date())) {
    return NextResponse.json({ error: 'This link cannot take a payment now. Please call us on 0131 287 7618.', code: 'CLOSED' }, { status: 409 });
  }
  return withStripePaymentLock(bookingId, async () => {
    const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!booking) {
      return NextResponse.json({ error: 'We could not find your booking. Please call us on 0131 287 7618.', code: 'BOOKING_NOT_FOUND' }, { status: 404 });
    }
    const state = bookingPageState(booking, null);
    if (!state) {
      return NextResponse.json({ error: 'This link cannot take a payment now. Please call us on 0131 287 7618.', code: 'CLOSED' }, { status: 409 });
    }
    if (state.state !== 'awaiting_payment') {
      // Where it stands, with its reference and invoice link for the page.
      const linked = await withBookingLinks(state, booking, link);
      return NextResponse.json({ state: state.state, ...(linked && 'booking' in linked ? { booking: linked.booking } : {}) });
    }
    if (shownPence !== state.price.totalPence) {
      // The page shows the booking's own amount before the customer pays it.
      return NextResponse.json({ error: 'The price has changed. Please check the new price.', code: 'PRICE_CHANGED' }, { status: 409 });
    }
    const refreshed = await refreshBookingCheckout(booking, {
      successUrl: await successUrl({ bookingId: booking.id, refNumber: booking.refNumber }),
      cancelUrl: cancelUrl(token),
      source: 'website',
      kind: 'location_link_checkout',
      // A tap again on an open payment page is not a new link.
      recordWhenReused: false,
    });
    if (!refreshed.ok || !refreshed.checkoutUrl) {
      return NextResponse.json({ error: 'We could not start the payment. Please call us on 0131 287 7618.', code: 'PAYMENT_UNAVAILABLE' }, { status: 502 });
    }
    return NextResponse.json({ checkoutUrl: refreshed.checkoutUrl });
  });
}
