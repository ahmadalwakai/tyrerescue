/**
 * The tyre size step of the customer's location link.
 *
 * After sharing their location, a customer is asked for their tyre size: they
 * type it, confirm the size already on the quote, or say they cannot find it.
 * The answer is kept on the quote and the staff iPhones are told.
 *
 * Saving the answer changes nothing else on the quote, except the size a
 * puncture repair customer types when the quote has none, which no later step
 * would write (the repair is priced without a tyre). Two things use it:
 * Assisted Chat fills the size into the admin's draft, and the customer's own
 * "Get price" on the link (lib/location-share/customer-price.ts) chooses the
 * tyre for it. A customer who pays is charged the price they were shown, and
 * a price that changed since is shown to them again before they pay.
 */
import { extractQuickBookTyreLineSelections } from '@/lib/quick-book-pricing';
import { displayTyreSize, parseTyreSizeInput, vanTyreSize } from '@/lib/tyre-size-input';

export { vanTyreSize };

/** The services whose job needs the tyre size. */
const SIZE_SERVICES = new Set(['fit', 'repair']);

/** Whether this kind of job asks the customer for a tyre size (the page's progress bar shows the step). */
export function customerJobNeedsTyreSize(serviceType: string | null | undefined): boolean {
  return SIZE_SERVICES.has(serviceType ?? 'fit');
}

/**
 * The size step stays open this long after the link expires, so a customer
 * who shared their location near the end of it can still answer.
 */
export const TYRE_SIZE_GRACE_MS = 30 * 60 * 1000;

const REPORT_KEY = 'customerTyreReport';

export type CustomerTyreAnswer = 'size' | 'confirm' | 'unknown';

export interface CustomerTyreReport {
  answer: CustomerTyreAnswer;
  /** Canonical ("205/55/R16"). The typed size, the confirmed quote sizes, or none. */
  sizes: string[];
  at: string;
}

export interface TyreStepBooking {
  serviceType: string | null;
  bookingId: string | null;
  status: string | null;
  tyreSize: string | null;
  priceBreakdown: unknown;
  locationLinkExpiry: Date | string | null;
}

export interface CustomerTyreStep {
  /** Whether the page asks for the size. */
  ask: boolean;
  /** The quote's sizes as printed on a tyre, for the customer to confirm. Empty when not asking. */
  quoteSizes: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function readCustomerTyreReport(breakdown: unknown): CustomerTyreReport | null {
  const report = asRecord(asRecord(breakdown)?.[REPORT_KEY]);
  if (!report) return null;
  const { answer, sizes, at } = report;
  if (answer !== 'size' && answer !== 'confirm' && answer !== 'unknown') return null;
  if (!Array.isArray(sizes) || !sizes.every((size) => typeof size === 'string')) return null;
  if (typeof at !== 'string') return null;
  return { answer, sizes, at };
}

/**
 * Carry the customer's answer onto a rebuilt price breakdown. Repricing builds
 * the breakdown afresh, which would otherwise drop it.
 */
export function withCustomerTyreReport<T extends object>(breakdown: T, previous: unknown): T {
  const report = readCustomerTyreReport(previous);
  return report ? { ...breakdown, [REPORT_KEY]: report } : breakdown;
}

export function recordCustomerTyreReport(breakdown: unknown, report: CustomerTyreReport): Record<string, unknown> {
  return { ...asRecord(breakdown), [REPORT_KEY]: report };
}

/** The distinct sizes on the quote, canonical. Its tyre lines win over the single size field. */
export function quoteTyreSizes(booking: Pick<TyreStepBooking, 'tyreSize' | 'priceBreakdown'>): string[] {
  const lines = extractQuickBookTyreLineSelections({ priceBreakdown: booking.priceBreakdown });
  const raw = lines.length > 0
    ? lines.map((line) => line.normalizedSize ?? line.sizeDisplay ?? line.requestedSize)
    : [booking.tyreSize];
  const sizes: string[] = [];
  for (const value of raw) {
    const parsed = parseTyreSizeInput(value);
    if (parsed.ok && !sizes.includes(parsed.size)) sizes.push(parsed.size);
  }
  return sizes;
}

export function customerTyreStep(booking: TyreStepBooking, now: Date = new Date()): CustomerTyreStep {
  // A used link can be opened by anyone who has it, for as long as it exists,
  // so the quote's sizes are only shown while the step is open.
  const closed = { ask: false, quoteSizes: [] };
  if (!SIZE_SERVICES.has(booking.serviceType ?? 'fit')) return closed;
  if (booking.bookingId || booking.status === 'dispatched') return closed;
  if (booking.locationLinkExpiry
    && now.getTime() > new Date(booking.locationLinkExpiry).getTime() + TYRE_SIZE_GRACE_MS) return closed;
  // "I can't find it" leaves the step open: a customer who finds it later can still send it.
  const report = readCustomerTyreReport(booking.priceBreakdown);
  if (report && report.answer !== 'unknown') return closed;
  return { ask: true, quoteSizes: quoteTyreSizes(booking).map(displayTyreSize) };
}

function listSizes(sizes: string[]): string {
  return sizes.map(displayTyreSize).join(' and ');
}

/**
 * Whether the customer's sizes are the quote's, in any order: the same sizes,
 * or the van (C) version of a size the customer typed without its C. The
 * quote's tyres are then kept as the admin priced them.
 */
export function customerSizesMatchQuote(customer: string[], quote: string[]): boolean {
  const mine = [...new Set(customer)];
  const unused = new Set(quote);
  if (mine.length === 0 || mine.length !== unused.size) return false;
  // Exact sizes first: a van size only stands in for a size with no exact match.
  const rest = mine.filter((size) => !unused.delete(size));
  return rest.every((size) => {
    const van = vanTyreSize(size);
    return van !== null && unused.delete(van);
  });
}

/** Whether two lists hold the same canonical sizes, in any order. */
export function sameTyreSizes(a: string[], b: string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size > 0 && left.size === right.size && [...left].every((size) => right.has(size));
}

/**
 * The staff alert. The customer's name and the size only: a lock screen can be
 * read by anyone nearby.
 */
export function customerTyreSizePush(input: {
  customerName: string | null;
  report: CustomerTyreReport;
  quoteSizes: string[];
}): { title: string; body: string } {
  const who = input.customerName?.trim() || 'The customer';
  const { report, quoteSizes } = input;

  if (report.answer === 'unknown') {
    return {
      title: 'Customer could not find tyre size',
      body: `${who} could not find their tyre size. Call them to check.`,
    };
  }

  // Only the same set of sizes is a confirmation: a size missing on either
  // side (front and rear differ, or the quote changed) is worth a look.
  const confirmed = report.answer === 'confirm' || sameTyreSizes(report.sizes, quoteSizes);
  if (confirmed) {
    return {
      title: 'Customer confirmed tyre size',
      body: `${who} confirmed ${listSizes(report.sizes)}.`,
    };
  }
  if (customerSizesMatchQuote(report.sizes, quoteSizes)) {
    return {
      title: 'Customer confirmed tyre size',
      body: `${who} sent ${listSizes(report.sizes)} without the C. The quote's ${listSizes(quoteSizes)} van tyre is kept.`,
    };
  }

  if (quoteSizes.length > 0) {
    return {
      title: 'Customer tyre size differs',
      body: `${who} says ${listSizes(report.sizes)}, but the quote has ${listSizes(quoteSizes)}. Check it before sending the price.`,
    };
  }

  return {
    title: 'Customer tyre size received',
    body: `${who}: ${listSizes(report.sizes)}. Add it to the quote in Assisted Chat.`,
  };
}
