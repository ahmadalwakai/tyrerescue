/**
 * The customer's location link through an admin reprice.
 *
 * The admin edit works the price out from scratch whenever its request
 * carries a price field, and the Assisted Chat app sends those fields on
 * actions that change nothing (copying or resending the link, "Get price").
 * The new breakdown used to replace everything the link knew, so the price on
 * the customer's screen, or the one waiting for staff, vanished and the page
 * asked again, even though the price had not changed.
 *
 * Now, when the price comes out the same as the one the customer was shown
 * (or is waiting for), for the same tyres, the link's state is kept as it was. When the price
 * really changed, the old price cannot stand: the link starts again as before
 * (the page asks, and staff confirm the new price), keeping only when the page
 * was last open. A price is never put in front of the customer here: every
 * price they see is one staff confirmed.
 */
import { CUSTOMER_QUOTE_KEY, liveCustomerQuote } from '@/lib/location-share/customer-price';
import {
  CONFIRMED_KEY,
  DECLINED_KEY,
  PAGE_SEEN_KEY,
  PROPOSAL_KEY,
  proposalStale,
  readPriceProposal,
} from '@/lib/location-share/price-confirmation';
import { DISCOUNT_KEY } from '@/lib/location-share/price-discount';
import { extractQuickBookTyreLineSelections } from '@/lib/quick-book-pricing';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The tyres on a breakdown: which products, how many, and what is done to each. */
function tyresOn(breakdown: unknown): string {
  return JSON.stringify(extractQuickBookTyreLineSelections({ priceBreakdown: breakdown })
    .map((line) => `${line.productId}|${line.quantity}|${line.service}`)
    .sort());
}

/** Everything the location link keeps on the quote. */
const LINK_KEYS = [CUSTOMER_QUOTE_KEY, PROPOSAL_KEY, PAGE_SEEN_KEY, CONFIRMED_KEY, DECLINED_KEY, DISCOUNT_KEY] as const;

/**
 * The price the link stands on before the edit, in pence: the one on the
 * customer's screen, else the one waiting for staff, else the quote's total.
 */
export function linkPricePence(previous: unknown, now: Date): number | null {
  const before = asRecord(previous);
  if (!before) return null;
  const live = liveCustomerQuote(before, now);
  if (live) return live.totalPence;
  const proposal = readPriceProposal(before);
  if (proposal && !proposalStale(proposal, now)) return proposal.totalPence;
  const total = before.total;
  return typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.round(total * 100) : null;
}

/**
 * The breakdown to save after a reprice: `next`, with the link's state from
 * `previous` kept whole when the price came out the same for the same tyres
 * (products, quantities, services), or only the time the page was last open when
 * it did not.
 */
export function keepCustomerLinkThroughReprice(
  next: Record<string, unknown>,
  previous: unknown,
  newTotalPence: number | null,
  now: Date,
): Record<string, unknown> {
  const before = asRecord(previous);
  if (!before) return next;
  const was = linkPricePence(before, now);
  const unchanged = was != null && newTotalPence != null && was === newTotalPence && tyresOn(before) === tyresOn(next);
  const keys = unchanged ? LINK_KEYS : [PAGE_SEEN_KEY];
  const kept: Record<string, unknown> = {};
  for (const key of keys) {
    if (before[key] !== undefined) kept[key] = before[key];
  }
  return { ...next, ...kept };
}
