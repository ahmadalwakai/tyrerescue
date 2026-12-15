import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings } from '@/lib/db/schema';
import { TYRE_SIZE_GRACE_MS } from '@/lib/location-share/customer-tyre-size';
import { signCustomerBookingAccessToken } from '@/lib/customer-booking-access';
import { getBookingPaymentSummary, isPaymentFullySettledForInvoice } from '@/lib/payments/payment-summary';
import { CONFIRMED_KEY, proposalOverdue, proposalStale, readPriceProposal, priceDeclined } from '@/lib/location-share/price-confirmation';
import { discountCallPromised, readCustomerDiscount, type CustomerDiscount } from '@/lib/location-share/price-discount';
import {
  customerPriceStep,
  customerPriceSummary,
  liveCustomerQuote,
  type CustomerPriceSummary,
  type PriceStepBooking,
} from '@/lib/location-share/customer-price';

/**
 * The booking made from the quote, for the page: its reference, and the
 * booking's own signed access token (the same capability its success link
 * carries) for the invoice and tracking links.
 */
export interface CustomerBookingLinks {
  refNumber: string;
  /** Lasts until the link closes (at least an hour), not the success link's 30 days. */
  accessToken: string;
  /** The booking is fully paid, so its invoice can be downloaded. */
  invoiceAvailable: boolean;
}

/** How a discount request ended, for the page showing the price. */
export interface DiscountAnswer {
  fromPence: number;
  /** The price sent; null when staff will call instead. */
  toPence: number | null;
  outcome: Exclude<CustomerDiscount['outcome'], null>;
}

/** Where the customer's page stands on price and payment. */
export type CustomerPricePageState =
  /**
   * "Get price" can be shown; `price` is a price still payable as shown.
   * `canAskDiscount`: the page may ask whether the customer is happy with it
   * (a price staff confirmed, no discount asked yet). `discount`: how a
   * discount request on this quote ended, if there was one.
   */
  | { state: 'offer'; price: CustomerPriceSummary | null; canAskDiscount?: boolean; discount?: DiscountAnswer | null }
  /**
   * Staff are confirming the price. `overdue`: it has taken long enough that
   * the page says we will call; a confirmation still shows the price.
   */
  | { state: 'confirming'; overdue: boolean }
  /**
   * The customer asked for a discount and staff are deciding. `price`: the
   * price shown before, still payable, if it still is. `overdue`: the page
   * says we will call.
   */
  | { state: 'discount'; price: CustomerPriceSummary | null; budgetPence: number; overdue: boolean }
  /** Staff will call with a price. */
  | { state: 'manual' }
  /** A booking waiting for its card payment, at this price. */
  | { state: 'awaiting_payment'; price: CustomerPriceSummary; booking?: CustomerBookingLinks }
  | { state: 'paid'; booking?: CustomerBookingLinks }
  /** A booking under way whose payment this page does not handle. */
  | { state: 'booked'; booking?: CustomerBookingLinks }
  /** A cash booking: the fitter takes payment. */
  | { state: 'pay_on_site'; booking?: CustomerBookingLinks };

type BookingPaymentRow = Pick<typeof bookings.$inferSelect,
  'status' | 'paymentType' | 'totalAmount' | 'subtotal' | 'vatAmount'>
  & Partial<Pick<typeof bookings.$inferSelect, 'id' | 'refNumber'
    | 'depositAmountPence' | 'remainingBalancePence' | 'depositPaidAt' | 'stripePiId' | 'stripeDepositPiId'>>;

/** A link with no expiry still gets a short token. */
const OPEN_LINK_TOKEN_MS = 150 * 60_000;
const MIN_TOKEN_MS = 60 * 60_000;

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

/** When the page's booking token ends: when the link closes, and never in under an hour. */
export function bookingLinkTokenExpiry(
  link: { locationLinkExpiry: Date | string | null },
  now: Date,
): Date {
  const expiry = link.locationLinkExpiry ? new Date(link.locationLinkExpiry).getTime() : Number.NaN;
  const closes = Number.isFinite(expiry) ? expiry + TYRE_SIZE_GRACE_MS : now.getTime() + OPEN_LINK_TOKEN_MS;
  return new Date(Math.max(closes, now.getTime() + MIN_TOKEN_MS));
}

