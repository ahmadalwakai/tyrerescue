import { describe, expect, it } from 'vitest';
import {
  checkStaffServiceChange,
  keepsAdjustmentThroughServiceChange,
  readCustomerServiceChoice,
  recordCustomerServiceChoice,
  SERVICE_WARNING_REPEAT_MS,
  withCustomerServiceChoice,
} from '@/lib/location-share/customer-service';

const now = new Date('2026-12-20T12:00:00.000Z');
const chosen = { service: 'repair', at: '2026-12-20T11:30:00.000Z' };
const check = (breakdown: unknown, current: string | null, requested: string | undefined, override = false, at = now) =>
  checkStaffServiceChange({ breakdown, current, requested, override, now: at });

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
  });
});

describe('a staff edit of the service', () => {
  const quote = { customerService: chosen };

  it('is refused the first time it would undo the choice, naming the services as the app lists them', () => {
    expect(check(quote, 'repair', 'fit')).toEqual({
      ok: false,
      warned: { service: 'fit', at: '2026-12-20T12:00:00.000Z' },
      message: 'The customer chose Tyre repair on their link. Select Tyre repair as the service and try again. To change the job to Replacement tyre anyway, try again within 10 minutes.',
    });
    expect(check({ customerService: { service: 'fit', at: chosen.at } }, 'fit', 'locking_nut')).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^The customer chose Replacement tyre on their link\. Select Replacement tyre .* to Locking wheel nut removal anyway/),
    });
  });

  it('goes through when made again within ten minutes of the warning, for the same service', () => {
    const warnedAt = (msAgo: number) => ({ customerService: { ...chosen, warned: { service: 'fit', at: new Date(now.getTime() - msAgo).toISOString() } } });
    expect(check(warnedAt(0), 'repair', 'fit')).toEqual({ ok: true });
    expect(check(warnedAt(SERVICE_WARNING_REPEAT_MS), 'repair', 'fit')).toEqual({ ok: true });
    expect(check(warnedAt(SERVICE_WARNING_REPEAT_MS + 1), 'repair', 'fit')).toMatchObject({ ok: false });
    expect(check(warnedAt(60_000), 'repair', 'assess')).toMatchObject({ ok: false, warned: { service: 'assess' } });
    // A warning dated after now (a clock moved back) is not counted.
    expect(check(warnedAt(-60_000), 'repair', 'fit')).toMatchObject({ ok: false });
  });

  it('goes through when it keeps the service, sends none, overrides, or the quote no longer holds the choice', () => {
    expect(check(quote, 'repair', 'repair')).toEqual({ ok: true });
    expect(check(quote, 'repair', undefined)).toEqual({ ok: true });
    expect(check(quote, 'repair', 'fit', true)).toEqual({ ok: true });
    // Staff already changed it after being told; going back or on is theirs.
    expect(check(quote, 'fit', 'locking_nut')).toEqual({ ok: true });
    expect(check(quote, 'fit', 'repair')).toEqual({ ok: true });
  });

  it('goes through on a quote whose customer chose nothing', () => {
    expect(check({ total: 120 }, 'repair', 'fit')).toEqual({ ok: true });
    expect(check(null, 'fit', 'repair')).toEqual({ ok: true });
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
