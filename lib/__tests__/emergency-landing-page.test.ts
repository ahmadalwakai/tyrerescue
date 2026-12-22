import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { load, type Cheerio, type CheerioAPI } from 'cheerio';
import type { Element as DomElement } from 'domhandler';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmergencyActions } from '@/components/conversion/EmergencyActions';
import { StickyMobileEmergencyBar } from '@/components/conversion/StickyMobileEmergencyBar';
import { EMERGENCY_PAGE_FAQS } from '@/components/marketing/emergency-faq-data';
import {
  EMERGENCY_LANDING_WHATSAPP_MESSAGE,
  EmergencyStickyCta,
} from '@/components/marketing/EmergencyStickyCta';
import { EmergencyTyreLanding } from '@/components/marketing/EmergencyTyreLanding';
import { trackCallClick } from '@/lib/analytics/gtag';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import {
  BUSINESS_PHONE_DISPLAY,
  BUSINESS_PHONE_TEL,
  WORKSHOP_ADDRESS_LABEL,
} from '@/lib/config/business-contact';
import { buildWhatsAppHref } from '@/lib/contact/whatsapp-options';
import { RESPONSE_TIMES } from '@/lib/seo/response-time';
import { system } from '@/lib/theme';

vi.mock('@/lib/analytics/gtag', () => ({
  event: vi.fn(),
  trackBookingStart: vi.fn(),
  trackCallClick: vi.fn(),
  trackWhatsAppClick: vi.fn(),
}));

// The footer links go through next/link. A plain anchor keeps this test off the router.
vi.mock('next/link', async () => {
  const { createElement: element } = await import('react');
  return {
    default: ({ href, className, children }: { href: string; className?: string; children?: ReactNode }) =>
      element('a', { href, className }, children),
  };
});

const root = process.cwd();

function readSource(relativePath: string): string {
  return readFileSync(join(root, relativePath), 'utf8');
}

const LANDING = 'components/marketing/EmergencyTyreLanding.tsx';
const CTA = 'components/marketing/EmergencyStickyCta.tsx';
const PAGE = 'app/(public)/emergency-tyre-fitting-near-me/page.tsx';

const landingSource = readSource(LANDING);
const ctaSource = readSource(CTA);
const ownSources = [
  [LANDING, landingSource],
  [CTA, ctaSource],
] as const;

