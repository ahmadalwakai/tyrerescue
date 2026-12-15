import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { db } from '@/lib/db';
import { quickBookings } from '@/lib/db/schema';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';
import { StripePaymentConflict } from '@/lib/stripe';
import { readQuickBookSchedule } from '@/lib/quick-book-schedule';
import { getOutboundUrl } from '@/lib/config/site';
import { sendVoodooSms } from '@/lib/voodoo-sms';
import { checkCustomerPrice, customerPriceRowUpdate } from '@/lib/location-share/customer-price-check';
import { TYRE_SIZE_GRACE_MS } from '@/lib/location-share/customer-tyre-size';
import {
  customerPriceStep,
  customerPriceSummary,
  withCustomerQuote,
  type CustomerQuote,
} from '@/lib/location-share/customer-price';
import {
  CONFIRMED_KEY,
  CONFIRMED_QUOTE_TTL_MS,
  MAX_CONFIRMED_TOTAL_PENCE,
  adjustmentForTotal,
  confirmationAdjustmentToUndo,
  pageOpen,
  priceReadySms,
  readPriceProposal,
  withoutPriceProposal,
  type PriceConfirmation,
} from '@/lib/location-share/price-confirmation';
import { DISCOUNT_KEY, answeredDiscount, discountReadySms, readCustomerDiscount } from '@/lib/location-share/price-discount';

interface Props { params: Promise<{ id: string }> }

