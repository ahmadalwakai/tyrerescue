import 'server-only';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { sendAdminOpsPush } from '@/lib/notifications/admin-ops-push';
import { TYRE_SIZE_GRACE_MS } from '@/lib/location-share/customer-tyre-size';
import { extractQuickBookTyreLineSelections } from '@/lib/quick-book-pricing';
import { displayTyreSize } from '@/lib/tyre-size-input';
import {
  PAGE_SEEN_KEY,
  PRICE_CONFIRM_MIN_APP_VERSION,
  PRICE_CONFIRM_REMIND_MS,
  PRICE_PROPOSAL_STALE_MS,
  PROPOSAL_KEY,
  priceConfirmPush,
  proposalOverdue,
  proposalTyreLabels,
  readPriceProposal,
} from '@/lib/location-share/price-confirmation';

/** An admin iPhone that has not opened the app for this long does not count. */
const READY_DEVICE_SEEN_MS = 14 * 24 * 60 * 60_000;
/** A page asking more often than this is not recorded again. */
const PAGE_SEEN_EVERY_MS = 5_000;

/** The key as a SQL literal: a bound value after -> is ambiguous (text or index). */
const PROPOSAL = sql.raw(`'${PROPOSAL_KEY}'`);

function rows<T>(result: unknown): T[] {
  const list = (result as { rows?: unknown[] } | null)?.rows;
  return Array.isArray(list) ? list as T[] : [];
}

/**
 * Whether staff can confirm prices: an admin iPhone running an Assisted Chat
 * build with the pop-up, signed in and able to receive alerts. Until one is,
 * the page prices by itself. Any failure answers no.
 */
