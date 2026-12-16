import { callerKey, type IncomingPhoneCall } from './incoming-phone-call';

/**
 * Callers whose number went into no booking: when a second customer rings
 * before the first is dealt with, or several ring together. The screen used to
 * keep one caller and drop the rest; these wait in a list instead, each for
 * the same window as the caller offer, until the admin shows or dismisses them.
 */
export interface WaitingCaller {
  call: IncomingPhoneCall;
  /** Workspace, API and session the call came from: another account never sees it. */
  scope: string;
  /** When the call came (device clock, never later than when it joined): its window runs from here. */
  at: number;
}

export const MAX_WAITING_CALLERS = 12;

/** The list without this caller, however the number is written. */
export function withoutWaitingCaller(list: readonly WaitingCaller[], phone: string): WaitingCaller[] {
  const key = callerKey(phone);
  return list.filter((entry) => callerKey(entry.call.phone) !== key);
}

/**
 * Add callers (oldest first). A caller already waiting moves to the end with
 * the newer call. Each keeps the window from its own call, so moving between
 * the offer and the list never makes a caller wait longer.
 */
export function addWaitingCallers(
  list: readonly WaitingCaller[],
  calls: readonly IncomingPhoneCall[],
  scope: string,
  now: number,
): WaitingCaller[] {
  let next = [...list];
  for (const call of calls) {
    const calledAt = Date.parse(call.receivedAt);
    const at = Number.isFinite(calledAt) ? Math.min(now, calledAt) : now;
    next = [...withoutWaitingCaller(next, call.phone), { call, scope, at }];
  }
  return next.slice(-MAX_WAITING_CALLERS);
}

/** What the screen shows: this account's callers, newest first. */
export function waitingCallersFor(list: readonly WaitingCaller[], scope: string): WaitingCaller[] {
  return list.filter((entry) => entry.scope === scope).reverse();
}

/** The list without callers whose window has passed. */
export function pruneWaitingCallers(list: readonly WaitingCaller[], now: number, windowMs: number): WaitingCaller[] {
  return list.filter((entry) => now - entry.at < windowMs);
}

/** Milliseconds until the first caller leaves the list, or null when it is empty. */
export function nextWaitingCallerExpiry(list: readonly WaitingCaller[], now: number, windowMs: number): number | null {
  if (list.length === 0) return null;
  return Math.max(0, Math.min(...list.map((entry) => entry.at + windowMs)) - now);
}

/** "14:05" from the call's own time, for the list row. */
export function waitingCallerTime(call: IncomingPhoneCall): string {
  const at = new Date(call.receivedAt);
  if (!Number.isFinite(at.getTime())) return '';
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}
