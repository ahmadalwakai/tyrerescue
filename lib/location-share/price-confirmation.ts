/**
 * Staff confirm the customer's price before the location link shows it.
 *
 * The owner decided on 2026-12-15 that every price the page works out goes to
 * the staff iPhones first: an alert with its own sound, a pop-up in Assisted
 * Chat, and the admin confirms the total or changes it and taps Done. Only then
 * does the customer see it, as a pop-up on the page if it is still open, or by
 * text message if it is not.
 *
 * While waiting, the worked-out price is kept on the quote as
 * `customerPriceProposal`; the customer never sees it. A reminder goes out
 * after PRICE_CONFIRM_REMIND_MS, and after PRICE_CONFIRM_CALL_MS the page tells
 * the customer we will call (a later confirmation still reaches them).
 *
 * A total confirmed as something other than the price worked out at that
 * moment is kept as the quote's admin adjustment (so paying charges it). That
 * adjustment belongs to that one confirmation: a price worked out again later
 * starts without it (confirmationAdjustmentToUndo). Staff can also choose not
 * to send a price and call instead: the page then says we will call.
 *
 * The step is on only once an Assisted Chat build that shows the pop-up is in
 * use (price-confirmation-store.ts): until then the page prices by itself, as
 * before, so no customer waits for a confirmation nobody can give.
 */
import { displayTyreSize } from '@/lib/tyre-size-input';
import { extractQuickBookTyreLineSelections } from '@/lib/quick-book-pricing';
import { discountPush, readDiscountAsk, type DiscountAsk } from '@/lib/location-share/price-discount';

/** A second alert for a price still not confirmed. */
export const PRICE_CONFIRM_REMIND_MS = 3 * 60_000;
/** The page stops waiting and says we will call. */
export const PRICE_CONFIRM_CALL_MS = 10 * 60_000;
/** A price waiting this long is worked out again when the customer asks. */
export const PRICE_PROPOSAL_STALE_MS = 60 * 60_000;
/** How long a confirmed price can be paid as shown. */
export const CONFIRMED_QUOTE_TTL_MS = 60 * 60_000;
/** The page counts as open if it asked within this time. */
export const PAGE_OPEN_WITHIN_MS = 20_000;
/** The first Assisted Chat build with the pop-up. */
export const PRICE_CONFIRM_MIN_APP_VERSION: readonly number[] = [1, 0, 28];
/** The highest total the pop-up accepts, in pence. */
export const MAX_CONFIRMED_TOTAL_PENCE = 500_000;

export const PROPOSAL_KEY = 'customerPriceProposal';
export const PAGE_SEEN_KEY = 'customerPageSeenAt';
export const CONFIRMED_KEY = 'customerPriceConfirmed';
export const DECLINED_KEY = 'customerPriceDeclined';

/** What a confirmation changed on the quote, kept with it. */
export interface PriceConfirmation {
  at: string;
  by: string;
  workedOutPence: number;
  totalPence: number;
  /** The admin adjustment before and after, when the confirmation set one. */
  adjustment?: { before: string | null; after: string; reasonBefore: string | null; reasonAfter: string | null };
}