export async function adminPriceConfirmationReady(now: Date = new Date()): Promise<boolean> {
  try {
    const minimum = `{${PRICE_CONFIRM_MIN_APP_VERSION.join(',')}}`;
    const result = await db.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM admin_device_sessions s
        JOIN users u ON u.id = s.user_id AND u.role = 'admin' AND u.email_verified = TRUE
        JOIN admin_push_tokens t ON t.device_session_id = s.id AND t.user_id = s.user_id
        WHERE s.revoked_at IS NULL AND s.platform = 'ios'
          AND s.last_seen_at > ${new Date(now.getTime() - READY_DEVICE_SEEN_MS).toISOString()}::timestamptz
          AND CASE WHEN s.app_version ~ '^[0-9]{1,6}([.][0-9]{1,6}){0,3}$'
            THEN string_to_array(s.app_version, '.')::int[] >= ${minimum}::int[]
            ELSE FALSE END
      ) AS ready
    `);
    return rows<{ ready: unknown }>(result)[0]?.ready === true;
  } catch (error) {
    console.error('[price-confirmation] could not check the admin app version', error);
    return false;
  }
}

/**
 * Notes that the customer's page asked just now, so a confirmed price is sent
 * by text message only to a customer who closed it. Written into the quote
 * without reading it back, so it never undoes another change; best effort.
 */
export async function markCustomerPageSeen(quickBookingId: string, breakdown: unknown, now: Date): Promise<void> {
  const record = breakdown && typeof breakdown === 'object' ? breakdown as Record<string, unknown> : {};
  const last = typeof record[PAGE_SEEN_KEY] === 'string' ? Date.parse(record[PAGE_SEEN_KEY] as string) : Number.NaN;
  if (Number.isFinite(last) && now.getTime() - last < PAGE_SEEN_EVERY_MS) return;
  try {
    await db.execute(sql`
      UPDATE quick_bookings
      SET price_breakdown = jsonb_set(COALESCE(price_breakdown, '{}'::jsonb), ${`{${PAGE_SEEN_KEY}}`}::text[], to_jsonb(${now.toISOString()}::text))
      WHERE id = ${quickBookingId}::uuid
    `);
  } catch (error) {
    console.warn('[price-confirmation] could not note the open page', error);
  }
}

interface PendingRow {
  id: string;
  customer_name: string | null;
  customer_phone: string | null;
  service_type: string | null;
  distance_km: string | null;
  price_breakdown: unknown;
}

/** Quotes whose link is still open, not booked, with a price waiting for staff. */
function pendingWhere(now: Date) {
  return sql`booking_id IS NULL AND status <> 'dispatched'
    AND price_breakdown -> ${PROPOSAL} IS NOT NULL
    AND (location_link_expiry IS NULL OR location_link_expiry > ${new Date(now.getTime() - TYRE_SIZE_GRACE_MS).toISOString()}::timestamptz)`;
}

/**
 * The second alert, once per price, for one still waiting after
 * PRICE_CONFIRM_REMIND_MS. Run every minute by the admin operations job.
 */
export async function remindPendingPriceConfirmations(now: Date = new Date()): Promise<{ reminded: number }> {
  const due = new Date(now.getTime() - PRICE_CONFIRM_REMIND_MS).toISOString();
  const stale = new Date(now.getTime() - PRICE_PROPOSAL_STALE_MS).toISOString();
  // Marked in the same statement that picks it, so a second run cannot send it again.
  const result = await db.execute(sql`
    UPDATE quick_bookings
    SET price_breakdown = jsonb_set(price_breakdown, ${`{${PROPOSAL_KEY},remindedAt}`}::text[], to_jsonb(${now.toISOString()}::text))
    WHERE ${pendingWhere(now)}
      AND COALESCE(price_breakdown -> ${PROPOSAL} ->> 'remindedAt', '') = ''
      -- ISO times written by toISOString: compared as plain text.
      AND COALESCE(price_breakdown -> ${PROPOSAL} ->> 'proposedAt', '') COLLATE "C" <= ${due}
      AND COALESCE(price_breakdown -> ${PROPOSAL} ->> 'proposedAt', '') COLLATE "C" > ${stale}
    RETURNING id, customer_name, price_breakdown
  `);
  let reminded = 0;
  for (const row of rows<Pick<PendingRow, 'id' | 'customer_name' | 'price_breakdown'>>(result)) {
    const proposal = readPriceProposal(row.price_breakdown);
    if (!proposal) continue;
    await sendAdminOpsPush({
      kind: 'price_confirm_reminder',
      ...priceConfirmPush(row.customer_name, proposal.totalPence, proposalTyreLabels(row.price_breakdown), true),
      data: { quickBookingId: row.id },
    });
    reminded += 1;
  }
  return { reminded };
}

export interface PendingPriceConfirmation {
  quickBookingId: string;
  customerName: string;
  customerPhone: string | null;
  serviceType: string;
  totalPence: number;
  proposedAt: string;
  /** The customer has been told we will call. */
  overdue: boolean;
  etaMinutes: number | null;
  distanceMiles: number | null;
  bookingType: 'emergency' | 'scheduled';
  scheduledAt: string | null;
  tyres: Array<{ size: string; brand: string | null; pattern: string | null; quantity: number }>;
}

/** What the Assisted Chat pop-up shows, oldest first. */
export async function listPendingPriceConfirmations(now: Date = new Date()): Promise<PendingPriceConfirmation[]> {
  const result = await db.execute(sql`
    SELECT id, customer_name, customer_phone, service_type, distance_km, price_breakdown
    FROM quick_bookings
    WHERE ${pendingWhere(now)}
    ORDER BY price_breakdown -> ${PROPOSAL} ->> 'proposedAt' COLLATE "C" ASC
    LIMIT 20
  `);
  return rows<PendingRow>(result).flatMap((row) => {
    const proposal = readPriceProposal(row.price_breakdown);
    if (!proposal) return [];
    const breakdown = (row.price_breakdown ?? {}) as Record<string, unknown>;
    const km = Number(row.distance_km);
    const tyres = extractQuickBookTyreLineSelections({ priceBreakdown: breakdown }).flatMap((line) => {
      const size = line.sizeDisplay ?? line.normalizedSize ?? line.requestedSize;
      return size ? [{ size: displayTyreSize(size), brand: line.brand ?? null, pattern: line.pattern ?? null, quantity: line.quantity }] : [];
    });
    return [{
      quickBookingId: row.id,
      customerName: row.customer_name?.trim() || 'Customer',
      customerPhone: row.customer_phone?.trim() || null,
      serviceType: row.service_type ?? 'fit',
      totalPence: proposal.totalPence,
      proposedAt: proposal.proposedAt,
      overdue: proposalOverdue(proposal, now),
      etaMinutes: proposal.etaMinutes,
      distanceMiles: Number.isFinite(km) && km > 0 ? Math.round(km * 0.621371 * 10) / 10 : null,
      bookingType: breakdown.bookingType === 'scheduled' ? 'scheduled' : 'emergency',
      scheduledAt: typeof breakdown.scheduledAt === 'string' ? breakdown.scheduledAt : null,
      tyres,
    }];
  });
}
