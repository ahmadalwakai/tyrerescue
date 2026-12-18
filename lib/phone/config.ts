import { createHmac, timingSafeEqual } from 'node:crypto';
import { SITE_URL } from '@/lib/config/site';

/**
 * The in-house phone system runs on the Vonage Voice API. Everything it needs
 * comes from the environment; with any required value missing the system is
 * off and every webhook answers 503.
 *
 * VONAGE_APPLICATION_ID   the Voice application that owns the number
 * VONAGE_PRIVATE_KEY      that application's private key (PEM; "\n" escapes allowed)
 * VONAGE_SIGNATURE_SECRET the account signature secret Vonage signs webhooks with
 * VONAGE_NUMBER           our number, e.g. 441312877618
 * VONAGE_API_BASE         optional, default https://api-eu.vonage.com (the app runs in eu-west)
 * PHONE_STAFF             "Ahmad=07700900123, Sam=+447700900456": who calls can go to
 * PHONE_RING_STAFF        which of their SIMs also ring on every inbound call: names, "all" or
 *                         "none" (default: calls ring the Assisted Chat iPhones and the panel)
 * PHONE_APNS_KEY_ID / PHONE_APNS_TEAM_ID / PHONE_APNS_PRIVATE_KEY
 *                         Apple push key for ringing the iPhones (VoIP push); falls back to
 *                         the CUSTOMER_APNS_* key of the same Apple team
 * PHONE_APP_BUNDLE_ID     optional, default uk.tyrerescue.assistedchat
 * PHONE_RING_SECONDS      how long to ring before voicemail, 10..40, default 25
 * PHONE_WEBHOOK_BASE_URL  optional, default the public site
 * PHONE_TEAM_NUMBER       who the AI receptionist rings when a caller asks for a person
 *                         (default Abdullah, 07423 262955; "off": nobody, the team rings back)
 */

export const PANEL_USER = 'office';
export const PANEL_DISPLAY_NAME = 'Tyre Rescue office';

export interface PhoneStaff {
  id: string;
  label: string;
  /** E.164 digits, e.g. 447700900123. */
  number: string;
  rings: boolean;
}

/** Who the AI receptionist rings when a caller wants to speak to a person. */
export interface PhoneTeamContact {
  name: string;
  /** E.164 digits, e.g. 447700900123. */
  number: string;
}

/** Abdullah, who runs the team (the number on the website for WhatsApp). */
export const DEFAULT_TEAM_CONTACT: PhoneTeamContact = { name: 'Abdullah', number: '447423262955' };

/** PHONE_TEAM_NUMBER: unset is Abdullah; "off" (or false/0/no/disabled), or a number we may not ring, is nobody. */
export function parseTeamContact(raw: string | undefined): PhoneTeamContact | null {
  const value = (raw ?? '').trim();
  if (!value) return DEFAULT_TEAM_CONTACT;
  if (/^(off|false|0|no|disabled|none)$/i.test(value)) return null;
  const number = normaliseUkNumber(value);
  return number && isDiallableUkNumber(number) ? { name: DEFAULT_TEAM_CONTACT.name, number } : null;
}

export interface PhoneConfig {
  applicationId: string;
  privateKey: string;
  signatureSecret: string;
  /** Our number, E.164 digits. */
  number: string;
  apiBase: string;
  ringSeconds: number;
  staff: PhoneStaff[];
  baseUrl: string;
  /** The Assisted Chat app; its VoIP pushes go to "<bundle id>.voip". */
  appBundleId: string;
  /** The virtual assistant (PHONE_ASSISTANT). Left out: 'test'. */
  assistant?: AssistantMode;
  /** Who the AI receptionist rings for a caller who wants a person (PHONE_TEAM_NUMBER). Left out: nobody. */
  team?: PhoneTeamContact | null;
  /**
   * Until when (ms) a caller that isn't a UK mobile is taken as WhatsApp's
   * verification call for our number: recorded from its first word, no menu.
   */
  codeCallsUntil?: number;
}

/**
 * The virtual assistant that answers when nobody can:
 *  - off: never;
 *  - test: only for a caller who presses the hidden key 9 at the menu;
 *  - on: also an emergency caller (key 1, from a UK mobile) nobody answered.
 */
export type AssistantMode = 'off' | 'test' | 'on';

