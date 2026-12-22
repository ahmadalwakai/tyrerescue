import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load, type CheerioAPI } from 'cheerio';
import { describe, expect, it, vi } from 'vitest';
import ServiceCityPage, { generateMetadata as cityMetadata } from '@/app/(public)/[service]/[city]/page';
import ServiceAreaPage, { generateMetadata as areaMetadata } from '@/app/(public)/[service]/[city]/[area]/page';
import { services } from '@/lib/areas';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import { cities } from '@/lib/cities';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { buildWhatsAppHref } from '@/lib/contact/whatsapp-options';
import { RESPONSE_TIMES, availabilityTag, responseTimeForCity } from '@/lib/seo/response-time';
import { getServiceCityFaqs } from '@/lib/content/serviceCityFaq';

// Keep the actual page, FAQ generation and content components in the render.
// Only styling primitives and unrelated navigation are replaced for this SSR test.
vi.mock('@chakra-ui/react', async () => {
  const { createElement: element } = await import('react');
  const primitive = (fallback: string) => ({ as, children, id, ...props }: {
    as?: string; children?: ReactNode; id?: string; [key: string]: unknown;
  }) => element(as ?? fallback, {
    id,
    ...(props['aria-labelledby'] ? { 'aria-labelledby': props['aria-labelledby'] } : {}),
    ...(props.href ? { href: props.href } : {}),
  }, children);
  return {
    Box: primitive('div'), Container: primitive('div'), Text: primitive('p'),
    Flex: primitive('div'), SimpleGrid: primitive('div'), Link: primitive('a'),
  };
});
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => createElement('a', { href }, children),
}));
vi.mock('@/components/ui/Nav', () => ({ Nav: () => null }));
vi.mock('@/components/ui/Footer', () => ({ Footer: () => null }));
vi.mock('@/components/ui/Breadcrumbs', () => ({ Breadcrumbs: () => null }));
vi.mock('@/lib/analytics/gtag', () => ({
  event: () => undefined,
  trackBookingStart: () => undefined,
  trackCallClick: () => undefined,
  trackWhatsAppClick: () => undefined,
}));

type FaqSchema = {
  '@type': string;
  mainEntity: { name: string; acceptedAnswer: { text: string } }[];
};

function readRenderedFaq(html: string) {
  const $ = load(html);
  const schemas = $('script[type="application/ld+json"]').toArray()
    .map((node) => JSON.parse($(node).html() ?? '{}') as FaqSchema);
  const faq = schemas.find((schema) => schema['@type'] === 'FAQPage');
  expect(faq).toBeDefined();
  return { $, faq: faq! };
}

describe('service SEO metadata', () => {
  it('gives every service-city route a single brand, price and current response time', async () => {
    for (const service of services) {
      for (const city of cities) {
        const metadata = await cityMetadata({ params: Promise.resolve({ service: service.slug, city: city.slug }) });
        expect(metadata.title).toEqual({ absolute: expect.any(String) });
        const title = (metadata.title as { absolute: string }).absolute;
        expect(title.match(/Tyre Rescue/g)).toHaveLength(1);
        expect(title).toContain(city.name);
        expect(metadata.description?.split(service.priceFrom)).toHaveLength(2);
        const rt = responseTimeForCity(city.slug);
        expect(metadata.description).toContain(`${rt.tagline}.`);
        expect(title).toContain(`| ${availabilityTag(rt)} |`);
        expect(metadata.description).not.toContain('0141');
        expect(metadata.description!.length).toBeLessThan(180);
      }
    }
  });

  it.each(services)('keeps $slug Govan metadata concise and specific', async (service) => {
    const metadata = await areaMetadata({ params: Promise.resolve({ service: service.slug, city: 'glasgow', area: 'govan' }) });
    const title = (metadata.title as { absolute: string }).absolute;
    expect(title.match(/Tyre Rescue/g)).toHaveLength(1);
    expect(title).toContain('Govan G51');
    expect(metadata.description).toContain('Govan, Glasgow (G51)');
    expect(metadata.description).toContain(`${RESPONSE_TIMES.glasgow.tagline}.`);
    expect(metadata.description).toContain('Available 24/7');
    expect(metadata.description!.length).toBeLessThanOrEqual(160);
    expect(metadata.openGraph?.description).toBe(metadata.description);
    expect(metadata.alternates?.canonical).toBe(`https://www.tyrerescue.uk/${service.slug}/glasgow/govan`);
  });

  it('does not generate indexable metadata for an unknown route', async () => {
    expect(await cityMetadata({ params: Promise.resolve({ service: 'unknown-service', city: 'glasgow' }) })).toEqual({});
    expect(await areaMetadata({ params: Promise.resolve({ service: 'puncture-repair', city: 'glasgow', area: 'unknown-area' }) })).toEqual({});
    // Merged services: next.config.ts redirects their URLs before this route runs.
    expect(await cityMetadata({ params: Promise.resolve({ service: 'tyre-repair', city: 'glasgow' }) })).toEqual({});
    expect(await areaMetadata({ params: Promise.resolve({ service: 'tyre-fitting', city: 'glasgow', area: 'govan' }) })).toEqual({});
  });
});

