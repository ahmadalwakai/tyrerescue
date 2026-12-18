/** What the Phone line screen shows, from the website's phone line API. */

export interface LineStatus {
  number: string;
  ringSeconds: number;
  /** The website has the Apple push key it rings iPhones with. */
  iphoneRingingReady: boolean;
  /** This admin's iPhones that ring for calls. */
  myRingingDevices: number;
}

export interface LineCall {
  id: string;
  direction: 'inbound' | 'outbound';
  status: 'ringing' | 'answered' | 'completed' | 'voicemail' | 'missed' | 'failed';
  /** E.164 digits. */
  from: string | null;
  to: string | null;
  answeredBy: string | null;
  startedAt: string;
  durationSeconds: number | null;
  hasVoicemail: boolean;
  /** The call itself was recorded, and the website can still play it (Vonage keeps it 30 days). */
  hasRecording: boolean;
  transcript: string | null;
  /** What the caller pressed in the line's menu, once the website records it. */
  department: 'emergency' | 'garage' | 'enquiry' | null;
}

const STATUSES = new Set<LineCall['status']>(['ringing', 'answered', 'completed', 'voicemail', 'missed', 'failed']);

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

export function normalizeLineStatus(raw: unknown): LineStatus | null {
  const body = record(raw);
  const number = text(body?.number);
  if (!body || !number) return null;
  return {
    number,
    ringSeconds: count(body.ringSeconds) || 25,
    iphoneRingingReady: body.iphoneRingingReady === true,
    myRingingDevices: count(body.myRingingDevices),
  };
}

export function normalizeLineCalls(raw: unknown): { calls: LineCall[]; ringing: number } {
  const body = record(raw);
  const calls: LineCall[] = [];
  for (const item of Array.isArray(body?.calls) ? body.calls : []) {
    const call = record(item);
    const id = text(call?.id);
    const startedAt = text(call?.startedAt);
    const status = call?.status as LineCall['status'];
    if (!call || !id || !startedAt || !STATUSES.has(status)) continue;
    calls.push({
      id,
      direction: call.direction === 'outbound' ? 'outbound' : 'inbound',
      status,
      from: text(call.from),
      to: text(call.to),
      answeredBy: text(call.answeredBy),
      startedAt,
      durationSeconds: typeof call.durationSeconds === 'number' ? call.durationSeconds : null,
      hasVoicemail: call.hasVoicemail === true,
      hasRecording: call.hasRecording === true,
      transcript: text(call.transcript),
      department: call.department === 'emergency' || call.department === 'garage' || call.department === 'enquiry' ? call.department : null,
    });
  }
  return { calls, ringing: Array.isArray(body?.ringing) ? body.ringing.length : 0 };
}

/** Where the website plays a call's own recording to the app (signed-in admins only). */
export function lineRecordingPath(callId: string): string {
  return `/api/mobile/admin/phone/line/calls/${encodeURIComponent(callId)}/recording`;
}

/** Where the website plays a call's voicemail to the app (signed-in admins only). */
export function lineVoicemailPath(callId: string): string {
  return `/api/mobile/admin/phone/line/calls/${encodeURIComponent(callId)}/voicemail`;
}

/** "447911123456" or "+447911123456" → "07911 123456"; anything else as it came. */
export function formatLineNumber(value: string): string {
  const digits = value.replace(/\D/g, '');
  const national = digits.startsWith('44') && digits.length === 12 ? `0${digits.slice(2)}`
    : digits.startsWith('0') && digits.length === 11 ? digits : null;
  if (!national) return value;
  if (/^0(1\d1|11\d)/.test(national) || /^0[38]/.test(national)) return `${national.slice(0, 4)} ${national.slice(4, 7)} ${national.slice(7)}`;
  if (national.startsWith('02')) return `${national.slice(0, 3)} ${national.slice(3, 7)} ${national.slice(7)}`;
  return `${national.slice(0, 5)} ${national.slice(5)}`;
}

/** A call nobody answered: missed, voicemail, or one that never connected. */
export function isMissedCall(call: LineCall): boolean {
  return call.direction === 'inbound' && call.status !== 'ringing' && !call.answeredBy;
}

/** A call in the list: "Called out", "Missed", "Voicemail", who answered, or "Ringing". */
export function callRowOutcome(call: LineCall): { text: string; missed: boolean } {
  if (call.direction === 'outbound') return { text: 'Called out', missed: false };
  if (call.status === 'ringing') return { text: 'Ringing', missed: false };
  if (isMissedCall(call)) return { text: call.hasVoicemail ? 'Voicemail' : 'Missed', missed: true };
  return { text: call.answeredBy ? `Answered by ${call.answeredBy}` : 'Answered', missed: false };
}

/** "3:10" for a call that lasted; empty for one that did not. */
export function callLength(seconds: number | null): string {
  if (!seconds || seconds < 1) return '';
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function duration(seconds: number | null): string {
  if (!seconds || seconds < 1) return '';
  const minutes = Math.floor(seconds / 60);
  return `, ${minutes}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
}

export function callOutcome(call: LineCall): { text: string; tone: 'success' | 'danger' | 'muted' | 'accent' } {
  if (call.status === 'ringing') return { text: 'Ringing', tone: 'accent' };
  if (call.direction === 'outbound') {
    return call.durationSeconds
      ? { text: `${call.answeredBy ? `${call.answeredBy} called` : 'Called'}${duration(call.durationSeconds)}`, tone: 'muted' }
      : { text: 'Called, no answer', tone: 'muted' };
  }
  if (call.answeredBy) return { text: `Answered by ${call.answeredBy}${duration(call.durationSeconds)}`, tone: 'success' };
  if (call.hasVoicemail) return { text: 'Missed, left a voicemail', tone: 'danger' };
  if (call.status === 'failed') return { text: 'Did not connect', tone: 'danger' };
  return { text: 'Missed', tone: 'danger' };
}

/** "14:05" today, "16 Dec 14:05" before, in UK time. */
export function callTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const day = (value: Date) => value.toLocaleDateString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short' });
  const time = date.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
  return day(date) === day(now) ? time : `${day(date)} ${time}`;
}
