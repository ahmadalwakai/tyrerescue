import { describe, expect, it } from 'vitest';
import {
  checkStaffServiceChange,
  customerForStaff,
  keepsAdjustmentThroughServiceChange,
  lateServiceChoicePush,
  readCustomerServiceChoice,
  recordCustomerServiceChoice,
  SERVICE_ALERT_GAP_MS,
  serviceKeptOverLateChoice,
  STAFF_ALERT_GAP_MS,
  withCustomerServiceChoice,
} from '@/lib/location-share/customer-service';

const now = new Date('2026-12-20T12:00:00.000Z');
const chosen = { service: 'repair', at: '2026-12-20T11:30:00.000Z' };
// The released app sends Tyre 1 at least with a replacement or a repair, so one tyre is the draft's own.
const check = (breakdown: unknown, current: string | null, requested: string | undefined, override = false, at = now, customerName?: string | null, actor: string | null = 'admin-1', tyres: number | null = 1, cards: number | null = 1) =>
  checkStaffServiceChange({ breakdown, current, requested, override, now: at, customerName, actor, tyres, cards });
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

describe("the customer's service choice on the quote", () => {
  it('is recorded, read back and carried onto a rebuilt breakdown', () => {
    const recorded = recordCustomerServiceChoice({ total: 120 }, 'repair', now);
    expect(recorded).toEqual({ total: 120, customerService: { service: 'repair', at: '2026-12-20T12:00:00.000Z' } });
    expect(readCustomerServiceChoice(recorded)).toEqual({ service: 'repair', at: '2026-12-20T12:00:00.000Z' });
    expect(withCustomerServiceChoice({ total: 99 }, recorded)).toEqual({ total: 99, customerService: { service: 'repair', at: '2026-12-20T12:00:00.000Z' } });
    expect(withCustomerServiceChoice({ total: 99 }, { total: 120 })).toEqual({ total: 99 });
  });

  it('reads nothing it does not recognise', () => {
    expect(readCustomerServiceChoice(null)).toBeNull();
    expect(readCustomerServiceChoice({ customerService: { service: 'assess', at: chosen.at } })).toBeNull();
    expect(readCustomerServiceChoice({ customerService: { service: 'repair' } })).toBeNull();
    expect(readCustomerServiceChoice({ customerService: ['repair'] })).toBeNull();
    // A malformed warning is dropped, the choice kept.
    expect(readCustomerServiceChoice({ customerService: { ...chosen, warned: { service: 'fit' } } })).toEqual(chosen);
    expect(readCustomerServiceChoice({ customerService: { ...chosen, told: { user: 7, at: chosen.at } } })).toEqual(chosen);
  });

  it('keeps who was told of a refused edit, and a new choice starts afresh', () => {
    const told = { ...chosen, warned: { service: 'fit', at: chosen.at }, told: { user: 'admin-1', at: chosen.at } };
    expect(readCustomerServiceChoice({ customerService: told })).toEqual(told);
    expect(withCustomerServiceChoice({ total: 99 }, { customerService: told })).toEqual({ total: 99, customerService: told });
    expect(recordCustomerServiceChoice({ customerService: told }, 'fit', now)).toEqual({ customerService: { service: 'fit', at: '2026-12-20T12:00:00.000Z' } });
  });
});

