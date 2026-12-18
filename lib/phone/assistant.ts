import { normaliseUkNumber, type AssistantMode, type PhoneConfig } from './config';
import type { Department } from './ncco';

/**
 * The virtual assistant's rules and what it makes of what it heard. The call
 * steps themselves are in flow.ts; the location link it texts is in
 * assistant-link.ts.
 */

export function assistantMode(config: PhoneConfig): AssistantMode {
  return config.assistant ?? 'test';
}

/**
 * A UK mobile (071-075, 077-079): the link goes by text, so a landline, a
 * withheld number or a number from abroad gets voicemail instead.
 */
export function isUkMobile(number: string | null | undefined): boolean {
  const value = normaliseUkNumber(number);
  return value !== null && /^447[1-57-9]\d{8}$/.test(value);
}

/** The hidden test key: anywhere the assistant is not switched off, from a mobile. */
export function assistantTestAllowed(config: PhoneConfig, from: string | null): boolean {
  return assistantMode(config) !== 'off' && isUkMobile(from);
}

/**
 * A caller nobody answered: the assistant takes an emergency from a mobile
 * once it is switched on. The garage and enquiries still get voicemail: a
 * location link is for a fitter coming out.
 */
export function assistantTakesUnanswered(config: PhoneConfig, call: { from: string | null; department: Department | null }): boolean {
  return assistantMode(config) === 'on' && call.department === 'emergency' && isUkMobile(call.from);
}

const MAX_HEARD = 200;

/** The best guess of what the caller said, or null for silence or an error. */
export function heardSpeech(body: Record<string, unknown>): string | null {
  const speech = body.speech && typeof body.speech === 'object' ? body.speech as Record<string, unknown> : null;
  const results = Array.isArray(speech?.results) ? speech.results : [];
  for (const result of results) {
    const text = result && typeof result === 'object' ? (result as Record<string, unknown>).text : null;
    if (typeof text !== 'string') continue;
    // One line, no quote marks of its own: it is shown inside quotes.
    const clean = text.replace(/["“”]/g, "'").replace(/\s+/g, ' ').trim();
    if (clean) return clean.length > MAX_HEARD ? `${clean.slice(0, MAX_HEARD - 1)}…` : clean;
  }
  return null;
}

const NAME_LEAD_INS = /^(?:(?:hi|hello|hiya|yeah|yes|yep|um+|uh+|erm+|er|ok|okay|so|sure)\b[\s,.]*)+/i;
const NAME_PHRASES = /^(?:my name is|my name's|name's|the name's|it is|it's|its|this is|i am|i'm|im|call me)\s+/i;
const NOT_NAMES = new Set(['no', 'nope', 'skip', 'none', 'nothing', 'sorry', 'what', 'pardon', 'unknown', 'customer']);
/** Words that mean what was said is not a name ("I don't know", "a flat tyre"). */
const NOT_NAME_WORDS = new Set([
  'i', 'a', 'an', 'the', 'my', 'me', 'it', 'is', 'we', 'you', 'not', "don't", 'dont', 'know', 'need', 'help', 'please',
  'tyre', 'tyres', 'tire', 'tires', 'flat', 'puncture', 'wheel', 'car', 'van', 'on', 'at', 'in', 'just', 'got', 'have',
]);

/** A name from what was said ("my name's sam smith" is "Sam Smith"), or null when there is none. */
export function spokenName(text: string | null): string | null {
  if (!text) return null;
  const words = text
    .replace(NAME_LEAD_INS, '')
    .replace(NAME_PHRASES, '')
    .replace(/[^\p{L}\s'-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3);
  if (words.length === 0 || NOT_NAMES.has(words[0].toLowerCase())) return null;
  if (words.some((word) => NOT_NAME_WORDS.has(word.toLowerCase()))) return null;
  const name = words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
  return name.length >= 2 && name.length <= 40 ? name : null;
}

/** What the location-link sender is given, and what it reports. */
export interface AssistantLinkInput {
  callId: string;
  /** The caller's UK mobile. */
  phone: string;
  name: string | null;
  /** What the assistant kept of the call, for the booking's notes. */
  notes: string;
}

export interface AssistantLinkResult {
  ok: boolean;
  /** An open link from earlier was sent again rather than a new booking made. */
  reused: boolean;
  error?: string;
}

export type AssistantLinkSender = (input: AssistantLinkInput) => Promise<AssistantLinkResult>;
