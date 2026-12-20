import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readDailyCallers } from '@/lib/calls/daily-callers';

interface FakeLineCall { from_number: string; started_at: string; status: string }
interface FakeBonlineCall { scope: string; phone: string; started_at: string; outcome: string }

const fake = vi.hoisted(() => ({ lineCalls: [] as FakeLineCall[], bonlineCalls: [] as FakeBonlineCall[] }));

vi.mock('drizzle-orm', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.join('?'), values }),
}));

// Applies each query's own time bounds, so what the day reads is what the code asked for.
vi.mock('@/lib/db', () => ({
  db: {
    execute: async (query: { text: string; values: unknown[] }) => {
      const within = (at: string, from: unknown, to: unknown) =>
        Date.parse(at) >= Date.parse(String(from)) && Date.parse(at) < Date.parse(String(to));
      if (query.text.includes('FROM phone_calls')) {
        const [from, to] = query.values;
        return {
          rows: fake.lineCalls.filter((call) => within(call.started_at, from, to)).map((call) => ({
            from_number: call.from_number, started_at: new Date(call.started_at), status: call.status,
            has_voicemail: false, voicemail_transcript_status: null,
          })),
        };
      }
      if (query.text.includes('FROM bonline_calls')) {
        const [scope, from, to] = query.values;
        return {
          rows: fake.bonlineCalls.filter((call) => call.scope === scope && within(call.started_at, from, to))
            .map((call) => ({ phone: call.phone, at: new Date(call.started_at), outcome: call.outcome })),
        };
      }
      if (query.text.includes('FROM quick_bookings') || query.text.includes('FROM bookings')) return { rows: [] };
      throw new Error(`unexpected query: ${query.text.slice(0, 60)}`);
    },
  },
}));

/** One London day in December (GMT), as the Today's calls route asks for it. */
const day = (date: string): [Date, Date] => {
  const from = new Date(`${date}T00:00:00Z`);
  return [from, new Date(from.getTime() + 24 * 60 * 60 * 1000)];
};

beforeEach(() => {
  fake.lineCalls = [];
  fake.bonlineCalls = [];
});

describe('reading one day of callers', () => {
  it('counts a forwarded call across midnight once, on the day of its phone-line leg', async () => {
    fake.bonlineCalls = [{ scope: 'S', phone: '+447700900444', started_at: '2026-12-20T23:59:52Z', outcome: 'answered' }];
    fake.lineCalls = [{ from_number: '447700900444', started_at: '2026-12-21T00:00:07Z', status: 'missed' }];

    expect((await readDailyCallers(...day('2026-12-20'), 'S')).callers).toEqual([]);
    const next = await readDailyCallers(...day('2026-12-21'), 'S');
    expect(next.callers).toMatchObject([{ phone: '+447700900444', source: 'phone_line', calls: 1, missed: 1, stage: 'missed' }]);
    expect(next.summary.callBack).toBe(1);
  });

  it('counts a leg just before midnight on its own day only when bOnline logged the ring after midnight', async () => {
    fake.bonlineCalls = [{ scope: 'S', phone: '+447700900444', started_at: '2026-12-21T00:00:03Z', outcome: 'answered' }];
    fake.lineCalls = [{ from_number: '447700900444', started_at: '2026-12-20T23:59:58Z', status: 'completed' }];

    expect((await readDailyCallers(...day('2026-12-20'), 'S')).callers)
      .toMatchObject([{ source: 'phone_line', calls: 1, answered: 1 }]);
    expect((await readDailyCallers(...day('2026-12-21'), 'S')).callers).toEqual([]);
  });

  it('never counts a phone-line call from outside the day by itself', async () => {
    fake.lineCalls = [
      { from_number: '447700900444', started_at: '2026-12-19T23:59:55Z', status: 'missed' },
      { from_number: '447700900555', started_at: '2026-12-21T00:01:00Z', status: 'missed' },
    ];
    expect((await readDailyCallers(...day('2026-12-20'), 'S')).callers).toEqual([]);
  });

  it('gives admins with and without bOnline access the same answer on who to call back', async () => {
    fake.bonlineCalls = [
      { scope: 'S', phone: '+447700900444', started_at: '2026-12-20T10:00:00Z', outcome: 'answered' },
      { scope: 'S', phone: '+447700900444', started_at: '2026-12-20T10:00:22Z', outcome: 'ringing' },
    ];
    fake.lineCalls = [{ from_number: '447700900444', started_at: '2026-12-20T10:00:15Z', status: 'missed' }];

    const withBonline = await readDailyCallers(...day('2026-12-20'), 'S');
    const lineOnly = await readDailyCallers(...day('2026-12-20'), null);
    expect(withBonline.callers).toMatchObject([{ stage: 'missed', calls: 2, missed: 1, firstAt: '2026-12-20T10:00:00.000Z' }]);
    expect(lineOnly.callers).toMatchObject([{ stage: 'missed', calls: 1, missed: 1 }]);
    expect(withBonline.summary.callBack).toBe(1);
    expect(lineOnly.summary.callBack).toBe(1);
  });
});
