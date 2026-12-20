import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { isPlaceholderCustomerName } from '@/lib/customer-greeting';
import { BONLINE_LEGACY_LINE_E164, BUSINESS_PHONE_E164 } from '@/lib/config/business-contact';

/**
 * One London day's callers, first to last. A caller is a phone number: rings
 * on our phone line (0131 287 7618, the phone_calls log), rings on the old
 * bOnline number (kept forwarding to the phone line), and
 * numbers an admin sent a location link to that rang neither (the call came in
 * on another phone).
 *
 * 'phone_line' is new: an app build that predates it reads any source other
 * than 'other_line' as 'bonline', so it still shows the caller and the rings.
 */
export type DailyCallerSource = 'phone_line' | 'bonline' | 'other_line';
/** How far the caller got that day, most advanced wins. */
export type DailyCallerStage =
  | 'paid' | 'booked' | 'cancelled' | 'priced' | 'location_received' | 'link_sent'
  | 'answered' | 'missed' | 'unknown';

export interface DailyCaller {
  order: number;
  phone: string;
  firstAt: string;
  lastAt: string;
  /** Rings on our lines that day: the phone line and the old bOnline number (0 for another line). */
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

/** A ring on the phone line, its outcome already worked out by phoneLineOutcome. */
export interface PhoneLineCallInput extends BonlineCallInput {
  /** Just outside the day: used only to recognise a forwarded bOnline ring, never counted. */
  matchOnly?: boolean;
}

/**
 * What an inbound phone_calls row means for the list. As in the Phone line
 * list's "missed" filter (listCalls in lib/phone/store.ts), a call the AI
 * receptionist or the virtual assistant took was answered: only a call nobody
 * took, or one that ended in a voicemail, is missed.
 */
export function phoneLineOutcome(
  status: string,
  hasVoicemail: boolean,
  transcriptStatus: string | null,
): 'answered' | 'missed' | 'unknown' {
  if (status === 'answered' || status === 'completed') return 'answered';
  if (status === 'missed' || status === 'voicemail') {
    const assistantTookIt = !hasVoicemail && (transcriptStatus === 'assistant' || transcriptStatus === 'assistant-sent');
    return assistantTookIt ? 'answered' : 'missed';
  }
  return 'unknown';
}

/** Vonage gives the caller as 447700900123: the app dials and shows +447700900123, as bOnline stores it. */
export function phoneLineCallerNumber(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  return /^[1-9]\d{9,14}$/.test(value) ? `+${value}` : value;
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

/** Our own numbers are never callers: a forward that does not pass on the caller's number shows one of them. */
const OWN_LINE_KEYS: ReadonlySet<string> = new Set(
  [callerPhoneKey(BUSINESS_PHONE_E164), callerPhoneKey(BONLINE_LEGACY_LINE_E164)]
    .filter((key): key is string => Boolean(key)),
);
/**
 * A forwarded leg reaches the phone line after bOnline logs the ring: up to this
 * much later, or a few seconds earlier for the two clocks. Wide on purpose: a
 * forward that bOnline only makes after ringing for a while must still be
 * recognised, or its bOnline 'answered' would hide a caller nobody spoke to.
 */
export const FORWARDED_CALL_WINDOW_MS = 3 * 60 * 1000;
const FORWARDED_CALL_EARLY_MS = 10 * 1000;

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
  onPhoneLine: boolean;
  onBonline: boolean;
  name: string | null;
  stage: DailyCallerStage;
  quickBookingId: string | null;
  bookingRef: string | null;
}

/**
 * Pure: merges a day's rings and link sends into numbered callers. A call to the
 * old number that bOnline forwarded reaches the phone line too, so it is counted
 * once and the phone line's outcome wins (bOnline only knows the forward was
 * picked up). A bOnline ring and a phone-line ring from the same number are one
 * call when the phone-line ring starts within the forward window of it. Each
 * ring joins at most one other. bOnline rings it marked answered join first
 * (bOnline marks a forward answered once the phone line picks it up, so those
 * always have a leg), then the rest, closest first; a ring bOnline saw end
 * unanswered never reached the phone line and joins nothing. A joined bOnline
 * ring still gives the time the caller first rang.
 */
export function buildDailyCallers(
  calls: readonly BonlineCallInput[],
  quickBookings: readonly QuickBookingInput[],
  knownNames: ReadonlyMap<string, string> = new Map(),
  lineCalls: readonly PhoneLineCallInput[] = [],
): { callers: DailyCaller[]; summary: DailyCallersSummary } {
  const byKey = new Map<string, Draft>();
  const draftFor = (key: string, phone: string, at: number): Draft => {
    let draft = byKey.get(key);
    if (!draft) {
      draft = { phone, first: at, last: at, calls: 0, answered: 0, missed: 0, onPhoneLine: false, onBonline: false,
        name: null, stage: 'unknown', quickBookingId: null, bookingRef: null };
      byKey.set(key, draft);
    }
    draft.first = Math.min(draft.first, at);
    draft.last = Math.max(draft.last, at);
    return draft;
  };

  const ring = (draft: Draft, outcome: string) => {
    draft.calls += 1;
    if (outcome === 'answered') draft.answered += 1;
    else if (outcome === 'missed') draft.missed += 1;
  };

  interface Ring { key: string; phone: string; at: number; outcome: string; matchOnly: boolean; joined: Ring | null }
  const rings = (input: readonly PhoneLineCallInput[]): Ring[] => input.flatMap((call) => {
    const key = callerPhoneKey(call.phone);
    const at = Date.parse(call.at);
    if (!key || !call.phone || !Number.isFinite(at) || OWN_LINE_KEYS.has(key)) return [];
    return [{ key, phone: call.phone, at, outcome: call.outcome, matchOnly: call.matchOnly === true, joined: null }];
  });
  const lineRings = rings(lineCalls);
  const bonlineRings = rings(calls);

  const lineByKey = new Map<string, Ring[]>();
  for (const line of lineRings) lineByKey.set(line.key, [...(lineByKey.get(line.key) ?? []), line]);
  const pairs: Array<{ bonline: Ring; line: Ring; gap: number }> = [];
  for (const bonline of bonlineRings) {
    if (bonline.outcome === 'missed') continue;
    for (const line of lineByKey.get(bonline.key) ?? []) {
      const gap = line.at - bonline.at;
      if (gap >= -FORWARDED_CALL_EARLY_MS && gap <= FORWARDED_CALL_WINDOW_MS) pairs.push({ bonline, line, gap });
    }
  }
  const answeredFirst = (ring: Ring) => (ring.outcome === 'answered' ? 0 : 1);
  pairs.sort((a, b) => answeredFirst(a.bonline) - answeredFirst(b.bonline)
    || Math.abs(a.gap) - Math.abs(b.gap) || a.bonline.at - b.bonline.at || a.line.at - b.line.at);
  for (const { bonline, line } of pairs) {
    if (bonline.joined || line.joined) continue;
    bonline.joined = line;
    line.joined = bonline;
  }

  for (const line of lineRings) {
    if (line.matchOnly) continue;
    const draft = draftFor(line.key, line.phone, line.at);
    draft.onPhoneLine = true;
    draft.phone = line.phone;
    ring(draft, line.outcome);
  }
  for (const bonline of bonlineRings) {
    if (bonline.joined) {
      // Counted once, by its phone-line leg (on the leg's day); it still says when the caller first rang.
      if (!bonline.joined.matchOnly) draftFor(bonline.key, bonline.phone, bonline.at);
      continue;
    }
    const draft = draftFor(bonline.key, bonline.phone, bonline.at);
    draft.onBonline = true;
    if (!draft.onPhoneLine) draft.phone = bonline.phone;
    ring(draft, bonline.outcome);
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
        source: (draft.onPhoneLine ? 'phone_line' : draft.onBonline ? 'bonline' : 'other_line') as DailyCallerSource,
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

/**
 * Reads one day [from, to). Phone-line calls for every admin, as the Phone line
 * list shows them; bOnline rings only when the admin may see them (bonlineScope set).
 */
export async function readDailyCallers(
  from: Date,
  to: Date,
  bonlineScope: string | null,
): Promise<{ callers: DailyCaller[]; summary: DailyCallersSummary }> {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  // Phone-line legs just outside the day only recognise a forwarded ring across midnight.
  const lineFromIso = new Date(from.getTime() - FORWARDED_CALL_EARLY_MS).toISOString();
  const lineToIso = new Date(to.getTime() + FORWARDED_CALL_WINDOW_MS).toISOString();
  const [lineRows, callRows, quickRows] = await Promise.all([
    db.execute(sql`
      SELECT from_number, started_at, status, voicemail_recording_url IS NOT NULL AS has_voicemail,
        voicemail_transcript_status
      FROM phone_calls
      WHERE direction = 'inbound' AND from_number IS NOT NULL
        AND started_at >= ${lineFromIso}::timestamptz AND started_at < ${lineToIso}::timestamptz
    `),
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

  const lineCalls: PhoneLineCallInput[] = (lineRows.rows as Row[]).map((row) => {
    const at = iso(row.started_at);
    return {
      phone: phoneLineCallerNumber(row.from_number as string | null),
      at,
      outcome: phoneLineOutcome(
        String(row.status ?? ''),
        row.has_voicemail === true,
        (row.voicemail_transcript_status as string | null) ?? null,
      ),
      matchOnly: at < fromIso || at >= toIso,
    };
  });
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
  const keys = [...new Set([...lineCalls.map((c) => c.phone), ...calls.map((c) => c.phone), ...quickBookings.map((q) => q.phone)]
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
  return buildDailyCallers(calls, quickBookings, knownNames, lineCalls);
}
