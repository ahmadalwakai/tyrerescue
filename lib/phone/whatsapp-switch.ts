import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import type { WhatsAppReceptionistMode } from './whatsapp-receptionist';

/**
 * The WhatsApp receptionist's own switch, under the calls one in Phone line
 * (owner, 20 Dec 2026: "اضف toggle button اخرى لإيقاف و تشغيل موظف الاستقبال
 * ل الرد على رسائل الواتس اب"). Kept in phone_settings under its own key, so no
 * schema change (scripts/vonage-phone-switch.sql).
 *
 * WHATSAPP_RECEPTIONIST on Vercel stays the ceiling: off there, it is off and
 * the app cannot turn it on. Below that the switch can only turn it off:
 *  - off: customers' WhatsApp messages wait for the team, as before the
 *    receptionist (they still reach the app and the push).
 *  - on, or never set: what WHATSAPP_RECEPTIONIST says (on since 19 Dec), so
 *    deploying this changes nothing until someone flips it.
 */
export type WhatsAppSwitchValue = 'on' | 'off';

export interface WhatsAppSwitch {
  /** Null: never changed in the app. */
  value: WhatsAppSwitchValue | null;
  changedAt: string | null;
  changedBy: string | null;
}

/** What the app shows. */
export interface WhatsAppReceptionistState {
  /** WHATSAPP_RECEPTIONIST is not off, so the app's switch decides. */
  available: boolean;
  /** It answers customers' WhatsApp messages now. */
  on: boolean;
  /** On, but only in chats where the customer wrote "test" (WHATSAPP_RECEPTIONIST=test). */
  testOnly: boolean;
  changedAt: string | null;
  changedBy: string | null;
  /** The switch could not be read: the app shows that rather than a guess. */
  unknown?: true;
}

const KEY = 'whatsapp_receptionist';

/**
 * The switch as this server instance last read or saved it, for when the
 * database cannot be read. Undefined: nothing read yet.
 */
let lastKnown: WhatsAppSwitchValue | null | undefined;

/** Tests only: forget what was last read. */
export function forgetLastKnownWhatsAppSwitch(): void {
  lastKnown = undefined;
}

/** WHATSAPP_RECEPTIONIST, with the app's switch applied: it can only turn it off. */
export function whatsAppSwitchedMode(fromEnv: WhatsAppReceptionistMode, value: WhatsAppSwitchValue | null): WhatsAppReceptionistMode {
  return value === 'off' ? 'off' : fromEnv;
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== 'string' || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function fromRow(row: Record<string, unknown> | undefined): WhatsAppSwitch {
  const value = row?.value === 'on' || row?.value === 'off' ? row.value : null;
  return {
    value,
    changedAt: value ? iso(row?.updated_at) : null,
    changedBy: value && typeof row?.updated_by_name === 'string' && row.updated_by_name ? row.updated_by_name : null,
  };
}

export async function readWhatsAppSwitch(): Promise<WhatsAppSwitch> {
  const result = await db.execute(sql`
    SELECT value, updated_at, updated_by_name FROM phone_settings WHERE key = ${KEY}
  `);
  const current = fromRow(result.rows[0] as Record<string, unknown> | undefined);
  lastKnown = current.value;
  return current;
}

/** Saves the switch with who changed it and when. */
export async function setWhatsAppSwitch(on: boolean, by: { userId: string; name: string }): Promise<WhatsAppSwitch> {
  const value: WhatsAppSwitchValue = on ? 'on' : 'off';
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
 * The mode a WhatsApp message is answered with, read for each message so
 * turning it off takes effect at once. No lookup while the server has it off.
 * If the switch cannot be read: as this instance last knew it, or else what
 * WHATSAPP_RECEPTIONIST says (the chat itself needs the same database, so the
 * receptionist cannot answer through that error anyway).
 */
export async function switchedWhatsAppMode(fromEnv: WhatsAppReceptionistMode): Promise<WhatsAppReceptionistMode> {
  if (fromEnv === 'off') return 'off';
  try {
    return whatsAppSwitchedMode(fromEnv, (await readWhatsAppSwitch()).value);
  } catch (error) {
    console.error('[whatsapp] receptionist switch unreadable', error instanceof Error ? error.name : 'unknown');
    return whatsAppSwitchedMode(fromEnv, lastKnown ?? null);
  }
}

export function whatsAppReceptionistState(fromEnv: WhatsAppReceptionistMode, current: WhatsAppSwitch | null): WhatsAppReceptionistState {
  const available = fromEnv !== 'off';
  if (!current) return { available, on: false, testOnly: false, changedAt: null, changedBy: null, unknown: true };
  const mode = whatsAppSwitchedMode(fromEnv, current.value);
  return { available, on: mode !== 'off', testOnly: mode === 'test', changedAt: current.changedAt, changedBy: current.changedBy };
}

/** For the app's screens: the state, or unknown if the switch cannot be read. */
export async function currentWhatsAppReceptionistState(fromEnv: WhatsAppReceptionistMode): Promise<WhatsAppReceptionistState> {
  try {
    return whatsAppReceptionistState(fromEnv, await readWhatsAppSwitch());
  } catch (error) {
    console.error('[whatsapp] receptionist switch unreadable', error instanceof Error ? error.name : 'unknown');
    return whatsAppReceptionistState(fromEnv, null);
  }
}
