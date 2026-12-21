import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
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
  customerTyreSizePush,
  customerTyreStep,
  quoteTyreSizes,
  readCustomerTyreReport,
  recordCustomerTyreReport,
  sameTyreSizes,
  type CustomerTyreReport,
} from '@/lib/location-share/customer-tyre-size';
import { MAX_TYRE_SIZE_INPUT_LENGTH, parseTyreSizeInput } from '@/lib/tyre-size-input';
import { customerPriceStep } from '@/lib/location-share/customer-price';

const answerSchema = z.discriminatedUnion('answer', [
  z.object({ answer: z.literal('size'), size: z.string().max(MAX_TYRE_SIZE_INPUT_LENGTH) }),
  // The sizes the customer was shown. The quote can change while the page is open.
  z.object({ answer: z.literal('confirm'), sizes: z.array(z.string().max(MAX_TYRE_SIZE_INPUT_LENGTH)).max(8).optional() }),
  z.object({ answer: z.literal('unknown') }),
]);

const INVALID_SIZE = 'That does not look like a tyre size. Check the side of the tyre for something like 205/55 R16.';

/**
 * The customer's tyre size, sent from the location link after their location.
 * It is kept on the quote for the admin. It changes nothing else here: the
 * customer's "Get price" (../quote) chooses the tyre for it.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`location-share-tyre:${ip}`, RATE_LIMITS.locationShare);
  if (!rl.ok) {
    logSecurityRejection({
      req: request,
      reason: 'rate_limited',
      route: '/api/location-share/tyre-size',
      status: 429,
      routeKey: 'location-share-tyre',
    });
    return rateLimitedResponse(rl);
  }

  const { token } = await params;
  if (!token || token.length !== 64) {
    return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  }

  const parsed = answerSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: INVALID_SIZE }, { status: 400 });
  }
  const typed = parsed.data.answer === 'size' ? parseTyreSizeInput(parsed.data.size) : null;
  if (typed && !typed.ok) {
    return NextResponse.json({ error: INVALID_SIZE }, { status: 400 });
  }
  const shown = parsed.data.answer === 'confirm' && parsed.data.sizes
    ? parsed.data.sizes.map((size) => parseTyreSizeInput(size))
    : null;
  if (shown && (shown.length === 0 || shown.some((size) => !size.ok))) {
    return NextResponse.json({ error: INVALID_SIZE }, { status: 400 });
  }
  const shownSizes = shown?.flatMap((size) => (size.ok ? [size.size] : [])) ?? null;

  const [initialBooking] = await db
    .select({ id: quickBookings.id })
    .from(quickBookings)
    .where(eq(quickBookings.locationLinkToken, token))
    .limit(1);
  if (!initialBooking) {
    return NextResponse.json({ error: 'Invalid link' }, { status: 404 });
  }

  try {
    // The admin's edits hold this lock while they rewrite the price breakdown,
    // and the answer is saved inside it.
    return await withStripePaymentLock(`quick-book:${initialBooking.id}`, async () => {
      const [booking] = await db.select().from(quickBookings).where(eq(quickBookings.id, initialBooking.id)).limit(1);
      if (!booking || booking.locationLinkToken !== token) {
        return NextResponse.json({ error: 'Invalid link' }, { status: 404 });
      }
      if (!booking.locationLinkUsed) {
        return NextResponse.json({ error: 'Please share your location first.', code: 'LOCATION_FIRST' }, { status: 409 });
      }

      const now = new Date();
      // A second "I can't find it" changes nothing and must not ring the staff phones again.
      // A repair, priced without the size, goes on to the price as after the first answer.
      if (parsed.data.answer === 'unknown' && readCustomerTyreReport(booking.priceBreakdown)?.answer === 'unknown') {
        const { offer } = customerPriceStep(booking, now);
        return NextResponse.json({ success: true, answer: 'unknown', ...(offer ? { priceStep: { offer } } : {}) });
      }
      const step = customerTyreStep(booking, now);
      if (!step.ask) {
        const answered = readCustomerTyreReport(booking.priceBreakdown);
        return answered && answered.answer !== 'unknown'
          ? NextResponse.json({ error: 'We already have your tyre size.', code: 'ALREADY_ANSWERED' }, { status: 409 })
          : NextResponse.json({ error: 'This request has closed. Please tell us your tyre size when we call.', code: 'CLOSED' }, { status: 409 });
      }

      const quoteSizes = quoteTyreSizes(booking);
      if (parsed.data.answer === 'confirm' && quoteSizes.length === 0 && !shownSizes) {
        return NextResponse.json({ error: 'There is no tyre size to confirm.', code: 'NOTHING_TO_CONFIRM' }, { status: 409 });
      }

      // "Yes" confirms the sizes the customer saw. If the admin changed the
      // quote meanwhile, it is recorded as those sizes, so staff are told they differ.
      const report: CustomerTyreReport = typed?.ok
        ? { answer: 'size', sizes: [typed.size], at: now.toISOString() }
        : parsed.data.answer === 'confirm'
        ? shownSizes && !sameTyreSizes(shownSizes, quoteSizes)
          ? { answer: 'size', sizes: shownSizes, at: now.toISOString() }
          : { answer: 'confirm', sizes: quoteSizes, at: now.toISOString() }
        : { answer: 'unknown', sizes: [], at: now.toISOString() };

      // updatedAt is left alone: the answer does not change the price, and a
      // newer updatedAt marks a saved scheduled quote for review (lib/admin-quotes.ts).
      const savedBreakdown = recordCustomerTyreReport(booking.priceBreakdown, report);
      // A puncture repair is priced without a tyre, so no later step writes a size
      // onto the quote. The size the customer typed is saved when the quote has
      // none that can be read ("205/55" is not one), for the booking and the
      // fitter, in the catalogue's form the price step writes for a new tyre. A
      // size already on the quote stays: staff decide which is right, and the
      // alert tells them the customer's differs.
      const repairSize = booking.serviceType === 'repair' && typed?.ok && quoteSizes.length === 0 ? typed.size : null;
      await db
        .update(quickBookings)
        .set({ priceBreakdown: savedBreakdown, ...(repairSize ? { tyreSize: repairSize } : {}) })
        .where(eq(quickBookings.id, booking.id));

      sendAdminOpsPushInBackground({
        kind: 'customer_tyre_size',
        ...customerTyreSizePush({ customerName: booking.customerName, report, quoteSizes }),
        data: { quickBookingId: booking.id },
      });

      // A size the page can price goes on to "Get price".
      const priceStep = customerPriceStep({ ...booking, priceBreakdown: savedBreakdown }, now);
      return NextResponse.json({ success: true, answer: parsed.data.answer, priceStep: { offer: priceStep.offer } });
    });
  } catch (error) {
    console.error('[location-share:tyre-size] update failed', error);
    return NextResponse.json({ error: 'Could not save your tyre size. Please try again.' }, { status: 503 });
  }
}
