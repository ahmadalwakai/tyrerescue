import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { RECORDING_KEPT_DAYS, isDepartment, type Department } from './ncco';
import { RECEPTIONIST_HEADER } from './receptionist';

/** Storage for the phone system: scripts/vonage-phone-calls.sql. */

export type CallDirection = 'inbound' | 'outbound';
export type CallStatus = 'ringing' | 'answered' | 'completed' | 'voicemail' | 'missed' | 'failed';
/** panel: the web panel; mobile: a staff SIM; app: the Assisted Chat iPhones; callee: a number the panel dialled. */
export type LegKind = 'panel' | 'mobile' | 'app' | 'transfer' | 'callee';

export const LEG_KINDS: readonly LegKind[] = ['panel', 'mobile', 'app', 'transfer', 'callee'];

/**
 * The AI receptionist ringing the team (Abdullah) for a caller who wants a
 * person: a leg of kind "transfer" in a slot named team:<time>. He presses 1 to
 * take the call (accepted: answered_slot is his slot while the call is still the
 * receptionist's), then it is his (answered).
 */
export const TEAM_SLOT_PREFIX = 'team:';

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

/**
 * A new call, or the one already made for this leg (Vonage may send the answer
 * webhook twice). An inbound call starts at the menu: nothing rings yet.
 */
export async function createCall(input: {
  direction: CallDirection;
  callerLegUuid: string;
  conversationUuid: string | null;
  from: string | null;
  to: string | null;
}): Promise<{ id: string; inserted: boolean; ended: boolean; rang: boolean; department: Department | null }> {
  const rangAt = input.direction === 'inbound' ? sql`NULL` : sql`clock_timestamp()`;
  const [row] = await rows<{ id: string; inserted: boolean; ended: boolean; rang: boolean; department: string | null }>(sql`
    INSERT INTO phone_calls (direction, caller_leg_uuid, conversation_uuid, from_number, to_number, rang_at)
    VALUES (${input.direction}, ${input.callerLegUuid}, ${input.conversationUuid}, ${input.from}, ${input.to}, ${rangAt})
    ON CONFLICT (caller_leg_uuid) DO UPDATE SET updated_at = clock_timestamp()
    RETURNING id, (xmax = 0) AS inserted, ended_at IS NOT NULL AS ended, rang_at IS NOT NULL AS rang, department
  `);
  return {
    id: row.id,
    inserted: row.inserted === true,
    ended: row.ended === true,
    rang: row.rang === true,
    department: isDepartment(row.department) ? row.department : null,
  };
}

/**
 * The caller has chosen at the menu (or not, twice): our phones start ringing.
 * Exactly once per call; null for a repeat, or a caller who has gone.
 */
export async function startRinging(callId: string, department: Department | null): Promise<{ from: string | null } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return null;
  const [row] = await rows<{ from_number: string | null }>(sql`
    UPDATE phone_calls SET rang_at = clock_timestamp(), department = ${department}, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'ringing' AND ended_at IS NULL AND rang_at IS NULL
    RETURNING from_number
  `);
  return row ? { from: row.from_number } : null;
}

/**
 * The caller hung up before the answer webhook had saved the call (a slow cold
 * start). Saved as over, so the answer webhook that follows rings nobody.
 * False when the call was saved in the meantime.
 */
export async function recordEarlyEnd(input: {
  callerLegUuid: string;
  conversationUuid: string | null;
  from: string | null;
  to: string | null;
  duration: unknown;
  price: unknown;
}): Promise<boolean> {
  const inserted = await rows(sql`
    INSERT INTO phone_calls (direction, status, caller_leg_uuid, conversation_uuid, from_number, to_number,
      ended_at, duration_seconds, price, rang_at)
    VALUES ('inbound', 'missed', ${input.callerLegUuid}, ${input.conversationUuid}, ${input.from}, ${input.to},
      clock_timestamp(), ${int(input.duration)}, ${num(input.price)}, NULL)
    ON CONFLICT (caller_leg_uuid) DO NOTHING
    RETURNING id
  `);
  return inserted.length === 1;
}

/**
 * Calls from this number that rang our phones in the last few seconds, this
 * one included. Hanging up at the menu and calling again does not count.
 */
