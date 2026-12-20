import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { adminQuoteDrafts } from '@/lib/db/schema';

/**
 * The saved quotes a change of job leaves standing: the open ones, and one
 * confirmed by phone for cash on arrival, whose confirmation was for the other
 * job's price. A paid or cancelled quote is left as it is.
 */
const LIVE_QUOTE_STATUSES = ['DRAFT', 'QUOTED', 'PAYMENT_PENDING', 'CONFIRMED_BY_PHONE'] as const;

/**
 * Expire the saved quotes of a quick booking whose job the customer changed
 * on their link (a new tyre or a puncture repair): their price and text were
 * for the other job.
 *
 * Assisted Chat can confirm or send a saved quote without pricing the draft
 * again, so the refusal of a stale service never reaches it. Expired, it is
 * refused when confirmed or texted ("Quote has expired. Recalculate or
 * refresh..."), and saving it again prices the job as it now is. Its
 * confirmation is cleared, as a change of appointment clears it
 * (app/api/admin/quick-book/[id]/route.ts): staff confirm the new price again.
 *
 * Returns how many were expired.
 */
export async function expireSavedQuotesForNewJob(quickBookingId: string, now: Date): Promise<number> {
  const expired = await db
    .update(adminQuoteDrafts)
    .set({
      quoteStatus: 'EXPIRED',
      confirmedAt: null,
      selectedPaymentOption: null,
      confirmationMethod: null,
      expiresAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(adminQuoteDrafts.quickBookingId, quickBookingId),
      inArray(adminQuoteDrafts.quoteStatus, [...LIVE_QUOTE_STATUSES]),
    ))
    .returning({ id: adminQuoteDrafts.id });
  return expired.length;
}
