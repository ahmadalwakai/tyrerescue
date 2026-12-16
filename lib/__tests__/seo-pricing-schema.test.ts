import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { load } from 'cheerio';
import CityPricePage, { generateMetadata } from '@/app/(public)/mobile-tyre-fitting-price/[city]/page';
import { getBusinessId, getLocalBusinessSchema, getServiceOffer } from '@/lib/seo/schemas';
import { getCityPriceData, priceCitySlugs } from '@/lib/seo/cities';
import { cityContent } from '@/lib/data/cityContent';
import { WORKSHOP_ADDRESS, WORKSHOP_ADDRESS_LABEL } from '@/lib/config/business-contact';
import { SERVICE_PRICING, gbp } from '@/lib/pricing';
import { responseTimeForCity } from '@/lib/seo/response-time';

// The booking widget has its own coverage. Here the real server page is rendered
// to compare the public price/FAQ content with its emitted structured data.
vi.mock('@/app/(public)/mobile-tyre-fitting-price/[city]/CityQuoteWidget', () => ({
  CityQuoteWidget: () => null,
}));

describe('SEO service offer prices', () => {
  it.each([
    ['mobile-tyre-fitting', 47, 'travel to you starts at £24'],
    ['tyre-fitting', 47, 'per tyre'],
    ['emergency-tyre-fitting', 96.6, 'charged separately'],
    ['tyre-repair', 49, 'repairable'],
    ['puncture-repair', 49, 'travel to you starts at £24'],
  ])('publishes a numeric fee with its conditions for %s', (slug, fee, condition) => {
    const offer = getServiceOffer({
      serviceSlug: String(slug),
      serviceName: 'Tyre service',
      url: `https://www.tyrerescue.uk/${slug}/glasgow`,
      // A display label is deliberately not a source for the machine price.
      fallbackDescription: 'A marketing label containing £999 is not a numeric price',
    });

    expect(offer.price).toBe(fee);
    expect(typeof offer.price).toBe('number');
    expect(offer.priceCurrency).toBe('GBP');
    expect(offer.description).toContain(condition);
    expect(offer.description).not.toContain('£999');
  });

  it('omits a numeric price for an unrecognised service instead of guessing', () => {
    const offer = getServiceOffer({
      serviceSlug: 'unconfigured-service',
      serviceName: 'Unconfigured service', url: 'https://www.tyrerescue.uk/example',
      fallbackDescription: 'Request a quote',
    });
    expect(offer).not.toHaveProperty('price');
    expect(offer.description).toBe('Request a quote');
  });
});

describe('City price pages', () => {
  it.each(priceCitySlugs)('keeps %s fees, FAQ and canonical consistent', async (slug) => {
    const params = Promise.resolve({ city: slug });
    const metadata = await generateMetadata({ params });
    const $ = load(renderToStaticMarkup(await CityPricePage({ params })));
    const city = getCityPriceData(slug)!;
    const title = metadata.title as { absolute: string };

    expect(title.absolute).toBe(`Mobile Tyre Fitting ${city.name} Prices | Tyre Rescue`);
    expect(title.absolute.match(/Tyre Rescue/g)).toHaveLength(1);
    expect(metadata.alternates?.canonical).toBe(`https://www.tyrerescue.uk/mobile-tyre-fitting-${slug}-price`);
    expect(metadata.description).toContain(`A fitting visit from ${gbp(SERVICE_PRICING.fitting.from)} plus tyre cost`);
    expect(metadata.description).toContain(`callout from ${gbp(SERVICE_PRICING.emergency.from)} plus tyre`);
    expect(metadata.description).not.toMatch(/£45|£65|£90/);

    const rows = $('tbody tr').map((_, row) => $(row).text()).get();
    expect(rows[0]).toContain(`From ${gbp(SERVICE_PRICING.fitting.from)}`);
    expect(rows[0]).toContain('charged separately');
    expect(rows[1]).toContain('Quote by size and brand');
    expect(rows[2]).toContain(`From ${gbp(SERVICE_PRICING.emergency.from)}`);
    expect(rows[2]).toContain('charged separately');
    expect(rows[3]).toContain(`From ${gbp(SERVICE_PRICING.punctureRepair.from)}`);
    expect($('main').text()).toContain('rises with the distance our fitter travels');
    expect($('main').text()).not.toMatch(/VAT not applicable|all including fitting|£45|£65|£90/);

    const structured = $('script[type="application/ld+json"]').toArray()
      .map((node) => JSON.parse($(node).text()));
    const faqSchema = structured.find((schema) => schema['@type'] === 'FAQPage');
    const visibleFaq = $('details').toArray().map((node) => ({
      question: $(node).find('summary').text().trim(),
      answer: $(node).find('p').text().trim(),
    }));
    expect(faqSchema.mainEntity.map((question: {
      name: string; acceptedAnswer: { text: string };
    }) => ({ question: question.name, answer: question.acceptedAnswer.text }))).toEqual(visibleFaq);
    expect(visibleFaq[1].answer).toContain(responseTimeForCity(slug).sentence);

    // The business is described once, site-wide, in the root layout. The city
    // page must not publish a second copy with a one-city service area.
    expect(structured.some((schema) => schema['@id'] === getBusinessId())).toBe(false);
    const service = structured.find((schema) => schema['@type'] === 'Service');
    expect(service.provider['@id']).toBe(getBusinessId());
    // As live: the fees sit on the one business node; the service adds no price of its own.
    expect(service.offers).toBeUndefined();
  });

  it('uses the existing configured Glasgow service location throughout the city copy', () => {
    expect(WORKSHOP_ADDRESS).toEqual({
      streetAddress: '3, 10 Gateside St', addressLocality: 'Glasgow',
      postalCode: 'G31 1PD', addressRegion: 'Scotland', addressCountry: 'GB',
    });
    expect(getLocalBusinessSchema().address).toEqual({ '@type': 'PostalAddress', ...WORKSHOP_ADDRESS });
    expect(getCityPriceData('glasgow')?.description).toContain(WORKSHOP_ADDRESS_LABEL);
    expect(cityContent.glasgow.uniqueIntro).toContain(WORKSHOP_ADDRESS_LABEL);
    expect(cityContent.glasgow.uniqueBody).toContain(WORKSHOP_ADDRESS_LABEL);
    expect(getCityPriceData('glasgow')?.description).not.toContain('Duke Street');
  });
});
