import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { calculatePricing, parsePricingRules, type PricingInput } from '../pricing-engine';
import { PUBLIC_PRICES as P, PRICE_RANGE_DISPLAY, SERVICE_PRICING, gbp } from '../pricing';
import { services } from '../areas';
import { EMERGENCY_PRICE_ITEMS } from '../ads/emergencyCampaign';
import { EMERGENCY_PAGE_FAQS } from '../../components/marketing/emergency-faq-data';
import { getLocalBusinessSchema } from '../seo/schemas';
import { competitors } from '../data/competitors';
import { articles } from '../blog/articles';
import nextConfig from '../../next.config';

const read = (p: string) => readFileSync(resolve(__dirname, '../../', p), 'utf8');

const rules = parsePricingRules([]);
const WEEKDAY = new Date('2026-12-09T11:00:00Z'); // Wednesday
const TYRE = 90;

const quote = (overrides: Partial<PricingInput>) =>
  calculatePricing(
    {
      tyreSelections: [{ tyreId: 't1', quantity: 1, unitPrice: TYRE, service: 'fit' }],
      distanceMiles: 0,
      bookingType: 'scheduled',
      fittingLocation: 'mobile',
      bookingDate: WEEKDAY,
      isBankHoliday: false,
      ...overrides,
    },
    rules,
  );

const line = (result: ReturnType<typeof quote>, code: string) =>
  result.lineItems.find((item) => item.code === code)?.amount;

const REPAIR = { tyreSelections: [], serviceType: 'repair' as const, tyreQuantity: 1 };

describe('public prices are what a quote charges', () => {
  it('labour per tyre', () => {
    expect(line(quote({}), 'LABOUR_FIT')).toBe(P.fittingPerTyre);
    expect(line(quote({ fittingLocation: 'shop' }), 'LABOUR_FIT')).toBe(P.fittingPerTyre);
    expect(line(quote({ bookingType: 'emergency' }), 'LABOUR_FIT')).toBe(P.emergencyFittingPerTyre);
    expect(line(quote(REPAIR), 'LABOUR_REPAIR')).toBe(P.repairPerTyre);
    expect(line(quote({ ...REPAIR, bookingType: 'emergency' }), 'LABOUR_REPAIR')).toBe(P.emergencyRepairPerTyre);
  });

  it('travel: the base fee, the miles it covers and the two examples', () => {
    for (let miles = 0; miles <= P.travelBaseMiles; miles += 1) {
      expect(line(quote({ distanceMiles: miles }), 'TRAVEL_DISTANCE')).toBe(P.travelFrom);
    }
    expect(line(quote({ distanceMiles: P.travelBaseMiles + 1 }), 'TRAVEL_DISTANCE')).toBeGreaterThan(P.travelFrom);
    expect(line(quote({ distanceMiles: 10 }), 'TRAVEL_DISTANCE')).toBe(P.travelAt10Miles);
    expect(line(quote({ distanceMiles: 20 }), 'TRAVEL_DISTANCE')).toBe(P.travelAt20Miles);
    expect(line(quote({ bookingType: 'emergency' }), 'TRAVEL_DISTANCE')).toBe(P.emergencyTravelFrom);
    expect(line(quote({ fittingLocation: 'shop' }), 'TRAVEL_DISTANCE')).toBeUndefined();
  });

  it('the emergency priority fee', () => {
    expect(line(quote({ bookingType: 'emergency' }), 'EMERGENCY_PRIORITY')).toBe(P.emergencyPriorityFee);
  });

  it('the smallest job of each kind, tyre left out', () => {
    expect(quote({}).total - TYRE).toBe(P.mobileJobFrom);
    expect(Math.round((quote({ bookingType: 'emergency' }).total - TYRE) * 100) / 100).toBe(P.emergencyJobFrom);
    expect(quote(REPAIR).total).toBe(P.mobileRepairFrom);
    expect(quote({ ...REPAIR, bookingType: 'emergency' }).total).toBe(P.emergencyRepairFrom);
    expect(quote({ ...REPAIR, fittingLocation: 'shop' }).total).toBe(P.shopMinimumOrder);
  });

  it('a job cannot be had for less by changing the distance or the tyre count', () => {
    for (let miles = 0; miles <= 60; miles += 1) {
      expect(quote({ distanceMiles: miles }).total - TYRE).toBeGreaterThanOrEqual(P.mobileJobFrom);
    }
    const two = quote({ tyreSelections: [{ tyreId: 't1', quantity: 2, unitPrice: TYRE, service: 'fit' }] });
    expect(two.total - 2 * TYRE).toBeGreaterThanOrEqual(P.mobileJobFrom);
  });
});

