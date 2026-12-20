/**
 * The price step of the customer's location link.
 *
 * After their location (and, for a tyre job, their tyre size) the customer can
 * ask for a price and pay it. The price is worked out by the same code that
 * turns a quote into a booking (`lib/quick-book-finalize.ts`, price-only), so
 * the amount shown is the amount charged. It is kept on the quote as
 * `customerQuote` for a short time; paying checks it again and, if anything
 * changed, shows the customer the new price before charging.
 *
 * The owner decided on 2026-12-14 that the customer pays this price without
 * the admin approving it first, and on 2026-12-15 that staff confirm every
 * price before the customer sees it, once the app can (price-confirmation.ts).
 */
import { customerSizesMatchQuote, readCustomerTyreReport, quoteTyreSizes, TYRE_SIZE_GRACE_MS, vanTyreSize, type TyreStepBooking } from '@/lib/location-share/customer-tyre-size';
import { extractQuickBookTyreLineSelections } from '@/lib/quick-book-pricing';
import { displayTyreSize } from '@/lib/tyre-size-input';

/** How long a price shown to the customer can be paid without being worked out again. */
export const CUSTOMER_QUOTE_TTL_MS = 15 * 60 * 1000;

const QUOTE_KEY = 'customerQuote';
/** Where the price shown to the customer is kept on the quote's breakdown. */
export const CUSTOMER_QUOTE_KEY = QUOTE_KEY;

/** Sent by the page with a typed address it could not find on the map. */
export const UNFOUND_ADDRESS_PIN = { lat: 55.8642, lng: -4.2518 } as const;

/** Services priced without a tyre. */
const NO_TYRE_SERVICES = new Set(['assess', 'locking_nut']);

export interface CustomerQuote {
  totalPence: number;
  quotedAt: string;
  expiresAt: string;
  /** Drive time of the nearest fitter when priced, for an emergency job. */
  etaMinutes: number | null;
}

export interface PriceStepBooking extends TyreStepBooking {
  locationLinkUsed: boolean | null;
  locationLat: string | null;
  locationLng: string | null;
  tyreCount: number | null;
}

export type CustomerPriceBlock =
  /** The location has not been shared yet. */
  | 'location_first'
  /** The tyre size step is still open. */
  | 'size_first'
  /** The customer could not find the size: staff call them. */
  | 'size_unknown'
  /** Several sizes that do not match the quote's tyres: staff price it. */
  | 'several_sizes'
  /**
   * The quote already has tyres the admin priced, and the customer's size is
   * not theirs. Staff decide which is right; the page never overrides them.
   */
  | 'size_differs'
  /**
   * The page could not find the customer and sent the centre of Glasgow
   * with their typed address (app/locate/[token]/page.tsx): too rough to price.
   */
  | 'rough_location'
  /** The link has closed or the job was dispatched. */
  | 'closed'
  /** Already a booking: pay it, or it is paid. */
  | 'finalized';

export type CustomerPriceStep =
  | {
      offer: true;
      /**
       * The single size to price (canonical), or null to price the quote's
       * own tyres (no-tyre services, or the customer confirmed the quote's sizes).
       */
      size: string | null;
    }
  | { offer: false; reason: CustomerPriceBlock };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Whether the page can show "Get price", and which tyre it prices. */
export function customerPriceStep(booking: PriceStepBooking, now: Date = new Date()): CustomerPriceStep {
  if (booking.bookingId) return { offer: false, reason: 'finalized' };
  if (booking.status === 'dispatched') return { offer: false, reason: 'closed' };
  if (booking.locationLinkExpiry
    && now.getTime() > new Date(booking.locationLinkExpiry).getTime() + TYRE_SIZE_GRACE_MS) {
    return { offer: false, reason: 'closed' };
  }
  if (!booking.locationLinkUsed || !booking.locationLat || !booking.locationLng) {
    return { offer: false, reason: 'location_first' };
  }
  if (Number(booking.locationLat) === UNFOUND_ADDRESS_PIN.lat && Number(booking.locationLng) === UNFOUND_ADDRESS_PIN.lng) {
    return { offer: false, reason: 'rough_location' };
  }

  const service = booking.serviceType ?? 'fit';
  if (NO_TYRE_SERVICES.has(service)) return { offer: true, size: null };

  const report = readCustomerTyreReport(booking.priceBreakdown);
  if (!report) return { offer: false, reason: 'size_first' };
  // A puncture repair is priced without the tyre; the size only helps the fitter.
  if (service !== 'fit') return { offer: true, size: null };
  if (report.answer === 'unknown') return { offer: false, reason: 'size_unknown' };

  const stored = extractQuickBookTyreLineSelections({ priceBreakdown: booking.priceBreakdown });
  if (stored.length > 0) {
    // The tyres already chosen on the quote, quantities and all, or staff
    // decide: a size typed by mistake must not undo the admin's correction.
    // A size typed without its C keeps the quote's van tyre (customerSizesMatchQuote).
    return customerSizesMatchQuote(report.sizes, quoteTyreSizes(booking))
      ? { offer: true, size: null }
      : { offer: false, reason: 'size_differs' };
  }
  if (report.sizes.length === 1) {
    // The quote's size is the van version of the size typed without its C:
    // the van tyre is chosen, as the staff alert says (customerTyreSizePush).
    const typed = report.sizes[0];
    const quoted = quoteTyreSizes(booking);
    const van = vanTyreSize(typed);
    return { offer: true, size: van && quoted.length === 1 && quoted[0] === van ? van : typed };
  }
  return { offer: false, reason: 'several_sizes' };
}

