import type { PhoneCallEvent } from '../../modules/tr-phone';
import type { IncomingPhoneCall } from './incoming-phone-call';
import type { LineCall } from './phone-line-presentation';

/**
 * A customer calling the phone line becomes a caller for the booking form,
 * exactly like a bOnline caller (owner, 17 Dec 2026: "the phone number goes
 * to the phone number input field"). The form then decides, as it does for
 * bOnline, whether to fill an empty booking or only offer the number.
 */

/** A call this recent still fills an empty booking when the app is opened after it. */
export const LINE_CALLER_FRESH_MS = 3 * 60_000;

/** "447911123456" → "07911123456"; other countries as "+…"; anything else → null. */
export function lineCallerPhone(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (digits.startsWith('44') && digits.length === 12) return `0${digits.slice(2)}`;
  if (digits.startsWith('0') && !digits.startsWith('00') && digits.length === 11) return digits;
  if (digits.startsWith('0')) return null;
  return digits.length >= 7 && digits.length <= 15 ? `+${digits}` : null;
}

function lineCaller(id: string, phone: string, at: string): IncomingPhoneCall {
  // Prefixed so a line call can never be taken for a bOnline call with the same id.
  return { id: `line:${id}`, callId: `line:${id}`, phone, createdAt: at, receivedAt: at };
}

/** The customer ringing or on the line now, from the iPhone's call screen. */
export function callerFromCallEvent(event: PhoneCallEvent | null | undefined, now: Date): IncomingPhoneCall | null {
  if (!event || event.direction !== 'incoming' || event.state === 'ended' || !event.lineCallId) return null;
  const phone = lineCallerPhone(event.number);
  return phone ? lineCaller(event.lineCallId, phone, now.toISOString()) : null;
}

/** The newest customer call on the line, if it started within the last few minutes. */
export function callerFromRecentCalls(calls: readonly LineCall[], now: Date, freshMs = LINE_CALLER_FRESH_MS): IncomingPhoneCall | null {
  let newest: { call: LineCall; at: number; phone: string } | null = null;
  for (const call of calls) {
    if (call.direction !== 'inbound') continue;
    const phone = lineCallerPhone(call.from);
    const at = Date.parse(call.startedAt);
    // A clock a minute ahead of the iPhone's still counts; older calls do not.
    if (!phone || !Number.isFinite(at) || now.getTime() - at > freshMs || at - now.getTime() > 60_000) continue;
    if (!newest || at > newest.at) newest = { call, at, phone };
  }
  return newest ? lineCaller(newest.call.id, newest.phone, newest.call.startedAt) : null;
}