describe('the "from" prices on cards, schemas and metadata', () => {
  it('each service starts at its smallest job', () => {
    expect(SERVICE_PRICING.fitting.from).toBe(P.mobileJobFrom);
    expect(SERVICE_PRICING.emergency.from).toBe(P.emergencyJobFrom);
    expect(SERVICE_PRICING.punctureRepair.from).toBe(P.mobileRepairFrom);
    expect(SERVICE_PRICING.fitting.label).toBe('Fitting at your address from £47 + tyre price');
    expect(SERVICE_PRICING.emergency.label).toBe('Emergency callout from £96.60 + tyre price');
    expect(SERVICE_PRICING.punctureRepair.label).toBe('Repair at your address from £49');
  });

  it('says what each figure is made of, travel included', () => {
    expect(SERVICE_PRICING.fitting.disclaimer).toContain('fitting is £18 per tyre and travel to you starts at £24');
    expect(SERVICE_PRICING.emergency.disclaimer).toContain('a £47 priority fee, fitting at £22 per tyre and travel from £27.60');
    expect(SERVICE_PRICING.punctureRepair.disclaimer).toContain('A puncture repair is £25 and travel to you starts at £24');
  });

  it('the upper figures are the job 20 miles away plus a £160 tyre', () => {
    const far = (overrides: Partial<PricingInput>) => quote({ distanceMiles: 20, ...overrides }).total - TYRE;
    expect(SERVICE_PRICING.fitting.typicalMax).toBe(Math.round(far({}) + 160));
    expect(SERVICE_PRICING.emergency.typicalMax).toBe(Math.round(far({ bookingType: 'emergency' }) + 160));
    expect(SERVICE_PRICING.punctureRepair.typicalMax).toBe(Math.round(quote({ ...REPAIR, distanceMiles: 20 }).total));
    expect(PRICE_RANGE_DISPLAY).toBe(`${gbp(P.mobileJobFrom)}–${gbp(SERVICE_PRICING.emergency.typicalMax)}`);
  });

  it('area pages, campaign cards and the emergency FAQ use the same figures', () => {
    const priceFrom = Object.fromEntries(services.map((s) => [s.slug, s.priceFrom]));
    expect(priceFrom['mobile-tyre-fitting']).toBe(SERVICE_PRICING.fitting.label);
    expect(priceFrom['tyre-fitting']).toBe(SERVICE_PRICING.fitting.label);
    expect(priceFrom['emergency-tyre-fitting']).toBe(SERVICE_PRICING.emergency.label);
    expect(priceFrom['tyre-repair']).toBe(SERVICE_PRICING.punctureRepair.label);
    expect(priceFrom['puncture-repair']).toBe(SERVICE_PRICING.punctureRepair.label);

    const card = Object.fromEntries(EMERGENCY_PRICE_ITEMS.map((item) => [item.id, item.fromAmount]));
    expect(card).toEqual({
      fitting: P.mobileJobFrom,
      emergency: P.emergencyJobFrom,
      punctureRepair: P.mobileRepairFrom,
    });

    const faq = EMERGENCY_PAGE_FAQS.map((item) => item.answer).join('\n');
    expect(faq).toContain('An emergency callout starts from £96.60 plus the tyre');
    expect(faq).toContain('a puncture repair starts from £104.60; booked ahead it starts from £49');
  });

  it('the business schema offers carry the same figures', () => {
    const offers = getLocalBusinessSchema().makesOffer;
    expect(offers.map((offer) => offer.priceSpecification.minPrice)).toEqual([
      P.emergencyJobFrom,
      P.mobileJobFrom,
      P.mobileRepairFrom,
    ]);
    expect(JSON.stringify(offers)).not.toMatch(/£49 |£20 |from £25/);
  });
});