describe('a staff edit of the service', () => {
  const quote = { customerService: chosen };

  const repairSteps = 'In Tyre, select Tyre repair and set Tyres to repair to 1, then press Get Price or Refresh Price on the main screen. Quick entry needs the word repair.';
  const otherJob = 'If the job really is different, start a new quote and send a new link.';

  it('is refused while it would undo the choice, saying what to do in the app, and rings every staff iPhone', () => {
    expect(check(quote, 'repair', 'fit', false, now, ' Sam Jones ')).toEqual({
      ok: false,
      chosen: 'repair',
      message: `The customer chose Tyre repair on their link, so nothing was changed. ${repairSteps} ${otherJob}`,
      broadcast: {
        title: 'Customer chose Tyre repair',
        body: `Sam Jones chose Tyre repair on their link, so the change to Replacement tyre was not saved. ${repairSteps}`,
      },
      direct: null,
      // The broadcast reached the admin's phone too.
      record: { ...chosen, warned: { service: 'fit', at: '2026-12-20T12:00:00.000Z' }, told: { user: 'admin-1', at: '2026-12-20T12:00:00.000Z' } },
    });
  });

  it("gives the number of tyres on the customer's quote, since the app keeps the count of the other job", () => {
    expect(check(quote, 'repair', 'fit', false, now, 'Sam', 'admin-1', 2)).toMatchObject({
      message: expect.stringContaining('set Tyres to repair to 2, then press Get Price'),
    });
    const newTyre = { customerService: { service: 'fit', at: chosen.at } };
    expect(check(newTyre, 'fit', 'repair', false, now, null, 'admin-1', 1)).toMatchObject({
      ok: false,
      chosen: 'fit',
      message: `The customer chose Replacement tyre on their link, so nothing was changed. In Tyre, select Replacement tyre and check the Quantity (the customer's quote has 1 tyre), then press Get Price or Refresh Price on the main screen. ${otherJob}`,
      broadcast: {
        title: 'Customer chose Replacement tyre',
        body: expect.stringMatching(/^The customer chose Replacement tyre on their link, so the change to Tyre repair was not saved\. In Tyre, select Replacement tyre/),
      },
    });
    expect(check(newTyre, 'fit', 'repair', false, now, null, 'admin-1', 3)).toMatchObject({ message: expect.stringContaining("(the customer's quote has 3 tyres)") });
    // A count that cannot be read is one.
    expect(check(quote, 'repair', 'fit', false, now, null, 'admin-1', null)).toMatchObject({ message: expect.stringContaining('set Tyres to repair to 1,') });
    expect(check(quote, 'repair', 'fit', false, now, null, 'admin-1', 0)).toMatchObject({ message: expect.stringContaining('set Tyres to repair to 1,') });
  });

  it('counts a draft with more tyres than the quote as a total, and says to remove the extra ones', () => {
    const several = 'In Tyre, select Tyre repair, remove extra tyres and make Tyres to repair add up to 1, then press Get Price or Refresh Price on the main screen. Quick entry needs the word repair.';
    expect(check(quote, 'repair', 'fit', false, now, 'Sam', 'admin-1', 1, 2)).toMatchObject({
      ok: false,
      message: `The customer chose Tyre repair on their link, so nothing was changed. ${several} ${otherJob}`,
      broadcast: { body: `Sam chose Tyre repair on their link, so the change to Replacement tyre was not saved. ${several}` },
    });
    const newTyre = { customerService: { service: 'fit', at: chosen.at } };
    expect(check(newTyre, 'fit', 'repair', false, now, null, 'admin-1', 2, 3)).toMatchObject({
      message: `The customer chose Replacement tyre on their link, so nothing was changed. In Tyre, select Replacement tyre, remove extra tyres and make the Quantity add up to 2, then press Get Price or Refresh Price on the main screen. ${otherJob}`,
    });
    // One tyre in the draft, or none: the one field is named.
    for (const cards of [1, 0]) {
      expect(check(quote, 'repair', 'fit', false, now, null, 'admin-1', 1, cards)).toMatchObject({ message: `The customer chose Tyre repair on their link, so nothing was changed. ${repairSteps} ${otherJob}` });
    }
  });

  it('says to make several tyres add up, removing none, when the draft has no more than the quote', () => {
    const newTyre = { customerService: { service: 'fit', at: chosen.at } };
    // A front and a rear, two each, for the four new tyres on the customer's quote.
    expect(check(newTyre, 'fit', 'repair', false, now, 'Sam', 'admin-1', 4, 2)).toMatchObject({
      ok: false,
      message: `The customer chose Replacement tyre on their link, so nothing was changed. In Tyre, select Replacement tyre and make the Quantity add up to 4, then press Get Price or Refresh Price on the main screen. ${otherJob}`,
      broadcast: { body: 'Sam chose Replacement tyre on their link, so the change to Tyre repair was not saved. In Tyre, select Replacement tyre and make the Quantity add up to 4, then press Get Price or Refresh Price on the main screen.' },
    });
    expect(check(quote, 'repair', 'fit', false, now, null, 'admin-1', 2, 2)).toMatchObject({
      message: `The customer chose Tyre repair on their link, so nothing was changed. In Tyre, select Tyre repair and make Tyres to repair add up to 2, then press Get Price or Refresh Price on the main screen. Quick entry needs the word repair. ${otherJob}`,
    });
    for (const [tyres, cards] of [[4, 2], [4, 3], [4, 4], [3, 2], [2, 2]]) {
      for (const [breakdown, current, requested, field] of [[newTyre, 'fit', 'repair', 'the Quantity'], [quote, 'repair', 'fit', 'Tyres to repair']] as const) {
        const refused = check(breakdown, current, requested, false, now, null, 'admin-1', tyres, cards);
        expect(refused).toMatchObject({ ok: false, message: expect.stringContaining(`and make ${field} add up to ${tyres}, then`) });
        if (refused.ok) continue;
        expect(refused.message).not.toContain('remove');
        expect(refused.broadcast!.body).not.toContain('remove');
      }
    }
    // One more than the quote: the extra goes.
    expect(check(newTyre, 'fit', 'repair', false, now, null, 'admin-1', 4, 5)).toMatchObject({ message: expect.stringContaining('remove extra tyres and make the Quantity add up to 4, then') });
  });

  it("gives steps that hold for any number of tyres when the draft's are not known, as a service-only draft's", () => {
    const keepOne = 'In Tyre, select Tyre repair, keep one tyre and set Tyres to repair to 1, then press Get Price or Refresh Price on the main screen. Quick entry needs the word repair.';
    // A service-only draft sends no tyres, though Tyre shows them again: what it sends is not counted.
    for (const requested of ['assess', 'locking_nut']) {
      for (const cards of [0, 1, 3]) {
        expect(check(quote, 'repair', requested, false, now, 'Sam', 'admin-1', 1, cards)).toMatchObject({
          ok: false,
          message: `The customer chose Tyre repair on their link, so nothing was changed. ${keepOne} ${otherJob}`,
          broadcast: { body: `Sam chose Tyre repair on their link, so the change to ${requested === 'assess' ? 'Unknown / inspection required' : 'Locking wheel nut removal'} was not saved. ${keepOne}` },
        });
      }
    }
    // A count that cannot be read, from any draft.
    for (const cards of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(check(quote, 'repair', 'fit', false, now, null, 'admin-1', 1, cards)).toMatchObject({ message: expect.stringContaining(keepOne) });
    }
    expect(checkStaffServiceChange({ breakdown: quote, current: 'repair', requested: 'fit', override: false, now, tyres: 1 })).toMatchObject({ message: expect.stringContaining(keepOne) });
    // A quote for several: up to that many are kept.
    const newTyre = { customerService: { service: 'fit', at: chosen.at } };
    expect(check(newTyre, 'fit', 'assess', false, now, null, 'admin-1', 4, 0)).toMatchObject({
      message: `The customer chose Replacement tyre on their link, so nothing was changed. In Tyre, select Replacement tyre, keep up to 4 tyres and make the Quantity add up to 4, then press Get Price or Refresh Price on the main screen. ${otherJob}`,
    });
    expect(check(newTyre, 'fit', 'locking_nut', false, now, null, 'admin-1', 1, 0)).toMatchObject({
      message: expect.stringContaining('In Tyre, select Replacement tyre, keep one tyre and set the Quantity to 1, then press Get Price'),
    });
  });

  it('never names a placeholder or a phone number as the customer', () => {
    for (const name of ['Walk-in customer', '07700 900123', '  ', null]) {
      expect(check(quote, 'repair', 'fit', false, now, name)).toMatchObject({ broadcast: { body: expect.stringMatching(/^The customer chose Tyre repair/) } });
    }
    expect(customerForStaff('A1 Taxis')).toBe('A1 Taxis');
  });

  it('fits a lock screen even with the longest names, whatever the steps', () => {
    const name = 'Alexandra-Catherine Montgomery-Fitzwilliam';
    const newTyre = { customerService: { service: 'fit', at: chosen.at } };
    const bodies: string[] = [];
    for (const [breakdown, current] of [[quote, 'repair'], [newTyre, 'fit']] as const) {
      for (const requested of ['fit', 'repair', 'assess', 'locking_nut'].filter((service) => service !== current)) {
        // Ten at most in each tyre of Tyre, and four tyres.
        for (const tyres of [1, 10, 40]) {
          for (const cards of [null, 0, 1, 2, 3, 11, 41]) {
            const refused = check(breakdown, current, requested, false, now, name, 'admin-1', tyres, cards);
            expect(refused).toMatchObject({ ok: false });
            if (refused.ok) continue;
            expect([...refused.broadcast!.body].length).toBeLessThanOrEqual(320);
            if (current === 'repair') expect(refused.broadcast!.body.endsWith('Quick entry needs the word repair.')).toBe(true);
            bodies.push(refused.broadcast!.body);
          }
        }
      }
    }
    // Every wording was measured, the longest numbers in each.
    for (const steps of ['keep one tyre', 'keep up to 40 tyres', 'remove extra tyres and make Tyres to repair add up to 40',
      'and make the Quantity add up to 40', 'set Tyres to repair to 40', "check the Quantity (the customer's quote has 40 tyres)"]) {
      expect(bodies.some((body) => body.includes(steps))).toBe(true);
    }
  });

  it('is refused however often it is sent: every phone once in ten minutes, and the admin who sent it in between', () => {
    const alerted = (warnedAgo: number, told?: { user: string; ago: number }) => ({ customerService: {
      ...chosen,
      warned: { service: 'fit', at: ago(warnedAgo) },
      ...(told ? { told: { user: told.user, at: ago(told.ago) } } : {}),
    } });
    // Told a moment ago: nothing more, and nothing kept.
    expect(check(alerted(10_000, { user: 'admin-1', ago: 10_000 }), 'repair', 'fit')).toMatchObject({ ok: false, broadcast: null, direct: null, record: null });
    expect(check(alerted(0, { user: 'admin-1', ago: STAFF_ALERT_GAP_MS - 1 }), 'repair', 'fit')).toMatchObject({ broadcast: null, direct: null, record: null });
    // Then their own phone again.
    const again = check(alerted(60_000, { user: 'admin-1', ago: STAFF_ALERT_GAP_MS }), 'repair', 'fit');
    expect(again).toMatchObject({
      broadcast: null,
      direct: { user: 'admin-1', title: 'Customer chose Tyre repair', body: expect.stringContaining('so the change to Replacement tyre was not saved') },
      record: { ...chosen, warned: { service: 'fit', at: ago(60_000) }, told: { user: 'admin-1', at: '2026-12-20T12:00:00.000Z' } },
    });
    // Another admin is told on their phone at once.
    expect(check(alerted(60_000, { user: 'admin-1', ago: 1_000 }), 'repair', 'fit', false, now, null, 'admin-2')).toMatchObject({
      broadcast: null, direct: { user: 'admin-2' }, record: { told: { user: 'admin-2' } },
    });
    // An edit with no admin known rings nobody in between.
    expect(check(alerted(60_000), 'repair', 'fit', false, now, null, null)).toMatchObject({ broadcast: null, direct: null, record: null });
    expect(check(alerted(SERVICE_ALERT_GAP_MS - 1), 'repair', 'fit', false, now, null, '  ')).toMatchObject({ broadcast: null, direct: null });
    // Ten minutes on, every phone again.
    expect(check(alerted(SERVICE_ALERT_GAP_MS, { user: 'admin-1', ago: 1_000 }), 'repair', 'fit')).toMatchObject({
      broadcast: { title: 'Customer chose Tyre repair' }, direct: null,
      record: { warned: { service: 'fit', at: '2026-12-20T12:00:00.000Z' }, told: { user: 'admin-1', at: '2026-12-20T12:00:00.000Z' } },
    });
    // Another service is another edit.
    expect(check(alerted(60_000), 'repair', 'assess')).toMatchObject({ broadcast: { title: 'Customer chose Tyre repair' }, record: { warned: { service: 'assess' } } });
    // A time dated after now (a clock moved back) is not counted.
    expect(check(alerted(-60_000), 'repair', 'fit')).toMatchObject({ broadcast: { title: 'Customer chose Tyre repair' } });
    expect(check(alerted(60_000, { user: 'admin-1', ago: -5_000 }), 'repair', 'fit')).toMatchObject({ broadcast: null, direct: { user: 'admin-1' } });
  });

  it('goes through when it keeps the service, sends none, overrides, or the quote no longer holds the choice', () => {
    expect(check(quote, 'repair', 'repair')).toEqual({ ok: true });
    expect(check(quote, 'repair', undefined)).toEqual({ ok: true });
    expect(check(quote, 'repair', 'fit', true)).toEqual({ ok: true });
    // Staff overrode it already; going back or on is theirs.
    expect(check(quote, 'fit', 'locking_nut')).toEqual({ ok: true });
    expect(check(quote, 'fit', 'repair')).toEqual({ ok: true });
  });

  it('goes through on a quote whose customer chose nothing', () => {
    expect(check({ total: 120 }, 'repair', 'fit')).toEqual({ ok: true });
    expect(check(null, 'fit', 'repair')).toEqual({ ok: true });
  });
});

