import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cities } from '@/lib/cities';
import { articles } from '@/lib/blog/articles';
import { competitors } from '@/lib/data/competitors';
import { faqItems } from '@/lib/content/faq';
import { getServiceCityFaqs } from '@/lib/content/serviceCityFaq';
import {
  RESPONSE_TIMES,
  ROUND_THE_CLOCK_AREA,
  availabilityTag,
  outOfHoursAnswer,
  responseRegionForCity,
  responseRegionForPostcode,
  responseTimeForCity,
  responseTimeForCityName,
  responseTimeForPlace,
  type ResponseRegion,
} from '@/lib/seo/response-time';

// The owner's decisions of 16 Dec 2026, city by city.
const EXPECTED: Record<ResponseRegion, string[]> = {
  glasgow: ['glasgow', 'paisley', 'hamilton', 'motherwell', 'east-kilbride', 'cumbernauld', 'greenock'],
  central: ['edinburgh', 'livingston', 'falkirk', 'stirling', 'kirkcaldy', 'dunfermline', 'east-lothian'],
  southwest: ['kilmarnock', 'ayr', 'irvine', 'dumfries', 'galashiels'],
  northeast: ['dundee', 'perth', 'st-andrews', 'arbroath', 'pitlochry', 'aberdeen'],
  highlands: ['inverness', 'dingwall', 'elgin', 'fort-william', 'oban', 'wick', 'isle-of-skye'],
  islands: ['stornoway', 'lerwick'],
};

describe('response times by region', () => {
  it('puts every service city in the region the owner agreed', () => {
    for (const [region, slugs] of Object.entries(EXPECTED)) {
      for (const slug of slugs) expect(responseRegionForCity(slug), slug).toBe(region);
    }
    for (const city of cities) {
      expect(responseRegionForCity(city.slug), city.slug).toBeDefined();
      expect(responseTimeForCityName(city.name).region, city.name).toBe(responseRegionForCity(city.slug));
    }
  });

  it('uses the agreed figures and keeps 24/7 to Glasgow and the Central Belt', () => {
    expect(RESPONSE_TIMES.glasgow.label).toBe('30–60 minutes');
    expect(RESPONSE_TIMES.central.label).toBe('60–90 minutes');
    expect(RESPONSE_TIMES.southwest.label).toBe('1–2 hours');
    expect(RESPONSE_TIMES.northeast.label).toBe('2–3 hours');
    expect(RESPONSE_TIMES.highlands.label).toBe('the same day');
    // The owner, 19 Dec 2026: the ferry islands are reached within 24 hours.
    expect(RESPONSE_TIMES.islands.label).toBe('within 24 hours');
    expect(RESPONSE_TIMES.islands.tagline).toBe('Pre-booked, within 24 hours');
    const roundTheClock = Object.values(RESPONSE_TIMES).filter((rt) => rt.roundTheClock).map((rt) => rt.region);
    expect(roundTheClock).toEqual(['glasgow', 'central']);
    expect(ROUND_THE_CLOCK_AREA).toBe('Glasgow and the Central Belt');
    expect(availabilityTag(RESPONSE_TIMES.highlands)).toBe('Same Day');
    expect(availabilityTag(RESPONSE_TIMES.islands)).toBe('Pre-Booked');
    expect(outOfHoursAnswer('Inverness', RESPONSE_TIMES.highlands)).toContain('by arrangement');
    expect(outOfHoursAnswer('Lerwick', RESPONSE_TIMES.islands)).toContain('a fitter reaches you within 24 hours');
  });

  it.each([
    ['G31 1PD', 'glasgow'], ['ML3', 'glasgow'], ['PA3', 'glasgow'], ['PA34', 'highlands'], ['PA75', 'islands'],
    ['PA20', 'islands'], ['EH12', 'central'], ['FK8', 'central'], ['KY1', 'central'], ['KY16', 'northeast'],
    ['KA7', 'southwest'], ['KA27', 'islands'], ['DG1', 'southwest'], ['TD1', 'southwest'], ['DD1', 'northeast'],
    ['AB10', 'northeast'], ['PH1', 'northeast'], ['PH33', 'highlands'], ['PH42', 'islands'], ['IV1', 'highlands'],
    ['KW1', 'highlands'], ['KW15', 'islands'], ['HS1', 'islands'], ['ZE1', 'islands'],
    ['EH45', 'southwest'], ['EH44', 'southwest'], ['EH42', 'central'], ['FK17', 'central'], ['FK21', 'northeast'],
    ['KY10', 'northeast'], ['KY15', 'northeast'], ['KY8', 'central'],
  ])('maps postcode %s to %s', (postcode, region) => {
    expect(responseRegionForPostcode(postcode)).toBe(region);
  });

  it('lets an area postcode win over its city', () => {
    expect(responseTimeForPlace({ postcode: 'PA75', citySlug: 'oban' }).region).toBe('islands');
    expect(responseTimeForPlace({ citySlug: 'oban' }).region).toBe('highlands');
    expect(responseTimeForCity('not-a-city').region).toBe('glasgow');
  });
});

describe('response-time copy', () => {
  const pages = JSON.stringify([articles, competitors, faqItems]);

  it('no longer promises 10–15 minutes anywhere', () => {
    expect(pages).not.toMatch(/10[–-]15[ -]min/);
  });

  it('leaves no unfilled template placeholders in the copy', () => {
    expect(pages).not.toContain('${');
  });

  it('keeps the 24-hour page from promising 24/7 fitters across all of Scotland', () => {
    const source = readFileSync(join(process.cwd(), 'app/(public)/24-hour-tyre-fitting/page.tsx'), 'utf8');
    expect(source).not.toMatch(/24 hours a day,[\s\S]{0,80}across all of Scotland/);
    expect(source).not.toMatch(/Available right now — 24\/7/);
  });

  it('answers the night question honestly for each city', () => {
    for (const city of cities) {
      const rt = responseTimeForCity(city.slug);
      const night = getServiceCityFaqs('mobile-tyre-fitting', city.name)
        .find((faq) => faq.question.includes('at night'))!;
      if (rt.roundTheClock) expect(night.answer, city.slug).toContain('24 hours a day');
      else expect(night.answer, city.slug).not.toMatch(/24 hours a day|24\/7/);
    }
  });
});
