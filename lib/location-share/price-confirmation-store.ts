import 'server-only';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { sendAdminOpsPush } from '@/lib/notifications/admin-ops-push';
import { TYRE_SIZE_GRACE_MS } from '@/lib/location-share/customer-tyre-size';
import { extractQuickBookTyreLineSelections } from '@/lib/quick-book-pricing';
import { displayTyreSize } from '@/lib/tyre-size-input';
import { discountOptions, type DiscountOption } from '@/lib/location-share/price-discount';
import {
  PAGE_SEEN_KEY,
  PRICE_CONFIRM_CALL_MS,
  PRICE_CONFIRM_MIN_APP_VERSION,
  PRICE_CONFIRM_REMIND_MS,
  PRICE_PROPOSAL_STALE_MS,
  PROPOSAL_KEY,
  pageOpen,
  proposalOverdue,
  proposalPush,
  proposalTyreLabels,
  readPriceProposal,
} from '@/lib/location-share/price-confirmation';

/** An admin iPhone that has not opened the app for this long does not count. */
const READY_DEVICE_SEEN_MS = 14 * 24 * 60 * 60_000;
/** A page asking more often than this is not recorded again. */
const PAGE_SEEN_EVERY_MS = 5_000;
/** The last answer is used for this long when the database cannot be asked. */
const READY_REMEMBERED_MS = 30 * 60_000;

/** The last answer this server instance got, for a moment the database fails. */
let lastReady: { ready: boolean; at: number } | null = null;

/** For tests: forget the last answer. */
export function forgetPriceConfirmationReady(): void {
  lastReady = null;
}

/** The key as a SQL literal: a bound value after -> is ambiguous (text or index). */
const PROPOSAL = sql.raw(`'${PROPOSAL_KEY}'`);

function rows<T>(result: unknown): T[] {
  const list = (result as { rows?: unknown[] } | null)?.rows;
  return Array.isArray(list) ? list as T[] : [];
}

/**
 * Whether staff can confirm prices: an admin iPhone running an Assisted Chat
 * build with the pop-up, signed in and able to receive alerts. Until one is,
 * the page prices by itself.
 *
 * When the database cannot be asked, the last answer from the past
 * READY_REMEMBERED_MS is used; with none, it throws, and the customer is asked
 * to try again: a price is never shown unconfirmed because of a failure.
 */
