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
import { customerPriceStep, liveCustomerQuote } from '@/lib/location-share/customer-price';
import { TYRE_SIZE_GRACE_MS } from '@/lib/location-share/customer-tyre-size';
import {
  CONFIRMED_KEY,
  PAGE_SEEN_KEY,
  PRICE_PROPOSAL_STALE_MS,
  proposalPush,
  proposalStale,
  proposalTyreLabels,
  readPriceProposal,
  withPriceProposal,
  type PriceProposal,
} from '@/lib/location-share/price-confirmation';
import {
  DISCOUNT_KEY,
  MAX_BUDGET_PENCE,
  MIN_BUDGET_PENCE,
  readCustomerDiscount,
  type CustomerDiscount,
} from '@/lib/location-share/price-discount';

const bodySchema = z.object({
  /** What the customer would like to pay, in pence. */
  budgetPence: z.number().int().min(MIN_BUDGET_PENCE).max(MAX_BUDGET_PENCE),
  /** The price on the customer's screen, so an answer is about that price. */
  totalPence: z.number().int().positive(),
});

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function refuse(status: number, code: string, error: string) {
  return NextResponse.json({ error, code }, { status });
}

/**
 * POST /api/location-share/[token]/discount
 *
 * "No" to "Are you happy with this price?" on the location link, with the
 * customer's budget (lib/location-share/price-discount.ts). Once per quote,
 * for a price staff confirmed. A budget at or over the price needs nobody;
 * otherwise the request waits for staff like a price to confirm, their
 * iPhones are alerted, and the page waits for the answer. The price shown
 * stays payable meanwhile.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`location-share-discount:${ip}`, RATE_LIMITS.locationShare);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/location-share/discount', status: 429, routeKey: 'location-share-discount' });
    return rateLimitedResponse(rl);
  }

  const { token } = await params;
  if (!token || token.length !== 64) return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return refuse(400, 'BAD_BUDGET', 'Please enter your budget in pounds, for example 90.');
  }
  const { budgetPence, totalPence } = parsed.data;

  const [initial] = await db
    .select({ id: quickBookings.id })
    .from(quickBookings)
    .where(eq(quickBookings.locationLinkToken, token))
    .limit(1);
  if (!initial) return NextResponse.json({ error: 'Invalid link' }, { status: 404 });

  try {
    // Staff confirming, and the customer paying, hold this lock while they write.
    return await withStripePaymentLock(`quick-book:${initial.id}`, async () => {
      const [booking] = await db.select().from(quickBookings).where(eq(quickBookings.id, initial.id)).limit(1);
      if (!booking || booking.locationLinkToken !== token) return NextResponse.json({ error: 'Invalid link' }, { status: 404 });
      const now = new Date();
      if (booking.bookingId) return refuse(409, 'FINALIZED', 'This booking is already made.');
      if (!customerPriceStep(booking, now).offer) {
        return refuse(409, 'CLOSED', 'This link has closed. Please call us on 0131 287 7618.');
      }
      const current = asRecord(booking.priceBreakdown) ?? {};
      const live = liveCustomerQuote(current, now);
      if (!live) return refuse(409, 'QUOTE_EXPIRED', 'Your price has expired. Here is the latest price.');
      if (live.totalPence !== totalPence) return refuse(409, 'PRICE_CHANGED', 'The price has changed. Please check the new price.');
      if (readCustomerDiscount(current)) return refuse(409, 'ALREADY_ASKED', 'You have already asked for a discount on this price.');
      const waiting = readPriceProposal(current);
      if (waiting && !proposalStale(waiting, now)) return refuse(409, 'ALREADY_ASKED', 'We are already checking your price.');
      // Only a price staff confirmed: they are the ones who answer.
      if (!current[CONFIRMED_KEY]) return refuse(409, 'NOT_AVAILABLE', 'Please call us on 0131 287 7618 to talk about your price.');

      const asked: CustomerDiscount = {
        budgetPence,
        fromPence: live.totalPence,
        askedAt: now.toISOString(),
        answeredAt: null,
        outcome: null,
        toPence: null,
      };

      if (budgetPence >= live.totalPence) {
        // The price already meets the budget: nothing for staff to decide, and
        // nothing saved, so a budget typed wrong does not use up the request.
        return NextResponse.json({ ok: true, withinBudget: true });
      }

      const proposal: PriceProposal = {
        totalPence: live.totalPence,
        proposedAt: now.toISOString(),
        etaMinutes: live.etaMinutes,
        remindedAt: null,
        discount: { budgetPence, fromPence: live.totalPence },
      };
      const saved = {
        ...withPriceProposal(current, proposal),
        [DISCOUNT_KEY]: asked,
        // The customer is on the page now: the answer is shown there, not texted.
        [PAGE_SEEN_KEY]: now.toISOString(),
      };
      // The link stays open while staff can answer (as long as a price waits),
      // so a request made late in the price's hold is not cut off.
      const answerUntil = new Date(now.getTime() + PRICE_PROPOSAL_STALE_MS - TYRE_SIZE_GRACE_MS);
      const keepOpen = booking.locationLinkExpiry && new Date(booking.locationLinkExpiry).getTime() < answerUntil.getTime()
        ? { locationLinkExpiry: answerUntil }
        : {};
      await db.update(quickBookings)
        .set({ priceBreakdown: saved, updatedAt: now, ...keepOpen })
        .where(eq(quickBookings.id, booking.id));
      sendAdminOpsPushInBackground({
        // The price alert: its sound, and builds before 1.0.29 open it as a price to confirm.
        kind: 'price_needs_confirm',
        ...proposalPush(booking.customerName, proposal, proposalTyreLabels(saved, booking.serviceType)),
        data: { quickBookingId: booking.id, proposedAt: proposal.proposedAt },
      });
      return NextResponse.json({ ok: true, pending: true });
    });
  } catch (error) {
    console.error('[location-share:discount] failed', error);
    return NextResponse.json({ error: 'We could not send your budget. Please try again.' }, { status: 503 });
  }
}