describe('visible and structured service FAQs', () => {
  it('uses the configured service price when no optional price is supplied', () => {
    for (const service of services) {
      expect(getServiceCityFaqs(service.slug, 'Glasgow'))
        .toEqual(getServiceCityFaqs(service.slug, 'Glasgow', service.priceFrom));
    }
  });

  it.each(services)('shows every $slug area FAQ with the exact structured answer', async (service) => {
    const tree = await ServiceAreaPage({ params: Promise.resolve({ service: service.slug, city: 'glasgow', area: 'govan' }) });
    const { $, faq } = readRenderedFaq(renderToStaticMarkup(tree));
    const section = $('section[aria-labelledby="area-faq-heading"]');
    expect(section.find('h2#area-faq-heading')).toHaveLength(1);
    const entries = section.find('details').toArray();
    expect(entries).toHaveLength(faq.mainEntity.length);
    expect(entries.length).toBeGreaterThanOrEqual(4);
    entries.forEach((entry, index) => {
      expect($(entry).find('summary').text()).toBe(faq.mainEntity[index].name);
      expect($(entry).find('p').text()).toBe(faq.mainEntity[index].acceptedAnswer.text);
    });
    expect(section.text()).not.toMatch(/starts from (Fitting|Callout|Repair) from/);
  });

  it.each(services)('keeps every $slug city FAQ visible without duplicating the price wording', async (service) => {
    const tree = await ServiceCityPage({ params: Promise.resolve({ service: service.slug, city: 'glasgow' }) });
    const { $, faq } = readRenderedFaq(renderToStaticMarkup(tree));
    for (const item of faq.mainEntity) {
      expect($('h3').toArray().some((node) => $(node).text() === item.name)).toBe(true);
      expect($('p').toArray().some((node) => $(node).text() === item.acceptedAnswer.text)).toBe(true);
    }
    const priceAnswer = faq.mainEntity[0].acceptedAnswer.text;
    expect(priceAnswer.split(service.priceFrom)).toHaveLength(2);
    expect(priceAnswer).not.toMatch(/starts from (Fitting|Callout|Repair) from/);
    expect(priceAnswer).not.toContain('tyre price plus the cost');
  });
});