export async function adminPriceConfirmationReady(now: Date = new Date()): Promise<boolean> {
  try {
    const minimum = `{${PRICE_CONFIRM_MIN_APP_VERSION.join(',')}}`;
    const result = await db.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM admin_device_sessions s
        JOIN users u ON u.id = s.user_id AND u.role = 'admin' AND u.email_verified = TRUE
          AND u.staff_suspended_at IS NULL
        JOIN admin_push_tokens t ON t.device_session_id = s.id AND t.user_id = s.user_id
        WHERE s.revoked_at IS NULL AND s.platform = 'ios'
          AND s.last_seen_at > ${new Date(now.getTime() - READY_DEVICE_SEEN_MS).toISOString()}::timestamptz
          AND CASE WHEN s.app_version ~ '^[0-9]{1,6}([.][0-9]{1,6}){0,3}$'
            THEN string_to_array(s.app_version, '.')::int[] >= ${minimum}::int[]
            ELSE FALSE END
      ) AS ready
    `);
    const ready = rows<{ ready: unknown }>(result)[0]?.ready === true;
    lastReady = { ready, at: now.getTime() };
    return ready;
  } catch (error) {
    console.error('[price-confirmation] could not check the admin app version', error);
    if (lastReady && now.getTime() - lastReady.at < READY_REMEMBERED_MS) return lastReady.ready;
    throw error;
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
 * Marks, in the statement that picks them, the waiting prices proposed at or
 * before `due` (and not stale) that have no `mark` yet, and returns them: a
 * second run cannot pick the same one again.
 */
async function claimWaitingPrices(now: Date, due: Date, mark: 'remindedAt' | 'overdueAlertedAt') {
  const stale = new Date(now.getTime() - PRICE_PROPOSAL_STALE_MS).toISOString();
  const result = await db.execute(sql`
    UPDATE quick_bookings
    SET price_breakdown = jsonb_set(price_breakdown, ${`{${PROPOSAL_KEY},${mark}}`}::text[], to_jsonb(${now.toISOString()}::text))
    WHERE ${pendingWhere(now)}
      AND COALESCE(price_breakdown -> ${PROPOSAL} ->> ${sql.raw(`'${mark}'`)}, '') = ''
      -- ISO times written by toISOString: compared as plain text.
      AND COALESCE(price_breakdown -> ${PROPOSAL} ->> 'proposedAt', '') COLLATE "C" <= ${due.toISOString()}
      AND COALESCE(price_breakdown -> ${PROPOSAL} ->> 'proposedAt', '') COLLATE "C" > ${stale}
    RETURNING id, customer_name, service_type, price_breakdown
  `);
  return rows<Pick<PendingRow, 'id' | 'customer_name' | 'service_type' | 'price_breakdown'>>(result);
}

/**
 * Alerts for prices still waiting, once each: a reminder after
 * PRICE_CONFIRM_REMIND_MS, and after PRICE_CONFIRM_CALL_MS, when the page has
 * told the customer we will call, an alert to call them. Run every minute by
 * the admin operations job.
 */
export async function remindPendingPriceConfirmations(now: Date = new Date()): Promise<{ reminded: number; overdue: number }> {
  let reminded = 0;
  let overdue = 0;
  const send = async (row: Pick<PendingRow, 'id' | 'customer_name' | 'service_type' | 'price_breakdown'>, stage: 'reminder' | 'overdue') => {
    const proposal = readPriceProposal(row.price_breakdown);
    if (!proposal) return false;
    await sendAdminOpsPush({
      kind: 'price_confirm_reminder',
      ...proposalPush(row.customer_name, proposal, proposalTyreLabels(row.price_breakdown, row.service_type), stage),
      data: { quickBookingId: row.id, proposedAt: proposal.proposedAt },
    });
    return true;
  };
  // The call alert first: a price that is already overdue gets that one, not both.
  const overdueRows = await claimWaitingPrices(now, new Date(now.getTime() - PRICE_CONFIRM_CALL_MS), 'overdueAlertedAt');
  const overdueIds = new Set(overdueRows.map((row) => row.id));
  for (const row of overdueRows) if (await send(row, 'overdue')) overdue += 1;
  const reminderRows = await claimWaitingPrices(now, new Date(now.getTime() - PRICE_CONFIRM_REMIND_MS), 'remindedAt');
  for (const row of reminderRows) {
    if (overdueIds.has(row.id)) continue;
    if (await send(row, 'reminder')) reminded += 1;
  }
  return { reminded, overdue };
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
  /** The customer's page is open now: Done shows the price there, not by text. */
  pageOpen: boolean;
  etaMinutes: number | null;
  distanceMiles: number | null;
  bookingType: 'emergency' | 'scheduled';
  scheduledAt: string | null;
  tyres: Array<{ size: string; brand: string | null; pattern: string | null; quantity: number }>;
  /**
   * The customer asked for a discount on the price they were shown
   * (`totalPence`, the same as `fromPence`): their budget and the prices to
   * choose from. Null for a price worked out. Builds before 1.0.29 ignore it.
   */
  discount: { budgetPence: number; fromPence: number; options: DiscountOption[] } | null;
}

/**
 * What the Assisted Chat pop-up shows: customers on their page now first,
 * then the rest; oldest first within each. A price past PRICE_PROPOSAL_STALE_MS
 * is not shown: the customer asking again works it out again.
 */
export async function listPendingPriceConfirmations(now: Date = new Date()): Promise<PendingPriceConfirmation[]> {
  const stale = new Date(now.getTime() - PRICE_PROPOSAL_STALE_MS).toISOString();
  const result = await db.execute(sql`
    SELECT id, customer_name, customer_phone, service_type, distance_km, price_breakdown
    FROM quick_bookings
    WHERE ${pendingWhere(now)}
      AND COALESCE(price_breakdown -> ${PROPOSAL} ->> 'proposedAt', '') COLLATE "C" > ${stale}
    ORDER BY price_breakdown -> ${PROPOSAL} ->> 'proposedAt' COLLATE "C" ASC
    LIMIT 20
  `);
  const items = rows<PendingRow>(result).flatMap((row): PendingPriceConfirmation[] => {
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
      pageOpen: pageOpen(breakdown, now),
      etaMinutes: proposal.etaMinutes,
      distanceMiles: Number.isFinite(km) && km > 0 ? Math.round(km * 0.621371 * 10) / 10 : null,
      bookingType: breakdown.bookingType === 'scheduled' ? 'scheduled' : 'emergency',
      scheduledAt: typeof breakdown.scheduledAt === 'string' ? breakdown.scheduledAt : null,
      tyres,
      discount: proposal.discount
        ? { ...proposal.discount, options: discountOptions(proposal.discount.fromPence, proposal.discount.budgetPence) }
        : null,
    }];
  });
  // Stable: oldest first within each group.
  return [...items.filter((item) => item.pageOpen), ...items.filter((item) => !item.pageOpen)];
}
