import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load, type CheerioAPI } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmergencyActions, type EmergencyActionsProps } from '@/components/conversion/EmergencyActions';
import { EmergencyHero } from '@/components/marketing/EmergencyHero';
import {
  EMERGENCY_PHONE_DISPLAY,
  EMERGENCY_PHONE_HREF,
  EMERGENCY_RESPONSE_MINUTES,
  type ServiceArea,
} from '@/lib/ads/emergencyCampaign';
import { event, trackBookingStart, trackCallClick, trackWhatsAppClick } from '@/lib/analytics/gtag';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import { FALLBACK_WHATSAPP_MESSAGE, buildWhatsAppHref } from '@/lib/contact/whatsapp-options';
import {
  NATIONAL_RESPONSE_SHORT,
  RESPONSE_TIMES,
  availabilityTag,
  responseTimeForPlace,
} from '@/lib/seo/response-time';

vi.mock('@/lib/analytics/gtag', () => ({
  event: vi.fn(),
  trackBookingStart: vi.fn(),
  trackCallClick: vi.fn(),
  trackWhatsAppClick: vi.fn(),
}));

// The hero is laid out with Chakra. These checks read its words, order and links, not its styles.
vi.mock('@chakra-ui/react', async () => {
  const { createElement: element } = await import('react');
  const plain =
    (tag: string) =>
    ({ as, children }: { as?: string; children?: ReactNode }) =>
      element(as ?? tag, null, children);
  return {
    Box: plain('div'),
    Container: plain('div'),
    Flex: plain('div'),
    SimpleGrid: plain('div'),
    Text: plain('p'),
  };
});

afterEach(() => {
  vi.mocked(event).mockReset();
  vi.mocked(trackBookingStart).mockReset();
  vi.mocked(trackCallClick).mockReset();
  vi.mocked(trackWhatsAppClick).mockReset();
});