describe('city hub and area page actions', () => {
  const TEL = `tel:${BUSINESS_PHONE_TEL}`;
  // The shared Book and Call pair, and the shared bar for phones, as they mark themselves.
  const PAIR = '[data-lead][data-size]';
  const BAR = '.sticky-cta-bar';
  const urgentServices = services.filter((service) => service.slug === 'emergency-tyre-fitting' || service.slug === 'puncture-repair');
  const scheduledServices = services.filter((service) => !urgentServices.includes(service));

  const renderCity = async (service: string, city: string) =>
    load(renderToStaticMarkup(await ServiceCityPage({ params: Promise.resolve({ service, city }) })));
  const renderArea = async (service: string, city: string, area: string) =>
    load(renderToStaticMarkup(await ServiceAreaPage({ params: Promise.resolve({ service, city, area }) })));

  const hrefsIn = ($: CheerioAPI, scope: string) =>
    $(scope).find('a[href]').toArray().map((link) => $(link).attr('href'));
  /** The links that book, call or open WhatsApp, in page order. */
  const actionLinks = ($: CheerioAPI) => $('a[href]').toArray()
    .map((link) => ({ href: $(link).attr('href') ?? '', text: $(link).text().replace(/\s+/g, ' ').trim() }))
    .filter(({ href }) => /^(?:tel:|https:\/\/wa\.me\/|\/book(?:[/?#]|$)|\/emergency(?:[/?#]|$))/.test(href));

  it('treats the emergency and puncture hubs as the ones for urgent help', () => {
    expect(urgentServices.map((service) => service.slug)).toEqual(['emergency-tyre-fitting', 'puncture-repair']);
    expect(scheduledServices.map((service) => service.slug)).toEqual(['mobile-tyre-fitting']);
  });

  it.each(urgentServices)('opens every $slug hub with Book and Call, and adds one bar for phones', async (service) => {
    for (const city of cities) {
      const $ = await renderCity(service.slug, city.slug);
      const message = `Hi, I need ${service.name.toLowerCase()} in ${city.name}.`;

      // The pair sits in the hero: after the h1 and before the first section heading.
      expect($(PAIR), city.slug).toHaveLength(1);
      expect($(`h1, h2, ${PAIR}`).toArray().findIndex((node) => $(node).is(PAIR)), city.slug).toBe(1);
      expect(hrefsIn($, PAIR), city.slug).toEqual([EMERGENCY_BOOKING_HREF, TEL, buildWhatsAppHref(message)]);
      expect($(PAIR).text(), city.slug).toContain(BUSINESS_PHONE_DISPLAY);

      expect($(BAR), city.slug).toHaveLength(1);
      expect(hrefsIn($, BAR), city.slug).toEqual([EMERGENCY_BOOKING_HREF, TEL]);

      // No Book button opens the service chooser or another landing page first.
      const actions = actionLinks($);
      expect(actions.filter(({ href }) => href.startsWith('/')).map(({ href }) => href), city.slug)
        .toEqual([EMERGENCY_BOOKING_HREF, EMERGENCY_BOOKING_HREF, EMERGENCY_BOOKING_HREF, EMERGENCY_BOOKING_HREF]);
      const texts = actions.map(({ text }) => text);
      for (const replaced of ['EMERGENCY CALLOUT', 'SCHEDULE A FITTING', 'WHATSAPP US']) {
        expect(texts, city.slug).not.toContain(replaced);
      }
      expect(texts, city.slug)
        .toEqual(expect.arrayContaining(['BOOK NOW', `CALL ${BUSINESS_PHONE_DISPLAY}`, 'CALL NOW', 'BOOK ONLINE']));
    }
  });

  it.each(scheduledServices)('keeps the four hero buttons on every $slug hub', async (service) => {
    for (const city of cities) {
      const $ = await renderCity(service.slug, city.slug);
      expect($(PAIR), city.slug).toHaveLength(0);
      expect($(BAR), city.slug).toHaveLength(0);
      expect(actionLinks($), city.slug).toEqual([
        { href: TEL, text: 'CALL NOW' },
        { href: EMERGENCY_BOOKING_HREF, text: 'EMERGENCY CALLOUT' },
        { href: '/book', text: 'SCHEDULE A FITTING' },
        { href: buildWhatsAppHref(`Hi, I need ${service.name.toLowerCase()} in ${city.name}.`), text: 'WHATSAPP US' },
        { href: '/book', text: 'BOOK NOW' },
        { href: TEL, text: `CALL ${BUSINESS_PHONE_DISPLAY}` },
        { href: TEL, text: 'CALL NOW' },
        { href: '/book', text: 'BOOK ONLINE' },
      ]);
    }
  });

  it.each(services)('sends the emergency button of the $slug Govan page straight to the booking wizard', async (service) => {
    const $ = await renderArea(service.slug, 'glasgow', 'govan');
    expect($(BAR)).toHaveLength(0);
    expect(actionLinks($)).toEqual([
      { href: TEL, text: 'CALL NOW' },
      { href: EMERGENCY_BOOKING_HREF, text: 'EMERGENCY CALLOUT' },
      { href: '/book', text: 'SCHEDULE A FITTING' },
      { href: buildWhatsAppHref(`Hi, I need ${service.name.toLowerCase()} in Govan, Glasgow.`), text: 'WHATSAPP US' },
      { href: '/book', text: 'BOOK NOW' },
      { href: TEL, text: `CALL ${BUSINESS_PHONE_DISPLAY}` },
      { href: TEL, text: 'CALL NOW' },
      { href: '/book', text: 'BOOK ONLINE' },
    ]);
  });

  it.each(services)('shows the number in each $slug call link in an element of its own', async (service) => {
    for (const $ of [await renderCity(service.slug, 'glasgow'), await renderArea(service.slug, 'glasgow', 'govan')]) {
      const callLinks = $('a[href^="tel:"]').toArray();
      expect(callLinks.every((link) => $(link).attr('href') === TEL)).toBe(true);

      const showingNumber = callLinks.filter((link) => $(link).text().includes(BUSINESS_PHONE_DISPLAY));
      expect(showingNumber.length).toBeGreaterThan(0);
      for (const link of showingNumber) {
        // Call tracking swaps the digits only in an element that holds nothing but the number.
        const alone = $(link).find('*').toArray().filter((node) => {
          const contents = $(node).contents().toArray();
          return contents.length === 1 && contents[0].type === 'text' && $(node).text() === BUSINESS_PHONE_DISPLAY;
        });
        expect(alone, $(link).text()).toHaveLength(1);
      }
    }
  });
});