export async function countRecentCallsFrom(from: string, seconds: number): Promise<number> {
  const [row] = await rows<{ count: number | string }>(sql`
    SELECT count(*) AS count FROM phone_calls
    WHERE direction = 'inbound' AND from_number = ${from} AND rang_at IS NOT NULL
      AND rang_at > clock_timestamp() - make_interval(secs => ${seconds})
  `);
  return Number(row?.count ?? 0);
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

/**
 * A leg Vonage refused to start. Its own status, not Vonage's "failed", so a
 * real event for the leg can still reopen it.
 */
export async function markLegNotStarted(callId: string, slot: string): Promise<void> {
  await db.execute(sql`
    UPDATE phone_call_legs SET status = 'not_started', ended_at = COALESCE(ended_at, clock_timestamp())
    WHERE call_id = ${callId} AND slot = ${slot} AND ended_at IS NULL
  `);
}

/**
 * After an unclear answer to "ring this leg" (a timeout, a 5xx): if Vonage has
 * sent nothing for the leg by the time it would have stopped ringing, it never
 * started. False when the leg turned out to exist.
 */
export async function markLegNotStartedIfSilent(callId: string, slot: string): Promise<boolean> {
  const marked = await rows(sql`
    UPDATE phone_call_legs SET status = 'not_started', ended_at = clock_timestamp()
    WHERE call_id = ${callId} AND slot = ${slot} AND status = 'creating' AND leg_uuid IS NULL AND ended_at IS NULL
    RETURNING slot
  `);
  return marked.length === 1;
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
        -- A leg we gave up on ("not_started") is alive after all once Vonage reports on it.
        status = CASE WHEN phone_call_legs.ended_at IS NOT NULL AND phone_call_legs.status <> 'not_started'
          THEN phone_call_legs.status ELSE EXCLUDED.status END,
        answered_at = COALESCE(phone_call_legs.answered_at, EXCLUDED.answered_at),
        ended_at = CASE WHEN phone_call_legs.status = 'not_started' THEN EXCLUDED.ended_at
          ELSE COALESCE(phone_call_legs.ended_at, EXCLUDED.ended_at) END,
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

/**
 * First to answer takes the call. True again for the same slot, so a webhook
 * Vonage repeats (our first reply was slow) still joins the one who answered.
 * False when someone else has it, or it is over.
 */
export async function claimCall(callId: string, slot: string, answeredBy: string): Promise<boolean> {
  const claimed = await rows(sql`
    WITH claim AS (
      UPDATE phone_calls
      SET status = 'answered', answered_at = COALESCE(answered_at, clock_timestamp()),
        answered_by = COALESCE(answered_by, ${answeredBy.slice(0, 80)}),
        answered_slot = ${slot}, updated_at = clock_timestamp()
      WHERE id = ${callId}::uuid AND ended_at IS NULL AND rang_at IS NOT NULL
        AND (status = 'ringing' OR (status = 'answered' AND answered_slot = ${slot}))
      RETURNING id
    ), leg AS (
      -- The leg that answered is plainly alive, even if we had given up on it.
      UPDATE phone_call_legs
      SET answered_at = COALESCE(answered_at, clock_timestamp()),
        status = CASE WHEN status IN ('not_started', 'creating') THEN 'answered' ELSE status END,
        ended_at = CASE WHEN status = 'not_started' THEN NULL ELSE ended_at END
      WHERE call_id = ${callId}::uuid AND slot = ${slot} AND EXISTS (SELECT 1 FROM claim)
      RETURNING slot
    )
    SELECT id FROM claim
  `);
  return claimed.length === 1;
}

/** Where the receptionist's call to the team has got to: he took it (pressed 1), it's still going, or it has ended. */
export async function teamCallState(callId: string, slot: string): Promise<'accepted' | 'ringing' | 'ended'> {
  const [row] = await rows<{ answered_slot: string | null; call_ended: boolean; leg_ended: boolean | null }>(sql`
    SELECT c.answered_slot, c.ended_at IS NOT NULL AS call_ended,
      (SELECT l.ended_at IS NOT NULL FROM phone_call_legs l WHERE l.call_id = c.id AND l.slot = ${slot}) AS leg_ended
    FROM phone_calls c WHERE c.id = ${callId}::uuid
  `);
  if (!row || row.call_ended) return 'ended';
  if (row.answered_slot === slot) return row.leg_ended === false ? 'accepted' : 'ended';
  return row.leg_ended === false ? 'ringing' : 'ended';
}

/**
 * He pressed 1: the call is his once the receptionist hands it over. Only while
 * the receptionist still has the caller (not after its goodbye) and he is still
 * on the line; true again for the same slot.
 */
export async function acceptTeamCall(callId: string, slot: string): Promise<boolean> {
  const accepted = await rows(sql`
    UPDATE phone_calls SET answered_slot = ${slot}, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'voicemail' AND ended_at IS NULL
      AND voicemail_transcript_status = 'assistant'
      AND (answered_slot IS NULL OR answered_slot = ${slot})
      AND EXISTS (SELECT 1 FROM phone_call_legs WHERE call_id = ${callId}::uuid AND slot = ${slot} AND ended_at IS NULL)
    RETURNING id
  `);
  return accepted.length === 1;
}

/**
 * The caller is handed over to the one who pressed 1 (as the receptionist's
 * socket closes): the call is answered by them from now on. Only while the
 * receptionist still had the caller (not after its goodbye) and they are still
 * on the line.
 */
export async function claimTeamCall(callId: string, slot: string, answeredBy: string): Promise<boolean> {
  const claimed = await rows(sql`
    UPDATE phone_calls
    SET status = 'answered', answered_at = COALESCE(answered_at, clock_timestamp()),
      answered_by = COALESCE(answered_by, ${answeredBy.slice(0, 80)}), updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND ended_at IS NULL AND answered_slot = ${slot}
      AND status = 'voicemail' AND voicemail_transcript_status = 'assistant'
      AND EXISTS (SELECT 1 FROM phone_call_legs WHERE call_id = ${callId}::uuid AND slot = ${slot} AND ended_at IS NULL)
    RETURNING id
  `);
  return claimed.length === 1;
}

/**
 * The team member a caller was just handed to hung up within this many seconds
 * of it (or as it happened): the call is the receptionist's again, so it can
 * tell the caller they'll be rung back. Only while its conversation is still
 * being kept. The caller's leg, or null.
 */
export async function reopenAfterTeamDrop(callId: string, slot: string, withinSeconds: number): Promise<string | null> {
  const [row] = await rows<{ caller_leg_uuid: string }>(sql`
    UPDATE phone_calls SET status = 'voicemail', answered_by = NULL, answered_at = NULL, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'answered' AND ended_at IS NULL
      AND answered_slot = ${slot} AND voicemail_transcript_status = 'assistant'
      AND answered_at > clock_timestamp() - make_interval(secs => ${withinSeconds})
    RETURNING caller_leg_uuid
  `);
  return row?.caller_leg_uuid ?? null;
}

/** How long the caller had been handed over when the call ended (or so far), in seconds; null if never. */
export async function handedOverSeconds(callId: string): Promise<{ seconds: number; ended: boolean } | null> {
  const [row] = await rows<{ seconds: number | string | null; ended: boolean }>(sql`
    SELECT EXTRACT(EPOCH FROM (COALESCE(ended_at, clock_timestamp()) - answered_at)) AS seconds, ended_at IS NOT NULL AS ended
    FROM phone_calls WHERE id = ${callId}::uuid AND answered_at IS NOT NULL
  `);
  return row && row.seconds !== null ? { seconds: Number(row.seconds), ended: row.ended } : null;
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
export interface VoicemailStart {
  callerLegUuid: string;
  from: string | null;
  department: Department | null;
}

function toVoicemailStart(row: { caller_leg_uuid: string; from_number: string | null; department: string | null } | undefined): VoicemailStart | null {
  return row
    ? { callerLegUuid: row.caller_leg_uuid, from: row.from_number, department: isDepartment(row.department) ? row.department : null }
    : null;
}

export async function startVoicemailIfUnanswered(callId: string): Promise<VoicemailStart | null> {
  const [row] = await rows<{ caller_leg_uuid: string; from_number: string | null; department: string | null }>(sql`
    UPDATE phone_calls SET status = 'voicemail', voicemail_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'ringing' AND ended_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM phone_call_legs
        WHERE call_id = ${callId}::uuid AND kind IN ('panel', 'mobile', 'app') AND ended_at IS NULL
      )
    RETURNING caller_leg_uuid, from_number, department
  `);
  return toVoicemailStart(row);
}

/**
 * The app's switch is on: straight from the menu to the receptionist, with
 * what they pressed (null for 4, no key or another key). Only while at the
 * menu (nothing has rung).
 */
export async function startAssistantFromMenu(callId: string, department: Department | null): Promise<VoicemailStart | null> {
  const [row] = await rows<{ caller_leg_uuid: string; from_number: string | null; department: string | null }>(sql`
    UPDATE phone_calls SET status = 'voicemail', department = ${department}, voicemail_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'ringing' AND rang_at IS NULL AND ended_at IS NULL
    RETURNING caller_leg_uuid, from_number, department
  `);
  return toVoicemailStart(row);
}

/**
 * What the virtual assistant heard, kept where a voicemail's transcript goes:
 * the apps show it under the call. Never over a real voicemail, and not once
 * the assistant has finished (a late repeat of the webhook).
 */
export async function saveAssistantProblem(callId: string, problem: string): Promise<{ ended: boolean } | null> {
  const notes = `Virtual assistant: "${problem}".`;
  const [row] = await rows<{ ended: boolean }>(sql`
    UPDATE phone_calls SET voicemail_transcript = ${notes}, voicemail_transcript_status = 'assistant', updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'voicemail' AND voicemail_recording_url IS NULL
      AND (voicemail_transcript_status IS NULL OR voicemail_transcript_status = 'assistant')
    RETURNING ended_at IS NOT NULL AS ended
  `);
  return row ? { ended: row.ended === true } : null;
}

/**
 * Calls whose caller said what happened and then went, without the link being
 * texted (the hang-up's own webhook failed): the sweep sends it.
 */
export async function unfinishedAssistantCallIds(graceSeconds: number): Promise<string[]> {
  const result = await rows<{ id: string }>(sql`
    SELECT id FROM phone_calls
    WHERE voicemail_transcript_status = 'assistant' AND voicemail_recording_url IS NULL
      -- Not a call the receptionist put through to the team: it was answered, and needs no link.
      AND status = 'voicemail'
      AND ended_at IS NOT NULL AND ended_at < clock_timestamp() - make_interval(secs => ${graceSeconds})
      -- Hours later a text would only confuse: staff have the call in the list.
      AND ended_at > clock_timestamp() - interval '1 hour'
    ORDER BY ended_at
    LIMIT 20
  `);
  return result.map((row) => String(row.id));
}

export interface AssistantFinish {
  from: string | null;
  department: Department | null;
  /** What the caller said happened, as the assistant kept it. */
  notes: string;
}

/** The caller has given their name: exactly one webhook wins and texts the link. */
export async function finishAssistant(callId: string, name: string | null): Promise<AssistantFinish | null> {
  return finishAssistantWith(callId, name ? ` Name: ${name}.` : '');
}

/** Wraps up the assistant or the AI receptionist, adding `added` to what is kept: exactly one webhook wins. */
export async function finishAssistantWith(callId: string, added: string): Promise<AssistantFinish | null> {
  const [row] = await rows<{ from_number: string | null; department: string | null; voicemail_transcript: string }>(sql`
    UPDATE phone_calls SET voicemail_transcript = voicemail_transcript || ${added},
      voicemail_transcript_status = 'assistant-sent', updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND voicemail_transcript_status = 'assistant' AND voicemail_recording_url IS NULL
    RETURNING from_number, department, voicemail_transcript
  `);
  return row
    ? { from: row.from_number, department: isDepartment(row.department) ? row.department : null, notes: row.voicemail_transcript }
    : null;
}

/** Whether the link reached the caller, added to what the apps show. */
export async function noteAssistantText(callId: string, texted: boolean): Promise<void> {
  const added = texted ? ' Location link texted.' : ' Text not sent: call them back.';
  await db.execute(sql`
    UPDATE phone_calls SET voicemail_transcript = voicemail_transcript || ${added}, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid
      AND (voicemail_transcript LIKE 'Virtual assistant:%' OR voicemail_transcript LIKE ${`${RECEPTIONIST_HEADER}%`})
  `);
}

/** The AI receptionist's conversation so far, and where it stands. */
export async function receptionistState(callId: string): Promise<{ transcript: string | null; status: string | null; ended: boolean } | null> {
  const [row] = await rows<{ voicemail_transcript: string | null; voicemail_transcript_status: string | null; ended: boolean }>(sql`
    SELECT voicemail_transcript, voicemail_transcript_status, ended_at IS NOT NULL AS ended
    FROM phone_calls WHERE id = ${callId}::uuid
  `);
  return row ? { transcript: row.voicemail_transcript, status: row.voicemail_transcript_status, ended: row.ended === true } : null;
}

/**
 * The AI receptionist's conversation, rewritten as `next` only if it is still
 * as `expected` (null before the first turn): two copies of one webhook cannot
 * both write. Never over a real voicemail, and not once the call is wrapped up.
 */
export async function writeReceptionistTranscript(
  callId: string, expected: string | null, next: string,
): Promise<{ ended: boolean; transcript: string } | null> {
  const [row] = await rows<{ ended: boolean; voicemail_transcript: string }>(sql`
    UPDATE phone_calls SET voicemail_transcript = ${next},
      voicemail_transcript_status = 'assistant', updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'voicemail' AND voicemail_recording_url IS NULL
      AND (voicemail_transcript_status IS NULL OR voicemail_transcript_status = 'assistant')
      AND voicemail_transcript IS NOT DISTINCT FROM ${expected}::text
    RETURNING ended_at IS NOT NULL AS ended, voicemail_transcript
  `);
  return row ? { ended: row.ended === true, transcript: row.voicemail_transcript } : null;
}

/**
 * Wraps up the AI receptionist's conversation as `final`, if it is still as
 * `expected`: exactly one of the last turn, the hang-up and the sweep wins,
 * and only the winner texts the link.
 */
/**
 * Puts back "nothing kept" on a call the live receptionist greeted but never
 * heard, so voicemail (or the turn-based receptionist) starts clean. False when
 * it has changed since.
 */
export async function clearReceptionistTranscript(callId: string, expected: string): Promise<boolean> {
  const [row] = await rows<{ id: string }>(sql`
    UPDATE phone_calls SET voicemail_transcript = NULL, voicemail_transcript_status = NULL, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND voicemail_transcript_status = 'assistant' AND voicemail_recording_url IS NULL
      AND voicemail_transcript = ${expected}
    RETURNING id
  `);
  return Boolean(row);
}

export async function finishReceptionistTranscript(callId: string, expected: string, final: string): Promise<AssistantFinish | null> {
  const [row] = await rows<{ from_number: string | null; department: string | null; voicemail_transcript: string }>(sql`
    UPDATE phone_calls SET voicemail_transcript = ${final},
      voicemail_transcript_status = 'assistant-sent', updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND voicemail_transcript_status = 'assistant' AND voicemail_recording_url IS NULL
      AND voicemail_transcript = ${expected}
    RETURNING from_number, department, voicemail_transcript
  `);
  return row
    ? { from: row.from_number, department: isDepartment(row.department) ? row.department : null, notes: row.voicemail_transcript }
    : null;
}

export interface CallRef {
  id: string;
  direction: CallDirection;
  status: CallStatus;
  callerLegUuid: string;
  from: string | null;
  to: string | null;
  answeredBy: string | null;
  /** Who took the call (a leg's slot); for the AI receptionist's call, the team member who pressed 1. */
  answeredSlot: string | null;
  ended: boolean;
  /** What the caller pressed at the menu. */
  department: Department | null;
  /** Our phones have started ringing (false while the caller is at the menu). */
  rang: boolean;
  /**
   * Where the virtual assistant is: null before it heard anything, 'assistant'
   * once it has what happened, 'assistant-sent' once the link is on its way.
   */
  assistant: string | null;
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
    answeredSlot: (row.answered_slot as string | null) ?? null,
    ended: row.ended_at !== null && row.ended_at !== undefined,
    department: isDepartment(row.department) ? row.department : null,
    rang: row.rang_at !== null && row.rang_at !== undefined,
    assistant: typeof row.voicemail_transcript_status === 'string' && row.voicemail_transcript_status.startsWith('assistant')
      ? row.voicemail_transcript_status : null,
  };
}

/** One of our legs by its Vonage uuid: how an iPhone's own leg is found from its events. */
export async function findLegByUuid(legUuid: string): Promise<{ callId: string; slot: string; kind: LegKind; staffId: string | null } | null> {
  const [row] = await rows<{ call_id: string; slot: string; kind: LegKind; staff_id: string | null }>(sql`
    SELECT call_id, slot, kind, staff_id FROM phone_call_legs WHERE leg_uuid = ${legUuid} LIMIT 1
  `);
  return row ? { callId: String(row.call_id), slot: row.slot, kind: row.kind, staffId: row.staff_id } : null;
}

/**
 * An admin pressed Answer on their iPhone. Joining takes a few seconds, so
 * this holds voicemail off until they join (or the hold is ended).
 */
export async function markAppAnswering(callId: string, userId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return false;
  const result = await rows(sql`
    INSERT INTO phone_call_legs (call_id, slot, kind, staff_id, status)
    SELECT id, ${`answering:${userId}`}, 'app', ${userId}, 'answering' FROM phone_calls
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'ringing' AND ended_at IS NULL AND rang_at IS NOT NULL
    ON CONFLICT (call_id, slot) DO UPDATE SET status = phone_call_legs.status
    RETURNING call_id
  `);
  return result.length === 1;
}

/** True while the call still rings and someone who pressed Answer has not joined yet. */
export async function hasAppAnswering(callId: string): Promise<boolean> {
  const result = await rows(sql`
    SELECT 1 FROM phone_call_legs l JOIN phone_calls c ON c.id = l.call_id
    WHERE l.call_id = ${callId}::uuid AND l.slot LIKE 'answering:%' AND l.ended_at IS NULL
      AND c.status = 'ringing' AND c.ended_at IS NULL
    LIMIT 1
  `);
  return result.length > 0;
}

/** The ringing call this admin pressed Answer on in the last minute, if any. */
export async function answeringCallFor(userId: string): Promise<string | null> {
  const [row] = await rows<{ call_id: string }>(sql`
    SELECT l.call_id FROM phone_call_legs l JOIN phone_calls c ON c.id = l.call_id
    WHERE l.slot = ${`answering:${userId}`} AND l.ended_at IS NULL
      AND l.created_at > clock_timestamp() - interval '1 minute'
      AND c.direction = 'inbound' AND c.status = 'ringing' AND c.ended_at IS NULL
    ORDER BY l.created_at DESC LIMIT 1
  `);
  return row ? String(row.call_id) : null;
}

/** Ends the hold an Answer put on voicemail: one admin's, or everyone's. */
export async function endAppAnswering(callId: string, userId?: string): Promise<void> {
  await db.execute(sql`
    UPDATE phone_call_legs SET status = 'joined', ended_at = clock_timestamp()
    WHERE call_id = ${callId}::uuid AND ended_at IS NULL
      AND ${userId ? sql`slot = ${`answering:${userId}`}` : sql`slot LIKE 'answering:%'`}
  `);
}

/**
 * The admin who just took the call dropped within seconds (a failed join, a
 * lost signal): the customer goes to voicemail instead of being hung up on.
 */
export async function reopenForVoicemail(callId: string, withinSeconds: number): Promise<VoicemailStart | null> {
  const [row] = await rows<{ caller_leg_uuid: string; from_number: string | null; department: string | null }>(sql`
    UPDATE phone_calls SET status = 'voicemail', voicemail_at = clock_timestamp(), answered_by = NULL,
      answered_slot = NULL, answered_at = NULL, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND direction = 'inbound' AND status = 'answered' AND ended_at IS NULL
      AND answered_at > clock_timestamp() - make_interval(secs => ${withinSeconds})
    RETURNING caller_leg_uuid, from_number, department
  `);
  return toVoicemailStart(row);
}

/** The iPhones stop ringing (ring time is up): unless someone took it, voicemail is next. */
export async function endAppRing(callId: string): Promise<void> {
  await db.execute(sql`
    UPDATE phone_call_legs SET status = 'timeout', ended_at = clock_timestamp()
    WHERE call_id = ${callId}::uuid AND slot = 'app' AND ended_at IS NULL
  `);
}

export async function findCallByCallerLeg(legUuid: string): Promise<CallRef | null> {
  const [row] = await rows(sql`SELECT * FROM phone_calls WHERE caller_leg_uuid = ${legUuid}`);
  return row ? toRef(row) : null;
}

/** Whether the caller left a voicemail on this call. */
export async function voicemailLeft(callId: string): Promise<boolean> {
  const [row] = await rows<{ has_voicemail: boolean }>(sql`
    SELECT voicemail_recording_url IS NOT NULL AS has_voicemail FROM phone_calls WHERE id = ${callId}::uuid
  `);
  return row?.has_voicemail === true;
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
  /** False: the caller hung up at the menu, before anything rang. */
  rang: boolean;
} | null> {
  // The new status is worked out from the row as it is when this update gets it
  // (after any claim or voicemail that got there first), so it also says what
  // the call was doing: missed/failed means it was still ringing.
  const [row] = await rows<{ status: CallStatus; seconds_ringing: number; rang: boolean }>(sql`
    UPDATE phone_calls SET
      status = CASE status
        WHEN 'ringing' THEN CASE direction WHEN 'inbound' THEN 'missed' ELSE 'failed' END
        WHEN 'answered' THEN 'completed'
        ELSE status END,
      ended_at = clock_timestamp(),
      duration_seconds = COALESCE(${int(input.duration)}, duration_seconds),
      price = COALESCE(${num(input.price)}, price),
      updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND ended_at IS NULL
    RETURNING status, rang_at IS NOT NULL AS rang,
      GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - COALESCE(rang_at, started_at))))::int AS seconds_ringing
  `);
  if (!row) return null;
  const previousStatus: CallStatus = row.status === 'missed' || row.status === 'failed' ? 'ringing'
    : row.status === 'completed' ? 'answered' : row.status;
  return { previousStatus, status: row.status, secondsRinging: Number(row.seconds_ringing), rang: row.rang === true };
}

export async function saveVoicemailRecording(callId: string, recordingUrl: string, seconds: number | null): Promise<void> {
  await db.execute(sql`
    UPDATE phone_calls
    SET voicemail_recording_url = ${recordingUrl}, voicemail_seconds = ${seconds}, updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid
  `);
}

/**
 * A whole call's recording. Should one call ever report two (a join repeated),
 * the longer one stays: it covers the call from the start.
 */
export async function saveCallRecording(callId: string, recordingUrl: string, seconds: number | null): Promise<void> {
  await db.execute(sql`
    UPDATE phone_calls
    SET call_recording_url = ${recordingUrl}, call_recording_seconds = ${seconds},
        call_recording_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid
      AND (call_recording_url IS NULL OR COALESCE(call_recording_seconds, 0) < COALESCE(${seconds}::integer, 0))
  `);
}

/** A recording is there to play: someone answered, and Vonage has not deleted it yet. */
const PLAYABLE_RECORDING = sql`
  c.call_recording_url IS NOT NULL AND c.answered_at IS NOT NULL
  AND c.call_recording_at > clock_timestamp() - make_interval(days => ${RECORDING_KEPT_DAYS})
`;

/** Keeps the first transcript that came through; a later retry may fill in a failed one. */
export async function saveVoicemailTranscript(callId: string, status: string, transcript: string | null): Promise<void> {
  await db.execute(sql`
    UPDATE phone_calls
    SET voicemail_transcript = CASE
        -- After the virtual assistant's notes, the message is added to them.
        WHEN voicemail_transcript_status LIKE 'assistant%'
          THEN voicemail_transcript || COALESCE(' Voicemail: "' || ${transcript} || '"', '')
        ELSE ${transcript} END,
      voicemail_transcript_status = ${status.slice(0, 24)},
      updated_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND (voicemail_transcript IS NULL OR voicemail_transcript_status LIKE 'assistant%')
  `);
}

/** True once per call: whoever gets it sends the voicemail alert. */
export async function claimVoicemailAlert(callId: string): Promise<boolean> {
  const claimed = await rows(sql`
    UPDATE phone_calls SET voicemail_alerted_at = clock_timestamp()
    WHERE id = ${callId}::uuid AND voicemail_alerted_at IS NULL
    RETURNING id
  `);
  return claimed.length === 1;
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
  /** The whole call was recorded, and the recording can still be played. */
  hasRecording: boolean;
  recordingSeconds: number | null;
  transcript: string | null;
  transcriptStatus: string | null;
  handledAt: string | null;
  /** What the caller pressed at the menu: null for no key, outgoing calls, and calls from before the menu. */
  department: Department | null;
}

const iso = (value: unknown): string | null => (value ? new Date(value as string).toISOString() : null);

export async function listCalls(filter: CallFilter, limit = 50): Promise<CallListItem[]> {
  const where = {
    all: sql`TRUE`,
    // A call the AI receptionist or the virtual assistant took (with the switch on, every call) is not missed.
    missed: sql`c.direction = 'inbound' AND c.status IN ('missed', 'voicemail')
      AND NOT (c.voicemail_recording_url IS NULL AND COALESCE(c.voicemail_transcript_status, '') IN ('assistant', 'assistant-sent'))`,
    voicemail: sql`c.voicemail_recording_url IS NOT NULL`,
    answered: sql`c.status IN ('answered', 'completed')`,
    outbound: sql`c.direction = 'outbound'`,
  }[filter];
  const result = await rows(sql`
    SELECT c.*, COALESCE(c.price, 0) + COALESCE((SELECT SUM(l.price) FROM phone_call_legs l WHERE l.call_id = c.id), 0) AS cost,
      (${PLAYABLE_RECORDING}) AS has_recording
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
    hasRecording: row.has_recording === true,
    recordingSeconds: row.has_recording === true ? int(row.call_recording_seconds) : null,
    transcript: (row.voicemail_transcript as string | null) ?? null,
    transcriptStatus: (row.voicemail_transcript_status as string | null) ?? null,
    handledAt: iso(row.handled_at),
    department: isDepartment(row.department) ? row.department : null,
  }));
}

/** Inbound calls ringing now, newest first: what the panel shows when it rings. */
export interface LiveCallItem {
  id: string;
  from: string | null;
  /** The leg that rang the panel: the browser's own call id for this call. */
  panelLegUuid: string | null;
  answeredSlot: string | null;
  department: Department | null;
}

function toLive(row: Row): LiveCallItem {
  return {
    id: String(row.id),
    from: (row.from_number as string | null) ?? null,
    panelLegUuid: (row.panel_leg_uuid as string | null) ?? null,
    answeredSlot: (row.answered_slot as string | null) ?? null,
    department: isDepartment(row.department) ? row.department : null,
  };
}

/** Inbound calls ringing now, newest first: what the panel shows when it rings. */
export async function ringingCalls(): Promise<LiveCallItem[]> {
  const result = await rows(sql`
    SELECT c.id, c.from_number, c.answered_slot, c.department,
      (SELECT l.leg_uuid FROM phone_call_legs l WHERE l.call_id = c.id AND l.slot = 'panel') AS panel_leg_uuid
    FROM phone_calls c
    WHERE c.direction = 'inbound' AND c.status = 'ringing' AND c.ended_at IS NULL AND c.rang_at IS NOT NULL
      AND c.rang_at > clock_timestamp() - interval '3 minutes'
    ORDER BY c.rang_at DESC LIMIT 5
  `);
  return result.map(toLive);
}

/** Answered calls in progress, for passing one on. */
export async function activeAnsweredCalls(): Promise<LiveCallItem[]> {
  const result = await rows(sql`
    SELECT c.id, c.from_number, c.answered_slot, c.department,
      (SELECT l.leg_uuid FROM phone_call_legs l WHERE l.call_id = c.id AND l.slot = 'panel') AS panel_leg_uuid
    FROM phone_calls c
    WHERE c.direction = 'inbound' AND c.status = 'answered' AND c.ended_at IS NULL
      AND c.started_at > clock_timestamp() - interval '4 hours'
    ORDER BY c.answered_at DESC LIMIT 5
  `);
  return result.map(toLive);
}

// ---------------------------------------------------------------------------
// The Assisted Chat iPhones that ring for calls.

export interface AppDevice {
  id: string;
  userId: string;
  voipToken: string;
  environment: 'production' | 'sandbox';
}

/** An iPhone's VoIP token, now belonging to whoever signed in on it last. */
export async function registerAppDevice(input: {
  userId: string;
  /** The Assisted Chat device session it signed in with; null for an older sign-in. */
  deviceSessionId: string | null;
  voipToken: string;
  environment: 'production' | 'sandbox';
  deviceName: string | null;
  appVersion: string | null;
}): Promise<boolean> {
  // With a device session, only while that session is still signed in (checked in the same statement).
  const result = await rows(sql`
    INSERT INTO phone_app_devices (user_id, device_session_id, voip_token, environment, device_name, app_version)
    SELECT ${input.userId}::uuid, ${input.deviceSessionId}::uuid, ${input.voipToken}, ${input.environment},
      ${input.deviceName?.slice(0, 80) ?? null}, ${input.appVersion?.slice(0, 32) ?? null}
    WHERE ${input.deviceSessionId}::uuid IS NULL OR EXISTS (
      SELECT 1 FROM admin_device_sessions
      WHERE id = ${input.deviceSessionId}::uuid AND user_id = ${input.userId}::uuid AND revoked_at IS NULL
    )
    ON CONFLICT (voip_token) DO UPDATE SET
      user_id = EXCLUDED.user_id, device_session_id = EXCLUDED.device_session_id, environment = EXCLUDED.environment,
      device_name = EXCLUDED.device_name, app_version = EXCLUDED.app_version, updated_at = clock_timestamp(),
      disabled_at = NULL, disabled_reason = NULL
    RETURNING id
  `);
  return result.length === 1;
}

/** Signed out on that iPhone: it stops ringing. */
export async function removeAppDevice(userId: string, voipToken: string): Promise<boolean> {
  const removed = await rows(sql`
    DELETE FROM phone_app_devices WHERE user_id = ${userId}::uuid AND voip_token = ${voipToken} RETURNING id
  `);
  return removed.length === 1;
}

/** Apple says the token is no good (app deleted, or a token for another build). */
export async function disableAppDevice(voipToken: string, reason: string): Promise<void> {
  await db.execute(sql`
    UPDATE phone_app_devices SET disabled_at = clock_timestamp(), disabled_reason = ${reason.slice(0, 40)}
    WHERE voip_token = ${voipToken} AND disabled_at IS NULL
  `);
}

/** The iPhones that may ring: an admin's, signed in with a device session nobody revoked. */
const RINGABLE = sql`
  d.disabled_at IS NULL AND u.role = 'admin' AND u.email_verified = TRUE AND u.staff_suspended_at IS NULL
  AND (d.device_session_id IS NULL OR EXISTS (
    SELECT 1 FROM admin_device_sessions s
    WHERE s.id = d.device_session_id AND s.user_id = d.user_id AND s.revoked_at IS NULL
  ))
`;

/** iPhones to ring. Only one admin's when given. */
export async function ringableAppDevices(userId?: string): Promise<AppDevice[]> {
  const result = await rows<{ id: string; user_id: string; voip_token: string; environment: 'production' | 'sandbox' }>(sql`
    SELECT d.id, d.user_id, d.voip_token, d.environment
    FROM phone_app_devices d JOIN users u ON u.id = d.user_id
    WHERE ${RINGABLE}
      ${userId ? sql`AND d.user_id = ${userId}::uuid` : sql``}
    ORDER BY d.updated_at DESC
    LIMIT 25
  `);
  return result.map((row) => ({ id: String(row.id), userId: String(row.user_id), voipToken: row.voip_token, environment: row.environment }));
}

export async function markAppDevicesRang(deviceIds: string[]): Promise<void> {
  for (const id of deviceIds) {
    await db.execute(sql`UPDATE phone_app_devices SET last_rang_at = clock_timestamp() WHERE id = ${id}::uuid`);
  }
}

/**
 * Whether an admin may still use the line from Assisted Chat. A Vonage token
 * outlives a suspension or a change of role by up to an hour, so every call
 * from an admin's iPhone is checked here.
 */
export async function isActivePhoneAdmin(userId: string): Promise<boolean> {
  const [row] = await rows<{ ok: unknown }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM users
      WHERE id = ${userId}::uuid AND role = 'admin' AND email_verified = TRUE AND staff_suspended_at IS NULL
    ) AS ok
  `);
  return row?.ok === true;
}

export async function staffName(userId: string): Promise<string | null> {
  const [row] = await rows<{ name: string | null }>(sql`SELECT name FROM users WHERE id = ${userId}::uuid`);
  return row?.name?.trim() || null;
}

/** For the test page: is anything reaching the system at all. */
export async function phoneLineSummary(): Promise<{ lastCallAt: string | null; callsToday: number; appDevices: number }> {
  const [row] = await rows<{ last_call_at: unknown; calls_today: number | string; app_devices: number | string }>(sql`
    SELECT
      (SELECT max(started_at) FROM phone_calls) AS last_call_at,
      (SELECT count(*) FROM phone_calls WHERE started_at >= date_trunc('day', clock_timestamp() AT TIME ZONE 'Europe/London') AT TIME ZONE 'Europe/London') AS calls_today,
      (SELECT count(*) FROM phone_app_devices d JOIN users u ON u.id = d.user_id WHERE ${RINGABLE}) AS app_devices
  `);
  return { lastCallAt: iso(row?.last_call_at), callsToday: Number(row?.calls_today ?? 0), appDevices: Number(row?.app_devices ?? 0) };
}

// ---------------------------------------------------------------------------
// The sweep: calls a lost webhook or a failed Vonage request left hanging.

/**
 * Inbound calls still ringing well after every leg should have stopped,
 * counted from when the ringing started. A caller still at the menu counts
 * from the end of the longest the menu can take.
 */
export async function stuckRingingCallIds(olderThanSeconds: number, menuSeconds: number): Promise<string[]> {
  const result = await rows<{ id: string }>(sql`
    SELECT id FROM phone_calls
    WHERE direction = 'inbound' AND status = 'ringing' AND ended_at IS NULL
      AND COALESCE(rang_at, started_at + make_interval(secs => ${menuSeconds}))
        < clock_timestamp() - make_interval(secs => ${olderThanSeconds})
    LIMIT 20
  `);
  return result.map((row) => String(row.id));
}

/** Gives up on the ring legs of a call that rang for too long, so voicemail can start. */
export async function closeRingLegs(callId: string): Promise<OpenLeg[]> {
  const result = await rows<{ slot: string; kind: LegKind; leg_uuid: string | null }>(sql`
    UPDATE phone_call_legs
    SET ended_at = clock_timestamp(), status = CASE WHEN status = 'creating' THEN 'not_started' ELSE status END
    WHERE call_id = ${callId}::uuid AND kind IN ('panel', 'mobile', 'app') AND ended_at IS NULL
      AND EXISTS (SELECT 1 FROM phone_calls c WHERE c.id = ${callId}::uuid AND c.status = 'ringing' AND c.ended_at IS NULL)
    RETURNING slot, kind, leg_uuid
  `);
  return result.map((row) => ({ slot: row.slot, kind: row.kind, legUuid: row.leg_uuid }));
}

/**
 * Calls whose customer should no longer be on the line: in voicemail longer
 * than a message can last, or answered with nobody of ours on it for a while.
 */
export async function strandedCallerLegs(input: { voicemailSeconds: number; aloneSeconds: number }): Promise<{ id: string; callerLegUuid: string }[]> {
  const result = await rows<{ id: string; caller_leg_uuid: string }>(sql`
    SELECT c.id, c.caller_leg_uuid FROM phone_calls c
    WHERE c.direction = 'inbound' AND c.ended_at IS NULL AND (
      -- With the AI receptionist, counted from the caller's last turn: a long talk is not stuck.
      (c.status = 'voicemail' AND GREATEST(c.voicemail_at, CASE WHEN c.voicemail_transcript_status = 'assistant' THEN c.updated_at END)
        < clock_timestamp() - make_interval(secs => ${input.voicemailSeconds}))
      OR (c.status = 'answered'
        AND NOT EXISTS (
          SELECT 1 FROM phone_call_legs l
          WHERE l.call_id = c.id AND l.ended_at IS NULL AND (l.slot = c.answered_slot OR l.kind = 'transfer'))
        AND COALESCE(
          (SELECT max(l.ended_at) FROM phone_call_legs l
            WHERE l.call_id = c.id AND (l.slot = c.answered_slot OR l.kind = 'transfer')),
          c.answered_at) < clock_timestamp() - make_interval(secs => ${input.aloneSeconds}))
    )
    LIMIT 20
  `);
  return result.map((row) => ({ id: String(row.id), callerLegUuid: row.caller_leg_uuid }));
}

/** Calls still open after hours: their last events never came. */
export async function staleOpenCallIds(olderThanHours: number): Promise<string[]> {
  const result = await rows<{ id: string }>(sql`
    SELECT id FROM phone_calls
    WHERE ended_at IS NULL AND started_at < clock_timestamp() - make_interval(hours => ${olderThanHours})
    LIMIT 50
  `);
  return result.map((row) => String(row.id));
}

/** A call's own recording, while it can still be played; null otherwise. */
export async function callRecordingUrl(callId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return null;
  const [row] = await rows<{ call_recording_url: string | null }>(sql`
    SELECT c.call_recording_url FROM phone_calls c WHERE c.id = ${callId}::uuid AND ${PLAYABLE_RECORDING}
  `);
  return row?.call_recording_url ?? null;
}

export async function voicemailRecordingUrl(callId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return null;
  const [row] = await rows<{ voicemail_recording_url: string | null }>(sql`
    SELECT voicemail_recording_url FROM phone_calls WHERE id = ${callId}::uuid
  `);
  return row?.voicemail_recording_url ?? null;
}

// ---------------------------------------------------------------------------
// A customer rung with an update on their booking.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The booking an update call was about: who, and its reference. */
export async function bookingForUpdate(bookingId: string): Promise<{ ref: string; name: string | null; phone: string | null } | null> {
  if (!UUID.test(bookingId)) return null;
  const [row] = await rows<{ ref_number: string; customer_name: string | null; customer_phone: string | null }>(sql`
    SELECT ref_number, customer_name, customer_phone FROM bookings WHERE id = ${bookingId}::uuid
  `);
  return row ? { ref: row.ref_number, name: row.customer_name, phone: row.customer_phone } : null;
}
