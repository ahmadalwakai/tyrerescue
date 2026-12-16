import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';

/** Storage for the phone system: scripts/vonage-phone-calls.sql. */

export type CallDirection = 'inbound' | 'outbound';
export type CallStatus = 'ringing' | 'answered' | 'completed' | 'voicemail' | 'missed' | 'failed';
export type LegKind = 'panel' | 'mobile' | 'transfer' | 'callee';

export const LEG_KINDS: readonly LegKind[] = ['panel', 'mobile', 'transfer', 'callee'];

/** Leg states after which Vonage sends nothing more for that leg. */
export const TERMINAL_LEG_STATUSES = new Set(['completed', 'busy', 'timeout', 'failed', 'rejected', 'unanswered', 'cancelled']);

export interface LegSlot {
  slot: string;
  kind: LegKind;
  staffId?: string | null;
}

type Row = Record<string, unknown>;

async function rows<T = Row>(query: ReturnType<typeof sql>): Promise<T[]> {
  const result = await db.execute(query);
  return result.rows as T[];
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function int(value: unknown): number | null {
  const parsed = num(value);
  return parsed === null ? null : Math.max(0, Math.round(parsed));
}

/** A new call, or the one already made for this leg (Vonage may send the answer webhook twice). */
export async function createCall(input: {
  direction: CallDirection;
  callerLegUuid: string;
  conversationUuid: string | null;
  from: string | null;
  to: string | null;
}): Promise<{ id: string; inserted: boolean }> {
  const [row] = await rows<{ id: string; inserted: boolean }>(sql`
    INSERT INTO phone_calls (direction, caller_leg_uuid, conversation_uuid, from_number, to_number)
    VALUES (${input.direction}, ${input.callerLegUuid}, ${input.conversationUuid}, ${input.from}, ${input.to})
    ON CONFLICT (caller_leg_uuid) DO UPDATE SET updated_at = clock_timestamp()
    RETURNING id, (xmax = 0) AS inserted
  `);
  return { id: row.id, inserted: row.inserted === true };
}

export async function addLegSlots(callId: string, slots: LegSlot[]): Promise<void> {
  for (const slot of slots) {
    await db.execute(sql`
      INSERT INTO phone_call_legs (call_id, slot, kind, staff_id)
      VALUES (${callId}, ${slot.slot}, ${slot.kind}, ${slot.staffId ?? null})
      ON CONFLICT (call_id, slot) DO NOTHING
    `);
  }
}

export async function setLegUuid(callId: string, slot: string, legUuid: string): Promise<void> {
  await db.execute(sql`
    UPDATE phone_call_legs SET leg_uuid = COALESCE(leg_uuid, ${legUuid})
    WHERE call_id = ${callId} AND slot = ${slot}
  `);
}

/** A leg Vonage would not even start. */
export async function markLegFailed(callId: string, slot: string): Promise<void> {
  await db.execute(sql`
    UPDATE phone_call_legs SET status = 'failed', ended_at = COALESCE(ended_at, clock_timestamp())
    WHERE call_id = ${callId} AND slot = ${slot}
  `);
}

export interface LegEventResult {
  callStatus: CallStatus;
  callEnded: boolean;
  answeredSlot: string | null;
  legEnded: boolean;
}

/** Saves what Vonage reported for one of our legs. Null when the call is not ours. */
export async function recordLegEvent(input: {
  callId: string;
  slot: string;
  kind: LegKind;
  staffId: string | null;
  legUuid: string | null;
  status: string;
  duration: unknown;
  price: unknown;
}): Promise<LegEventResult | null> {
  const terminal = TERMINAL_LEG_STATUSES.has(input.status);
  const answered = input.status === 'answered';
  const found = await rows<{ id: string }>(sql`SELECT id FROM phone_calls WHERE id = ${input.callId}::uuid`);
  if (found.length === 0) return null;
  const [row] = await rows<{
    call_status: CallStatus; call_ended: boolean; answered_slot: string | null; leg_ended: boolean;
  }>(sql`
    WITH leg AS (
      INSERT INTO phone_call_legs (call_id, slot, kind, staff_id, leg_uuid, status, answered_at, ended_at, duration_seconds, price)
      VALUES (
        ${input.callId}, ${input.slot}, ${input.kind}, ${input.staffId}, ${input.legUuid}, ${input.status.slice(0, 16)},
        CASE WHEN ${answered} THEN clock_timestamp() END,
        CASE WHEN ${terminal} THEN clock_timestamp() END,
        ${int(input.duration)}, ${num(input.price)}
      )
      ON CONFLICT (call_id, slot) DO UPDATE SET
        leg_uuid = COALESCE(phone_call_legs.leg_uuid, EXCLUDED.leg_uuid),
        -- The first final state stays: "timeout" is worth more than the "completed" after it.
        status = CASE WHEN phone_call_legs.ended_at IS NOT NULL THEN phone_call_legs.status ELSE EXCLUDED.status END,
        answered_at = COALESCE(phone_call_legs.answered_at, EXCLUDED.answered_at),
        ended_at = COALESCE(phone_call_legs.ended_at, EXCLUDED.ended_at),
        duration_seconds = COALESCE(EXCLUDED.duration_seconds, phone_call_legs.duration_seconds),
        price = COALESCE(EXCLUDED.price, phone_call_legs.price)
      RETURNING ended_at
    )
    SELECT c.status AS call_status, c.ended_at IS NOT NULL AS call_ended, c.answered_slot,
      (SELECT ended_at IS NOT NULL FROM leg) AS leg_ended
    FROM phone_calls c WHERE c.id = ${input.callId}::uuid
  `);
  return {
    callStatus: row.call_status,
    callEnded: row.call_ended === true,
    answeredSlot: row.answered_slot,
    legEnded: row.leg_ended === true,
  };
}

/** First to answer takes the call. False when someone else already has it, or it is over. */
export async function claimCall(callId: string, slot: string, answeredBy: string): Promise<boolean> {
  const claimed = await rows(sql`
    UPDATE phone_calls
    SET status = 'answered', answered_at = clock_timestamp(), answered_by = ${answeredBy.slice(0, 80)},
      answered_slot = ${slot}, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND status = 'ringing' AND ended_at IS NULL
    RETURNING id
  `);
  return claimed.length === 1;
}

/** A call placed from the panel: the number picked up. */
export async function markOutboundAnswered(callId: string): Promise<void> {
  await db.execute(sql`
    UPDATE phone_calls
    SET status = 'answered', answered_at = COALESCE(answered_at, clock_timestamp()), updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'outbound' AND status = 'ringing' AND ended_at IS NULL
  `);
}

export interface OpenLeg {
  slot: string;
  kind: LegKind;
  legUuid: string | null;
}

export async function openLegs(callId: string): Promise<OpenLeg[]> {
  const result = await rows<{ slot: string; kind: LegKind; leg_uuid: string | null }>(sql`
    SELECT slot, kind, leg_uuid FROM phone_call_legs WHERE call_id = ${callId}::uuid AND ended_at IS NULL
  `);
  return result.map((row) => ({ slot: row.slot, kind: row.kind, legUuid: row.leg_uuid }));
}

/**
 * True while someone of ours is still on an answered call: whoever took it, or
 * a staff mobile it is being passed to. Legs that only rang do not count, even
 * if their final event is late or lost.
 */
export async function hasOpenAgentLegs(callId: string): Promise<boolean> {
  const result = await rows(sql`
    SELECT 1 FROM phone_call_legs l JOIN phone_calls c ON c.id = l.call_id
    WHERE l.call_id = ${callId}::uuid AND l.ended_at IS NULL
      AND (l.slot = c.answered_slot OR l.kind = 'transfer')
    LIMIT 1
  `);
  return result.length > 0;
}

/**
 * Once every rung leg has ended with nobody taking the call, the call goes to
 * voicemail. Exactly one caller of this wins; the rest get null.
 */
export async function startVoicemailIfUnanswered(callId: string): Promise<{ callerLegUuid: string; from: string | null } | null> {
  const [row] = await rows<{ caller_leg_uuid: string; from_number: string | null }>(sql`
    UPDATE phone_calls SET status = 'voicemail', updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'ringing' AND ended_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM phone_call_legs
        WHERE call_id = ${callId}::uuid AND kind IN ('panel', 'mobile') AND ended_at IS NULL
      )
    RETURNING caller_leg_uuid, from_number
  `);
  return row ? { callerLegUuid: row.caller_leg_uuid, from: row.from_number } : null;
}

export interface CallRef {
  id: string;
  direction: CallDirection;
  status: CallStatus;
  callerLegUuid: string;
  from: string | null;
  to: string | null;
  answeredBy: string | null;
  ended: boolean;
}

function toRef(row: Row): CallRef {
  return {
    id: String(row.id),
    direction: row.direction as CallDirection,
    status: row.status as CallStatus,
    callerLegUuid: String(row.caller_leg_uuid),
    from: (row.from_number as string | null) ?? null,
    to: (row.to_number as string | null) ?? null,
    answeredBy: (row.answered_by as string | null) ?? null,
    ended: row.ended_at !== null && row.ended_at !== undefined,
  };
}

export async function findCallByCallerLeg(legUuid: string): Promise<CallRef | null> {
  const [row] = await rows(sql`SELECT * FROM phone_calls WHERE caller_leg_uuid = ${legUuid}`);
  return row ? toRef(row) : null;
}

export async function findCall(callId: string): Promise<CallRef | null> {
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return null;
  const [row] = await rows(sql`SELECT * FROM phone_calls WHERE id = ${callId}::uuid`);
  return row ? toRef(row) : null;
}

/**
 * The caller's leg is over: settle the call's final state. Runs once per call;
 * a repeated webhook gets null.
 */
export async function finishCall(callId: string, input: { duration: unknown; price: unknown }): Promise<{
  previousStatus: CallStatus; status: CallStatus; secondsRinging: number;
} | null> {
  const [row] = await rows<{ previous_status: CallStatus; status: CallStatus; seconds_ringing: number }>(sql`
    UPDATE phone_calls p SET
      status = CASE p.status
        WHEN 'ringing' THEN CASE p.direction WHEN 'inbound' THEN 'missed' ELSE 'failed' END
        WHEN 'answered' THEN 'completed'
        ELSE p.status END,
      ended_at = clock_timestamp(),
      duration_seconds = COALESCE(${int(input.duration)}, p.duration_seconds),
      price = COALESCE(${num(input.price)}, p.price),
      updated_at = clock_timestamp()
    FROM (SELECT id, status AS previous_status FROM phone_calls WHERE id = ${callId}::uuid) before
    WHERE p.id = before.id AND p.ended_at IS NULL
    RETURNING before.previous_status, p.status,
      GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - p.started_at)))::int AS seconds_ringing
  `);
  return row ? { previousStatus: row.previous_status, status: row.status, secondsRinging: Number(row.seconds_ringing) } : null;
}

export async function saveVoicemailRecording(callId: string, recordingUrl: string, seconds: number | null): Promise<void> {
  await db.execute(sql`
    UPDATE phone_calls
    SET voicemail_recording_url = ${recordingUrl}, voicemail_seconds = ${seconds}, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid
  `);
}

export async function saveVoicemailTranscript(callId: string, status: string, transcript: string | null): Promise<void> {
  await db.execute(sql`
    UPDATE phone_calls
    SET voicemail_transcript = ${transcript}, voicemail_transcript_status = ${status.slice(0, 24)},
      updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid
  `);
}

export async function markHandled(callId: string, handledBy: string | null): Promise<boolean> {
  const result = await rows(sql`
    UPDATE phone_calls SET handled_at = clock_timestamp(), handled_by = ${handledBy?.slice(0, 80) ?? null},
      updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND handled_at IS NULL
    RETURNING id
  `);
  return result.length === 1;
}

export type CallFilter = 'all' | 'missed' | 'voicemail' | 'answered' | 'outbound';

export interface CallListItem {
  id: string;
  direction: CallDirection;
  status: CallStatus;
  from: string | null;
  to: string | null;
  answeredBy: string | null;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  cost: number | null;
  hasVoicemail: boolean;
  voicemailSeconds: number | null;
  transcript: string | null;
  transcriptStatus: string | null;
  handledAt: string | null;
}

const iso = (value: unknown): string | null => (value ? new Date(value as string).toISOString() : null);

export async function listCalls(filter: CallFilter, limit = 50): Promise<CallListItem[]> {
  const where = {
    all: sql`TRUE`,
    missed: sql`c.direction = 'inbound' AND c.status IN ('missed', 'voicemail')`,
    voicemail: sql`c.voicemail_recording_url IS NOT NULL`,
    answered: sql`c.status IN ('answered', 'completed')`,
    outbound: sql`c.direction = 'outbound'`,
  }[filter];
  const result = await rows(sql`
    SELECT c.*, COALESCE(c.price, 0) + COALESCE((SELECT SUM(l.price) FROM phone_call_legs l WHERE l.call_id = c.id), 0) AS cost
    FROM phone_calls c
    WHERE ${where}
    ORDER BY c.started_at DESC
    LIMIT ${Math.min(200, Math.max(1, limit))}
  `);
  return result.map((row) => ({
    id: String(row.id),
    direction: row.direction as CallDirection,
    status: row.status as CallStatus,
    from: (row.from_number as string | null) ?? null,
    to: (row.to_number as string | null) ?? null,
    answeredBy: (row.answered_by as string | null) ?? null,
    startedAt: iso(row.started_at)!,
    answeredAt: iso(row.answered_at),
    endedAt: iso(row.ended_at),
    durationSeconds: int(row.duration_seconds),
    cost: num(row.cost),
    hasVoicemail: Boolean(row.voicemail_recording_url),
    voicemailSeconds: int(row.voicemail_seconds),
    transcript: (row.voicemail_transcript as string | null) ?? null,
    transcriptStatus: (row.voicemail_transcript_status as string | null) ?? null,
    handledAt: iso(row.handled_at),
  }));
}

/** Inbound calls ringing now, newest first: what the panel shows when it rings. */
export async function ringingCalls(): Promise<{ id: string; from: string | null; startedAt: string }[]> {
  const result = await rows(sql`
    SELECT id, from_number, started_at FROM phone_calls
    WHERE direction = 'inbound' AND status = 'ringing' AND ended_at IS NULL
      AND started_at > clock_timestamp() - interval '3 minutes'
    ORDER BY started_at DESC LIMIT 5
  `);
  return result.map((row) => ({ id: String(row.id), from: (row.from_number as string | null) ?? null, startedAt: iso(row.started_at)! }));
}

/** The answered call the panel is on, for transfer. */
export async function activeAnsweredCalls(): Promise<{ id: string; from: string | null; answeredBy: string | null }[]> {
  const result = await rows(sql`
    SELECT id, from_number, answered_by FROM phone_calls
    WHERE direction = 'inbound' AND status = 'answered' AND ended_at IS NULL
      AND started_at > clock_timestamp() - interval '4 hours'
    ORDER BY answered_at DESC LIMIT 5
  `);
  return result.map((row) => ({ id: String(row.id), from: (row.from_number as string | null) ?? null, answeredBy: (row.answered_by as string | null) ?? null }));
}

export async function voicemailRecordingUrl(callId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return null;
  const [row] = await rows<{ voicemail_recording_url: string | null }>(sql`
    SELECT voicemail_recording_url FROM phone_calls WHERE id = ${callId}::uuid
  `);
  return row?.voicemail_recording_url ?? null;
}