function formatPence(pence: number): string {
  return `£${(pence / 100).toFixed(2)}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const bodySchema = z.object({
  /** The total the customer will see and pay, in pence. */
  totalPence: z.number().int().positive().max(MAX_CONFIRMED_TOTAL_PENCE),
  /** Which worked-out price the admin was shown, so a newer one is not confirmed unseen. */
  proposedAt: z.string().min(10).max(40),
});

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function refuse(status: number, code: string, error: string) {
  return { response: NextResponse.json({ error, code }, { status }) };
}

/**
 * POST /api/mobile/admin/price-confirmations/[quickBookingId] — the admin
 * confirms the customer's price, as worked out or changed to `totalPence`
 * ("Done" in the Assisted Chat pop-up). A changed total is kept as the quote's
 * admin adjustment, so paying charges exactly this amount; what it set is
 * noted, so a price worked out again later starts without it. The location
 * link then shows it, and stays open for as long as the price is held; a
 * customer whose page is closed gets it by text message.
 *
 * A discount the customer asked for (lib/location-share/price-discount.ts) is
 * answered the same way: the total chosen, or the price kept as it was.
 */
export async function POST(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Quote not found' }, { status: 404 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Enter a total between £0.01 and £5,000.' }, { status: 400 });
  }
  const target = parsed.data.totalPence;

  try {
    const outcome = await withStripePaymentLock(`quick-book:${id}`, async (lockClient) => {
      const [booking] = await db.select().from(quickBookings).where(eq(quickBookings.id, id)).limit(1);
      if (!booking) return refuse(404, 'NOT_FOUND', 'Quote not found');
      const now = new Date();
      if (booking.bookingId) return refuse(409, 'BOOKED', 'This customer has already booked.');
      if (!customerPriceStep(booking, now).offer) {
        return refuse(409, 'CLOSED', 'This link has closed or the job has changed. Call the customer.');
      }
      const current = asRecord(booking.priceBreakdown) ?? {};
      const proposal = readPriceProposal(current);
      if (!proposal) return refuse(409, 'NOT_WAITING', 'This price is no longer waiting. It may have been confirmed already.');
      if (proposal.proposedAt !== parsed.data.proposedAt) {
        return refuse(409, 'PRICE_CHANGED', 'The price was worked out again. Check the new one.');
      }
      // The customer asked to pay less: their answer is never a higher price.
      if (proposal.discount && target > proposal.discount.fromPence) {
        return refuse(409, 'ABOVE_PRICE', `A discount can't be more than their price now, ${formatPence(proposal.discount.fromPence)}.`);
      }

      // A discount comes after a confirmed price whose total an adjustment may
      // have set: what was there before that one is what a later price goes back to.
      const earlier = confirmationAdjustmentToUndo(current, booking);
      const earlierAdjustment = earlier ? (asRecord(current[CONFIRMED_KEY])?.adjustment as PriceConfirmation['adjustment']) : undefined;
      const schedule = readQuickBookSchedule(current);
      const priceNow = () => checkCustomerPrice({
        quickBookingId: booking.id, lockClient, requestUrl: request.url, schedule, useStoredDistance: true,
      });
      let checked = await priceNow();
      if (!checked.ok) {
        console.error('[price-confirmations] price check failed', { id, status: checked.status, code: checked.body.code });
        return refuse(409, 'PRICE_FAILED', 'The price could not be worked out again. Call the customer.');
      }
      let adjustmentSet: PriceConfirmation['adjustment'];
      if (checked.check.totalPence !== target) {
        // The difference becomes the quote's admin adjustment, which the
        // payment works out again (lib/quick-book-pricing.ts).
        const before = { adminAdjustmentAmount: booking.adminAdjustmentAmount, adminAdjustmentReason: booking.adminAdjustmentReason };
        const after = {
          adminAdjustmentAmount: adjustmentForTotal(Number(booking.adminAdjustmentAmount ?? 0), checked.check.totalPence, target).toFixed(2),
          adminAdjustmentReason: booking.adminAdjustmentReason || (proposal.discount ? 'Discount at the customer\'s request' : 'Price set by staff'),
        };
        await db.update(quickBookings).set(after).where(eq(quickBookings.id, booking.id));
        checked = await priceNow();
        if (!checked.ok || checked.check.totalPence !== target) {
          await db.update(quickBookings).set(before).where(eq(quickBookings.id, booking.id));
          const reason = !checked.ok && typeof checked.body.error === 'string' ? checked.body.error : 'That total could not be set. Try another amount.';
          return refuse(409, 'TOTAL_REFUSED', reason);
        }
        const original = earlier ?? before;
        adjustmentSet = {
          before: original.adminAdjustmentAmount,
          after: after.adminAdjustmentAmount,
          reasonBefore: original.adminAdjustmentReason,
          reasonAfter: after.adminAdjustmentReason,
        };
      } else if (earlierAdjustment) {
        // The total stays as the earlier confirmation set it.
        adjustmentSet = earlierAdjustment;
      }

      const { check } = checked;
      const quote: CustomerQuote = {
        totalPence: target,
        quotedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + CONFIRMED_QUOTE_TTL_MS).toISOString(),
        etaMinutes: proposal.etaMinutes ?? check.etaMinutes,
      };
      const confirmation: PriceConfirmation = {
        at: now.toISOString(), by: user.id, workedOutPence: proposal.totalPence, totalPence: target,
        ...(adjustmentSet ? { adjustment: adjustmentSet } : {}),
      };
      const asked = proposal.discount ? readCustomerDiscount(current) : null;
      const saved: Record<string, unknown> = {
        ...withCustomerQuote(withoutPriceProposal({ ...current, ...check.breakdown }), quote),
        [CONFIRMED_KEY]: confirmation,
        ...(asked ? { [DISCOUNT_KEY]: answeredDiscount(asked, 'price', target, now) } : {}),
      };
      if (!customerPriceSummary(saved, quote)) {
        console.error('[price-confirmations] confirmed price cannot be shown', { id });
        return refuse(409, 'PRICE_FAILED', 'The price could not be shown to the customer. Call them.');
      }
      // The link stays open while the price is held (it closes TYRE_SIZE_GRACE_MS
      // after its expiry), so the customer can still pay it, and the text's link works.
      const holdUntil = new Date(now.getTime() + CONFIRMED_QUOTE_TTL_MS - TYRE_SIZE_GRACE_MS);
      const keepOpen = booking.locationLinkExpiry && new Date(booking.locationLinkExpiry).getTime() < holdUntil.getTime()
        ? { locationLinkExpiry: holdUntil }
        : {};
      await db.update(quickBookings)
        .set({ ...customerPriceRowUpdate(booking, check, saved, now), ...keepOpen })
        .where(eq(quickBookings.id, booking.id));
      return {
        confirmed: {
          phone: booking.customerPhone,
          token: booking.locationLinkToken,
          pageOpen: pageOpen(current, now),
          discount: proposal.discount ? { reduced: target < proposal.discount.fromPence } : null,
        },
      };
    });

    if ('response' in outcome) return outcome.response;
    const { phone, token, pageOpen: open, discount } = outcome.confirmed;
    // An open page shows it by itself; otherwise the customer is told by text.
    let textSent = false;
    if (!open && phone && token) {
      const link = `${getOutboundUrl()}/locate/${token}`;
      const sms = await sendVoodooSms({ to: phone, message: discount ? discountReadySms(target, link, discount.reduced) : priceReadySms(target, link) })
        .catch(() => ({ ok: false as const, error: 'SMS failed' }));
      textSent = sms.ok;
      if (!sms.ok) console.warn('[price-confirmations] price text not sent', { id });
    }
    return NextResponse.json({ ok: true, totalPence: target, textSent, pageOpen: open });
  } catch (error) {
    if (error instanceof StripePaymentConflict) {
      return NextResponse.json({ error: 'The customer is busy with this price. Try again in a moment.', code: 'BUSY' }, { status: 409 });
    }
    console.error('[price-confirmations] confirm failed', error);
    return NextResponse.json({ error: 'Could not confirm the price. Try again.' }, { status: 503 });
  }
}
