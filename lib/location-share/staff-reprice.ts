/**
 * Staff changed a quote's price (tyres, address, service, adjustment) in the
 * admin edit while the customer's location link had a price in front of the
 * customer, or one waiting for staff.
 *
 * The edit works the price out again from scratch. That used to drop the
 * customer's price and everything else the link knew, so the page asked for a
 * new price and staff were asked to confirm the price they had just set. Now
 * the link's own state is kept, and the new price is put in front of the
 * customer as a price staff confirmed, when it is exactly the price the
 * customer would pay. If it is not, nothing more happens: the page asks for a
 * price as before and staff confirm it.
 *
 * No text message is sent: an edit is often one of several in a row. An open
 * page shows the price by itself; a closed one shows it when opened.
 */
import type { PoolClient } from '@neondatabase/serverless';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { quickBookings } from '@/lib/db/schema';
import { readQuickBookSchedule } from '@/lib/quick-book-schedule';
import { TYRE_SIZE_GRACE_MS } from '@/lib/location-share/customer-tyre-size';
import { checkCustomerPrice, customerPriceRowUpdate } from '@/lib/location-share/customer-price-check';
import {
  customerPriceStep,
  customerPriceSummary,
  liveCustomerQuote,
  withCustomerQuote,
  type CustomerQuote,
} from '@/lib/location-share/customer-price';
import {
  CONFIRMED_KEY,
  CONFIRMED_QUOTE_TTL_MS,
  DECLINED_KEY,
  PAGE_SEEN_KEY,
  confirmationAdjustmentToUndo,
  priceDeclined,
  proposalStale,
  readPriceProposal,
  withoutPriceProposal,
  type PriceConfirmation,
} from '@/lib/location-share/price-confirmation';
import { DISCOUNT_KEY, discountCallPromised, readCustomerDiscount } from '@/lib/location-share/price-discount';

type QuickBookingRow = typeof quickBookings.$inferSelect;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The link's own state, which is not tied to one price, carried from the
 * breakdown before the edit: when the page was last open, the last
 * confirmation (with the adjustment it set), staff's choice to call, and a
 * discount request that was answered. A discount still waiting goes with the
 * price it was asked about.
 */
export function keepCustomerLinkState(next: Record<string, unknown>, previous: unknown): Record<string, unknown> {
  const before = asRecord(previous);
  if (!before) return next;
  const kept: Record<string, unknown> = {};
  for (const key of [PAGE_SEEN_KEY, CONFIRMED_KEY, DECLINED_KEY]) {
    if (before[key] !== undefined) kept[key] = before[key];
  }
  if (readCustomerDiscount(before)?.outcome) kept[DISCOUNT_KEY] = before[DISCOUNT_KEY];
  return { ...next, ...kept };
}

/**
 * The customer had a price in front of them, or one waiting for staff, and
 * staff had not chosen to call instead. A discount request still waiting is
 * left to staff to answer.
 */
export function customerAwaitsPrice(previous: unknown, now: Date): boolean {
  if (priceDeclined(previous) || discountCallPromised(previous)) return false;
  const proposal = readPriceProposal(previous);
  if (proposal?.discount) return false;
  if (liveCustomerQuote(previous, now)) return true;
  return proposal != null && !proposalStale(proposal, now);
}

/**
 * Puts the price staff just set in front of the customer, held as a confirmed
 * price is. Run under the quote's payment lock, after the edit was saved.
 * Returns the saved row, or null when nothing was shown.
 */
export async function showStaffPriceToCustomer(input: {
  booking: QuickBookingRow;
  lockClient: PoolClient;
  requestUrl: string;
  staffId: string;
  now?: Date;
}): Promise<QuickBookingRow | null> {
  const { booking } = input;
  const now = input.now ?? new Date();
  if (booking.bookingId || !customerPriceStep(booking, now).offer) return null;
  const current = asRecord(booking.priceBreakdown) ?? {};
  const checked = await checkCustomerPrice({
    quickBookingId: booking.id,
    lockClient: input.lockClient,
    requestUrl: input.requestUrl,
    schedule: readQuickBookSchedule(current),
    useStoredDistance: true,
  });
  if (!checked.ok) {
    console.warn('[location-share] staff price not shown: the customer price could not be worked out', { id: booking.id, status: checked.status });
    return null;
  }
  const { check } = checked;
  const staffPence = Math.round(Number(booking.totalPrice) * 100);
  if (!Number.isSafeInteger(staffPence) || staffPence <= 0 || check.totalPence !== staffPence) {
    // The customer would pay something other than what staff now see: let the
    // page ask, so staff confirm the real price.
    console.warn('[location-share] staff price not shown: it differs from the customer price', { id: booking.id });
    return null;
  }

  const quote: CustomerQuote = {
    totalPence: check.totalPence,
    quotedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + CONFIRMED_QUOTE_TTL_MS).toISOString(),
    etaMinutes: check.etaMinutes,
  };
  // An adjustment the last confirmation set, still in place, stays noted so a
  // price worked out again later still starts without it.
  const earlierAdjustment = confirmationAdjustmentToUndo(current, booking)
    ? asRecord(current[CONFIRMED_KEY])?.adjustment as PriceConfirmation['adjustment']
    : undefined;
  const confirmation: PriceConfirmation = {
    at: now.toISOString(),
    by: input.staffId,
    workedOutPence: check.totalPence,
    totalPence: check.totalPence,
    ...(earlierAdjustment ? { adjustment: earlierAdjustment } : {}),
  };
  const saved: Record<string, unknown> = {
    ...withCustomerQuote(withoutPriceProposal({ ...current, ...check.breakdown }), quote),
    [CONFIRMED_KEY]: confirmation,
  };
  if (!customerPriceSummary(saved, quote)) {
    console.warn('[location-share] staff price not shown: it cannot be shown on the page', { id: booking.id });
    return null;
  }
  // The link stays open while the price is held, as for a confirmed price.
  const holdUntil = new Date(now.getTime() + CONFIRMED_QUOTE_TTL_MS - TYRE_SIZE_GRACE_MS);
  const keepOpen = booking.locationLinkExpiry && new Date(booking.locationLinkExpiry).getTime() < holdUntil.getTime()
    ? { locationLinkExpiry: holdUntil }
    : {};
  await db.update(quickBookings)
    .set({ ...customerPriceRowUpdate(booking, check, saved, now), ...keepOpen })
    .where(eq(quickBookings.id, booking.id));
  const [row] = await db.select().from(quickBookings).where(eq(quickBookings.id, booking.id)).limit(1);
  return row ?? null;
}
