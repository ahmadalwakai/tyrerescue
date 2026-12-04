import { describe, expect, it } from 'vitest';
import { calculateQuote, estimateJobPart, ESTIMATE_FAR_MILES } from '@/lib/quote';
import { calculatePricing, parsePricingRules } from '@/lib/pricing-engine';
import type { TyreSize } from '@/types/vehicle';

const SIZE_13: TyreSize = { width: '155', aspect: '65', rim: '13' };
const SIZE_16: TyreSize = { width: '205', aspect: '55', rim: '16' };
const SIZE_18_LOWPRO: TyreSize = { width: '235', aspect: '40', rim: '18' };

const rules = parsePricingRules([]);
const WEEKDAY = new Date('2026-12-09T11:00:00Z');

/** What the booking flow would charge for the same job, tyre included. */
const booked = (quantity: number, unitPrice: number, distanceMiles: number, bookingType: 'scheduled' | 'emergency') =>
  calculatePricing(
    {
      tyreSelections: [{ tyreId: 't1', quantity, unitPrice, service: 'fit' }],
      distanceMiles,
      bookingType,
      fittingLocation: 'mobile',
      bookingDate: WEEKDAY,
      isBankHoliday: false,
    },
    rules,
  ).total;

describe('calculateQuote', () => {
  it('gives a range for one tyre on a 16" wheel', () => {
    const q = calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 1 });
    expect(q.from).toBeGreaterThan(0);
    expect(q.to).toBeGreaterThan(q.from);
    expect(q.fittingFee).toBe(18);
    expect(q.jobFrom).toBe(47);
    expect(q.currency).toBe('GBP');
    expect(q.breakdown.length).toBeGreaterThan(0);
  });

  it('matches what the booking flow charges at both ends of the range', () => {
    // 16": tyres from £65 to £115 in the catalogue snapshot.
    const one = calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 1 });
    expect(one.from).toBe(Math.round(booked(1, 65, 0, 'scheduled')));
    expect(one.to).toBe(Math.round(booked(1, 115, ESTIMATE_FAR_MILES, 'scheduled')));

    const four = calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 4 });
    expect(four.from).toBe(Math.round(booked(4, 65, 0, 'scheduled')));
    expect(four.to).toBe(Math.round(booked(4, 115, ESTIMATE_FAR_MILES, 'scheduled')));

    const emergency = calculateQuote({ tyreSize: SIZE_16, service: 'emergency', quantity: 1 });
    expect(emergency.from).toBe(Math.round(booked(1, 65, 0, 'emergency')));
    expect(emergency.to).toBe(Math.round(booked(1, 115, ESTIMATE_FAR_MILES, 'emergency')));
  });

  it('does not multiply travel by the number of tyres', () => {
    const one = calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 1 });
    const two = calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 2 });
    expect(two.jobFrom).toBeLessThan(one.jobFrom * 2);
    expect(two.from).toBeLessThan(one.from * 2);
  });

  it('does not start below the cheapest tyre on sale for the wheel size', () => {
    const q = calculateQuote({ tyreSize: SIZE_13, service: 'fitting', quantity: 1 });
    expect(q.from).toBe(60 + 47);
  });

  it('emergency costs more and says what it includes', () => {
    const f = calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 1 });
    const e = calculateQuote({ tyreSize: SIZE_16, service: 'emergency', quantity: 1 });
    expect(e.fittingFee).toBe(22);
    expect(e.jobFrom).toBe(96.6);
    expect(e.from).toBeGreaterThan(f.from);
    expect(e.notes.some((n) => /£47 emergency priority fee/.test(n))).toBe(true);
  });

  it('puncture repair is the repair plus travel, independent of size', () => {
    const small = calculateQuote({
      tyreSize: { width: '155', aspect: '70', rim: '13' },
      service: 'punctureRepair',
      quantity: 1,
    });
    const big = calculateQuote({
      tyreSize: { width: '255', aspect: '35', rim: '20' },
      service: 'punctureRepair',
      quantity: 1,
    });
    expect(small.from).toBe(big.from);
    expect(small.to).toBe(big.to);
    expect(small.from).toBe(49);
    expect(small.fittingFee).toBe(25);
    expect(small.to).toBe(Math.round(estimateJobPart('punctureRepair', 1, ESTIMATE_FAR_MILES)));
  });

  it('says travel depends on distance', () => {
    for (const service of ['fitting', 'emergency', 'punctureRepair'] as const) {
      const q = calculateQuote({ tyreSize: SIZE_16, service, quantity: 1 });
      expect(q.notes.some((n) => /Travel is priced by distance/.test(n))).toBe(true);
      expect(q.jobFrom).toBe(estimateJobPart(service, 1, 0));
    }
  });

  it('flags a run-flat / low-profile note for ≤40 series on 18"+', () => {
    const q = calculateQuote({ tyreSize: SIZE_18_LOWPRO, service: 'fitting', quantity: 1 });
    expect(q.notes.some((n) => /run-flat|low-profile/i.test(n))).toBe(true);
  });

  it('clamps quantity to 1..4', () => {
    expect(calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 0 }).quantity).toBe(1);
    expect(calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 99 }).quantity).toBe(4);
    expect(
      calculateQuote({ tyreSize: SIZE_16, service: 'fitting', quantity: 2.7 as unknown as number }).quantity
    ).toBe(2);
  });

  it('no longer adds a night surcharge the booking flow does not charge', () => {
    const q = calculateQuote({ tyreSize: SIZE_16, service: 'emergency', quantity: 1 });
    expect(q).not.toHaveProperty('surcharge');
    expect(q.notes.join(' ')).not.toMatch(/night/i);
  });
});
