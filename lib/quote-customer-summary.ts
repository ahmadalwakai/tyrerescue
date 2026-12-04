import type { PricingBreakdown } from './pricing-engine';

/**
 * What the customer sees above the total on the quote screen: what the tyres
 * cost and what the job costs. Travel, time-slot, weather and traffic
 * adjustments stay folded into the one job row. They are internal lines and
 * the booking flow has shown a single total since June 2026.
 */
export interface QuoteCustomerRow {
  key: 'tyres' | 'job';
  label: string;
  /** Present only when it adds something, e.g. "2 x £90.00". */
  detail?: string;
  amount: number;
}

export interface QuoteCustomerSummary {
  rows: QuoteCustomerRow[];
  total: number;
}

export interface QuoteCustomerContext {
  bookingType: 'emergency' | 'scheduled' | null;
  fittingLocation: 'shop' | 'mobile' | null;
}

const toPence = (pounds: number): number => Math.round(pounds * 100);

const gbp = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });

export function jobRowLabel({ bookingType, fittingLocation }: QuoteCustomerContext): string {
  if (bookingType === 'emergency') return 'Emergency callout and fitting';
  if (fittingLocation === 'shop') return 'Fitting at our shop';
  return 'Fitting and travel to you';
}

/**
 * Returns null when there is nothing honest to split: no tyre on the quote
 * (a repair), VAT added on top of the lines, or a job part that is not
 * positive after discounts. The screen then shows the total alone.
 */
export function summariseQuoteForCustomer(
  breakdown: Pick<PricingBreakdown, 'lineItems' | 'total' | 'vatAmount'>,
  context: QuoteCustomerContext,
): QuoteCustomerSummary | null {
  if (breakdown.vatAmount > 0) return null;

  const tyreItems = breakdown.lineItems.filter((item) => item.type === 'tyre' && item.amount > 0);
  if (tyreItems.length === 0) return null;

  const totalPence = toPence(breakdown.total);
  const tyresPence = tyreItems.reduce((sum, item) => sum + toPence(item.amount), 0);
  const jobPence = totalPence - tyresPence;
  if (jobPence <= 0) return null;

  const quantity = tyreItems.reduce((sum, item) => sum + (item.quantity ?? 1), 0);
  const only = tyreItems.length === 1 ? tyreItems[0] : null;
  const detail =
    quantity > 1 && only && typeof only.unitPrice === 'number'
      ? `${quantity} x ${gbp.format(only.unitPrice)}`
      : undefined;

  return {
    rows: [
      { key: 'tyres', label: quantity === 1 ? 'Tyre' : `Tyres (${quantity})`, detail, amount: tyresPence / 100 },
      { key: 'job', label: jobRowLabel(context), amount: jobPence / 100 },
    ],
    total: totalPence / 100,
  };
}
