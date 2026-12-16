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
 * PHONE_RING_STAFF        which of them ring on every inbound call: names, "all" (default) or "none"
 * PHONE_RING_SECONDS      how long to ring before voicemail, 10..60, default 25
 * PHONE_WEBHOOK_BASE_URL  optional, default the public site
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
  const ringValue = (ringRaw ?? 'all').trim().toLowerCase();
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

export function parseRingSeconds(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(value)) return DEFAULT_RING_SECONDS;
  return Math.min(60, Math.max(10, value));
}

function httpsBase(raw: string | undefined, fallback: string): string {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  return /^https:\/\/[^\s/]+$/.test(value) ? value : fallback;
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
  };
}

/** Where Vonage sends a webhook of ours. */
export function webhookUrl(config: Pick<PhoneConfig, 'baseUrl'>, hook: string, query: Record<string, string> = {}): string {
  const url = new URL(`/api/webhooks/vonage/voice/${hook}`, config.baseUrl);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.toString();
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
