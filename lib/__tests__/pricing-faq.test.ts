import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { calculatePricing, parsePricingRules, type PricingInput, type PricingRules } from '../pricing-engine';
import { calculateTrafficSurcharge } from '../pricing/traffic-modifier';
import { buildPricingFaqs, money } from '../pricing-faq';

const read = (p: string) => readFileSync(resolve(__dirname, '../../', p), 'utf8');

const rules = parsePricingRules([]);
const faqs = buildPricingFaqs(rules);
const all = faqs.map((f) => `${f.question} ${f.answer}`).join('\n');
const answer = (question: string) => {
  const found = faqs.find((f) => f.question === question);
  if (!found) throw new Error(`no answer for: ${question}`);
  return found.answer;
};

const WEEKDAY = new Date('2026-12-09T11:00:00Z'); // Wednesday
const SUNDAY = new Date('2026-12-06T11:00:00Z');

const quote = (overrides: Partial<PricingInput>, withRules: PricingRules = rules) =>
  calculatePricing(
    {
      tyreSelections: [{ tyreId: 't1', quantity: 1, unitPrice: 90, service: 'fit' }],
      distanceMiles: 1,
      bookingType: 'scheduled',
      fittingLocation: 'mobile',
      bookingDate: WEEKDAY,
      isBankHoliday: false,
      ...overrides,
    },
    withRules,
  );

const lineAmount = (result: ReturnType<typeof quote>, code: string) =>
  result.lineItems.find((item) => item.code === code)?.amount;

describe('pricing FAQ states what a quote charges', () => {
  it('fitting and repair labour per tyre', () => {
    const fit = quote({});
    expect(lineAmount(fit, 'LABOUR_FIT')).toBe(18);
    expect(answer('How is the price calculated?')).toContain(`fitting at ${money(18)} per tyre`);

    const repair = quote({ tyreSelections: [], serviceType: 'repair', tyreQuantity: 1 });
    expect(lineAmount(repair, 'LABOUR_REPAIR')).toBe(25);
    expect(answer('How is the price calculated?')).toContain(`a puncture repair is ${money(25)}`);
  });

  it('travel: the base fee, the miles it covers and the two examples', () => {
    const how = answer('How is the price calculated?');
    for (const miles of [0, 1, 3]) expect(lineAmount(quote({ distanceMiles: miles }), 'TRAVEL_DISTANCE')).toBe(24);
    expect(lineAmount(quote({ distanceMiles: 4 }), 'TRAVEL_DISTANCE')).toBeGreaterThan(24);
    expect(how).toContain('£24 covers the first 3 miles');
    expect(how).toContain(`${money(lineAmount(quote({ distanceMiles: 10 }), 'TRAVEL_DISTANCE')!)} at 10 miles`);
    expect(how).toContain(`${money(lineAmount(quote({ distanceMiles: 20 }), 'TRAVEL_DISTANCE')!)} at 20 miles`);
    expect(how).toContain('£35.90 at 10 miles and £59.40 at 20 miles');
  });

  it('shop fitting has no travel, weather or traffic charge', () => {
    const shop = quote({ fittingLocation: 'shop', weatherSurcharge: 20, weatherSurchargeCode: 'SNOW_ICE', trafficSurcharge: 9 });
    expect(shop.mode).toBe('scheduled_shop');
    expect(shop.total).toBe(108);
    expect(answer('Why does the tyre fitting price change?')).toContain('Fitting at our shop has no travel, weather or traffic charge.');
  });

  it('weekend and bank holiday charges for each kind of job', () => {
    const weekends = answer('Do you charge more at weekends?');
    expect(lineAmount(quote({ bookingDate: SUNDAY }), 'CALENDAR_WEEKEND')).toBe(12);
    expect(lineAmount(quote({ bookingDate: SUNDAY, fittingLocation: 'shop' }), 'CALENDAR_WEEKEND')).toBe(10);
    expect(lineAmount(quote({ bookingDate: SUNDAY, bookingType: 'emergency' }), 'CALENDAR_WEEKEND')).toBeUndefined();
    expect(lineAmount(quote({ isBankHoliday: true }), 'CALENDAR_BANK_HOLIDAY')).toBe(25);
    expect(lineAmount(quote({ isBankHoliday: true, fittingLocation: 'shop' }), 'CALENDAR_BANK_HOLIDAY')).toBe(20);
    expect(lineAmount(quote({ isBankHoliday: true, bookingType: 'emergency' }), 'CALENDAR_BANK_HOLIDAY')).toBe(45);
    expect(weekends).toContain('A weekend visit to your address costs £12 more and a bank holiday visit £25 more.');
    expect(weekends).toContain('At our shop it is £10 more at weekends and £20 more on bank holidays.');
    expect(weekends).toContain('Emergency callouts have no weekend charge; on a bank holiday they cost £45 more.');
  });

  it('emergency: priority fee, labour, travel uplift and minimum', () => {
    const emergency = quote({ bookingType: 'emergency', distanceMiles: 10 });
    const scheduled = quote({ distanceMiles: 10 });
    expect(lineAmount(emergency, 'EMERGENCY_PRIORITY')).toBe(47);
    expect(lineAmount(emergency, 'LABOUR_FIT')).toBe(22);
    expect(lineAmount(emergency, 'TRAVEL_DISTANCE')).toBe(Math.round(lineAmount(scheduled, 'TRAVEL_DISTANCE')! * 1.15 * 100 + 1e-6) / 100);
    const text = answer('Is emergency tyre fitting more expensive?');
    expect(text).toContain('adds a £47 priority fee, fitting is £22 per tyre instead of £18, and travel is charged 15% higher');
    expect(text).toContain('is at least £90');

    const near = quote({ bookingType: 'emergency', distanceMiles: 0, tyreSelections: [], serviceType: 'assess', tyreQuantity: 1 });
    expect(near.total).toBe(90);
  });

  it('minimum charges', () => {
    const text = answer('Is there a minimum callout charge?');
    // One repair a mile away: 25 + 24 = 49, already above the £47 floor.
    // One tyre a mile away: 18 + 24 = 42, raised to £47.
    const oneTyre = quote({});
    expect(oneTyre.total - 90).toBe(47);
    const shopRepair = quote({ fittingLocation: 'shop', tyreSelections: [], serviceType: 'repair', tyreQuantity: 1 });
    expect(shopRepair.total).toBe(50);
    expect(text).toContain('Travel to your address starts at £24');
    expect(text).toContain('at least £47 for a scheduled visit and £90 for an emergency');
    expect(text).toContain('the smallest order there is £50');
  });

  it('multi-tyre discount comes off the fitting charge', () => {
    const two = quote({ fittingLocation: 'shop', tyreSelections: [{ tyreId: 't1', quantity: 2, unitPrice: 90, service: 'fit' }] });
    expect(two.discountAmount).toBe(1.8); // 5% of 2 x £18
    expect(answer('How is the price calculated?')).toContain('Two, three or four tyres get 5%, 8% or 12% off the fitting charge.');
  });

  it('weather and traffic figures', () => {
    const weather = answer('Does weather affect the price?');
    expect(weather).toContain('£5 more in light rain, £12 more in heavy rain and £20 more in snow or ice');
    expect(weather).toContain('the figures are £10, £20 and £35');
    expect(calculateTrafficSurcharge({ distanceMiles: 5, durationMinutes: 600, mode: 'scheduled_mobile' }).surcharge).toBe(20);
    expect(calculateTrafficSurcharge({ distanceMiles: 5, durationMinutes: 600, mode: 'emergency_mobile' }).surcharge).toBe(35);
    expect(answer('Does traffic affect the price?')).toContain('never more than £20 (£35 for an emergency)');
  });

  it('quote lifetime and what the quote screen shows', () => {
    const text = answer('Can I get a quote before booking?');
    expect(text).toContain('A quote is held for 15 minutes.');
    expect(text).toContain('the tyre price, the price of the job and the total');
  });
});

