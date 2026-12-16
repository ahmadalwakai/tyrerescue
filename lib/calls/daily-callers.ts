import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { isPlaceholderCustomerName } from '@/lib/customer-greeting';

/**
 * One London day's callers, first to last. A caller is a phone number: rings
 * on the bOnline business line, and numbers an admin sent a location link to
 * that never rang that line (the call came in on another phone).
 */
export type DailyCallerSource = 'bonline' | 'other_line';
/** How far the caller got that day, most advanced wins. */
export type DailyCallerStage =
  | 'paid' | 'booked' | 'cancelled' | 'priced' | 'location_received' | 'link_sent'
  | 'answered' | 'missed' | 'unknown';

export interface DailyCaller {
  order: number;
  phone: string;
  firstAt: string;
  lastAt: string;
  /** Rings on the bOnline line that day (0 for another line). */
  calls: number;
  answered: number;
  missed: number;
  source: DailyCallerSource;
  name: string | null;
  stage: DailyCallerStage;
  quickBookingId: string | null;
  bookingRef: string | null;
}

export interface DailyCallersSummary {
  callers: number;
  booked: number;
  paid: number;
  /** Missed on the line and no link or booking since: call them back. */
  callBack: number;
}

export interface BonlineCallInput {
  phone: string | null;
  at: string;
  outcome: string;
}

export interface QuickBookingInput {
  id: string;
  phone: string | null;
  name: string | null;
  status: string;
  createdAt: string;
  bookingRef: string | null;
  bookingStatus: string | null;
}

const STAGE_RANK: Record<DailyCallerStage, number> = {
  unknown: 0, missed: 1, answered: 2, link_sent: 3, location_received: 4, priced: 5, cancelled: 6, booked: 7, paid: 8,
};

const CANCELLED_BOOKING_STATUSES = new Set(['cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending']);
/** Paid in full, or the job is done. A deposit, or a driver on the way, is still "booked". */
const PAID_BOOKING_STATUSES = new Set(['paid', 'completed']);

/** Last 10 digits: 07700 900123, +44 7700 900123 and 447700900123 are one caller. */
export function callerPhoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/[^0-9]/g, '');
  // "0000000000" is what the apps save when no number was typed: not a caller.
  if (digits.length < 7 || /^0+$/.test(digits.replace(/^44/, ''))) return null;
  return digits.slice(-10);
}

function quickBookingStage(quick: QuickBookingInput): DailyCallerStage {
  if (quick.bookingRef) {
    if (quick.bookingStatus && CANCELLED_BOOKING_STATUSES.has(quick.bookingStatus)) return 'cancelled';
    return quick.bookingStatus && PAID_BOOKING_STATUSES.has(quick.bookingStatus) ? 'paid' : 'booked';
  }
  if (quick.status === 'finalized') return 'booked';
  if (quick.status === 'quoted') return 'priced';
  if (quick.status === 'location_received') return 'location_received';
  return 'link_sent';
}

interface Draft {
  phone: string;
  first: number;
  last: number;
  calls: number;
  answered: number;
  missed: number;
  onLine: boolean;
  name: string | null;
  stage: DailyCallerStage;
  quickBookingId: string | null;
  bookingRef: string | null;
}

