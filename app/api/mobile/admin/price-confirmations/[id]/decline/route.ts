import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { db } from '@/lib/db';
import { quickBookings } from '@/lib/db/schema';
import { withStripePaymentLock } from '@/lib/payments/stripe-payment-lock';
import { StripePaymentConflict } from '@/lib/stripe';
import { DECLINED_KEY, readPriceProposal, withoutPriceProposal } from '@/lib/location-share/price-confirmation';
import { DISCOUNT_KEY, answeredDiscount, readCustomerDiscount } from '@/lib/location-share/price-discount';

interface Props { params: Promise<{ id: string }> }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const bodySchema = z.object({
  /** Which worked-out price the admin was shown. */
  proposedAt: z.string().min(10).max(40),
});

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * POST /api/mobile/admin/price-confirmations/[quickBookingId]/decline — "Don't
 * send, we'll call" in the Assisted Chat pop-up. The price waiting is put
 * aside without reaching the customer, whose page then says we will call; it
 * is not worked out again from the page. Staff give the price on the phone
 * (a payment link from the quote, as usual).
 */
export async function POST(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Quote not found' }, { status: 404 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Which price is this?' }, { status: 400 });

  try {
    return await withStripePaymentLock(`quick-book:${id}`, async () => {
      const [booking] = await db.select().from(quickBookings).where(eq(quickBookings.id, id)).limit(1);
      if (!booking) return NextResponse.json({ error: 'Quote not found', code: 'NOT_FOUND' }, { status: 404 });
      if (booking.bookingId) return NextResponse.json({ error: 'This customer has already booked.', code: 'BOOKED' }, { status: 409 });
      const current = asRecord(booking.priceBreakdown) ?? {};
      const proposal = readPriceProposal(current);
      if (!proposal) {
        return NextResponse.json({ error: 'This price is no longer waiting. It may have been confirmed already.', code: 'NOT_WAITING' }, { status: 409 });
      }
      if (proposal.proposedAt !== parsed.data.proposedAt) {
        return NextResponse.json({ error: 'The price was worked out again. Check the new one.', code: 'PRICE_CHANGED' }, { status: 409 });
      }
      const now = new Date();
      // A discount request: no discount, and we call. The price shown before
      // stays as it is, and payable, so the page is not told to wait for a call
      // instead of a price.
      const asked = proposal.discount ? readCustomerDiscount(current) : null;
      const priceBreakdown = proposal.discount
        ? { ...withoutPriceProposal(current), ...(asked ? { [DISCOUNT_KEY]: answeredDiscount(asked, 'call', null, now) } : {}) }
        : { ...withoutPriceProposal(current), [DECLINED_KEY]: { at: now.toISOString(), by: user.id, workedOutPence: proposal.totalPence } };
      await db.update(quickBookings)
        .set({ priceBreakdown, updatedAt: now })
        .where(eq(quickBookings.id, booking.id));
      return NextResponse.json({ ok: true });
    });
  } catch (error) {
    if (error instanceof StripePaymentConflict) {
      return NextResponse.json({ error: 'The customer is busy with this price. Try again in a moment.', code: 'BUSY' }, { status: 409 });
    }
    console.error('[price-confirmations] decline failed', error);
    return NextResponse.json({ error: 'Could not put the price aside. Try again.' }, { status: 503 });
  }
}