describe('pricing FAQ follows the rules, not a copy of them', () => {
  it('changes when a rule changes', () => {
    const changed = buildPricingFaqs({
      ...rules,
      mobile_weekend_fee: 14,
      emergency_priority_fee: 52.5,
      quote_expiry_minutes: 20,
      mobile_fit_labour_per_tyre: 19,
    });
    const text = changed.map((f) => f.answer).join('\n');
    expect(text).toContain('A weekend visit to your address costs £14 more');
    expect(text).toContain('adds a £52.50 priority fee');
    expect(text).toContain('A quote is held for 20 minutes.');
    expect(text).toContain('fitting at £19 per tyre');
  });

  it('only promises no demand pricing while demand pricing is off', () => {
    expect(rules.surge_pricing_enabled).toBe(false);
    expect(answer('Why does the tyre fitting price change?')).toContain('We do not raise prices when we are busy.');
    const on = buildPricingFaqs({ ...rules, surge_pricing_enabled: true });
    expect(on[0].answer).not.toContain('We do not raise prices when we are busy.');
    expect(on[0].answer).toContain('a demand adjustment can also apply');
  });

  it('no longer makes the claims that did not match a quote', () => {
    for (const stale of [
      '£15-per-tyre',
      '10 km',
      '£1 per km',
      '50% surcharge',
      '15% surcharge',
      '20% extra',
      '5–25%',
      '30 minutes',
      'every line item',
      'full price breakdown',
      'current demand',
      'trade prices',
    ]) {
      expect(all).not.toContain(stale);
    }
  });

  it('keeps figures out of the page file', () => {
    const page = read('app/pricing-faq/page.tsx');
    expect(page).toContain('buildPricingFaqs(await loadPricingRules())');
    expect(page).not.toMatch(/£\d/);
    expect(page).not.toMatch(/\d+%/);
  });
});
