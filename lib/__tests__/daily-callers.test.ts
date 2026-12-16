import { describe, expect, it } from 'vitest';
import { buildDailyCallers, callerPhoneKey, type QuickBookingInput } from '@/lib/calls/daily-callers';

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