/** The part of a source file from one marker up to the next. Both markers must be there. */
function between(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  expect(start, `missing marker: ${from}`).toBeGreaterThanOrEqual(0);
  expect(end, `missing marker: ${to}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

// Read inside the tests, so a missing marker fails the test that needs it and no other.
const heroSource = () =>
  between(
    landingSource,
    'aria-label="Emergency tyre fitting — contact"',
    'aria-label="Estimated response times by area"',
  );
const bottomSource = () =>
  between(landingSource, 'aria-label="Contact for emergency tyre help"', 'as="footer"');
const footerSource = () => between(landingSource, 'as="footer"', '<StickyMobileEmergencyBar');

const GLASGOW = RESPONSE_TIMES.glasgow;
const PHONE_DISPLAY: string = BUSINESS_PHONE_DISPLAY;
const PHONE_HREF = `tel:${BUSINESS_PHONE_TEL}`;
const RESPONSE_LINE = `${GLASGOW.areaLabel}: usually ${GLASGOW.short}. Phone line open 24/7.`;
const PAYMENT_SENTENCE =
  'You know the price before any work starts. Online bookings are paid securely when you book.';

const LANDING_PROPS = {
  phoneDisplay: PHONE_DISPLAY,
  phoneHref: PHONE_HREF,
  serviceAreas: [
    { name: 'Glasgow', href: '/emergency-tyre-fitting/glasgow' },
    { name: 'Paisley', href: '/emergency-tyre-fitting/paisley' },
  ],
  faqs: EMERGENCY_PAGE_FAQS,
};

afterEach(() => {
  vi.mocked(trackCallClick).mockReset();
});

// ── Reading a component's own element tree ──
// Neither component uses hooks, so calling it gives the elements it returns, props and
// handlers included. The components inside it are not rendered.

type TreeProps = { children?: ReactNode; [key: string]: unknown };

function elementsIn(node: ReactNode): ReactElement<TreeProps>[] {
  if (Array.isArray(node)) return node.flatMap(elementsIn);
  if (!isValidElement<TreeProps>(node)) return [];
  return [node, ...elementsIn(node.props.children)];
}

const ctaTree = (props: Parameters<typeof EmergencyStickyCta>[0]) => elementsIn(EmergencyStickyCta(props));
const landingRoot = () => EmergencyTyreLanding(LANDING_PROPS) as ReactElement<TreeProps>;

// ── Rendering the whole landing ──

function renderLanding(): CheerioAPI {
  // The provider's props type asks for children, which createElement takes as its last argument.
  const provider = { value: system } as Parameters<typeof ChakraProvider>[0];
  const $ = load(
    renderToStaticMarkup(
      createElement(ChakraProvider, provider, createElement(EmergencyTyreLanding, LANDING_PROPS)),
    ),
  );
  // Rendered without the app's style cache, Chakra writes a style element beside each
  // element. They are not part of the page's structure or text.
  $('style').remove();
  return $;
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The elements under a node whose whole content is one text node reading exactly this. */
function textOnlyElements($: CheerioAPI, scope: Cheerio<DomElement>, text: string) {
  return scope
    .find('*')
    .toArray()
    .filter((node) => {
      const contents = $(node).contents().toArray();
      return contents.length === 1 && contents[0].type === 'text' && $(node).text() === text;
    });
}

// Built from a code point, so this file itself holds no pound sign next to a number.
const POUND_THEN_DIGIT = new RegExp('(?:\\u00a3|&pound;|&#163;)\\s*\\d');
const TYPED_TIME = /\d\s*(?:–|-|to)\s*\d+\s*-?\s*(?:min|hour|hr)|\b\d+\s*-?\s*(?:mins?|minutes?|hours?|hrs?)\b/i;
const CALL_BACK_OR_RATING = /\bcall[\s-]?backs?\b|\brated\b|\bratings?\b|\bstars?\b|\breviews?\b/i;
const LIMITED_PHONE_HOURS = /phone support is available 8\s?am|we (?:only )?operate from 8\s?am|lines (?:are )?open 8\s?am/i;

describe('emergency landing: the Book and Call pair (EmergencyStickyCta)', () => {
  it('renders the shared pair, Book first, labelled as the hero by default', () => {
    const actions = ctaTree({ phoneDisplay: PHONE_DISPLAY, phoneHref: PHONE_HREF }).filter(
      (element) => element.type === EmergencyActions,
    );

    expect(actions).toHaveLength(1);
    expect(actions[0].props).toMatchObject({
      source: 'emergency_landing_hero',
      size: 'hero',
      phoneDisplay: PHONE_DISPLAY,
      phoneHref: PHONE_HREF,
      whatsappMessage: EMERGENCY_LANDING_WHATSAPP_MESSAGE,
    });
    // Left to the shared defaults: Book is the orange action and opens the emergency wizard.
    expect(actions[0].props.lead).toBeUndefined();
    expect(actions[0].props.bookHref).toBeUndefined();
  });

  it('passes its source and size on to the pair', () => {
    const actions = ctaTree({
      phoneDisplay: PHONE_DISPLAY,
      phoneHref: PHONE_HREF,
      source: 'emergency_landing_bottom',
      size: 'compact',
    }).filter((element) => element.type === EmergencyActions);

    expect(actions).toHaveLength(1);
    expect(actions[0].props).toMatchObject({ source: 'emergency_landing_bottom', size: 'compact' });
  });

  it('has no link to /emergency, no bare /book link and no hand-built WhatsApp link', () => {
    expect(ctaSource).not.toMatch(/['"`]\/emergency\/?['"`]/);
    expect(ctaSource).not.toMatch(/['"`]\/book\/?['"`]/);
    expect(ctaSource).not.toContain('wa.me');
    expect(ctaSource).not.toContain('onChatClick');
  });

  it('no longer squeezes its buttons with a column flex basis', () => {
    expect(ctaSource).not.toContain('1 1 100%');
    expect(ctaSource).not.toMatch(/\bflex=/);
  });

  it('puts the Glasgow response time and the 24/7 phone line under the pair, from the shared constants', () => {
    expect(ctaSource).toContain('RESPONSE_TIMES.glasgow');
    expect(ctaSource).toMatch(/GLASGOW\.areaLabel/);
    expect(ctaSource).toMatch(/GLASGOW\.short/);
    expect(ctaSource).toContain('Phone line open 24/7.');
    expect(ctaSource).not.toContain('Availability confirmed when you contact us');
  });

  it('opens WhatsApp with a short Glasgow emergency message that carries no personal data', () => {
    expect(EMERGENCY_LANDING_WHATSAPP_MESSAGE).toMatch(/Glasgow/);
    expect(EMERGENCY_LANDING_WHATSAPP_MESSAGE).toMatch(/emergency tyre help/);
    expect(EMERGENCY_LANDING_WHATSAPP_MESSAGE.length).toBeLessThanOrEqual(100);
    expect(EMERGENCY_LANDING_WHATSAPP_MESSAGE).not.toMatch(/\d|@|\n/);
  });

  it('no longer claims that the floating contact bar covers this page', () => {
    expect(ctaSource).not.toContain('FloatingContactBar already');
    // The claim was wrong: that bar hides itself on every path starting like this page's.
    // If it ever stops, two fixed bars overlap on a phone.
    expect(readSource('components/ui/FloatingContactBar.tsx')).toMatch(
      /HIDDEN_PREFIXES = \[[^\]]*['"]\/emergency-tyre-fitting['"]/,
    );
  });
});

describe('emergency landing: structure (EmergencyTyreLanding)', () => {
  it('renders StickyMobileEmergencyBar once, as its last element, with the sticky label', () => {
    expect(landingSource).toContain('<StickyMobileEmergencyBar');

    const landing = landingRoot();
    const bars = elementsIn(landing).filter((element) => element.type === StickyMobileEmergencyBar);
    expect(bars).toHaveLength(1);
    expect(bars[0].props).toMatchObject({
      source: 'emergency_landing_sticky',
      phoneDisplay: PHONE_DISPLAY,
      phoneHref: PHONE_HREF,
    });

    const children = landing.props.children;
    expect(Array.isArray(children)).toBe(true);
    expect((children as ReactNode[]).at(-1)).toBe(bars[0]);
  });

  it('uses the pair twice: in the hero with the default label, and compact at the bottom', () => {
    const pairs = elementsIn(landingRoot()).filter((element) => element.type === EmergencyStickyCta);

    expect(pairs).toHaveLength(2);
    expect(pairs[0].props).toEqual({ phoneDisplay: PHONE_DISPLAY, phoneHref: PHONE_HREF });
    expect(pairs[1].props).toEqual({
      phoneDisplay: PHONE_DISPLAY,
      phoneHref: PHONE_HREF,
      source: 'emergency_landing_bottom',
      size: 'compact',
    });
  });

  it('keeps the section order and the two shared sections', () => {
    const order = [
      'aria-label="Emergency tyre fitting — contact"',
      'aria-label="Estimated response times by area"',
      'aria-label="How emergency tyre fitting works"',
      'aria-label="Service areas"',
      '<EmergencyServiceAreas areas={serviceAreas} />',
      'aria-label="Frequently asked questions"',
      '<EmergencyFaq faqs={faqs} />',
      'aria-label="Contact for emergency tyre help"',
      'as="footer"',
      '<StickyMobileEmergencyBar',
    ].map((marker) => [marker, landingSource.indexOf(marker)] as const);

    for (const [marker, index] of order) expect(index, marker).toBeGreaterThanOrEqual(0);
    const positions = order.map(([, index]) => index);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('gives the skip link its target and keeps the footer outside the main content', () => {
    const $ = renderLanding();

    expect($('main#main-content')).toHaveLength(1);
    expect($('main#main-content h1')).toHaveLength(1);
    expect($('footer')).toHaveLength(1);
    expect($('main footer')).toHaveLength(0);
  });

  it('adds no site navigation', () => {
    const $ = renderLanding();

    expect($('nav')).toHaveLength(0);
    expect($('header')).toHaveLength(0);
    expect(landingSource).not.toMatch(/components\/ui\/(?:Nav|Footer)/);
  });
});

describe('emergency landing: first screen', () => {
  it('keeps the heading that matches the ad, as the only h1', () => {
    const $ = renderLanding();

    expect($('h1')).toHaveLength(1);
    expect(squash($('h1').text())).toBe('Emergency Mobile Tyre Fitting Near You');
  });

  it('names Glasgow and its round-the-clock cover in the badge', () => {
    const $ = renderLanding();

    expect(GLASGOW.roundTheClock).toBe(true);
    expect(squash($('h1').prev().text())).toBe(`24/7 in ${GLASGOW.areaLabel}`);
  });

  it('follows the heading with one short paragraph that ends with the Glasgow response sentence', () => {
    const $ = renderLanding();
    const lead = squash($('h1').next().text());

    expect($('h1').next().is('p')).toBe(true);
    expect(lead.endsWith(GLASGOW.sentence)).toBe(true);
    expect(lead).toContain(GLASGOW.areaLabel);
    expect(lead.match(/[.?!](?=\s|$)/g)).toHaveLength(2);
    expect(lead.length).toBeLessThanOrEqual(140);
  });

  it('puts the badge, the heading, the paragraph, Book and Call in that order', () => {
    const $ = renderLanding();
    const hero = $('main section').first();
    const all = hero.find('*').toArray();
    const position = (selection: Cheerio<DomElement>) => all.indexOf(selection.get(0) as DomElement);

    const order = [
      position($('h1').prev()),
      position(hero.find('h1')),
      position($('h1').next()),
      position(hero.find(`a[href="${EMERGENCY_BOOKING_HREF}"]`)),
      position(hero.find(`a[href="${PHONE_HREF}"]`)),
      position(hero.find('a[href*="wa.me"]')),
      position(hero.find('ul')),
    ];

    for (const index of order) expect(index).toBeGreaterThanOrEqual(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  // A test cannot lay the page out. These are the values the first screen was measured with:
  // on a 360px wide phone the Call button ends about 383px down the page, and about 422px
  // down while the heading is still in a fallback font. The limit is 440px, because the
  // cookie banner and the sticky bar take the bottom of the screen. Measure again before
  // changing any of them.
  it('keeps the phone spacing and heading size the first screen was measured with', () => {
    const hero = heroSource();
    const heading = between(hero, 'as="h1"', 'Emergency Mobile Tyre Fitting Near You');

    expect(hero).toContain("pt={{ base: '16px', sm: '32px', md: '72px' }}");
    expect(hero).toContain("mb={{ base: '10px', md: '20px' }}");
    expect(heading).toContain("fontSize={{ base: 'clamp(30px, 10.5vw, 40px)', sm: '52px', md: '64px' }}");
    expect(heading).toContain('fontWeight="400"');
    expect(heading).toContain('lineHeight="1"');
    expect(heading).toContain("mb={{ base: '8px', md: '20px' }}");
    expect(hero).toContain("fontSize={{ base: '15px', md: '18px' }}");
    expect(hero).toContain("mb={{ base: '14px', md: '32px' }}");
  });

  it('is readable on first paint: nothing in the hero animates in or starts transparent', () => {
    expect(heroSource()).not.toMatch(/\banim\./);
    expect(heroSource()).not.toMatch(/animation|opacity|fadeUp|fadeIn/i);

    const $ = renderLanding();
    const styles = $('main section')
      .first()
      .find('[style]')
      .toArray()
      .map((node) => $(node).attr('style') ?? '');
    for (const style of styles) expect(style).not.toMatch(/animation|opacity/i);
  });

  it('uses no entrance animation anywhere in its own markup', () => {
    for (const [file, source] of ownSources) {
      expect(source, file).not.toMatch(/\banim\./);
      expect(source, file).not.toContain('@/lib/animations');
      expect(source, file).not.toMatch(/opacity/i);
    }
  });

  it('shows three or four trust items under the pair, with the workshop address', () => {
    const $ = renderLanding();
    const items = $('main section')
      .first()
      .find('ul > li')
      .toArray()
      .map((node) => squash($(node).text()));

    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.length).toBeLessThanOrEqual(4);
    expect(items.some((item) => item.includes(WORKSHOP_ADDRESS_LABEL))).toBe(true);
    for (const item of items) expect(item.length).toBeLessThanOrEqual(48);
    // The four bullets it replaced.
    expect(landingSource).not.toContain('TRUST_BULLETS');
    expect(landingSource).not.toContain('Help for flat tyres and roadside tyre issues');
  });
});

describe('emergency landing: links', () => {
  it('sends every Book button straight to the emergency wizard', () => {
    const $ = renderLanding();
    const bookHrefs = $('a[href^="/book"]')
      .toArray()
      .map((node) => $(node).attr('href'));

    // Hero, bottom section and sticky bar.
    expect(bookHrefs).toEqual([EMERGENCY_BOOKING_HREF, EMERGENCY_BOOKING_HREF, EMERGENCY_BOOKING_HREF]);
    expect($('a[href="/emergency"]')).toHaveLength(0);
    for (const [file, source] of ownSources) {
      expect(source, file).not.toMatch(/['"`]\/book\/?['"`]/);
      expect(source, file).not.toMatch(/['"`]\/emergency\/?['"`]/);
    }
  });

  it('keeps the number of every phone link in an element of its own', () => {
    const $ = renderLanding();
    const phoneLinks = $('a[href^="tel:"]').toArray();

    // Hero, bottom section, footer and sticky bar.
    expect(phoneLinks).toHaveLength(4);
    for (const link of phoneLinks) {
      expect($(link).attr('href')).toBe(PHONE_HREF);
      expect(textOnlyElements($, $(link), PHONE_DISPLAY)).toHaveLength(1);
    }
    expect(footerSource()).toContain('<span>{phoneDisplay}</span>');
  });

  it('builds both WhatsApp links with the shared helper and the landing message', () => {
    const $ = renderLanding();
    const whatsappHrefs = $('a[href*="wa.me"]')
      .toArray()
      .map((node) => $(node).attr('href'));
    const expected = buildWhatsAppHref(EMERGENCY_LANDING_WHATSAPP_MESSAGE);

    expect(whatsappHrefs).toEqual([expected, expected]);
    expect(landingSource).not.toContain('wa.me');
  });

  it('shows the Glasgow response line under both pairs', () => {
    const text = squash(renderLanding().root().text());

    expect(text.split(RESPONSE_LINE)).toHaveLength(3);
  });
});

describe('emergency landing: copy', () => {
  it('takes its Glasgow promises from the response-time constants', () => {
    expect(landingSource).toContain('RESPONSE_TIMES.glasgow');
    expect(landingSource).toMatch(/GLASGOW\.areaLabel/);
    expect(landingSource).toMatch(/GLASGOW\.sentence/);
    for (const [file, source] of ownSources) expect(source, file).not.toMatch(TYPED_TIME);
  });

  it('types no price', () => {
    for (const [file, source] of [...ownSources, [PAGE, readSource(PAGE)] as const]) {
      expect(source, file).not.toMatch(POUND_THEN_DIGIT);
    }
  });

  it('no longer says payment is taken after the work', () => {
    const text = squash(renderLanding().root().text());

    expect(landingSource).not.toContain('when the work is complete');
    expect(text).not.toMatch(/when the (?:work|job) is (?:complete|done)/i);
    expect(text).toContain(PAYMENT_SENTENCE);
    // What the site's own FAQ says about paying online.
    expect(readSource('lib/content/faq.ts')).toContain('Payment is taken at the time of booking.');
  });

  it('offers booking online as well as calling in step one and in the bottom section', () => {
    expect(landingSource).toContain("title: 'Book Online or Call'");
    expect(landingSource).not.toContain("title: 'Contact Us'");
    expect(bottomSource()).toMatch(/Book online or call us\./);
    expect(bottomSource()).toContain('source="emergency_landing_bottom"');
    expect(bottomSource()).toContain('size="compact"');
  });

  it('still says that all of Scotland is covered', () => {
    expect(landingSource).toContain('across all of Scotland');
  });

  it('offers no call back, makes no rating claim and never limits the phone hours', () => {
    for (const [file, source] of ownSources) {
      expect(source, file).not.toMatch(CALL_BACK_OR_RATING);
      expect(source, file).not.toMatch(LIMITED_PHONE_HOURS);
    }
  });
});

describe('emergency landing: identity footer', () => {
  it('shows the business name, the workshop address and the three policy links', () => {
    const $ = renderLanding();
    const footer = $('footer');

    expect(squash(footer.text())).toContain('Tyre Rescue');
    expect(squash(footer.text())).toContain(WORKSHOP_ADDRESS_LABEL);
    expect(footerSource()).toContain('{WORKSHOP_ADDRESS_LABEL}');
    expect(
      footer
        .find('a')
        .toArray()
        .map((node) => $(node).attr('href')),
    ).toEqual([PHONE_HREF, '/privacy-policy', '/terms-of-service', '/cookie-policy']);
  });

  it('tracks a tap on its phone number as a footer call', () => {
    const phoneLinks = elementsIn(landingRoot()).filter(
      (element) => element.props.href === PHONE_HREF && typeof element.props.onClick === 'function',
    );

    expect(phoneLinks).toHaveLength(1);
    (phoneLinks[0].props.onClick as () => void)();
    expect(trackCallClick).toHaveBeenCalledTimes(1);
    expect(trackCallClick).toHaveBeenCalledWith('emergency_landing_footer');
  });

  it('keeps its links tall enough to tap and clear of the cookie banner on wide screens', () => {
    // 14px above and below a 20px line: 48px.
    expect(footerSource()).toContain('lineHeight="20px"');
    expect(footerSource().match(/py="14px"/g)).toHaveLength(2);
    expect(footerSource()).toContain('var(--tr-cookie-h, 0px)');
    expect(footerSource().match(/_focusVisible=\{FOOTER_LINK_FOCUS\}/g)).toHaveLength(2);
  });
});

describe('emergency landing: the page file', () => {
  const pageSource = readSource(PAGE);

  it('keeps its metadata, canonical path and structured data', () => {
    const metadata = between(pageSource, 'export const metadata: Metadata = buildPageMetadata({', '});');
    const breadcrumb = between(pageSource, 'getBreadcrumbSchema([', '])}');

    expect(metadata).toContain("title: 'Emergency Mobile Tyre Fitting Near Me | Scotland',");
    expect(metadata).toContain("path: '/emergency-tyre-fitting-near-me',");
    expect(metadata).toContain(
      `'Flat tyre? Our mobile fitters come to your exact location anywhere in Scotland, 24/7 in Glasgow and the Central Belt. Call ${PHONE_DISPLAY}.',`,
    );
    expect(metadata).toContain(
      "socialTitle: 'Emergency Mobile Tyre Fitting Near Me | All of Scotland | Tyre Rescue',",
    );
    expect(pageSource).toContain('<JsonLd data={getEmergencyServiceSchema()} />');
    expect(breadcrumb).toContain("path: '/emergency-tyre-fitting-near-me',");
    expect(pageSource).toContain('<JsonLd data={getFAQSchema(EMERGENCY_PAGE_FAQS)} />');
  });

  it('hands the landing the business number, the service areas and the FAQs', () => {
    expect(pageSource).toContain('const PHONE_DISPLAY: string = BUSINESS_PHONE_DISPLAY;');
    expect(pageSource).toContain('const PHONE_HREF = `tel:${BUSINESS_PHONE_TEL}`;');
    expect(pageSource).toContain('phoneDisplay={PHONE_DISPLAY}');
    expect(pageSource).toContain('phoneHref={PHONE_HREF}');
    expect(pageSource).toContain('serviceAreas={SERVICE_AREAS}');
    expect(pageSource).toContain('faqs={EMERGENCY_PAGE_FAQS}');
  });
});
