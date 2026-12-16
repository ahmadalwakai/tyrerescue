import { describe, expect, it } from 'vitest';
import { customerLocationLabel, serviceTypeLabel, summaryPriceLines } from '@/lib/booking/success-summary';

describe('serviceTypeLabel', () => {
  it('turns the stored values into words', () => {
    expect(serviceTypeLabel('emergency', 'tyre_replacement')).toBe('Emergency · Tyre replacement');
    expect(serviceTypeLabel('scheduled', 'puncture-repair')).toBe('Scheduled · Puncture repair');
    expect(serviceTypeLabel('emergency', '')).toBe('Emergency');
  });
});

describe('customerLocationLabel', () => {
  it('shows a shared GPS position as words with a map link', () => {
    expect(customerLocationLabel('55.857867, -4.217438')).toEqual({
      text: 'Your shared location',
      mapsHref: 'https://www.google.com/maps/search/?api=1&query=55.857867%2C-4.217438',
    });
  });

  it('leaves a written address alone', () => {
    expect(customerLocationLabel('12 Argyle Street, Glasgow G2 8AG')).toEqual({ text: '12 Argyle Street, Glasgow G2 8AG', mapsHref: null });
    expect(customerLocationLabel('G2 8AG')).toEqual({ text: 'G2 8AG', mapsHref: null });
    expect(customerLocationLabel('95.1, 200.2')).toEqual({ text: '95.1, 200.2', mapsHref: null });
  });
});

describe('summaryPriceLines', () => {
  const snapshot = (adjustment: number | null) => ({
    lineItems: [
      { code: 'TYRE_SUBTOTAL', type: 'tyre', amount: 85 },
      { code: 'LABOUR_FIT', type: 'service', amount: 22 },
      { code: 'TRAVEL_DISTANCE', type: 'callout', amount: 27.6 },
      { code: 'EMERGENCY_PRIORITY', type: 'surcharge', amount: 47 },
      { code: 'TRAFFIC_DELAY', type: 'surcharge', amount: 2.7 },
      ...(adjustment === null ? [] : [{
        code: 'ADMIN_ADJUSTMENT', type: adjustment >= 0 ? 'surcharge' : 'discount', label: 'Admin adjustment', amount: adjustment,
      }]),
      { code: 'LINE_SUBTOTAL', type: 'subtotal', amount: 0 },
      { code: 'LINE_TOTAL', type: 'total', amount: 0 },
    ],
  });

  it('adds up to the paid total for a discounted booking (TYR-2026-7D2NNK6W)', () => {
    expect(summaryPriceLines(snapshot(-184), 85, 0.3)).toEqual({ fittingAndCallout: 99.3, adjustment: -184 });
  });

  it('keeps a staff price rise apart from the fees', () => {
    expect(summaryPriceLines(snapshot(10), 85, 194.3)).toEqual({ fittingAndCallout: 99.3, adjustment: 10 });
  });

  it('has no adjustment row for an unchanged price', () => {
    expect(summaryPriceLines(snapshot(null), 85, 184.3)).toEqual({ fittingAndCallout: 99.3, adjustment: 0 });
  });

  it('shows nothing extra when the lines do not add up or are missing', () => {
    expect(summaryPriceLines(snapshot(-184), 85, 50)).toBeNull();
    expect(summaryPriceLines({}, 85, 0.3)).toBeNull();
    expect(summaryPriceLines(null, 85, 0.3)).toBeNull();
    expect(summaryPriceLines({ lineItems: [{ type: 'tyre', amount: 85 }] }, 85, 85)).toBeNull();
  });

  it('never shows rows a penny away from the subtotal', () => {
    for (const [fees, subtotal] of [[10, 10.01], [50, 50.01], [45.9, 45.91], [20, 20.01], [0.1 + 0.2, 0.31]]) {
      expect(summaryPriceLines({ lineItems: [{ type: 'service', amount: fees }] }, 0, subtotal)).toBeNull();
    }
    expect(summaryPriceLines({ lineItems: [{ type: 'service', amount: 0.1 + 0.2 }] }, 0, 0.3)).toEqual({ fittingAndCallout: 0.3, adjustment: 0 });
  });
});