describe('pages take their prices from lib/pricing, not from a typed figure', () => {
  const FILES = [
    'app/(public)/24-hour-tyre-fitting/page.tsx',
    'app/(public)/mobile-tyre-fitting/page.tsx',
    'app/(public)/mobile-tyre-fitting-price/[city]/page.tsx',
    'app/(public)/puncture-repair/page.tsx',
    'app/(public)/compare/CompareIndexContent.tsx',
    'app/(public)/faq/page.tsx',
    'app/(public)/page.tsx',
    'app/(public)/service-areas/page.tsx',
    'app/(public)/tyres/page.tsx',
    'components/marketing/emergency-faq-data.ts',
    'components/booking/StepServiceType.tsx',
    'components/quote/InstantQuote.tsx',
    'lib/areas.ts',
    'lib/ads/emergencyCampaign.ts',
    'lib/seo/schemas.ts',
    'lib/quote.ts',
  ];

  it.each(FILES)('%s holds no pound figure of its own', (file) => {
    // `£${...}` and `£{...}` are computed; a pound sign followed by a digit is typed by hand.
    expect(read(file)).not.toMatch(/£\d/);
  });

  it('the home page price section has no typed price', () => {
    const home = read('app/(public)/HomePage.tsx');
    const start = home.indexOf('question="How Much Does Mobile Tyre Fitting Cost?"');
    const end = home.indexOf('relatedQuestions', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(home.slice(start, end)).not.toMatch(/£\d/);
    expect(home.slice(start, end)).toContain('PUBLIC_PRICES.mobileJobFrom');
  });

  it('the booking first screen states the priority fee that is charged', () => {
    const step = read('components/booking/StepServiceType.tsx');
    expect(step).toContain('+{gbp(PUBLIC_PRICES.emergencyPriorityFee)} priority fee');
    expect(step).not.toContain('emergency surcharge');
  });

  it('city copy no longer promises that distance does not change the price', () => {
    const copy = read('lib/seo/cities.ts') + read('lib/data/cityContent.ts') + read('app/(public)/service-areas/page.tsx');
    expect(copy).not.toMatch(/no hidden (distance )?(surcharge|fee|extras)/i);
    expect(copy).not.toContain('there is no surcharge');
  });
});

describe('comparison pages state our own price as a quote charges it', () => {
  const source = read('lib/data/competitors.ts');
  const priceRows = competitors.flatMap((c) =>
    c.features
      .filter((f) => ['Starting Price', 'Cost', 'Cost Model'].includes(f.feature))
      .map((f) => ({ slug: c.slug, ...f })),
  );
  const answers = competitors.flatMap((c) => c.faq.map((f) => f.answer)).join('\n');

  it('every comparison has a price row, and it carries a figure from lib/pricing', () => {
    expect(priceRows).toHaveLength(competitors.length);
    for (const row of priceRows) {
      const stated = [gbp(P.mobileJobFrom), gbp(P.emergencyJobFrom)].some((figure) => row.tyreRescue.includes(figure));
      expect(stated, row.slug).toBe(true);
    }
  });

  it('no Tyre Rescue cell or answer holds a typed figure of ours', () => {
    expect(source).not.toMatch(/tyreRescue: '[^']*£\d/);
    expect(source).not.toMatch(/£49 (emergency |mobile )?callout|callout fee|from £49 \+ tyre|fitting fee from £20|from £25/);
    expect(answers).not.toMatch(/prices are comparable|very competitive|more cost-effective|no hidden mobile surcharges/);
  });

  it('does not claim a win on starting price', () => {
    for (const row of priceRows) expect(row.winner, row.slug).not.toBe('tyrerescue');
    const winner = Object.fromEntries(priceRows.map((row) => [row.slug, row.winner]));
    expect(winner['tyre-rescue-vs-national-tyres']).toBe('tie');
    expect(winner['tyre-rescue-vs-halfords']).toBe('competitor');
    expect(winner['tyre-rescue-vs-tyres-on-the-drive']).toBe('competitor');
    expect(winner['tyre-rescue-vs-black-circles']).toBe('competitor');
  });

  it('says a visit costs more than a garage and names the shop price', () => {
    expect(answers).toContain('A visit to your address usually costs more than a garage');
    expect(answers).toContain('fitting at our Glasgow shop is £18 per tyre with no travel charge');
    expect(answers).toContain('an emergency callout from £96.60 plus the tyre price');
  });
});