async function invoiceAvailable(booking: BookingPaymentRow): Promise<boolean> {
  if (!booking.id || !booking.refNumber) return false;
  try {
    const summary = await getBookingPaymentSummary({
      id: booking.id,
      refNumber: booking.refNumber,
      status: booking.status,
      paymentType: booking.paymentType,
      totalAmount: booking.totalAmount,
      subtotal: booking.subtotal,
      vatAmount: booking.vatAmount,
      depositAmountPence: booking.depositAmountPence ?? null,
      remainingBalancePence: booking.remainingBalancePence ?? null,
      depositPaidAt: booking.depositPaidAt ?? null,
      stripePiId: booking.stripePiId ?? null,
      stripeDepositPiId: booking.stripeDepositPiId ?? null,
    });
    return isPaymentFullySettledForInvoice(summary, booking.status);
  } catch (error) {
    console.error('[location-share] invoice check failed:', error);
    return false;
  }
}

/**
 * The state with the booking's reference, a short-lived access token and
 * whether its invoice exists, when it is a booking reached from a link the
 * customer has used.
 */
export async function withBookingLinks(
  state: CustomerPricePageState | null,
  booking: BookingPaymentRow,
  link: { locationLinkUsed: boolean | null; locationLinkExpiry: Date | string | null },
  now: Date = new Date(),
): Promise<CustomerPricePageState | null> {
  if (!state || state.state === 'offer' || state.state === 'manual' || state.state === 'confirming'
    || state.state === 'discount' || !booking.id || !booking.refNumber) return state;
  if (!link.locationLinkUsed) return state;
  const [accessToken, invoice] = await Promise.all([
    signCustomerBookingAccessToken({
      bookingId: booking.id, refNumber: booking.refNumber, expiresAt: bookingLinkTokenExpiry(link, now), scope: 'link',
    }),
    state.state === 'awaiting_payment' ? Promise.resolve(false) : invoiceAvailable(booking),
  ]);
  return { ...state, booking: { refNumber: booking.refNumber, accessToken, invoiceAvailable: invoice } };
}

export async function readBookingPaymentRow(bookingId: string): Promise<BookingPaymentRow | null> {
  const [booking] = await db
    .select({
      id: bookings.id,
      refNumber: bookings.refNumber,
      status: bookings.status,
      paymentType: bookings.paymentType,
      totalAmount: bookings.totalAmount,
      subtotal: bookings.subtotal,
      vatAmount: bookings.vatAmount,
      depositAmountPence: bookings.depositAmountPence,
      remainingBalancePence: bookings.remainingBalancePence,
      depositPaidAt: bookings.depositPaidAt,
      stripePiId: bookings.stripePiId,
      stripeDepositPiId: bookings.stripeDepositPiId,
    })
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);
  return booking ?? null;
}

/**
 * What the page may say about discounts next to the price it shows
 * (`totalPence`). A discount is asked for once per quote; its answer is shown
 * only beside the price it was about, not beside a price worked out again later.
 */
export function discountStateFor(
  breakdown: unknown,
  totalPence: number,
): { canAskDiscount: boolean; discount: DiscountAnswer | null } {
  const asked = readCustomerDiscount(breakdown);
  const confirmed = Boolean(breakdown && typeof breakdown === 'object'
    && (breakdown as Record<string, unknown>)[CONFIRMED_KEY]);
  if (!asked) return { canAskDiscount: confirmed, discount: null };
  // Asked and never answered (left over an hour): no promise of a call.
  if (!asked.outcome) return { canAskDiscount: false, discount: null };
  const about = asked.outcome === 'price' ? asked.toPence : asked.fromPence;
  if (about !== totalPence) return { canAskDiscount: false, discount: null };
  return { canAskDiscount: false, discount: { fromPence: asked.fromPence, toPence: asked.toPence, outcome: asked.outcome } };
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
    return booking ? withBookingLinks(bookingPageState(booking, quote.priceBreakdown), booking, quote, now) : null;
  }

  const step = customerPriceStep(quote, now);
  if (step.offer) {
    const live = liveCustomerQuote(quote.priceBreakdown, now);
    const price = live ? customerPriceSummary(quote.priceBreakdown, live) : null;
    const waiting = readPriceProposal(quote.priceBreakdown);
    const waitingNow = waiting && !proposalStale(waiting, now) ? waiting : null;
    if (waitingNow?.discount) {
      return { state: 'discount', price, budgetPence: waitingNow.discount.budgetPence, overdue: proposalOverdue(waitingNow, now) };
    }
    if (price) return { state: 'offer', price, ...discountStateFor(quote.priceBreakdown, price.totalPence) };
    if (waitingNow) return { state: 'confirming', overdue: proposalOverdue(waitingNow, now) };
    // Staff chose to call instead of sending a price.
    if (priceDeclined(quote.priceBreakdown) || discountCallPromised(quote.priceBreakdown)) return { state: 'manual' };
    return { state: 'offer', price: null };
  }
  if (step.reason === 'size_unknown' || step.reason === 'several_sizes'
    || step.reason === 'size_differs' || step.reason === 'rough_location') {
    return { state: 'manual' };
  }
  return null;
}
