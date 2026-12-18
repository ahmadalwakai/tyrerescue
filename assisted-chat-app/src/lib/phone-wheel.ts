/**
 * The phone line as a car wheel (owner's choice, 17 Dec 2026): the sidewall
 * carries the line's state the way a real tyre carries its markings, and the
 * wheel spins while a call rings.
 */
import type { PhoneCallEvent } from '../../modules/tr-phone';
import { formatLineNumber, isMissedCall, type LineCall } from './phone-line-presentation';

/** Our line, as people write it, until the website says otherwise. */
export const PHONE_LINE_DISPLAY_NUMBER = '0131 287 7618';

export type WheelState = 'idle' | 'offline' | 'ringing' | 'connecting' | 'connected';
export type LineDepartment = 'emergency' | 'garage' | 'enquiry';

/** What a caller presses in the line's menu. */
export const LINE_DEPARTMENTS: Record<LineDepartment, { key: string; label: string; short: string }> = {
  emergency: { key: '1', label: 'Emergency mobile fitting', short: 'Emergency' },
  garage: { key: '2', label: 'Garage appointment', short: 'Garage' },
  enquiry: { key: '3', label: 'General enquiry', short: 'Enquiry' },
};

export function lineDepartment(value: unknown): LineDepartment | null {
  return value === 'emergency' || value === 'garage' || value === 'enquiry' ? value : null;
}

/** Today's calls on our line, for the wheel and the chips under it. */
export interface PhoneLineSummary {
  /** Calls ring this iPhone; null while that is not known yet. */
  ready: boolean | null;
  callsToday: number;
  missedToday: number;
  voicemailToday: number;
}

const londonDay = (date: Date) => date.toLocaleDateString('en-GB', { timeZone: 'Europe/London' });

export function summarizeLineCalls(calls: LineCall[], now: Date): Omit<PhoneLineSummary, 'ready'> {
  const today = londonDay(now);
  let callsToday = 0;
  let missedToday = 0;
  let voicemailToday = 0;
  for (const call of calls) {
    const started = new Date(call.startedAt);
    if (Number.isNaN(started.getTime()) || londonDay(started) !== today) continue;
    callsToday += 1;
    if (isMissedCall(call)) missedToday += 1;
    if (call.hasVoicemail) voicemailToday += 1;
  }
  return { callsToday, missedToday, voicemailToday };
}

