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

/**
 * A caller from abroad (a visitor's phone): a number that is not British, and
 * not withheld. No text reaches it.
 */
export function isFromAbroad(number: string | null | undefined): boolean {
  const digits = (number ?? '').trim().replace(/^\+/, '');
  return /^[1-9]\d{7,14}$/.test(digits) && !digits.startsWith('44');
}

/** How the team can reach a caller afterwards: a text only reaches a UK mobile. */
export type CallerReach = 'mobile' | 'abroad' | 'landline' | 'withheld';

export function callerReach(number: string | null | undefined): CallerReach {
  if (isUkMobile(number)) return 'mobile';
  if (isFromAbroad(number)) return 'abroad';
  return normaliseUkNumber(number) ? 'landline' : 'withheld';
}

/**
 * The switch in the app is on: the receptionist answers every call straight
 * after the menu, from any number (receptionist-switch.ts).
 */
export function receptionistAnswersFirst(config: PhoneConfig): boolean {
  return assistantMode(config) === 'on';
}

/**
 * A caller nobody answered: once it is switched on, the assistant takes the
 * call from a UK mobile whatever they pressed (the owner, 2026-12-19: every
 * section; the receptionist answers garage and general questions too, and
 * texts the link only to someone who needs a fitter), and an emergency from
 * abroad (the owner: "ممكن يكون في سياح"), who gets no text: flow.ts sends it
 * only to the live receptionist, told so. A landline or a withheld number
 * still gets voicemail.
 */
export function assistantTakesUnanswered(config: PhoneConfig, call: { from: string | null; department: Department | null }): boolean {
  if (assistantMode(config) !== 'on') return false;
  return isUkMobile(call.from) || (call.department === 'emergency' && isFromAbroad(call.from));
}

const MAX_HEARD = 200;

/** The best guess of what the caller said, or null for silence or an error. */
export function heardSpeech(body: Record<string, unknown>, max = MAX_HEARD): string | null {
  const speech = body.speech && typeof body.speech === 'object' ? body.speech as Record<string, unknown> : null;
  const results = Array.isArray(speech?.results) ? speech.results : [];
  for (const result of results) {
    const text = result && typeof result === 'object' ? (result as Record<string, unknown>).text : null;
    if (typeof text !== 'string') continue;
    // One line, no quote marks of its own: it is shown inside quotes.
    const clean = text.replace(/["“”]/g, "'").replace(/\s+/g, ' ').trim();
    if (clean) return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  }
  return null;
}

const NAME_LEAD_INS = /^(?:(?:hi|hello|hiya|yeah|yes|yep|um+|uh+|erm+|er|ok|okay|so|sure)\b[\s,.]*)+/i;
const NAME_PHRASES = /^(?:my name is|my name's|name's|the name's|it is|it's|its|this is|i am|i'm|im|call me)\s+/i;
const NOT_NAMES = new Set(['no', 'nope', 'skip', 'none', 'nothing', 'sorry', 'what', 'pardon', 'unknown', 'customer']);
/** Words that mean what was said is not a name ("I don't know", "a flat tyre"). */
const NOT_NAME_WORDS = new Set([
  'i', 'a', 'an', 'the', 'my', 'me', 'it', 'is', 'we', 'you', 'not', "don't", 'dont', 'know', 'need', 'help', 'please',
  'tyre', 'tyres', 'tire', 'tires', 'flat', 'puncture', 'wheel', 'car', 'at', 'just', 'got', 'have',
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
  /** The tyre size the caller gave (the link then asks them only to check it), and how many tyres. */
  tyreSize?: string | null;
  tyreCount?: number | null;
}

export interface AssistantLinkResult {
  ok: boolean;
  /** An open link from earlier was sent again rather than a new booking made. */
  reused: boolean;
  error?: string;
}

export type AssistantLinkSender = (input: AssistantLinkInput) => Promise<AssistantLinkResult>;
