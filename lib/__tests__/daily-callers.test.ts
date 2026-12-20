import { describe, expect, it } from 'vitest';
import {
  buildDailyCallers, callerPhoneKey, FORWARDED_CALL_WINDOW_MS, phoneLineCallerNumber, phoneLineOutcome,
  type QuickBookingInput,
} from '@/lib/calls/daily-callers';

const quick = (overrides: Partial<QuickBookingInput>): QuickBookingInput => ({
  id: 'q1', phone: '07700 900111', name: 'Walk-in customer', status: 'pending_location',
  createdAt: '2026-12-16T10:05:00Z', bookingRef: null, bookingStatus: null, ...overrides,
});

describe('one day of callers', () => {
  it('treats every way of writing a number as one caller', () => {
    expect(callerPhoneKey('+44 7700 900111')).toBe(callerPhoneKey('07700900111'));
    expect(callerPhoneKey('447700900111')).toBe('7700900111');
    expect(callerPhoneKey('123')).toBeNull();
    expect(callerPhoneKey('0000000000')).toBeNull();
    expect(callerPhoneKey('+44 0000000000')).toBeNull();
  });

  it('numbers callers by their first call, and counts each ring', () => {
    const { callers } = buildDailyCallers([
      { phone: '+447700900222', at: '2026-12-16T09:00:00Z', outcome: 'missed' },
      { phone: '+447700900111', at: '2026-12-16T08:00:00Z', outcome: 'answered' },
      { phone: '+447700900222', at: '2026-12-16T09:05:00Z', outcome: 'answered' },
    ], []);
    expect(callers.map((c) => [c.order, c.phone, c.calls, c.stage])).toEqual([
      [1, '+447700900111', 1, 'answered'],
      [2, '+447700900222', 2, 'answered'],
    ]);
  });

  it('counts a number sent a link without ringing the line as a call on another line', () => {
    const { callers } = buildDailyCallers([], [quick({ phone: '07700 900333' })]);
    expect(callers).toMatchObject([{ order: 1, source: 'other_line', calls: 0, stage: 'link_sent', name: null }]);
  });

  it('joins the link to the caller who rang, and keeps the furthest step of the day', () => {
    const { callers, summary } = buildDailyCallers(
      [{ phone: '+447700900111', at: '2026-12-16T10:00:00Z', outcome: 'answered' }],
      [
        quick({ id: 'q1', status: 'quoted' }),
        quick({ id: 'q2', status: 'finalized', bookingRef: 'TYR-2026-AAAA1111', bookingStatus: 'paid', name: 'Sam Smith' }),
      ],
    );
    expect(callers).toMatchObject([{ source: 'bonline', stage: 'paid', bookingRef: 'TYR-2026-AAAA1111', quickBookingId: 'q2', name: 'Sam Smith' }]);
    expect(summary).toEqual({ callers: 1, booked: 1, paid: 1, callBack: 0 });
  });

  it('flags a missed caller with nothing sent since as one to call back, and uses a name from an earlier booking', () => {
    const { callers, summary } = buildDailyCallers(
      [{ phone: '+447700900444', at: '2026-12-16T11:00:00Z', outcome: 'missed' }],
      [],
      new Map([['7700900444', 'Aisha Khan']]),
    );
    expect(callers).toMatchObject([{ stage: 'missed', name: 'Aisha Khan' }]);
    expect(summary.callBack).toBe(1);
  });

  it('shows a booking cancelled later as cancelled, not booked', () => {
    const { callers, summary } = buildDailyCallers([], [quick({ status: 'finalized', bookingRef: 'TYR-2026-BBBB2222', bookingStatus: 'cancelled' })]);
    expect(callers[0].stage).toBe('cancelled');
    expect(summary.booked).toBe(0);
  });

  it('never shows the placeholder name', () => {
    const { callers } = buildDailyCallers([], [quick({ name: 'Walk-in customer' })]);
    expect(callers[0].name).toBeNull();
  });
});