/** "0:07", "12:40", "1:02:09". */
export function callClock(connectedAt: number | null | undefined, now: number): string {
  if (!connectedAt || !Number.isFinite(connectedAt)) return '0:00';
  const total = Math.max(0, Math.floor((now - connectedAt) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

export interface PhoneHeroView {
  wheel: WheelState;
  /** The sidewall's top and bottom markings, in capitals like a real tyre. */
  top: string;
  bottom: string;
  /** The other person's number, as people write it; null with no call. */
  number: string | null;
  department: LineDepartment | null;
  /** One plain line under the number. */
  detail: string;
}

const GAP = '   ';

export function phoneHeroView(
  live: PhoneCallEvent | null,
  summary: PhoneLineSummary | null,
  lineNumber: string,
  now: number,
): PhoneHeroView {
  const ourLine = `OUR LINE ${lineNumber}`;
  if (!live || live.state === 'ended') {
    const calls = summary?.callsToday ?? 0;
    return {
      wheel: summary?.ready === false ? 'offline' : 'idle',
      top: `TYRE RESCUE LINE${GAP}${lineNumber}`,
      bottom: !summary || summary.ready === null ? 'CHECKING THE LINE'
        : !summary.ready ? 'NOT RINGING THIS IPHONE YET'
        : `READY${GAP}${calls} ${calls === 1 ? 'CALL' : 'CALLS'} TODAY`,
      number: null,
      department: null,
      detail: '',
    };
  }
  const department = lineDepartment(live.department);
  const menu = department ? LINE_DEPARTMENTS[department] : null;
  const number = live.number ? formatLineNumber(live.number) : live.caller;
  const outgoing = live.direction === 'outgoing';
  if (live.state === 'ringing') {
    return {
      wheel: 'ringing',
      top: live.direction === 'test' ? 'TEST CALL' : menu ? `INCOMING${GAP}PRESSED ${menu.key}` : 'INCOMING CALL',
      bottom: menu ? menu.label.toUpperCase() : ourLine,
      number,
      department,
      detail: live.direction === 'test' ? 'A test ring from the website' : 'Ringing on our line',
    };
  }
  if (live.state === 'connecting') {
    return {
      wheel: 'connecting',
      top: outgoing ? 'CALLING' : 'CONNECTING',
      bottom: menu ? menu.label.toUpperCase() : ourLine,
      number,
      department,
      detail: outgoing ? `Calling from our line ${lineNumber}` : 'Joining the caller',
    };
  }
  return {
    wheel: 'connected',
    top: `ON CALL${GAP}${callClock(live.connectedAt, now)}`,
    bottom: menu ? menu.label.toUpperCase() : ourLine,
    number,
    department,
    detail: menu ? `Pressed ${menu.key}: ${menu.label.toLowerCase()}`
      : outgoing ? 'Called from our line' : live.direction === 'test' ? 'Test call' : 'On our line',
  };
}

// ---------- The drawing, in a 240 × 240 box ----------

export const WHEEL_BOX = 240;
const C = WHEEL_BOX / 2;

export function polar(radius: number, degrees: number): [number, number] {
  const t = (degrees * Math.PI) / 180;
  return [C + radius * Math.cos(t), C + radius * Math.sin(t)];
}

const pt = ([x, y]: [number, number]) => `${x.toFixed(2)},${y.toFixed(2)}`;

/** Grooves across the tread, every 5°. */
export function treadGrooves(): Array<[number, number, number, number]> {
  return Array.from({ length: 72 }, (_, i) => {
    const [x1, y1] = polar(104.5, i * 5);
    const [x2, y2] = polar(115.5, i * 5);
    return [x1, y1, x2, y2];
  });
}

/** Drilled holes in the brake disc. */
export function discHoles(): Array<[number, number]> {
  return Array.from({ length: 30 }, (_, i) => polar(52, i * 12));
}

/** The brake caliper behind the spokes, top right. */
export function caliperPath(): string {
  const a1 = 296;
  const a2 = 344;
  return `M ${pt(polar(64, a1))} A 64 64 0 0 1 ${pt(polar(64, a2))} L ${pt(polar(43, a2))} A 43 43 0 0 0 ${pt(polar(43, a1))} Z`;
}

/** Five split spokes, each a pair of tapered bars from hub to rim. */
export function spokePolygons(rotation = 0): string[] {
  const out: string[] = [];
  for (let k = 0; k < 5; k += 1) {
    for (const offset of [-5.5, 5.5]) {
      const t = ((-90 + k * 72 + offset + rotation) * Math.PI) / 180;
      const d: [number, number] = [Math.cos(t), Math.sin(t)];
      const q: [number, number] = [-d[1], d[0]];
      const hub: [number, number] = [C + 21 * d[0], C + 21 * d[1]];
      const rim: [number, number] = [C + 71 * d[0], C + 71 * d[1]];
      const w1 = 2.4;
      const w2 = 4.6;
      out.push([
        [hub[0] - q[0] * w1, hub[1] - q[1] * w1],
        [hub[0] + q[0] * w1, hub[1] + q[1] * w1],
        [rim[0] + q[0] * w2, rim[1] + q[1] * w2],
        [rim[0] - q[0] * w2, rim[1] - q[1] * w2],
      ].map((p) => pt(p as [number, number])).join(' '));
    }
  }
  return out;
}

/** Text runs left to right over the top, and upright along the bottom. */
export const SIDEWALL_TOP_ARC = `M ${pt(polar(85, 180))} A 85 85 0 0 1 ${pt(polar(85, 0))}`;
export const SIDEWALL_BOTTOM_ARC = `M ${pt(polar(96, 180))} A 96 96 0 0 0 ${pt(polar(96, 0))}`;