export interface PriceProposal {
  totalPence: number;
  proposedAt: string;
  /** Drive time of the nearest fitter when priced, for an emergency job. */
  etaMinutes: number | null;
  remindedAt: string | null;
  /**
   * A customer asking for a discount on the price they were shown
   * (price-discount.ts); `totalPence` is that price. Null for a price worked out.
   */
  discount: DiscountAsk | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function readPriceProposal(breakdown: unknown): PriceProposal | null {
  const proposal = asRecord(asRecord(breakdown)?.[PROPOSAL_KEY]);
  if (!proposal) return null;
  const { totalPence, proposedAt, etaMinutes, remindedAt } = proposal;
  const discount = proposal.discount == null ? null : readDiscountAsk(proposal.discount);
  // A discount part that cannot be read is not shown as a price worked out.
  if (proposal.discount != null && !discount) return null;
  if (typeof totalPence !== 'number' || !Number.isSafeInteger(totalPence) || totalPence <= 0) return null;
  if (typeof proposedAt !== 'string' || !Number.isFinite(Date.parse(proposedAt))) return null;
  return {
    totalPence,
    proposedAt,
    etaMinutes: typeof etaMinutes === 'number' && Number.isFinite(etaMinutes) ? etaMinutes : null,
    remindedAt: typeof remindedAt === 'string' ? remindedAt : null,
    discount,
  };
}

export function withPriceProposal<T extends object>(breakdown: T, proposal: PriceProposal): T {
  return { ...breakdown, [PROPOSAL_KEY]: proposal };
}

export function withoutPriceProposal<T extends object>(breakdown: T): T {
  const next = { ...breakdown } as Record<string, unknown>;
  delete next[PROPOSAL_KEY];
  return next as T;
}

/** The customer has waited long enough to be told we will call. */
export function proposalOverdue(proposal: Pick<PriceProposal, 'proposedAt'>, now: Date): boolean {
  return now.getTime() - Date.parse(proposal.proposedAt) >= PRICE_CONFIRM_CALL_MS;
}

/** Too old to confirm as it is: the customer asking again prices it again. */
export function proposalStale(proposal: Pick<PriceProposal, 'proposedAt'>, now: Date): boolean {
  return now.getTime() - Date.parse(proposal.proposedAt) >= PRICE_PROPOSAL_STALE_MS;
}

/** When the page last asked, if it did. */
export function pageSeenAt(breakdown: unknown): number | null {
  const seen = asRecord(breakdown)?.[PAGE_SEEN_KEY];
  const time = typeof seen === 'string' ? Date.parse(seen) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

export function pageOpen(breakdown: unknown, now: Date): boolean {
  const seen = pageSeenAt(breakdown);
  return seen != null && now.getTime() - seen <= PAGE_OPEN_WITHIN_MS;
}

/**
 * The admin adjustment (pounds) that turns a total of `currentTotalPence`,
 * worked out with `currentAdjustment` already in it, into `targetTotalPence`.
 * The adjustment is added to the total as it is (lib/quick-book-pricing.ts).
 */
export function adjustmentForTotal(currentAdjustment: number, currentTotalPence: number, targetTotalPence: number): number {
  const currentPence = Math.round((Number.isFinite(currentAdjustment) ? currentAdjustment : 0) * 100);
  return (currentPence + targetTotalPence - currentTotalPence) / 100;
}

/** Same amount of money: "10", "10.0" and "10.00" are one adjustment. */
function samePounds(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = a == null || a === '' ? 0 : Number(a);
  const right = b == null || b === '' ? 0 : Number(b);
  return Number.isFinite(left) && Number.isFinite(right) && Math.round(left * 100) === Math.round(right * 100);
}

/**
 * The admin adjustment to put back before working the price out again: the
 * one from before the last confirmation, when the quote still carries what that
 * confirmation set. Null when there is nothing to undo, or staff have changed
 * the adjustment since (their change stays).
 */
export function confirmationAdjustmentToUndo(
  breakdown: unknown,
  quote: { adminAdjustmentAmount: string | null; adminAdjustmentReason: string | null },
): { adminAdjustmentAmount: string | null; adminAdjustmentReason: string | null } | null {
  const adjustment = asRecord(asRecord(asRecord(breakdown)?.[CONFIRMED_KEY])?.adjustment);
  if (!adjustment || typeof adjustment.after !== 'string') return null;
  if (!samePounds(quote.adminAdjustmentAmount, adjustment.after)) return null;
  if ((quote.adminAdjustmentReason ?? null) !== (typeof adjustment.reasonAfter === 'string' ? adjustment.reasonAfter : null)) return null;
  return {
    adminAdjustmentAmount: typeof adjustment.before === 'string' ? adjustment.before : null,
    adminAdjustmentReason: typeof adjustment.reasonBefore === 'string' ? adjustment.reasonBefore : null,
  };
}

/** Staff chose to call the customer instead of sending a price. */
export function priceDeclined(breakdown: unknown): boolean {
  return asRecord(asRecord(breakdown)?.[DECLINED_KEY]) != null;
}

/** "1 x 205/55 R16 Budget" for each tyre on the quote. */
export function proposalTyreLabels(breakdown: unknown, serviceType?: string | null): string[] {
  const tyres = extractQuickBookTyreLineSelections({ priceBreakdown: breakdown }).flatMap((line) => {
    const size = line.sizeDisplay ?? line.normalizedSize ?? line.requestedSize;
    if (!size) return [];
    return [`${line.quantity} x ${displayTyreSize(size)}${line.brand ? ` ${line.brand}` : ''}`];
  });
  if (tyres.length > 0) return tyres;
  // A job without a tyre is named by its service, so staff know what they confirm
  // (a customer can choose a puncture repair on the link: customer-service.ts).
  const service = serviceType ? NO_TYRE_JOB_LABELS[serviceType] : undefined;
  if (!service) return [];
  const repairs = serviceType === 'repair' ? repairQuantity(breakdown) : 1;
  return [repairs > 1 ? `${repairs} x ${service}` : service];
}

/** How many punctures the quote's price is for (its repair line), 1 when it does not say. */
function repairQuantity(breakdown: unknown): number {
  const items = asRecord(breakdown)?.lineItems;
  if (!Array.isArray(items)) return 1;
  const quantity = items.map(asRecord).find((item) => item?.code === 'LABOUR_REPAIR')?.quantity;
  return typeof quantity === 'number' && Number.isSafeInteger(quantity) && quantity > 0 ? quantity : 1;
}

const NO_TYRE_JOB_LABELS: Record<string, string> = {
  repair: 'puncture repair',
  assess: 'assessment',
  locking_nut: 'locking wheel nut removal',
};

function pounds(pence: number): string {
  return `£${(pence / 100).toFixed(2)}`;
}

/**
 * The staff alert for a price waiting for them: when it is worked out, the
 * reminder, and once the customer has been told we will call. Name, amount
 * and tyre only.
 */
export function priceConfirmPush(
  customerName: string | null,
  totalPence: number,
  tyres: string[],
  stage: 'new' | 'reminder' | 'overdue' = 'new',
): { title: string; body: string } {
  const name = customerName?.trim() || 'A customer';
  const tyre = tyres.length > 0 ? ` for ${tyres.join(', ')}` : '';
  switch (stage) {
    case 'reminder':
      return { title: 'Price still waiting for you', body: `${name} is still waiting: ${pounds(totalPence)}${tyre}. Open to confirm or change it.` };
    case 'overdue':
      return { title: 'Call the customer', body: `${name} was told we will call: ${pounds(totalPence)}${tyre}. Call them, or confirm the price.` };
    default:
      return { title: 'Confirm the price', body: `${name}: ${pounds(totalPence)}${tyre}. Open to confirm or change it.` };
  }
}

/** The staff alert for whatever is waiting: a price to confirm, or a discount request. */
export function proposalPush(
  customerName: string | null,
  proposal: Pick<PriceProposal, 'totalPence' | 'discount'>,
  tyres: string[],
  stage: 'new' | 'reminder' | 'overdue' = 'new',
): { title: string; body: string } {
  return proposal.discount
    ? discountPush(customerName, proposal.discount, tyres, stage)
    : priceConfirmPush(customerName, proposal.totalPence, tyres, stage);
}

/** The text message for a customer whose page was closed when the price was confirmed. */
export function priceReadySms(totalPence: number, link: string): string {
  return `Tyre Rescue: your price is ready, ${pounds(totalPence)}. Tap to book and pay: ${link}`;
}
