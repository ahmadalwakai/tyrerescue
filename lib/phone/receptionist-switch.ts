import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import type { AssistantMode, PhoneConfig } from './config';

/**
 * The AI receptionist's switch, at the top of Phone line in the Assisted Chat
 * app (owner, 19 Dec 2026): scripts/vonage-phone-switch.sql.
 *
 * PHONE_ASSISTANT on Vercel stays the ceiling. Only while it is 'on' does the
 * switch decide (owner: "عند تشغيله يرد على اي مكالمة و ليس فريق الدعم"):
 *  - on: the receptionist answers every call straight after the menu, whatever
 *    was pressed (1, 2, 3, the new 4 "our virtual assistant", or nothing), and
 *    nothing rings; customers are rung when their fitter sets off.
 *  - off, or never set: the team's phones ring as before and an unanswered
 *    call goes to voicemail. The receptionist never answers (the hidden key 9
 *    is gone: "حتى لو تم الإيقاف يبقى يرد").
 */
export type SwitchValue = 'on' | 'off';

export interface ReceptionistSwitch {
  /** Null: never changed in the app. */
  value: SwitchValue | null;
  changedAt: string | null;
  changedBy: string | null;
}

/** What the app shows. */
export interface ReceptionistState {
  /** PHONE_ASSISTANT is 'on', so the app's switch decides. */
  available: boolean;
  /** Customers get the receptionist now. */
  on: boolean;
  changedAt: string | null;
  changedBy: string | null;
  /** The switch could not be read: the app shows that rather than a guess. */
  unknown?: true;
}

const KEY = 'receptionist';

/**
 * The switch as this server instance last read or saved it. Used when the
 * database cannot be read: a receptionist switched off stays off through a
 * brief database error. Undefined: nothing read yet, PHONE_ASSISTANT alone.
 */
let lastKnown: SwitchValue | null | undefined;

/** Tests only: forget what was last read. */
export function forgetLastKnownSwitch(): void {
  lastKnown = undefined;
}

function envMode(config: PhoneConfig): AssistantMode {
  return config.assistant ?? 'test';
}

/** PHONE_ASSISTANT, with the app's switch applied where it may decide. */
export function switchedMode(fromEnv: AssistantMode, value: SwitchValue | null): AssistantMode {
  if (fromEnv !== 'on') return fromEnv;
  // Only an explicit 'on' sends every call to the receptionist; never set is off.
  return value === 'on' ? 'on' : 'test';
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== 'string' || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function fromRow(row: Record<string, unknown> | undefined): ReceptionistSwitch {
  const value = row?.value === 'on' || row?.value === 'off' ? row.value : null;
  return {
    value,
    changedAt: value ? iso(row?.updated_at) : null,
    changedBy: value && typeof row?.updated_by_name === 'string' && row.updated_by_name ? row.updated_by_name : null,
  };
}

export async function readReceptionistSwitch(): Promise<ReceptionistSwitch> {
  const result = await db.execute(sql`
    SELECT value, updated_at, updated_by_name FROM phone_settings WHERE key = ${KEY}
  `);
  const current = fromRow(result.rows[0] as Record<string, unknown> | undefined);
  lastKnown = current.value;
  return current;
}

/** Saves the switch with who changed it and when. */
export async function setReceptionistSwitch(on: boolean, by: { userId: string; name: string }): Promise<ReceptionistSwitch> {
  const value: SwitchValue = on ? 'on' : 'off';
  const name = by.name.trim().slice(0, 120) || 'Admin';
  const result = await db.execute(sql`
    INSERT INTO phone_settings (key, value, updated_at, updated_by_user_id, updated_by_name)
    VALUES (${KEY}, ${value}, clock_timestamp(), ${by.userId.slice(0, 64)}, ${name})
    ON CONFLICT (key) DO UPDATE SET
      value = EXCLUDED.value, updated_at = EXCLUDED.updated_at,
      updated_by_user_id = EXCLUDED.updated_by_user_id, updated_by_name = EXCLUDED.updated_by_name
    RETURNING value, updated_at, updated_by_name
  `);
  const saved = fromRow(result.rows[0] as Record<string, unknown> | undefined);
  lastKnown = saved.value;
  return saved;
}

/**
 * The config a call is handled with: the app's switch applied. Read once per
 * webhook, only when PHONE_ASSISTANT lets it decide. If it cannot be read: the
 * switch as this instance last knew it, or else off (the team answers), so a
 * database error never sends every caller to the receptionist.
 */
export async function withReceptionistSwitch(config: PhoneConfig): Promise<PhoneConfig> {
  if (envMode(config) !== 'on') return config;
  try {
    const current = await readReceptionistSwitch();
    return { ...config, assistant: switchedMode('on', current.value) };
  } catch (error) {
    console.error('[phone] receptionist switch unreadable', error instanceof Error ? error.message : 'unknown error');
    return { ...config, assistant: switchedMode('on', lastKnown ?? null) };
  }
}

export function receptionistState(config: PhoneConfig, current: ReceptionistSwitch | null): ReceptionistState {
  const available = envMode(config) === 'on';
  if (!current) return { available, on: false, changedAt: null, changedBy: null, unknown: true };
  return {
    available,
    on: switchedMode(envMode(config), current.value) === 'on',
    changedAt: current.changedAt,
    changedBy: current.changedBy,
  };
}

/** For the app's screens: the state, or unknown if the switch cannot be read. */
export async function currentReceptionistState(config: PhoneConfig): Promise<ReceptionistState> {
  try {
    return receptionistState(config, await readReceptionistSwitch());
  } catch (error) {
    console.error('[phone] receptionist switch unreadable', error instanceof Error ? error.message : 'unknown error');
    return receptionistState(config, null);
  }
}
