export interface IncomingPhoneCall {
  ledgerId?: string;
  id: string;
  callId: string;
  phone: string;
  createdAt: string;
  receivedAt: string;
}

export interface IncomingPhoneCallResponse {
  enabled: boolean;
  cursor: string;
  serverTime: string;
  events: IncomingPhoneCall[];
}

const MAX_EVENT_AGE_MS = 90_000;
const MAX_REMEMBERED_CALLS = 128;
/**
 * bOnline logs one phone call as 2–3 calls with different ids 3–8 seconds
 * apart (one per ringing device). The same number within this window of the
 * call's first notice is the same call, so the operator gets one notice. It is
 * kept short and is not extended by later legs, so a redial is a new call.
 */
export const CALL_LEG_WINDOW_MS = 30_000;

/** One key per caller, whether the number arrives as +44…, 0044… or 0…. */
export function callerKey(phone: string): string {
  let digits = phone.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  return digits.startsWith('44') ? `0${digits.slice(2)}` : digits;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validEvent(value: unknown): value is IncomingPhoneCall {
  if (!isRecord(value)) return false;
  return (value.ledgerId === undefined || (typeof value.ledgerId === 'string' && /^[a-f0-9]{64}$/.test(value.ledgerId)))
    && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 200
    && typeof value.callId === 'string' && value.callId.length > 0 && value.callId.length <= 200
    && typeof value.phone === 'string' && /^\+?[0-9]{7,15}$/.test(value.phone)
    && validTimestamp(value.createdAt) && validTimestamp(value.receivedAt);
}

/** Reject malformed batches before moving the cursor or touching the booking. */
export function parseIncomingPhoneCalls(value: unknown): IncomingPhoneCallResponse | null {
  if (!isRecord(value) || typeof value.enabled !== 'boolean'
    || typeof value.cursor !== 'string' || value.cursor.length === 0 || value.cursor.length > 512
    || !validTimestamp(value.serverTime) || !Array.isArray(value.events) || value.events.length > 50
    || !value.events.every(validEvent)) return null;
  return value as unknown as IncomingPhoneCallResponse;
}

/** One feed per signed-in workspace; the server returns only active calls. */
export class IncomingPhoneCallFeed {
  cursor: string | null = null;
  private seen = new Set<string>();
  /** Caller key → server time of the call leg that was shown for that caller. */
  private shownCalls = new Map<string, number>();

  reset(): void {
    this.cursor = null;
    this.seen.clear();
    this.shownCalls.clear();
  }

  /** The newest new caller in the batch (see acceptAll), or null. */
  accept(response: IncomingPhoneCallResponse): IncomingPhoneCall | null {
    const calls = this.acceptAll(response);
    return calls[calls.length - 1] ?? null;
  }

  /**
   * Every new caller in the batch, oldest first, one call per caller (that
   * caller's newest leg). Two customers ringing together are both kept: only
   * the newest goes into the booking, the others wait in the screen's list.
   */
  acceptAll(response: IncomingPhoneCallResponse): IncomingPhoneCall[] {
    this.cursor = response.cursor;
    if (!response.enabled) return [];

    const now = Date.parse(response.serverTime);
    // Forget only what no acceptable event (at most MAX_EVENT_AGE_MS old) can
    // still match, so a leg delivered late is still recognised.
    for (const [caller, at] of this.shownCalls) {
      if (now - at > MAX_EVENT_AGE_MS + CALL_LEG_WINDOW_MS) this.shownCalls.delete(caller);
    }
    const byCaller = new Map<string, IncomingPhoneCall>();
    for (const event of response.events) {
      if (this.seen.has(event.callId)) continue;
      this.seen.add(event.callId);
      if (this.seen.size > MAX_REMEMBERED_CALLS) {
        const oldest = this.seen.values().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
      // A fresh active call is deliberately accepted on first open, so the
      // operator can switch from the bOnline ringing overlay into this form.
      const receivedAt = Date.parse(event.receivedAt);
      const age = now - receivedAt;
      if (age < 0 || age > MAX_EVENT_AGE_MS) continue;
      const key = callerKey(event.phone);
      const shownAt = this.shownCalls.get(key);
      // Another leg of a call already shown: no second notice.
      if (shownAt !== undefined && Math.abs(receivedAt - shownAt) <= CALL_LEG_WINDOW_MS) continue;
      const kept = byCaller.get(key);
      if (!kept || receivedAt >= Date.parse(kept.receivedAt)) byCaller.set(key, event);
    }
    const calls = [...byCaller.values()].sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
    for (const call of calls) this.shownCalls.set(callerKey(call.phone), Date.parse(call.receivedAt));
    return calls;
  }
}

export interface IncomingPhoneAutofillContext {
  phoneInput: string;
  customerPhone: string;
  phoneFocused: boolean;
  hasSavedBooking: boolean;
}

/** Manual typing and existing bookings always retain their customer number. */
export function canAutofillIncomingPhone(context: IncomingPhoneAutofillContext): boolean {
  return !context.phoneFocused && !context.hasSavedBooking
    && context.phoneInput.trim() === '' && context.customerPhone.trim() === '';
}