export function readCustomerQuote(breakdown: unknown): CustomerQuote | null {
  const quote = asRecord(asRecord(breakdown)?.[QUOTE_KEY]);
  if (!quote) return null;
  const { totalPence, quotedAt, expiresAt, etaMinutes } = quote;
  if (typeof totalPence !== 'number' || !Number.isSafeInteger(totalPence) || totalPence <= 0) return null;
  if (typeof quotedAt !== 'string' || typeof expiresAt !== 'string') return null;
  return {
    totalPence,
    quotedAt,
    expiresAt,
    etaMinutes: typeof etaMinutes === 'number' && Number.isFinite(etaMinutes) ? etaMinutes : null,
  };
}

export function withCustomerQuote<T extends object>(breakdown: T, quote: CustomerQuote): T {
  return { ...breakdown, [QUOTE_KEY]: quote };
}

export function withoutCustomerQuote<T extends object>(breakdown: T): T {
  const next = { ...breakdown } as Record<string, unknown>;
  delete next[QUOTE_KEY];
  return next as T;
}

/** A price the customer may still pay as shown. */
export function liveCustomerQuote(breakdown: unknown, now: Date = new Date()): CustomerQuote | null {
  const quote = readCustomerQuote(breakdown);
  if (!quote) return null;
  const expires = Date.parse(quote.expiresAt);
  return Number.isFinite(expires) && expires > now.getTime() ? quote : null;
}

export interface CustomerPriceLine {
  label: string;
  amount: number;
}

export interface CustomerPriceTyre {
  size: string;
  brand: string | null;
  quantity: number;
}

/** What the customer's page shows. Prices in pounds, as on the invoice. */
export interface CustomerPriceSummary {
  totalPence: number;
  total: number;
  subtotal: number;
  vatAmount: number;
  lines: CustomerPriceLine[];
  tyres: CustomerPriceTyre[];
  bookingType: 'emergency' | 'scheduled';
  scheduledAt: string | null;
  etaMinutes: number | null;
  /** Until when this price can be paid as shown. Null for a booking already made. */
  expiresAt: string | null;
}

function money(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : null;
}

/**
 * The page's view of a priced quote: the invoice lines and the tyres, nothing
 * internal (no distances, origins, driver or workspace).
 */
export function customerPriceSummary(
  breakdown: unknown,
  quote: Pick<CustomerQuote, 'totalPence' | 'etaMinutes'> & { expiresAt: string | null },
): CustomerPriceSummary | null {
  const record = asRecord(breakdown);
  if (!record) return null;
  const total = money(record.total);
  const subtotal = money(record.subtotal);
  const vatAmount = money(record.vatAmount);
  if (total == null || subtotal == null || vatAmount == null) return null;
  if (Math.round(total * 100) !== quote.totalPence) return null;

  const lines = (Array.isArray(record.lineItems) ? record.lineItems : []).flatMap((item) => {
    const line = asRecord(item);
    if (!line || line.type === 'subtotal' || line.type === 'vat' || line.type === 'total') return [];
    const amount = money(line.amount);
    // The admin's reason for an adjustment is a note for staff, not for the page.
    const label = line.code === 'ADMIN_ADJUSTMENT' || (typeof line.label === 'string' && line.label.startsWith('Admin adjustment'))
      ? 'Price adjustment'
      : typeof line.label === 'string' ? line.label.trim() : '';
    return label && amount != null && amount !== 0 ? [{ label, amount }] : [];
  });

  const tyres = extractQuickBookTyreLineSelections({ priceBreakdown: record }).flatMap((line) => {
    const size = line.sizeDisplay ?? line.normalizedSize ?? line.requestedSize;
    return size ? [{ size: displayTyreSize(size), brand: line.brand ?? null, quantity: line.quantity }] : [];
  });

  return {
    totalPence: quote.totalPence,
    total,
    subtotal,
    vatAmount,
    lines,
    tyres,
    bookingType: record.bookingType === 'scheduled' ? 'scheduled' : 'emergency',
    scheduledAt: typeof record.scheduledAt === 'string' ? record.scheduledAt : null,
    etaMinutes: quote.etaMinutes,
    expiresAt: quote.expiresAt,
  };
}

function pounds(pence: number): string {
  return `£${(pence / 100).toFixed(2)}`;
}

/** The staff alert when a customer opens the payment page. Name and amount only. */
export function customerPayingPush(customerName: string | null, totalPence: number): { title: string; body: string } {
  const name = customerName?.trim() || 'The customer';
  return { title: 'Customer is paying online', body: `${name} is paying ${pounds(totalPence)} from the location link.` };
}

/** The staff alert when a customer accepted a price but the booking could not be made. */
export function customerPaymentFailedPush(customerName: string | null): { title: string; body: string } {
  const name = customerName?.trim() || 'The customer';
  return { title: 'Customer could not pay online', body: `${name} tried to pay on the location link, but the booking could not be made. Call them.` };
}

/** The staff alert when the page cannot price the job by itself. */
export function customerNeedsPricePush(customerName: string | null): { title: string; body: string } {
  const name = customerName?.trim() || 'The customer';
  return { title: 'Customer is waiting for a price', body: `${name} asked for a price on the location link. Call them with it.` };
}
