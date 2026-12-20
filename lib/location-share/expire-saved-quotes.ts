import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { adminQuoteDrafts } from '@/lib/db/schema';

/** The saved quotes that time alone expires (lib/admin-quotes.ts): not one paid, confirmed for cash, or cancelled. */
const OPEN_QUOTE_STATUSES = ['DRAFT', 'QUOTED', 'PAYMENT_PENDING'] as const;

/**
 * Expire the saved quotes of a quick booking whose job the customer changed
 * on their link (a new tyre or a puncture repair): their price and text were
 * for the other job.
 *
 * Assisted Chat can confirm or send a saved quote without pricing the draft
 * again, so the refusal of a stale service never reaches it. Expired, it is
 * refused when confirmed or texted ("Quote has expired. Recalculate or
 * refresh..."), and saving it again prices the job as it now is.
 *
 * Returns how many were expired.
 */
export async function expireSavedQuotesForNewJob(quickBookingId: string, now: Date): Promise<number> {
  const expired = await db
    .update(adminQuoteDrafts)
    .set({ quoteStatus: 'EXPIRED', updatedAt: now })
    .where(and(
      eq(adminQuoteDrafts.quickBookingId, quickBookingId),
      inArray(adminQuoteDrafts.quoteStatus, [...OPEN_QUOTE_STATUSES]),
    ))
    .returning({ id: adminQuoteDrafts.id });
  return expired.length;
}
