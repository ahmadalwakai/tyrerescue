/**
 * A customer not happy with their confirmed price can ask, once, for a
 * discount by telling us their budget. The owner decided this on 2026-12-15:
 *
 * - The page asks "Are you happy with this price?". "No" asks for the budget.
 * - Staff get the request on their iPhones like a price to confirm, with three
 *   prices to choose from (low, medium, high, each its own colour), or they
 *   keep the price or type another. Done shows the answer on the page.
 * - The three prices are worked out from the price the customer was shown:
 *   high takes DISCOUNT_HIGH_SHARE off, low is the customer's budget but never
 *   more than DISCOUNT_FLOOR_SHARE off, and medium is half way. The system has
 *   no buying price for the tyres, so it cannot work out a margin.
 * - A budget at or over the price needs nobody: the price already meets it.
 * - Once per quote. While staff decide, the price shown can still be paid.
 *
 * The request waits as the quote's price proposal (price-confirmation.ts) with
 * a `discount` part, so an Assisted Chat build that does not know about
 * discounts still shows it as a price to confirm, and its alert says the
 * budget. What was asked, and the answer, are kept as `customerDiscount`.
 */

export const DISCOUNT_KEY = 'customerDiscount';
/** The lowest price offered is never under this share of the price shown. */
export const DISCOUNT_FLOOR_SHARE = 0.8;
/** The highest price offered is this share of the price shown. */
export const DISCOUNT_HIGH_SHARE = 0.95;
/** The smallest budget the page accepts, in pence. */
export const MIN_BUDGET_PENCE = 100;
/** The largest budget the page accepts, in pence (the confirm limit). */
export const MAX_BUDGET_PENCE = 500_000;

export type DiscountLevel = 'low' | 'medium' | 'high';

export interface DiscountOption {
  level: DiscountLevel;
  totalPence: number;
}

/** A discount waiting for staff, kept with the quote's price proposal. */
export interface DiscountAsk {
  budgetPence: number;
  /** The price on the customer's screen when they asked. */
  fromPence: number;
}

/**
 * What the customer asked and how it ended. `outcome`: `price`, staff sent a
 * price (`toPence`, the same as `fromPence` when they kept it); `call`, staff
 * will call instead; `within_budget`, the price already met the budget.
 * Null while staff decide.
 */
export interface CustomerDiscount extends DiscountAsk {
  askedAt: string;
  answeredAt: string | null;
  outcome: 'price' | 'call' | 'within_budget' | null;
  toPence: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function penceOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function readDiscountAsk(value: unknown): DiscountAsk | null {
  const record = asRecord(value);
  const budgetPence = penceOrNull(record?.budgetPence);
  const fromPence = penceOrNull(record?.fromPence);
  return budgetPence != null && fromPence != null ? { budgetPence, fromPence } : null;
}

const OUTCOMES = new Set(['price', 'call', 'within_budget']);

/** The customer's discount request on the quote, if they made one. */
export function readCustomerDiscount(breakdown: unknown): CustomerDiscount | null {
  const record = asRecord(asRecord(breakdown)?.[DISCOUNT_KEY]);
  const ask = readDiscountAsk(record);
  if (!record || !ask || typeof record.askedAt !== 'string') return null;
  const outcome = typeof record.outcome === 'string' && OUTCOMES.has(record.outcome)
    ? record.outcome as CustomerDiscount['outcome']
    : null;
  return {
    ...ask,
    askedAt: record.askedAt,
    answeredAt: typeof record.answeredAt === 'string' ? record.answeredAt : null,
    outcome,
    toPence: penceOrNull(record.toPence),
  };
}

/** The request as it is answered. */
export function answeredDiscount(
  discount: CustomerDiscount,
  outcome: 'price' | 'call',
  toPence: number | null,
  now: Date,
): CustomerDiscount {
  return { ...discount, answeredAt: now.toISOString(), outcome, toPence: outcome === 'price' ? toPence : null };
}

function wholePoundsUp(pence: number): number {
  return Math.ceil(pence / 100) * 100;
}

function wholePoundsDown(pence: number): number {
  return Math.floor(pence / 100) * 100;
}

/**
 * The prices staff can pick for a customer who asked for a discount, lowest
 * first, all under the price shown and in whole pounds (the budget as typed).
 * Prices that come out the same are shown once, under the higher name: a
 * budget close to the price is one green choice, not three.
 */
export function discountOptions(fromPence: number, budgetPence: number): DiscountOption[] {
  const floor = wholePoundsUp(fromPence * DISCOUNT_FLOOR_SHARE);
  const low = Math.max(budgetPence, floor);
  const high = Math.max(wholePoundsDown(fromPence * DISCOUNT_HIGH_SHARE), low);
  const medium = Math.min(high, Math.max(low, Math.round((low + high) / 200) * 100));
  const all: DiscountOption[] = [
    { level: 'low', totalPence: low },
    { level: 'medium', totalPence: medium },
    { level: 'high', totalPence: high },
  ];
  return all.filter((option, index) =>
    option.totalPence >= MIN_BUDGET_PENCE
    && option.totalPence < fromPence
    && all.slice(index + 1).every((later) => later.totalPence !== option.totalPence));
}

function pounds(pence: number): string {
  return `£${(pence / 100).toFixed(2)}`;
}

/** The staff alert for a discount request: when it arrives, the reminder, and once the customer was told we will call. */
export function discountPush(
  customerName: string | null,
  ask: DiscountAsk,
  tyres: string[],
  stage: 'new' | 'reminder' | 'overdue' = 'new',
): { title: string; body: string } {
  const name = customerName?.trim() || 'A customer';
  const tyre = tyres.length > 0 ? ` for ${tyres.join(', ')}` : '';
  const what = `budget ${pounds(ask.budgetPence)}, price ${pounds(ask.fromPence)}${tyre}`;
  switch (stage) {
    case 'reminder':
      return { title: 'Discount request still waiting', body: `${name} is still waiting: ${what}. Open to choose a price.` };
    case 'overdue':
      return { title: 'Call the customer about a discount', body: `${name} was told we will call: ${what}. Call them, or send a price.` };
    default:
      return { title: 'Discount request', body: `${name} asked for a discount: ${what}. Open to choose a price.` };
  }
}

/** The text message for a customer whose page was closed when their discount was answered. */
export function discountReadySms(totalPence: number, link: string, reduced: boolean): string {
  return reduced
    ? `Tyre Rescue: your new price is ready, ${pounds(totalPence)}. Tap to book and pay: ${link}`
    : `Tyre Rescue: we checked your price, and ${pounds(totalPence)} is our best price for this job. Tap to book and pay: ${link}`;
}

/** Staff said they would call about a discount (the price was left as it was). */
export function discountCallPromised(breakdown: unknown): boolean {
  return readCustomerDiscount(breakdown)?.outcome === 'call';
}