/** PHONE_ASSISTANT: 'on'; 'off' (or false/0/no/disabled); anything else (or nothing) is 'test'. */
export function parseAssistantMode(raw: string | undefined): AssistantMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'on') return 'on';
  return ['off', 'false', '0', 'no', 'disabled'].includes(value) ? 'off' : 'test';
}

const DEFAULT_RING_SECONDS = 25;
const DEFAULT_API_BASE = 'https://api-eu.vonage.com';

/** A UK number as E.164 digits (44 and ten digits), or null for anything else. */
export function normaliseUkNumber(input: string | null | undefined): string | null {
  let digits = (input ?? '').trim().replace(/[\s().-]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (!/^\d+$/.test(digits)) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 11) digits = `44${digits.slice(1)}`;
  return /^44\d{10}$/.test(digits) ? digits : null;
}

/**
 * Numbers the panel may dial: UK landlines (01, 02, 03), mobiles (071-075,
 * 077-079) and freephone (0800, 0808). Premium, personal and pager ranges are
 * refused so a mistyped or abused dial cannot run up a bill.
 */
export function isDiallableUkNumber(e164: string): boolean {
  const national = e164.startsWith('44') ? e164.slice(2) : '';
  if (national.length !== 10) return false;
  if (/^[123]/.test(national)) return true;
  if (/^7[1-57-9]/.test(national)) return true;
  return /^80[08]/.test(national);
}

/** A UK number for people to read: 0131 287 7618, 07700 900123. */
export function formatUkNumber(e164: string | null | undefined): string {
  const value = (e164 ?? '').replace(/^\+/, '');
  if (!/^44\d{10}$/.test(value)) return e164 ?? '';
  const national = `0${value.slice(2)}`;
  if (national.startsWith('02')) return `${national.slice(0, 3)} ${national.slice(3, 7)} ${national.slice(7)}`;
  if (/^(01\d1|011|0[38])/.test(national)) return `${national.slice(0, 4)} ${national.slice(4, 7)} ${national.slice(7)}`;
  return `${national.slice(0, 5)} ${national.slice(5)}`;
}

function slug(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'staff';
}

/** Parses PHONE_STAFF and PHONE_RING_STAFF. Entries that are not a UK number are dropped. */
export function parseStaff(raw: string | undefined, ringRaw: string | undefined): PhoneStaff[] {
  const ringValue = (ringRaw ?? 'none').trim().toLowerCase();
  const ringNames = new Set(ringValue.split(',').map((name) => name.trim()).filter(Boolean));
  const staff: PhoneStaff[] = [];
  const ids = new Set<string>();
  for (const entry of (raw ?? '').split(',')) {
    const [labelPart, numberPart] = entry.split('=');
    const label = labelPart?.trim();
    const number = normaliseUkNumber(numberPart);
    // Staff phones are rung at our cost: the same ranges the panel may dial.
    if (!label || !number || !isDiallableUkNumber(number) || staff.some((item) => item.number === number)) continue;
    let id = slug(label);
    for (let n = 2; ids.has(id); n += 1) id = `${slug(label)}-${n}`;
    ids.add(id);
    const rings = ringValue === 'all' || ringNames.has(label.toLowerCase()) || ringNames.has(id);
    staff.push({ id, label: label.slice(0, 40), number, rings: ringValue === 'none' ? false : rings });
  }
  return staff;
}

/** Ring time limits. The top keeps a whole call's ringing inside the webhook's time limit. */
export function parseRingSeconds(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(value)) return DEFAULT_RING_SECONDS;
  return Math.min(40, Math.max(10, value));
}

function httpsBase(raw: string | undefined, fallback: string): string {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  return /^https:\/\/[^\s/]+$/.test(value) ? value : fallback;
}

/**
 * Meta reads WhatsApp's verification code out by phone, and hangs up within
 * about 17 seconds: before our menu would ring anyone. For this window such
 * calls are recorded and transcribed straight away instead (temporary).
 */
export const CODE_CALLS_UNTIL = Date.parse('2026-12-18T23:00:00Z');
/** The number Meta's verification call came from (2026-12-18). */
export const CODE_CALLERS: readonly string[] = ['441202057103'];

/** WhatsApp's verification call for our number, as best we can tell. */
export function isCodeCall(config: PhoneConfig, fromNumber: string | null, now = Date.now()): boolean {
  if (fromNumber && CODE_CALLERS.includes(fromNumber)) return true;
  return config.codeCallsUntil !== undefined && now < config.codeCallsUntil && !fromNumber?.startsWith('447');
}