// Customers now ring 0131 287 7618 (the phone_calls log); the old 0333 number forwards there.
describe('calls on the 0131 phone line', () => {
  it('counts a ring on the phone line, and a missed one is a call to return', () => {
    const { callers, summary } = buildDailyCallers([], [], new Map(), [
      { phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'missed' },
    ]);
    expect(callers).toMatchObject([
      { order: 1, phone: '+447700900444', source: 'phone_line', calls: 1, answered: 0, missed: 1, stage: 'missed' },
    ]);
    expect(summary.callBack).toBe(1);
  });

  it('counts a call to the old number that bOnline forwarded once, with the phone line outcome', () => {
    const { callers, summary } = buildDailyCallers(
      [{ phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'answered' }],
      [], new Map(),
      [{ phone: '+447700900444', at: '2026-12-20T09:00:25Z', outcome: 'missed' }],
    );
    expect(callers).toMatchObject([{ source: 'phone_line', calls: 1, answered: 0, missed: 1, stage: 'missed' }]);
    expect(summary.callBack).toBe(1);
  });

  it('matches each forwarded leg once, and keeps the bOnline rings that were not forwarded', () => {
    const { callers } = buildDailyCallers(
      [
        { phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'answered' },
        { phone: '+447700900444', at: '2026-12-20T09:01:00Z', outcome: 'missed' },
        { phone: '+447700900555', at: '2026-12-20T09:02:00Z', outcome: 'missed' },
      ],
      [], new Map(),
      [{ phone: '+447700900444', at: '2026-12-20T09:00:20Z', outcome: 'answered' }],
    );
    expect(callers.map((c) => [c.phone, c.source, c.calls, c.answered, c.missed])).toEqual([
      ['+447700900444', 'phone_line', 2, 1, 1],
      ['+447700900555', 'bonline', 1, 0, 1],
    ]);
  });

  it('joins a forwarded redial to its own leg when an earlier ring to the old number never got through', () => {
    // bOnline logs no end for an unanswered ring, so it stays 'ringing'.
    const { callers, summary } = buildDailyCallers(
      [
        { phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'ringing' },
        { phone: '+447700900444', at: '2026-12-20T09:01:00Z', outcome: 'answered' },
      ],
      [], new Map(),
      [{ phone: '+447700900444', at: '2026-12-20T09:01:03Z', outcome: 'missed' }],
    );
    expect(callers).toMatchObject([{ source: 'phone_line', calls: 2, answered: 0, missed: 1, stage: 'missed' }]);
    expect(summary.callBack).toBe(1);
  });

  it('never takes a ring to the old number made after a direct call for that call\'s forward', () => {
    const { callers } = buildDailyCallers(
      [{ phone: '+447700900444', at: '2026-12-20T09:02:00Z', outcome: 'ringing' }],
      [], new Map(),
      [{ phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'answered' }],
    );
    expect(callers).toMatchObject([{ source: 'phone_line', calls: 2, answered: 1, missed: 0, stage: 'answered' }]);
  });

  it('joins the forwarded ring first when a quick redial to the old number never got through', () => {
    const { callers, summary } = buildDailyCallers(
      [
        { phone: '+447700900444', at: '2026-12-20T10:00:00Z', outcome: 'answered' },
        { phone: '+447700900444', at: '2026-12-20T10:00:22Z', outcome: 'ringing' },
      ],
      [], new Map(),
      [{ phone: '+447700900444', at: '2026-12-20T10:00:15Z', outcome: 'missed' }],
    );
    expect(callers).toMatchObject([{ calls: 2, answered: 0, missed: 1, stage: 'missed' }]);
    expect(summary.callBack).toBe(1);
  });

  it('never joins a ring bOnline saw end unanswered to a later direct call', () => {
    const { callers } = buildDailyCallers(
      [{ phone: '+447700900444', at: '2026-12-20T10:00:00Z', outcome: 'missed' }],
      [], new Map(),
      [{ phone: '+447700900444', at: '2026-12-20T10:01:06Z', outcome: 'missed' }],
    );
    expect(callers).toMatchObject([{ calls: 2, missed: 2, stage: 'missed' }]);
  });

  it('keeps the time a forwarded caller first rang the old number', () => {
    const { callers } = buildDailyCallers(
      [{ phone: '+447700900111', at: '2026-12-20T09:00:00Z', outcome: 'answered' }],
      [], new Map(),
      [
        { phone: '+447700900111', at: '2026-12-20T09:00:20Z', outcome: 'answered' },
        { phone: '+447700900222', at: '2026-12-20T09:00:10Z', outcome: 'answered' },
      ],
    );
    expect(callers.map((c) => [c.order, c.phone, c.firstAt, c.calls])).toEqual([
      [1, '+447700900111', '2026-12-20T09:00:00.000Z', 1],
      [2, '+447700900222', '2026-12-20T09:00:10.000Z', 1],
    ]);
  });

  it('counts a forwarded call across midnight once, on the day of its phone-line leg', () => {
    // The day before: the bOnline ring is in it, the leg just after midnight is only for recognising it.
    const before = buildDailyCallers(
      [{ phone: '+447700900444', at: '2026-12-20T23:59:52Z', outcome: 'answered' }],
      [], new Map(),
      [{ phone: '+447700900444', at: '2026-12-21T00:00:07Z', outcome: 'missed', matchOnly: true }],
    );
    expect(before.callers).toEqual([]);
    // The day of the leg: counted with the phone line's outcome.
    const after = buildDailyCallers([], [], new Map(), [
      { phone: '+447700900444', at: '2026-12-21T00:00:07Z', outcome: 'missed' },
    ]);
    expect(after.callers).toMatchObject([{ calls: 1, missed: 1, stage: 'missed' }]);
    // A leg only there for recognising is never counted on its own.
    expect(buildDailyCallers([], [], new Map(), [
      { phone: '+447700900444', at: '2026-12-21T00:00:07Z', outcome: 'missed', matchOnly: true },
    ]).callers).toEqual([]);
  });

  it('lets each ring to the old number stand for one forwarded leg only', () => {
    const { callers } = buildDailyCallers(
      [
        { phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'answered' },
        { phone: '+447700900444', at: '2026-12-20T09:00:05Z', outcome: 'answered' },
      ],
      [], new Map(),
      [
        { phone: '+447700900444', at: '2026-12-20T09:00:01Z', outcome: 'missed' },
        { phone: '+447700900444', at: '2026-12-20T09:00:02Z', outcome: 'missed' },
      ],
    );
    expect(callers).toMatchObject([{ calls: 2, answered: 0, missed: 2, stage: 'missed' }]);
  });

  it('allows the phone line clock a few seconds ahead of the bOnline clock', () => {
    const { callers } = buildDailyCallers(
      [{ phone: '+447700900444', at: '2026-12-20T09:00:05Z', outcome: 'answered' }],
      [], new Map(),
      [{ phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'missed' }],
    );
    expect(callers).toMatchObject([{ calls: 1, missed: 1, stage: 'missed' }]);
  });

  it('does not join two rings from one number further apart than the forward window', () => {
    const later = new Date(Date.parse('2026-12-20T09:00:00Z') + FORWARDED_CALL_WINDOW_MS + 1000).toISOString();
    const { callers } = buildDailyCallers(
      [{ phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'ringing' }],
      [], new Map(),
      [{ phone: '+447700900444', at: later, outcome: 'answered' }],
    );
    expect(callers).toMatchObject([{ source: 'phone_line', calls: 2, answered: 1, missed: 0, stage: 'answered' }]);
  });

  it('never lists our own numbers as a caller, and keeps the real caller from bOnline', () => {
    const { callers } = buildDailyCallers(
      [{ phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'answered' }],
      [], new Map(),
      [
        // A forward that does not pass on the caller's number shows our old number.
        { phone: '+443330152519', at: '2026-12-20T09:00:20Z', outcome: 'missed' },
        { phone: '+441312877618', at: '2026-12-20T09:05:00Z', outcome: 'missed' },
      ],
    );
    expect(callers).toMatchObject([{ phone: '+447700900444', source: 'bonline', calls: 1, stage: 'answered' }]);
    expect(callers).toHaveLength(1);
  });

  it('shows a caller the receptionist sent a link as a phone-line caller with the link sent', () => {
    const { callers, summary } = buildDailyCallers(
      [], [quick({ phone: '07700 900444', createdAt: '2026-12-20T09:03:00Z' })], new Map(),
      [{ phone: '+447700900444', at: '2026-12-20T09:00:00Z', outcome: 'answered' }],
    );
    expect(callers).toMatchObject([{ source: 'phone_line', calls: 1, stage: 'link_sent' }]);
    expect(summary.callBack).toBe(0);
  });

  it('reads a phone_calls row the way the Phone line list does', () => {
    expect(phoneLineOutcome('completed', false, null)).toBe('answered');
    expect(phoneLineOutcome('answered', false, null)).toBe('answered');
    expect(phoneLineOutcome('missed', false, null)).toBe('missed');
    expect(phoneLineOutcome('voicemail', true, 'done')).toBe('missed');
    // The AI receptionist or the virtual assistant took it.
    expect(phoneLineOutcome('voicemail', false, 'assistant')).toBe('answered');
    expect(phoneLineOutcome('voicemail', false, 'assistant-sent')).toBe('answered');
    expect(phoneLineOutcome('voicemail', true, 'assistant')).toBe('missed');
    expect(phoneLineOutcome('ringing', false, null)).toBe('unknown');
  });

  it('gives a Vonage caller number the + the app dials with', () => {
    expect(phoneLineCallerNumber('447700900444')).toBe('+447700900444');
    expect(phoneLineCallerNumber('+447700900444')).toBe('+447700900444');
    expect(phoneLineCallerNumber('07700900444')).toBe('07700900444');
    expect(phoneLineCallerNumber('')).toBeNull();
    expect(phoneLineCallerNumber(null)).toBeNull();
  });
});