describe('a choice sent after the location was shared', () => {
  it('keeps the booked service when the choice would have changed it', () => {
    expect(serviceKeptOverLateChoice('fit', 'repair')).toBe('fit');
    expect(serviceKeptOverLateChoice('repair', 'fit')).toBe('repair');
    expect(serviceKeptOverLateChoice(null, 'repair')).toBe('fit');
  });

  it('says nothing when it is the same, none was sent, or the job is not one the customer chooses', () => {
    expect(serviceKeptOverLateChoice('repair', 'repair')).toBeNull();
    expect(serviceKeptOverLateChoice(null, 'fit')).toBeNull();
    expect(serviceKeptOverLateChoice('fit', undefined)).toBeNull();
    expect(serviceKeptOverLateChoice('assess', 'repair')).toBeNull();
    expect(serviceKeptOverLateChoice('locking_nut', 'fit')).toBeNull();
  });

  it('asks staff to call the customer', () => {
    expect(lateServiceChoicePush('Sam', 'repair', 'fit')).toEqual({
      title: 'Customer asked for a puncture repair',
      body: 'Sam asked for a puncture repair after sharing their location, but the quote is still for a new tyre. Call them to check.',
    });
    expect(lateServiceChoicePush('Walk-in customer', 'fit', 'repair').body).toMatch(/^The customer asked for a new tyre after sharing/);
    // A choice sent once the booking was made.
    expect(lateServiceChoicePush('Sam', 'repair', 'fit', true)).toEqual({
      title: 'Customer asked for a puncture repair',
      body: 'Sam asked for a puncture repair on their link, but the booking is already made for a new tyre. Call them to check.',
    });
    expect(lateServiceChoicePush('07700 900123', 'fit', 'repair', true).body).toMatch(/^The customer asked for a new tyre on their link/);
  });
});

describe('an admin adjustment when the customer changes the job', () => {
  it('stays only when it is the locking wheel nut charge', () => {
    expect(keepsAdjustmentThroughServiceChange('Locking wheel nut removal')).toBe(true);
    expect(keepsAdjustmentThroughServiceChange('Manual admin price override')).toBe(false);
    expect(keepsAdjustmentThroughServiceChange(null)).toBe(false);
    expect(keepsAdjustmentThroughServiceChange('')).toBe(false);
  });
});
