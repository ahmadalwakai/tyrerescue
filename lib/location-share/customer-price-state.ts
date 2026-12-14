import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings } from '@/lib/db/schema';
import { TYRE_SIZE_GRACE_MS } from '@/lib/location-share/customer-tyre-size';
import {
  customerPriceStep,
  customerPriceSummary,
  liveCustomerQuote,
  type CustomerPriceSummary,
  type PriceStepBooking,
} from '@/lib/location-share/customer-price';

/** Where the customer's page stands on price and payment. */
export type CustomerPricePageState =
  /** "Get price" can be shown; `price` is a price still payable as shown. */
  | { state: 'offer'; price: CustomerPriceSummary | null }
  /** Staff will call with a price. */
  | { state: 'manual' }
  /** A booking waiting for its card payment, at this price. */
  | { state: 'awaiting_payment'; price: CustomerPriceSummary }
  | { state: 'paid' }
  /** A booking under way whose payment this page does not handle. */
  | { state: 'booked' }
  /** A cash booking: the fitter takes payment. */
  | { state: 'pay_on_site' };

type BookingPaymentRow = Pick<typeof bookings.$inferSelect,
  'status' | 'paymentType' | 'totalAmount' | 'subtotal' | 'vatAmount'>;

const AWAITING_STATUSES = new Set(['awaiting_payment', 'payment_failed']);
const PAID_STATUSES = new Set(['paid', 'deposit_paid']);
const CLOSED_STATUSES = new Set(['cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial', 'draft', 'pricing_ready']);

/** The link and its grace period are over: it shows and does nothing more. */
export function customerLinkClosed(quote: Pick<PriceStepBooking, 'locationLinkExpiry'>, now: Date): boolean {
  return Boolean(quote.locationLinkExpiry
    && now.getTime() > new Date(quote.locationLinkExpiry).getTime() + TYRE_SIZE_GRACE_MS);
}

/**
 * Where a booking made from the quote stands, for the page: null when the page
 * should say nothing about it (cancelled, or a deposit link only staff send).
 * A dispatched job is not taken as paid: an unpaid job can be dispatched.
 */
export function bookingPageState(
  booking: BookingPaymentRow,
  breakdown: unknown,
): CustomerPricePageState | null {
  if (CLOSED_STATUSES.has(booking.status)) return null;
  if (booking.paymentType === 'cash') return { state: 'pay_on_site' };
  if (PAID_STATUSES.has(booking.status)) return { state: 'paid' };
  if (!AWAITING_STATUSES.has(booking.status)) return { state: 'booked' };
  if (booking.paymentType !== 'full' && booking.paymentType !== 'stripe') return null;
  const totalPence = Math.round(Number(booking.totalAmount) * 100);
  if (!Number.isSafeInteger(totalPence) || totalPence <= 0) return null;
  // The quote's lines when they are this booking's; otherwise the booking's own totals.
  const price = customerPriceSummary(breakdown, { totalPence, etaMinutes: null, expiresAt: null }) ?? {
    totalPence,
    total: totalPence / 100,
    subtotal: Number(booking.subtotal),
    vatAmount: Number(booking.vatAmount),
    lines: [],
    tyres: [],
    bookingType: 'emergency',
    scheduledAt: null,
    etaMinutes: null,
    expiresAt: null,
  };
  return { state: 'awaiting_payment', price };
}

export async function readBookingPaymentRow(bookingId: string): Promise<BookingPaymentRow | null> {
  const [booking] = await db
    .select({
      status: bookings.status,
      paymentType: bookings.paymentType,
      totalAmount: bookings.totalAmount,
      subtotal: bookings.subtotal,
      vatAmount: bookings.vatAmount,
    })
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);
  return booking ?? null;
}

/**
 * The price step for a page opened (or reopened) on the location link, or
 * null when there is nothing to show. Nothing is shown once the link and its
 * grace period are over: anyone holding an old link must learn nothing.
 */
export async function customerPricePageState(
  quote: PriceStepBooking,
  now: Date = new Date(),
): Promise<CustomerPricePageState | null> {
  if (customerLinkClosed(quote, now)) return null;

  if (quote.bookingId) {
    const booking = await readBookingPaymentRow(quote.bookingId);
    return booking ? bookingPageState(booking, quote.priceBreakdown) : null;
  }

  const step = customerPriceStep(quote, now);
  if (step.offer) {
    const live = liveCustomerQuote(quote.priceBreakdown, now);
    return { state: 'offer', price: live ? customerPriceSummary(quote.priceBreakdown, live) : null };
  }
  if (step.reason === 'size_unknown' || step.reason === 'several_sizes'
    || step.reason === 'size_differs' || step.reason === 'rough_location') {
    return { state: 'manual' };
  }
  return null;
}
