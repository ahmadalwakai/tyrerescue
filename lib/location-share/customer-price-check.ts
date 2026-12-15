import type { PoolClient } from '@neondatabase/serverless';
import { finalizeQuickBookingLocked } from '@/lib/quick-book-finalize';
import type { readQuickBookSchedule } from '@/lib/quick-book-schedule';
import type { quickBookings } from '@/lib/db/schema';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** A price worked out by the finalize code for the location link, nothing written. */
export interface CustomerPriceCheck {
  totalPence: number;
  /** The finalize breakdown, saved on the quote as a finalize would save it. */
  breakdown: Record<string, unknown>;
  snapshot: Record<string, unknown> | null;
  distanceKm: number | null;
  /** Drive time of the nearest fitter, for an emergency job. */
  etaMinutes: number | null;
}

export type CustomerPriceCheckResult =
  | { ok: true; check: CustomerPriceCheck }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * The price the customer would pay now, from the finalize code (price-only),
 * as the person paying: no caller headers, so a public page cannot choose the
 * workspace. Run under the quote's payment lock.
 */
export async function checkCustomerPrice(input: {
  quickBookingId: string;
  lockClient: PoolClient;
  requestUrl: string;
  schedule: ReturnType<typeof readQuickBookSchedule>;
  /** The distance saved on the quote, as paying uses (no route lookup). */
  useStoredDistance?: boolean;
}): Promise<CustomerPriceCheckResult> {
  const priced = await finalizeQuickBookingLocked({
    id: input.quickBookingId,
    lockClient: input.lockClient,
    request: new Request(input.requestUrl, { method: 'POST' }),
    actor: { userId: null, role: 'customer' },
    paymentMethod: 'stripe',
    depositPercent: 0.2,
    customerEmailMode: 'walk_in_customer',
    bodyTyreLines: null,
    bodyTiming: input.schedule,
    ...(input.useStoredDistance ? { useStoredDistance: true } : {}),
    dryRun: true,
  });
  const breakdown = asRecord(priced.body.breakdown);
  const totalPence = priced.body.totalPence;
  if (priced.status !== 200 || priced.body.dryRun !== true || !breakdown
    || typeof totalPence !== 'number' || !Number.isSafeInteger(totalPence)) {
    return { ok: false, status: priced.status, body: priced.body };
  }
  return {
    ok: true,
    check: {
      totalPence,
      breakdown,
      snapshot: asRecord(priced.body.selectedTyreSnapshot),
      distanceKm: typeof priced.body.distanceKm === 'number' ? priced.body.distanceKm : null,
      etaMinutes: typeof priced.body.etaMinutes === 'number' && input.schedule.bookingType === 'emergency'
        ? Math.round(priced.body.etaMinutes)
        : null,
    },
  };
}

type QuickBookingRow = typeof quickBookings.$inferSelect;

/** The quote's columns for a checked price and the breakdown to save with it. */
export function customerPriceRowUpdate(
  booking: Pick<QuickBookingRow, 'basePrice'>,
  check: CustomerPriceCheck,
  savedBreakdown: Record<string, unknown>,
  now: Date,
): Partial<QuickBookingRow> {
  const { snapshot, distanceKm, breakdown, totalPence } = check;
  return {
    totalPrice: (totalPence / 100).toFixed(2),
    basePrice: typeof breakdown.subtotal === 'number' ? breakdown.subtotal.toFixed(2) : booking.basePrice,
    ...(distanceKm != null ? { distanceKm: distanceKm.toFixed(2) } : {}),
    ...(snapshot ? {
      selectedTyreProductId: typeof snapshot.productId === 'string' ? snapshot.productId : null,
      selectedTyreUnitPrice: typeof snapshot.unitPrice === 'number' ? snapshot.unitPrice.toFixed(2) : null,
      selectedTyreBrand: typeof snapshot.brand === 'string' ? snapshot.brand : null,
      selectedTyrePattern: typeof snapshot.pattern === 'string' ? snapshot.pattern : null,
    } : {}),
    priceBreakdown: savedBreakdown,
    // The quote's price was worked out again: a saved scheduled quote of
    // the admin's is marked for review (lib/admin-quotes.ts).
    updatedAt: now,
  };
}