describe('blog articles state our own price as a quote charges it', () => {
  const source = read('lib/blog/articles.ts');
  const text = articles.map((a) => `${a.description}\n${a.content}`).join('\n');
  const article = (slug: string) => articles.find((a) => a.slug === slug)!.content;
  const tyres = (quantity: number) =>
    quote({ tyreSelections: [{ tyreId: 't1', quantity, unitPrice: TYRE, service: 'fit' }] });
  const jobPart = (quantity: number) => Math.round((tyres(quantity).total - quantity * TYRE) * 100) / 100;

  it('the two-tyre and four-tyre job figures are what a quote charges', () => {
    expect(jobPart(2)).toBe(P.twoTyreMobileJobFrom);
    expect(jobPart(4)).toBe(P.fourTyreMobileJobFrom);
  });

  it('every placeholder is filled in', () => {
    expect(text).not.toContain('${');
    expect(text).not.toMatch(/£(NaN|undefined)|undefined|\[object/);
  });

  it('the old callout, fitting and repair figures are gone', () => {
    expect(text).not.toMatch(/£49 (emergency )?callout|callout (fee )?from £49|\(from £49\)|Tyre Rescue's £49|(flat|standard) £49/);
    expect(text).not.toMatch(/[Ff]itting (starts |fee )?from £20|\(£20 per tyre\)|charges £20 per tyre|\| £20 per tyre \||\| £20 \|/);
    expect(text).not.toMatch(/repair (it |the tyre )?from £25|costs from £25|repairs from £25|repair visits? from £25/);
  });

  it('no article says travel is free or that distance costs nothing', () => {
    expect(text).not.toMatch(/no (distance|hidden M8|Aberdeen|DD postcode) surcharge/i);
    expect(text).not.toMatch(/No surcharge for|No (extra|additional) charge (for|applies)|[Nn]o callout fees?\b|no M8 surcharge|distance fee/);
    expect(text).not.toMatch(/same price or cheaper than a visit to a tyre centre|Fitting fees are comparable/);
  });

  it('the city guides carry the price table from lib/pricing', () => {
    expect(source.match(/^\$\{PRICE_ROWS\}\r?$/gm)).toHaveLength(9);
    const edinburgh = articles.filter((a) => a.content.includes(`| Fitting (per tyre) | ${gbp(P.fittingPerTyre)} |`));
    expect(edinburgh).toHaveLength(9);
    for (const a of edinburgh) {
      expect(a.content, a.slug).toContain(`| Travel to you | From ${gbp(P.travelFrom)}, rising with distance |`);
      expect(a.content, a.slug).toContain(`| Smallest fitting visit (one tyre) | ${gbp(P.mobileJobFrom)} plus the tyre |`);
      expect(a.content, a.slug).toContain(`| Emergency callout (one tyre) | From ${gbp(P.emergencyJobFrom)} plus the tyre |`);
      expect(a.content, a.slug).toContain(`| Puncture repair visit | From ${gbp(P.mobileRepairFrom)} |`);
    }
  });

  it('the worked examples add up', () => {
    const garage = article('mobile-tyre-fitting-vs-garage');
    expect(garage).toContain(`- **Total: from ${gbp(140 + P.twoTyreMobileJobFrom)}**`);
    expect(garage).toContain(`about ${gbp(Math.round((140 + P.twoTyreMobileJobFrom - 164) * 100) / 100)} here`);
    expect(article('tyre-prices-scotland-guide-2026')).toContain(`**Total: from ${gbp(230 + P.twoTyreMobileJobFrom)}**`);
    expect(text).toContain(`approximately £${Math.round(480 + P.fourTyreMobileJobFrom)}`);
  });

  it('says what a visit and an emergency callout cost', () => {
    expect(article('emergency-tyre-fitting-glasgow-complete-guide')).toContain(
      `starts from **${gbp(P.emergencyJobFrom)}** plus the price of the tyre`,
    );
    expect(article('mobile-tyre-fitting-cost-vs-garage-scotland')).toContain(
      'the invoice for a visit to your address is usually higher than a tyre centre',
    );
    expect(text).toContain(`A fitting visit starts from ${gbp(P.mobileJobFrom)} plus the tyre`);
  });

  it('the cost guide gives our emergency figures, not a market range below them', () => {
    const guide = article('tyre-fitting-costs-scotland-pricing-guide');
    expect(guide).not.toMatch(/Emergency callout fee:\*\* £|Usually included in the callout fee|Emergency puncture repair \|/);
    expect(guide).toContain(`- **Emergency priority fee:** ${gbp(P.emergencyPriorityFee)}`);
    expect(guide).toContain(`an emergency callout starts from ${gbp(P.emergencyJobFrom)} plus the tyre`);
    expect(guide).toContain(`an emergency repair visit from ${gbp(P.emergencyRepairFrom)}`);
  });

  it('the cost guide prices a visit with our figures, not a market range for mobile fitting', () => {
    const guide = article('tyre-fitting-costs-scotland-pricing-guide');
    expect(guide).not.toMatch(/\(mobile\) \||\| Garage \| Mobile \||£25–£40|\*\*£95\*\*|or £15–£25 per tyre|often works out cheaper/);
    const oneTyre = gbp(75 + P.mobileJobFrom);
    expect(guide).toContain(`| **Total** | **£130–£205** | **From ${oneTyre}** |`);
    expect(guide).toContain(
      `from ${gbp(P.mobileJobFrom)} for one tyre, from ${gbp(P.twoTyreMobileJobFrom)} for two and from ${gbp(P.fourTyreMobileJobFrom)} for four`,
    );
    expect(guide).toContain(`| Standard puncture repair | £20–£30 | From ${gbp(P.mobileRepairFrom)} |`);
    // the worked example holds: dearer than the garage's invoice, cheaper than its total
    expect(75 + P.mobileJobFrom).toBeGreaterThan(85);
    expect(75 + P.mobileJobFrom).toBeLessThan(130);
  });

  it('every article has its own slug, and related articles exist', () => {
    const slugs = articles.map((a) => a.slug);
    const repeated = slugs.filter((slug, index) => slugs.indexOf(slug) !== index);
    expect(repeated).toEqual([]);
    const known = new Set(slugs);
    const broken = articles.flatMap((a) => a.relatedSlugs.filter((s) => !known.has(s)).map((s) => `${a.slug} -> ${s}`));
    expect(broken).toEqual([]);
  });

  it('the two addresses old links used redirect to an article that exists', async () => {
    const redirects = (await nextConfig.redirects!()).filter((r) => r.source.startsWith('/blog/'));
    expect(redirects.map((r) => r.source)).toEqual([
      '/blog/ev-tyre-fitting-scotland',
      '/blog/mobile-tyre-fitting-stirling-central-scotland',
    ]);
    const known = new Set(articles.map((a) => `/blog/${a.slug}`));
    for (const r of redirects) {
      expect(r.permanent, r.source).toBe(true);
      expect(known.has(r.destination), r.destination).toBe(true);
      // a redirect is checked before the page, so it must never sit on a real article
      expect(known.has(r.source), r.source).toBe(false);
    }
  });

  it('a TPMS reset is not charged for, as the pages say', () => {
    // The engine can add a TPMS line, but only for a selection flagged requiresTpms.
    // Nothing in the booking flows sets the flag, so "TPMS reset included" is what
    // is charged. If an add-on is ever built, this fails: change the copy with it.
    expect(line(quote({}), 'TPMS')).toBeUndefined();
    for (const file of [
      'components/booking/StepPricing.tsx',
      'components/booking/StepTyreSelection.tsx',
      'tyre-rescue/src/booking-screen.tsx',
    ]) {
      expect(read(file), file).not.toMatch(/requiresTpms\s*[:=]\s*true/);
    }
    expect(read('lib/content/faq.ts')).not.toMatch(/add-on during booking/);
  });

  it('no figure of ours is typed next to our name in the source', () => {
    expect(source).not.toMatch(/Tyre Rescue (charges|costs)[^\n]{0,40}£\d/);
  });
});