export function getPhoneConfig(env: NodeJS.ProcessEnv = process.env): PhoneConfig | null {
  const applicationId = env.VONAGE_APPLICATION_ID?.trim() ?? '';
  const privateKey = (env.VONAGE_PRIVATE_KEY ?? '').replace(/\\n/g, '\n').trim();
  const signatureSecret = env.VONAGE_SIGNATURE_SECRET?.trim() ?? '';
  const number = normaliseUkNumber(env.VONAGE_NUMBER);
  if (!/^[0-9a-f-]{36}$/i.test(applicationId)) return null;
  if (!privateKey.includes('PRIVATE KEY')) return null;
  if (signatureSecret.length < 16 || !number) return null;
  return {
    applicationId,
    privateKey,
    signatureSecret,
    number,
    apiBase: httpsBase(env.VONAGE_API_BASE, DEFAULT_API_BASE),
    ringSeconds: parseRingSeconds(env.PHONE_RING_SECONDS),
    staff: parseStaff(env.PHONE_STAFF, env.PHONE_RING_STAFF),
    baseUrl: httpsBase(env.PHONE_WEBHOOK_BASE_URL, SITE_URL),
    appBundleId: /^[a-z0-9.-]{3,100}$/i.test(env.PHONE_APP_BUNDLE_ID?.trim() ?? '')
      ? env.PHONE_APP_BUNDLE_ID!.trim()
      : 'uk.tyrerescue.assistedchat',
    assistant: parseAssistantMode(env.PHONE_ASSISTANT),
    team: parseTeamContact(env.PHONE_TEAM_NUMBER),
    codeCallsUntil: CODE_CALLS_UNTIL,
  };
}

/** Where Vonage sends a webhook of ours. */
/**
 * The query keys our webhooks act on. Vonage's signature covers the body only,
 * so we sign these ourselves when we hand Vonage a webhook URL.
 */
const SIGNED_QUERY_KEYS = ['call', 'kind', 'mode', 'slot', 'staff', 'turn'] as const;
type SignedQuery = Partial<Record<(typeof SIGNED_QUERY_KEYS)[number], string>>;

function querySignature(secret: string, hook: string, query: Record<string, string | undefined>): string {
  const canonical = SIGNED_QUERY_KEYS
    .filter((key) => query[key] !== undefined)
    .map((key) => `${key}=${encodeURIComponent(query[key]!)}`)
    .join('&');
  return createHmac('sha256', secret).update(`tyre-rescue-phone|${hook}|${canonical}`).digest('base64url').slice(0, 32);
}

export function webhookUrl(config: Pick<PhoneConfig, 'baseUrl' | 'signatureSecret'>, hook: string, query: SignedQuery = {}): string {
  const url = new URL(`/api/webhooks/vonage/voice/${hook}`, config.baseUrl);
  const entries = Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined);
  for (const [key, value] of entries) url.searchParams.set(key, value);
  if (entries.length > 0) url.searchParams.set('sig', querySignature(config.signatureSecret, hook, query));
  return url.toString();
}

/** The path the live AI receptionist's audio WebSocket is served at. */
export const LIVE_SOCKET_PATH = '/api/webhooks/vonage/live';

/** Where Vonage opens the live AI receptionist's audio WebSocket for a call (signed like a webhook URL). */
export function liveSocketUrl(config: Pick<PhoneConfig, 'baseUrl' | 'signatureSecret'>, callId: string): string {
  const url = new URL(LIVE_SOCKET_PATH, config.baseUrl);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.searchParams.set('call', callId);
  url.searchParams.set('sig', querySignature(config.signatureSecret, 'live', { call: callId }));
  return url.toString();
}

/** True when the query carries none of our keys, or carries them exactly as we signed them. */
export function isOurWebhookQuery(
  config: Pick<PhoneConfig, 'signatureSecret'>,
  hook: string,
  query: Record<string, string | undefined>,
): boolean {
  if (!SIGNED_QUERY_KEYS.some((key) => query[key] !== undefined)) return true;
  const given = Buffer.from(query.sig ?? '');
  const expected = Buffer.from(querySignature(config.signatureSecret, hook, query));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Only Vonage's own API hosts may be fetched with our credentials. */
export function isVonageApiUrl(value: string | null | undefined): boolean {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'https:' && /^api(-[a-z0-9-]+)?\.(nexmo|vonage)\.com$/.test(url.hostname);
  } catch {
    return false;
  }
}