const ROOT = resolve(__dirname, '../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

const HERO = read('components/marketing/EmergencyHero.tsx');
const EMERGENCY_PAGE = 'app/(public)/emergency/page.tsx';
const EMERGENCY_AREA_PAGE = 'app/(public)/emergency-tyre-fitting/[city]/[area]/page.tsx';
const PUNCTURE_AREA_PAGE = 'app/(public)/puncture-repair/[city]/[area]/page.tsx';
const PAGES = [EMERGENCY_PAGE, EMERGENCY_AREA_PAGE, PUNCTURE_AREA_PAGE] as const;
const SECTIONS = [
  'components/marketing/EmergencyPricingSection.tsx',
  'components/marketing/EmergencyServiceCards.tsx',
  'components/marketing/EmergencyCoverageSection.tsx',
] as const;

type HeroProps = Parameters<typeof EmergencyHero>[0];

function place(citySlug: string, cityName: string, areaSlug: string, areaName: string, postcode: string): ServiceArea {
  return {
    citySlug,
    cityName,
    areaSlug,
    areaName,
    postcode,
    county: cityName,
    landmark: `${areaName} Cross`,
    responseMinutes: EMERGENCY_RESPONSE_MINUTES,
    emergencyPath: `/emergency-tyre-fitting/${citySlug}/${areaSlug}`,
    punctureRepairPath: `/puncture-repair/${citySlug}/${areaSlug}`,
  };
}

const GOVAN = place('glasgow', 'Glasgow', 'govan', 'Govan', 'G51');
const LOCHBOISDALE = place('stornoway', 'Stornoway', 'lochboisdale', 'Lochboisdale', 'HS8');
const responseFor = (area: ServiceArea) =>
  responseTimeForPlace({ postcode: area.postcode, citySlug: area.citySlug });

// ── Rendering ──

const renderHero = (props: HeroProps = {}) => load(renderToStaticMarkup(createElement(EmergencyHero, props)));

/** The left column in page order: badge, heading, lead, actions, copy. */
function firstScreen($: CheerioAPI) {
  const heading = $('h1');
  const lead = heading.next();
  const actions = lead.next();
  return { badge: heading.prev(), heading, lead, actions, copy: actions.next() };
}

function stats($: CheerioAPI) {
  const rows = $('h1').parent().next().children().first().children().toArray();
  return rows.map((row) => {
    const [label, value] = $(row)
      .children('p')
      .toArray()
      .map((cell) => $(cell).text());
    return { label, value };
  });
}

const hrefs = ($: CheerioAPI) =>
  $('a')
    .toArray()
    .map((link) => $(link).attr('href'));

// ── Clicking, without a DOM ──
// Neither the hero nor the pair uses hooks, so calling one gives its element tree.

type WithChildren = { children?: ReactNode };

function elementsIn(node: ReactNode): ReactElement<WithChildren>[] {
  if (Array.isArray(node)) return node.flatMap(elementsIn);
  if (!isValidElement<WithChildren>(node)) return [];
  return [node, ...elementsIn(node.props.children)];
}

function actionsOf(props: HeroProps): EmergencyActionsProps {
  const found = elementsIn(EmergencyHero(props)).filter((element) => element.type === EmergencyActions);
  expect(found).toHaveLength(1);
  return found[0].props as EmergencyActionsProps;
}

function clickEveryLink(props: EmergencyActionsProps): number {
  const links = elementsIn(EmergencyActions(props)).filter((element) => element.type === 'a');
  for (const link of links) (link.props as { onClick?: () => void }).onClick?.();
  return links.length;
}

describe('EmergencyHero: what the source may hold', () => {
  it('takes its actions from the shared Book and Call pair', () => {
    expect(HERO).toContain("import { EmergencyActions } from '@/components/conversion/EmergencyActions';");
    expect(HERO.match(/<EmergencyActions\b/g)).toHaveLength(1);
    expect(HERO).toContain("source={area ? 'emergency_local' : 'emergency_hero'}");
    expect(HERO).not.toContain('CallNowButton');
  });

  it('has no link of its own: no bare /book, no tracking link, no typed number', () => {
    expect(HERO).not.toMatch(/\/book/);
    expect(HERO).not.toMatch(/\/tracking|Track your fitter|trackEmergencyTrackingClick/);
    expect(HERO).not.toMatch(/href=|<a\b|ChakraLink|next\/link/);
    expect(HERO).not.toMatch(/tel:|wa\.me|EMERGENCY_PHONE|BUSINESS_PHONE|\b0\d{3}[ \d]{6,}/);
  });

  it('drops the jargon box and offers no call back or rating', () => {
    expect(HERO).not.toContain('Built for emergency intent');
    expect(HERO).not.toMatch(/call[\s-]?back|\brated\b|\bstars?\b|\breviews?\b/i);
  });

  it('types no price and no response time', () => {
    expect(HERO).not.toMatch(/£\s?\d/);
    expect(HERO).not.toMatch(/\\u00a3/i);
    expect(HERO).not.toMatch(/\d\s*-?\s*(?:min|minute|hour|hr)s?\b/i);
    expect(HERO).toContain("from '@/lib/seo/response-time';");
  });

  it('paints everything at once: no entrance animation, nothing transparent', () => {
    expect(HERO).not.toMatch(/animation|keyframes|opacity|transition|fade|visibility|\banim\b/i);
  });
});

describe('EmergencyHero on /emergency', () => {
  const $ = renderHero();
  const { badge, heading, lead, actions, copy } = firstScreen($);

  it('keeps the Scotland-wide badge, heading and third figure', () => {
    expect($('h1')).toHaveLength(1);
    expect(badge.text()).toBe('All of Scotland — Glasgow to Shetland');
    expect(heading.text()).toBe('Emergency tyre fitting across all of Scotland');
    expect(stats($)).toEqual([
      { label: 'Response around Glasgow', value: RESPONSE_TIMES.glasgow.short },
      { label: 'Day and night', value: '24/7' },
      { label: 'Glasgow to Shetland', value: 'All Scotland' },
    ]);
  });

  it('puts one short line, then the pair, above the longer copy', () => {
    expect(lead.text()).toBe(`A fitter usually reaches you within ${NATIONAL_RESPONSE_SHORT}.`);
    expect(actions.find('[data-lead="book"][data-size="hero"]')).toHaveLength(1);
    expect(copy.text()).toMatch(/^Flat tyre, puncture, or roadside tyre failure\?/);
    expect(copy.next().text()).toBe('Availability and tyre size confirmed before dispatch.');
  });

  it('links, in order, to the emergency booking, the phone line and WhatsApp', () => {
    expect(hrefs($)).toEqual([
      EMERGENCY_BOOKING_HREF,
      EMERGENCY_PHONE_HREF,
      buildWhatsAppHref(FALLBACK_WHATSAPP_MESSAGE),
    ]);
  });

  it('shows the number once, inside the call link, in an element of its own', () => {
    const number = $(`a[href="${EMERGENCY_PHONE_HREF}"] span`)
      .toArray()
      .filter((node) => $(node).children().length === 0 && $(node).text() === EMERGENCY_PHONE_DISPLAY);
    expect(number).toHaveLength(1);
    expect($('section').text().split(EMERGENCY_PHONE_DISPLAY)).toHaveLength(2);
  });
});

describe('EmergencyHero on an area page', () => {
  it('uses test places in two different regions', () => {
    expect(responseFor(GOVAN)).toBe(RESPONSE_TIMES.glasgow);
    expect(responseFor(GOVAN).roundTheClock).toBe(true);
    expect(responseFor(LOCHBOISDALE).roundTheClock).toBe(false);
  });

  it.each([
    ['Glasgow', GOVAN],
    ['an island', LOCHBOISDALE],
  ])('shows the response time of its own region in %s, not the Scotland-wide message', (_, area) => {
    const response = responseFor(area);
    const $ = renderHero({ area });
    const { badge, heading, lead } = firstScreen($);

    expect(badge.text()).toBe(`${area.areaName}: ${response.tagline}`);
    expect(heading.text()).toBe(`Emergency tyre fitting in ${area.areaName}, ${area.cityName}`);
    expect(lead.text()).toBe(response.sentence);
    expect(stats($)).toEqual([
      { label: 'Emergency response', value: response.short },
      response.roundTheClock
        ? { label: 'Day and night', value: '24/7' }
        : { label: 'Call to confirm your time', value: availabilityTag(response) },
      { label: 'We come to you in', value: area.areaName },
    ]);
    expect($('section').text()).not.toMatch(/All of Scotland — Glasgow to Shetland|All Scotland/);
  });

  it('claims round-the-clock fitters only where the region has them', () => {
    expect(renderHero({ area: GOVAN })('section').text()).toContain('24/7 mobile tyre fitter');
    const island = renderHero({ area: LOCHBOISDALE })('section').text();
    expect(island.replace('Phone line open 24/7', '')).not.toContain('24/7');
  });

  it('names the area, and nothing personal, in the WhatsApp first message', () => {
    const message = 'Hi, I need emergency tyre help in Govan, Glasgow.';
    expect(actionsOf({ area: GOVAN }).whatsappMessage).toBe(message);
    expect(hrefs(renderHero({ area: GOVAN }))).toEqual([
      EMERGENCY_BOOKING_HREF,
      EMERGENCY_PHONE_HREF,
      buildWhatsAppHref(message),
    ]);
  });

  it('lets a page set the heading, the copy under the pair and the WhatsApp message', () => {
    const props: HeroProps = {
      area: GOVAN,
      serviceLabel: 'Mobile puncture repair',
      headline: 'Puncture repair in Govan, Glasgow',
      copy: 'Puncture in Govan, Glasgow?',
      whatsappMessage: 'Hi, I need a puncture repair in Govan, Glasgow.',
    };
    const { badge, heading, lead, copy } = firstScreen(renderHero(props));

    expect(heading.text()).toBe(props.headline);
    expect(badge.text()).toBe(`Govan: ${RESPONSE_TIMES.glasgow.tagline}`);
    expect(lead.text()).toBe(RESPONSE_TIMES.glasgow.sentence);
    expect(copy.text()).toBe(props.copy);
    expect(actionsOf(props).whatsappMessage).toBe(props.whatsappMessage);
  });
});

describe('EmergencyHero click labels', () => {
  it.each([
    ['/emergency', {}, 'emergency_hero'],
    ['an area page', { area: GOVAN }, 'emergency_local'],
  ] as const)('labels the call, the booking and WhatsApp on %s as %s', (_, props, label) => {
    const actions = actionsOf(props);
    expect(actions.source).toBe(label);
    expect(actions).not.toHaveProperty('bookSource');
    expect(actions).not.toHaveProperty('whatsappSource');
    expect(actions).not.toHaveProperty('lead');
    expect(actions).not.toHaveProperty('bookHref');

    expect(clickEveryLink(actions)).toBe(3);
    expect(vi.mocked(trackCallClick).mock.calls).toEqual([[label]]);
    expect(vi.mocked(trackBookingStart)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(event).mock.calls).toEqual([
      [{ action: 'booking_cta_click', category: 'conversion', label }],
    ]);
    expect(vi.mocked(trackWhatsAppClick).mock.calls).toEqual([[label]]);
  });
});

describe('EmergencyHero first screen on a 360px phone', () => {
  // A model of the stacked layout under 480px. It gave the same figures as Chrome at 360px with
  // the real fonts: 426.3px to the end of the pair with a two-line heading, 460.8px with three.
  // The three heights below are not in the hero source; they were measured in that run. The
  // model cannot see text wrapping, so a change of font size or wording still needs a browser.
  const LIMIT = 470;
  const SCREEN = 360;
  const SITE_HEADER = 64;
  const BADGE_CONTENT = 20; // the 18px icon plus a 1px border above and below
  const PAIR = 166.1; // Book 82.5 + gap 10 + Call 73.6, from EmergencyActions.module.css

  function number(what: string, pattern: RegExp, group = 1): number {
    const match = HERO.match(pattern);
    if (!match) throw new Error(`${what}: not found in the hero source, so the first screen cannot be checked`);
    return Number(match[group]);
  }

  function pairEnds(headingLines: number, leadLines: number): number {
    const top = number('section top padding', /as="section"[\s\S]*?\bpt=\{\{ base: '(\d+)px'/);
    const badgePad = number('badge padding', /display="inline-flex"[\s\S]*?\bpy=\{\{ base: '(\d+)px'/);
    const badgeGap = number('badge margin', /display="inline-flex"[\s\S]*?\bmb=\{\{ base: '(\d+)px'/);
    const clamp = /as="h1"\s+fontSize=\{\{ base: 'clamp\((\d+)px, (\d+)vw, (\d+)px\)'/;
    const headingSize = Math.min(
      Math.max(number('heading minimum', clamp, 1), (SCREEN * number('heading width share', clamp, 2)) / 100),
      number('heading maximum', clamp, 3),
    );
    const headingLine = number('heading line height', /as="h1"[\s\S]*?lineHeight="([\d.]+)"/);
    const lead =
      /\{title\}\s*<\/Text>\s*<Text\s+mt=\{\{ base: '(\d+)px'[\s\S]*?fontSize=\{\{ base: '(\d+)px'[\s\S]*?lineHeight=\{\{ base: '([\d.]+)'/;
    const pairGap = number('actions margin', /<Box mt=\{\{ base: '(\d+)px'[^>]*>\s*<EmergencyActions/);

    return (
      SITE_HEADER +
      top +
      (BADGE_CONTENT + 2 * badgePad) +
      badgeGap +
      headingLines * headingSize * headingLine +
      number('lead margin', lead, 1) +
      leadLines * number('lead font size', lead, 2) * number('lead line height', lead, 3) +
      pairGap +
      PAIR
    );
  }

  it('ends the pair inside the first 470px, also with a third heading line or a third lead line', () => {
    expect(pairEnds(2, 2)).toBeLessThanOrEqual(LIMIT);
    expect(pairEnds(3, 2)).toBeLessThanOrEqual(LIMIT);
    expect(pairEnds(2, 3)).toBeLessThanOrEqual(LIMIT);
  });

  // In that run the lead took two lines everywhere except the islands, where it took three.
  it('gets a lead of at most two short sentences from every region', () => {
    for (const response of Object.values(RESPONSE_TIMES)) {
      const sentences = response.sentence.match(/[.?](?:\s|$)/g) ?? [];
      expect(sentences.length, response.sentence).toBeGreaterThanOrEqual(1);
      expect(sentences.length, response.sentence).toBeLessThanOrEqual(2);
      expect(response.sentence.length, response.sentence).toBeLessThanOrEqual(110);
    }
    expect(RESPONSE_TIMES.glasgow.sentence.length).toBeLessThanOrEqual(60);
  });
});

describe('the pages and sections around the hero', () => {
  it.each(PAGES)('%s still renders the hero and the sticky phone bar', (file) => {
    const page = read(file);
    expect(page).toContain("import { EmergencyHero } from '@/components/marketing/EmergencyHero';");
    expect(page).toContain(
      "import { StickyMobileEmergencyBar } from '@/components/conversion/StickyMobileEmergencyBar';",
    );
    expect(page.match(/<EmergencyHero\b/g)).toHaveLength(1);
    expect(page.match(/<StickyMobileEmergencyBar\b/g)).toHaveLength(1);
    expect(page).not.toMatch(/["'`]\/book["'`]/);
  });

  it('/emergency renders the hero with its defaults', () => {
    expect(read(EMERGENCY_PAGE)).toContain('<EmergencyHero />');
  });

  it('the emergency area page keeps its price sentence and leaves the response time to the hero', () => {
    const hero = read(EMERGENCY_AREA_PAGE).match(/<EmergencyHero\b[\s\S]*?\/>/)![0];
    expect(hero).toContain('area={serviceArea}');
    expect(hero).toContain('headline={`Emergency tyre fitting in ${location}`}');
    expect(hero).toMatch(
      /copy=\{`Flat tyre in \$\{location\}\? Tyre Rescue dispatches mobile tyre fitters across all of Scotland\$\{areaResponse\.roundTheClock \? `, 24\/7 in \$\{ROUND_THE_CLOCK_AREA\}` : ''\}, with emergency callout from \\u00a3\d+\.`\}/,
    );
    expect(hero).not.toContain('.sentence');
  });

  it('the puncture area page keeps its price sentence and sends a puncture message', () => {
    const hero = read(PUNCTURE_AREA_PAGE).match(/<EmergencyHero\b[\s\S]*?\/>/)![0];
    expect(hero).toContain('area={serviceArea}');
    expect(hero).toContain('serviceLabel="Mobile puncture repair"');
    expect(hero).toContain('headline={`Puncture repair in ${location}`}');
    expect(hero).toMatch(
      /copy=\{`Puncture in \$\{location\}\? Tyre Rescue can repair safe punctures from \\u00a3\d+ or fit a replacement tyre if the damage is not legally repairable\. Mobile help here \$\{availabilityPhrase\(areaResponse\)\}, and across all of Scotland\.`\}/,
    );
    expect(hero).toContain('whatsappMessage={`Hi, I need a puncture repair in ${location}.`}');
  });

  it.each(SECTIONS)('%s sends nobody to the bare booking page or through /emergency', (file) => {
    const section = read(file);
    expect(section).not.toMatch(/["'`]\/book(?:["'`?#/]|$)/m);
    expect(section).not.toMatch(/["'`]\/emergency(?:["'`?#]|$)/m);
    expect(section).not.toMatch(/call[\s-]?back/i);
  });
});