/** Pure: merges a day's rings and link sends into numbered callers. */
export function buildDailyCallers(
  calls: readonly BonlineCallInput[],
  quickBookings: readonly QuickBookingInput[],
  knownNames: ReadonlyMap<string, string> = new Map(),
): { callers: DailyCaller[]; summary: DailyCallersSummary } {
  const byKey = new Map<string, Draft>();
  const draftFor = (key: string, phone: string, at: number): Draft => {
    let draft = byKey.get(key);
    if (!draft) {
      draft = { phone, first: at, last: at, calls: 0, answered: 0, missed: 0, onLine: false, name: null,
        stage: 'unknown', quickBookingId: null, bookingRef: null };
      byKey.set(key, draft);
    }
    draft.first = Math.min(draft.first, at);
    draft.last = Math.max(draft.last, at);
    return draft;
  };

  for (const call of calls) {
    const key = callerPhoneKey(call.phone);
    const at = Date.parse(call.at);
    if (!key || !call.phone || !Number.isFinite(at)) continue;
    const draft = draftFor(key, call.phone, at);
    draft.onLine = true;
    draft.phone = call.phone;
    draft.calls += 1;
    if (call.outcome === 'answered') draft.answered += 1;
    else if (call.outcome === 'missed') draft.missed += 1;
  }

  for (const quick of quickBookings) {
    const key = callerPhoneKey(quick.phone);
    const at = Date.parse(quick.createdAt);
    if (!key || !quick.phone || !Number.isFinite(at)) continue;
    const draft = draftFor(key, quick.phone, at);
    if (!isPlaceholderCustomerName(quick.name)) draft.name = quick.name!.trim();
    const stage = quickBookingStage(quick);
    if (STAGE_RANK[stage] >= STAGE_RANK[draft.stage]) {
      draft.stage = stage;
      draft.quickBookingId = quick.id;
      draft.bookingRef = quick.bookingRef ?? draft.bookingRef;
    }
  }

  const callers = [...byKey.entries()]
    .map(([key, draft]) => {
      let stage = draft.stage;
      if (stage === 'unknown') stage = draft.answered > 0 ? 'answered' : draft.missed > 0 ? 'missed' : 'unknown';
      return {
        order: 0,
        phone: draft.phone,
        firstAt: new Date(draft.first).toISOString(),
        lastAt: new Date(draft.last).toISOString(),
        calls: draft.calls,
        answered: draft.answered,
        missed: draft.missed,
        source: draft.onLine ? 'bonline' as const : 'other_line' as const,
        name: draft.name ?? knownNames.get(key) ?? null,
        stage,
        quickBookingId: draft.quickBookingId,
        bookingRef: draft.bookingRef,
      };
    })
    .sort((a, b) => a.firstAt.localeCompare(b.firstAt) || a.phone.localeCompare(b.phone))
    .map((caller, index) => ({ ...caller, order: index + 1 }));

  return {
    callers,
    summary: {
      callers: callers.length,
      booked: callers.filter((caller) => caller.stage === 'booked' || caller.stage === 'paid').length,
      paid: callers.filter((caller) => caller.stage === 'paid').length,
      callBack: callers.filter((caller) => caller.stage === 'missed').length,
    },
  };
}

type Row = Record<string, unknown>;
const iso = (value: unknown): string => new Date(value as string).toISOString();

/** Reads one day [from, to). bOnline rings only when the admin may see them (bonlineScope set). */
export async function readDailyCallers(
  from: Date,
  to: Date,
  bonlineScope: string | null,
): Promise<{ callers: DailyCaller[]; summary: DailyCallersSummary }> {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  const [callRows, quickRows] = await Promise.all([
    bonlineScope
      ? db.execute(sql`
          SELECT phone, coalesce(started_at, first_received_at) AS at, outcome
          FROM bonline_calls
          WHERE scope = ${bonlineScope} AND phone IS NOT NULL
            AND coalesce(started_at, first_received_at) >= ${fromIso}::timestamptz
            AND coalesce(started_at, first_received_at) < ${toIso}::timestamptz
        `)
      : Promise.resolve({ rows: [] as Row[] }),
    db.execute(sql`
      SELECT q.id, q.customer_phone, q.customer_name, q.status, q.created_at, b.ref_number, b.status AS booking_status
      FROM quick_bookings q
      LEFT JOIN bookings b ON b.id = q.booking_id
      WHERE q.customer_phone <> ''
        AND q.created_at >= ${fromIso}::timestamptz AND q.created_at < ${toIso}::timestamptz
    `),
  ]);

  const calls: BonlineCallInput[] = (callRows.rows as Row[]).map((row) => ({
    phone: row.phone as string | null,
    at: iso(row.at),
    outcome: String(row.outcome ?? 'unknown'),
  }));
  const quickBookings: QuickBookingInput[] = (quickRows.rows as Row[]).map((row) => ({
    id: row.id as string,
    phone: row.customer_phone as string | null,
    name: row.customer_name as string | null,
    status: String(row.status ?? ''),
    createdAt: iso(row.created_at),
    bookingRef: (row.ref_number as string | null) ?? null,
    bookingStatus: (row.booking_status as string | null) ?? null,
  }));

  // Names from earlier bookings, for callers who gave none today.
  const keys = [...new Set([...calls.map((c) => c.phone), ...quickBookings.map((q) => q.phone)]
    .map(callerPhoneKey).filter((key): key is string => Boolean(key)))];
  const knownNames = new Map<string, string>();
  if (keys.length > 0) {
    const nameRows = await db.execute(sql`
      SELECT right(regexp_replace(customer_phone, '[^0-9]', '', 'g'), 10) AS phone_key, customer_name
      FROM bookings
      WHERE right(regexp_replace(customer_phone, '[^0-9]', '', 'g'), 10) = ANY(string_to_array(${keys.join(',')}, ','))
      ORDER BY created_at DESC
      LIMIT 500
    `);
    for (const row of nameRows.rows as Row[]) {
      const key = row.phone_key as string;
      const name = row.customer_name as string | null;
      if (!knownNames.has(key) && !isPlaceholderCustomerName(name)) knownNames.set(key, name!.trim());
    }
  }
  return buildDailyCallers(calls, quickBookings, knownNames);
}
