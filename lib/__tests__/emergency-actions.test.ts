import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load, type CheerioAPI } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallNowButton } from '@/components/conversion/CallNowButton';
import { EmergencyActions, type EmergencyActionsProps } from '@/components/conversion/EmergencyActions';
import {
  StickyMobileEmergencyBar,
  type StickyMobileEmergencyBarProps,
} from '@/components/conversion/StickyMobileEmergencyBar';
import { EMERGENCY_PHONE_DISPLAY, EMERGENCY_PHONE_HREF } from '@/lib/ads/emergencyCampaign';
import {
  trackEmergencyBookingClick,
  trackEmergencyCallClick,
  trackEmergencyTrackingClick,
  trackEmergencyWhatsAppClick,
  type EmergencyConversionSource,
} from '@/lib/analytics/conversions';
import { event, trackBookingStart, trackCallClick, trackWhatsAppClick } from '@/lib/analytics/gtag';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { buildWhatsAppHref } from '@/lib/contact/whatsapp-options';

vi.mock('@/lib/analytics/gtag', () => ({
  event: vi.fn(),
  trackBookingStart: vi.fn(),
  trackCallClick: vi.fn(),
  trackWhatsAppClick: vi.fn(),
}));

// Only CallNowButton is built on Chakra. The mock keeps what the assertions read.
vi.mock('@chakra-ui/react', async () => {
  const { createElement: element } = await import('react');
  return {
    Link: ({ href, children, ...props }: { href?: string; children?: ReactNode; [key: string]: unknown }) =>
      element('a', { href, 'aria-label': props['aria-label'] as string | undefined }, children),
  };
});

const ROOT = resolve(__dirname, '../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

const ACTIONS_TSX = 'components/conversion/EmergencyActions.tsx';
const ACTIONS_CSS = 'components/conversion/EmergencyActions.module.css';
const BAR_TSX = 'components/conversion/StickyMobileEmergencyBar.tsx';
const BAR_CSS = 'components/conversion/StickyMobileEmergencyBar.module.css';
const CALL_BUTTON_TSX = 'components/conversion/CallNowButton.tsx';

const WHATSAPP_MESSAGE = 'Hi, I have a flat tyre and need help now.';

afterEach(() => {
  vi.mocked(event).mockReset();
  vi.mocked(trackBookingStart).mockReset();
  vi.mocked(trackCallClick).mockReset();
  vi.mocked(trackWhatsAppClick).mockReset();
});

// ── Rendering ──

const renderActions = (props: EmergencyActionsProps) =>
  load(renderToStaticMarkup(createElement(EmergencyActions, props)));
const renderBar = (props: StickyMobileEmergencyBarProps = {}) =>
  load(renderToStaticMarkup(createElement(StickyMobileEmergencyBar, props)));

const hrefs = ($: CheerioAPI) => $('a').toArray().map((link) => $(link).attr('href'));
const classesOf = ($: CheerioAPI, selector: string) =>
  ($(selector).attr('class') ?? '').split(/\s+/).filter(Boolean);

/** The elements whose whole content is one text node reading exactly this. */
function textOnlyElements($: CheerioAPI, scope: string, text: string) {
  return $(scope)
    .find('*')
    .toArray()
    .filter((node) => {
      const contents = $(node).contents().toArray();
      return contents.length === 1 && contents[0].type === 'text' && $(node).text() === text;
    });
}

// ── Clicking, without a DOM ──
// Neither component uses hooks, so calling it gives its element tree, handlers included.

type AnchorProps = { href?: string; onClick?: () => void; children?: ReactNode };

function anchorsIn(node: ReactNode): ReactElement<AnchorProps>[] {
  if (Array.isArray(node)) return node.flatMap(anchorsIn);
  if (!isValidElement<AnchorProps>(node)) return [];
  const own = node.type === 'a' ? [node] : [];
  return [...own, ...anchorsIn(node.props.children)];
}

function click(tree: ReactNode, href: string): void {
  const matches = anchorsIn(tree).filter((anchor) => anchor.props.href === href);
  expect(matches).toHaveLength(1);
  expect(matches[0].props.onClick).toBeTypeOf('function');
  matches[0].props.onClick!();
}

const BOOKING_CLICK = (label: string) => ({ action: 'booking_cta_click', category: 'conversion', label });

// ── Reading the stylesheets ──

interface CssRule {
  selector: string;
  body: string;
  /** The @media preludes the rule sits inside, outermost first. */
  media: string[];
}

const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Every top-level block of a stylesheet, with @media blocks opened up. A @keyframes block stays whole. */
function rulesOf(css: string): CssRule[] {
  const rules: CssRule[] = [];
  const walk = (source: string, media: string[]) => {
    let at = 0;
    for (;;) {
      const open = source.indexOf('{', at);
      if (open < 0) return;
      let depth = 1;
      let end = open + 1;
      while (end < source.length && depth > 0) {
        if (source[end] === '{') depth += 1;
        else if (source[end] === '}') depth -= 1;
        end += 1;
      }
      const selector = source.slice(at, open).trim().replace(/\s+/g, ' ');
      const body = source.slice(open + 1, end - 1);
      if (selector.startsWith('@media')) walk(body, [...media, selector]);
      else rules.push({ selector, body, media });
      at = end;
    }
  };
  walk(withoutComments(css), []);
  return rules;
}

const isKeyframes = (rule: CssRule) => rule.selector.startsWith('@keyframes');
const styleRules = (css: string) => rulesOf(css).filter((rule) => !isKeyframes(rule));

function bodyOf(css: string, selector: string, media?: RegExp): string {
  const matches = styleRules(css).filter(
    (rule) =>
      rule.selector.split(',').map((part) => part.trim()).includes(selector) &&
      (media ? rule.media.some((prelude) => media.test(prelude)) : rule.media.length === 0),
  );
  expect(matches.length, `${selector} rule`).toBeGreaterThan(0);
  return matches.map((rule) => rule.body).join(';');
}

function px(body: string, property: string): number {
  const match = body.match(new RegExp(`(?:^|[;\\s])${property}:\\s*(\\d+(?:\\.\\d+)?)px`));
  expect(match, `${property} in px`).not.toBeNull();
  return Number(match![1]);
}

function hexVar(css: string, name: string): string {
  const match = withoutComments(css).match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})\\b`, 'i'));
  expect(match, name).not.toBeNull();
  return match![1];
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map((start) => parseInt(hex.slice(start, start + 2), 16) / 255)
    .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const MOTION_ALLOWED = /prefers-reduced-motion:\s*no-preference/;
const STARTS_ANIMATION = /(?:^|[;\s])animation(?:-name)?\s*:/;

describe('EMERGENCY_BOOKING_HREF', () => {
  it('opens the booking wizard as an emergency job', () => {
    expect(EMERGENCY_BOOKING_HREF).toBe('/book?service=emergency');
  });

  it('lives in a module that imports nothing, so any page can link to it for free', () => {
    expect(read('lib/booking/emergency-link.ts')).not.toMatch(/\bimport\b|\brequire\s*\(/);
  });
});

describe('EmergencyActions', () => {
  it('renders Book first, to the emergency booking link, then Call, to the business line', () => {
    const $ = renderActions({ source: 'emergency_hero' });
    expect($('a')).toHaveLength(2);
    expect(hrefs($)).toEqual([EMERGENCY_BOOKING_HREF, EMERGENCY_PHONE_HREF]);
    expect(EMERGENCY_PHONE_HREF).toBe(`tel:${BUSINESS_PHONE_TEL}`);

    const root = $('[data-lead]');
    expect(root).toHaveLength(1);
    expect(root.attr('data-lead')).toBe('book');
    expect(root.attr('data-size')).toBe('hero');
  });

  it('names both links for a screen reader and hides the icons from it', () => {
    const $ = renderActions({ source: 'emergency_hero' });
    expect($(`a[href="${EMERGENCY_BOOKING_HREF}"]`).attr('aria-label')).toBe('Book emergency tyre help online');
    // The call link is named by its text, which call tracking can swap. A label would keep the old number.
    expect($(`a[href="${EMERGENCY_PHONE_HREF}"]`).attr('aria-label')).toBeUndefined();
    expect($(`a[href="${EMERGENCY_PHONE_HREF}"]`).text()).toContain(EMERGENCY_PHONE_DISPLAY);
    expect($('svg').length).toBeGreaterThanOrEqual(3);
    for (const icon of $('svg').toArray()) expect($(icon).attr('aria-hidden')).toBe('true');
  });

  it('shows the agreed wording by default', () => {
    const $ = renderActions({ source: 'emergency_hero' });
    const book = `a[href="${EMERGENCY_BOOKING_HREF}"]`;
    const call = `a[href="${EMERGENCY_PHONE_HREF}"]`;
    expect(textOnlyElements($, book, 'Book online')).toHaveLength(1);
    expect(textOnlyElements($, book, 'See your price first. Pay securely.')).toHaveLength(1);
    expect(textOnlyElements($, call, 'Call now')).toHaveLength(1);
    expect(textOnlyElements($, call, 'Phone line open 24/7')).toHaveLength(1);
  });

  it('keeps the number alone in its own element, where call tracking can swap it', () => {
    const $ = renderActions({ source: 'emergency_hero' });
    const call = `a[href="${EMERGENCY_PHONE_HREF}"]`;
    expect(EMERGENCY_PHONE_DISPLAY).toBe(BUSINESS_PHONE_DISPLAY);
    expect(textOnlyElements($, call, EMERGENCY_PHONE_DISPLAY)).toHaveLength(1);
    expect($(call).text().split(EMERGENCY_PHONE_DISPLAY)).toHaveLength(2);
    // The number shows on the Call link only.
    expect($.root().text().split(EMERGENCY_PHONE_DISPLAY)).toHaveLength(2);
  });

  it('puts Call first when it leads, and moves the lead styling with it', () => {
    const bookLed = renderActions({ source: 'emergency_hero' });
    const callLed = renderActions({ source: 'emergency_hero', lead: 'call' });
    expect(hrefs(callLed)).toEqual([EMERGENCY_PHONE_HREF, EMERGENCY_BOOKING_HREF]);
    expect(callLed('[data-lead]').attr('data-lead')).toBe('call');

    const book = `a[href="${EMERGENCY_BOOKING_HREF}"]`;
    const call = `a[href="${EMERGENCY_PHONE_HREF}"]`;
    // The one class the Book link has only while it leads is the lead styling.
    const leadOnly = classesOf(bookLed, book).filter((name) => !classesOf(callLed, book).includes(name));
    expect(leadOnly).toHaveLength(1);
    expect(classesOf(callLed, call)).toContain(leadOnly[0]);
    expect(classesOf(bookLed, call)).not.toContain(leadOnly[0]);
  });

  it('shows the WhatsApp link only when it is given a message', () => {
    const without = renderActions({ source: 'emergency_hero' });
    expect(without.root().text()).not.toContain('WhatsApp');
    expect(without('a[target="_blank"]')).toHaveLength(0);

    const $ = renderActions({ source: 'emergency_hero', whatsappMessage: WHATSAPP_MESSAGE });
    const whatsappHref = buildWhatsAppHref(WHATSAPP_MESSAGE);
    expect(hrefs($)).toEqual([EMERGENCY_BOOKING_HREF, EMERGENCY_PHONE_HREF, whatsappHref]);
    const link = $('a').last();
    expect(link.text()).toBe('Or message us on WhatsApp');
    expect(link.attr('target')).toBe('_blank');
    expect(link.attr('rel')).toBe('noopener noreferrer');
    expect(whatsappHref).toContain(encodeURIComponent(WHATSAPP_MESSAGE));
  });

  it('takes its links, number, wording, size and an extra class from props', () => {
    const $ = renderActions({
      source: 'city_glasgow_hero',
      bookHref: '/book?service=emergency&from=test',
      phoneDisplay: '0141 000 0000',
      phoneHref: 'tel:01410000000',
      bookTitle: 'Book a fitter',
      bookNote: 'Price shown before you pay.',
      callTitle: 'Speak to us',
      callNote: 'Open all night',
      size: 'compact',
      className: 'page-class',
    });
    expect(hrefs($)).toEqual(['/book?service=emergency&from=test', 'tel:01410000000']);
    expect($('[data-lead]').attr('data-size')).toBe('compact');
    expect($('[data-lead]').hasClass('page-class')).toBe(true);
    expect(classesOf($, '[data-lead]')).toHaveLength(2);

    const call = 'a[href="tel:01410000000"]';
    expect($(call).attr('aria-label')).toBeUndefined();
    expect(textOnlyElements($, call, '0141 000 0000')).toHaveLength(1);
    expect($.root().text()).not.toContain(EMERGENCY_PHONE_DISPLAY);
    for (const text of ['Book a fitter', 'Price shown before you pay.', 'Speak to us', 'Open all night']) {
      expect(textOnlyElements($, '[data-lead]', text)).toHaveLength(1);
    }
  });

  it('counts each tap under the page label', () => {
    const tree = EmergencyActions({ source: 'city_glasgow_hero', whatsappMessage: WHATSAPP_MESSAGE });

    click(tree, EMERGENCY_PHONE_HREF);
    expect(trackCallClick).toHaveBeenCalledTimes(1);
    expect(trackCallClick).toHaveBeenCalledWith('city_glasgow_hero');
    expect(trackBookingStart).not.toHaveBeenCalled();

    click(tree, EMERGENCY_BOOKING_HREF);
    expect(trackBookingStart).toHaveBeenCalledTimes(1);
    expect(event).toHaveBeenCalledTimes(1);
    expect(event).toHaveBeenCalledWith(BOOKING_CLICK('city_glasgow_hero'));

    click(tree, buildWhatsAppHref(WHATSAPP_MESSAGE));
    expect(trackWhatsAppClick).toHaveBeenCalledTimes(1);
    expect(trackWhatsAppClick).toHaveBeenCalledWith('city_glasgow_hero');
  });

  it('lets Book and WhatsApp carry labels of their own, while Call keeps the page label', () => {
    const tree = EmergencyActions({
      source: 'area_govan_hero',
      bookSource: 'area_govan_hero_book',
      whatsappSource: 'area_govan_hero_whatsapp',
      whatsappMessage: WHATSAPP_MESSAGE,
    });
    click(tree, EMERGENCY_PHONE_HREF);
    click(tree, EMERGENCY_BOOKING_HREF);
    click(tree, buildWhatsAppHref(WHATSAPP_MESSAGE));
    expect(trackCallClick).toHaveBeenCalledWith('area_govan_hero');
    expect(event).toHaveBeenCalledWith(BOOKING_CLICK('area_govan_hero_book'));
    expect(trackWhatsAppClick).toHaveBeenCalledWith('area_govan_hero_whatsapp');
  });
});

describe('StickyMobileEmergencyBar', () => {
  it('is a labelled region that carries the class the app-install prompt hides', () => {
    const $ = renderBar();
    const bar = $('[role="region"]');
    expect(bar).toHaveLength(1);
    expect(bar.attr('aria-label')).toBe('Emergency contact');
    expect(bar.hasClass('sticky-cta-bar')).toBe(true);
    expect(classesOf($, '[role="region"]')).toHaveLength(2);
  });

  it('renders Book first, to the emergency booking link, then Call with the number under it', () => {
    const $ = renderBar();
    expect(hrefs($)).toEqual([EMERGENCY_BOOKING_HREF, EMERGENCY_PHONE_HREF]);

    const book = $(`a[href="${EMERGENCY_BOOKING_HREF}"]`);
    expect(book.attr('aria-label')).toBe('Book emergency tyre help online');
    expect(book.text()).toBe('Book online');

    const call = `a[href="${EMERGENCY_PHONE_HREF}"]`;
    expect($(call).attr('aria-label')).toBeUndefined();
    expect(textOnlyElements($, call, 'Call now')).toHaveLength(1);
    expect(textOnlyElements($, call, EMERGENCY_PHONE_DISPLAY)).toHaveLength(1);
    expect($(call).text()).toBe(`Call now${EMERGENCY_PHONE_DISPLAY}`);
    for (const icon of $('svg').toArray()) expect($(icon).attr('aria-hidden')).toBe('true');
  });

  it('counts taps as emergency_sticky_mobile unless a page gives it another label', () => {
    const tree = StickyMobileEmergencyBar({});
    click(tree, EMERGENCY_PHONE_HREF);
    click(tree, EMERGENCY_BOOKING_HREF);
    expect(trackCallClick).toHaveBeenCalledWith('emergency_sticky_mobile');
    expect(trackBookingStart).toHaveBeenCalledTimes(1);
    expect(event).toHaveBeenCalledWith(BOOKING_CLICK('emergency_sticky_mobile'));

    const labelled = StickyMobileEmergencyBar({ source: 'emergency_landing_sticky' });
    click(labelled, EMERGENCY_PHONE_HREF);
    click(labelled, EMERGENCY_BOOKING_HREF);
    expect(trackCallClick).toHaveBeenLastCalledWith('emergency_landing_sticky');
    expect(event).toHaveBeenLastCalledWith(BOOKING_CLICK('emergency_landing_sticky'));
  });

  it('puts Call first when it leads, and takes its links and number from props', () => {
    const $ = renderBar({
      lead: 'call',
      bookHref: '/book?service=emergency&from=test',
      phoneDisplay: '0141 000 0000',
      phoneHref: 'tel:01410000000',
    });
    expect(hrefs($)).toEqual(['tel:01410000000', '/book?service=emergency&from=test']);
    expect($('a[href="tel:01410000000"]').attr('aria-label')).toBeUndefined();
    expect(textOnlyElements($, 'a[href="tel:01410000000"]', '0141 000 0000')).toHaveLength(1);

    const bookLed = renderBar();
    const book = `a[href="${EMERGENCY_BOOKING_HREF}"]`;
    const leadOnly = classesOf(bookLed, book).filter(
      (name) => !classesOf(renderBar({ lead: 'call' }), book).includes(name),
    );
    expect(leadOnly).toHaveLength(1);
    expect(classesOf(renderBar({ lead: 'call' }), `a[href="${EMERGENCY_PHONE_HREF}"]`)).toContain(leadOnly[0]);
  });
});

describe('CallNowButton', () => {
  const render = (props: Parameters<typeof CallNowButton>[0]) =>
    load(renderToStaticMarkup(createElement(CallNowButton, props)));

  it('reads "Call" and the number, with the number alone in its own element', () => {
    const $ = render({ source: 'emergency_hero' });
    expect($('a').attr('href')).toBe(EMERGENCY_PHONE_HREF);
    expect($('a').text()).toBe(`Call ${EMERGENCY_PHONE_DISPLAY}`);
    expect(textOnlyElements($, 'a', EMERGENCY_PHONE_DISPLAY)).toHaveLength(1);
  });

  it('shows a label instead when it is given one', () => {
    const $ = render({ source: 'emergency_footer', label: 'Call now' });
    expect($('a').text()).toBe('Call now');
    expect($('a span')).toHaveLength(0);
  });

  it('takes its source type from the shared analytics module', () => {
    const source = read(CALL_BUTTON_TSX);
    expect(source).toMatch(
      /import\s*\{[^}]*\btype EmergencyConversionSource\b[^}]*\}\s*from\s*'@\/lib\/analytics\/conversions';/,
    );
    expect(source).toContain('readonly source: EmergencyConversionSource;');
    expect(source).not.toContain("'emergency_sticky_mobile'");
  });
});

describe('emergency conversion tracking', () => {
  it('starts the booking and records the button, both on the Book tap', () => {
    trackEmergencyBookingClick('emergency_hero');
    expect(trackBookingStart).toHaveBeenCalledTimes(1);
    expect(event).toHaveBeenCalledTimes(1);
    expect(event).toHaveBeenCalledWith(BOOKING_CLICK('emergency_hero'));
  });

  it('passes the label through for calls, WhatsApp and tracking links', () => {
    trackEmergencyCallClick('emergency_pricing');
    expect(trackCallClick).toHaveBeenCalledWith('emergency_pricing');

    trackEmergencyWhatsAppClick('booking_help');
    expect(trackWhatsAppClick).toHaveBeenCalledTimes(1);
    expect(trackWhatsAppClick).toHaveBeenCalledWith('booking_help');

    trackEmergencyTrackingClick('emergency_footer');
    expect(event).toHaveBeenCalledWith({
      action: 'tracking_cta_click',
      category: 'engagement',
      label: 'emergency_footer',
    });
    expect(trackBookingStart).not.toHaveBeenCalled();
  });

  it('accepts the five first labels and the four agreed prefixes', () => {
    const labels: EmergencyConversionSource[] = [
      'emergency_hero',
      'emergency_sticky_mobile',
      'emergency_pricing',
      'emergency_local',
      'emergency_footer',
      'emergency_landing_hero',
      'city_glasgow_hero',
      'area_glasgow_govan_sticky',
      'booking_details_help',
    ];
    // @ts-expect-error A label outside the agreed set does not compile.
    const stray: EmergencyConversionSource = 'homepage_hero';
    for (const label of [...labels, stray]) trackEmergencyCallClick(label);
    expect(vi.mocked(trackCallClick).mock.calls.map(([label]) => label)).toEqual([...labels, stray]);
  });

  it('never lets a tracking failure reach the tap', () => {
    const fail = () => {
      throw new Error('analytics is down');
    };
    vi.mocked(trackBookingStart).mockImplementation(fail);
    vi.mocked(trackCallClick).mockImplementation(fail);
    vi.mocked(trackWhatsAppClick).mockImplementation(fail);
    vi.mocked(event).mockImplementation(fail);
    expect(() => trackEmergencyBookingClick('emergency_hero')).not.toThrow();
    expect(() => trackEmergencyCallClick('emergency_hero')).not.toThrow();
    expect(() => trackEmergencyWhatsAppClick('emergency_hero')).not.toThrow();
    expect(() => trackEmergencyTrackingClick('emergency_hero')).not.toThrow();
  });
});

describe.each([
  { name: 'EmergencyActions', tsx: ACTIONS_TSX, css: ACTIONS_CSS },
  { name: 'StickyMobileEmergencyBar', tsx: BAR_TSX, css: BAR_CSS },
])('the $name source', ({ tsx, css }) => {
  const source = read(tsx);
  const sheet = read(css);

  it('is a client component with no price, no bare /book link, no Next link and no Chakra', () => {
    expect(source.startsWith("'use client';")).toBe(true);
    expect(source).not.toMatch(new RegExp('\\u00a3\\s?\\d'));
    expect(source).not.toMatch(/['"`]\/book\/?['"`]/);
    expect(source).not.toMatch(/['"`]\/emergency\/?['"`]/);
    expect(source).not.toContain('next/link');
    expect(source).not.toContain('@chakra-ui');
    expect(source).toContain('href={bookHref}');
    expect(source).toMatch(/\bbookHref = EMERGENCY_BOOKING_HREF,/);
  });

  it('takes the number from the business constants and types none of its own', () => {
    expect(source).toMatch(/\bphoneDisplay = BUSINESS_PHONE_DISPLAY,/);
    expect(source).toContain('phoneHref = `tel:${BUSINESS_PHONE_TEL}`,');
    expect(source.match(/tel:/g)).toHaveLength(1);
    // The campaign module carries ad copy and pricing code the pages do not need in the browser.
    expect(source).not.toContain('@/lib/ads/');
    expect(EMERGENCY_PHONE_DISPLAY).toBe(BUSINESS_PHONE_DISPLAY);
    expect(EMERGENCY_PHONE_HREF).toBe(`tel:${BUSINESS_PHONE_TEL}`);
    expect(source).not.toMatch(/(?:\+?44[\s-]?|0)\d{2,4}[\s-]?\d{3}[\s-]?\d{3,4}/);
  });

  it('offers no call back and makes no rating claim', () => {
    expect(source).not.toMatch(/\bcall[\s-]?backs?\b|\brated\b|\bratings?\b|\bstars?\b|\breviews?\b/i);
  });

  it('uses only class names its stylesheet defines, and the stylesheet defines no others', () => {
    const used = new Set([...source.matchAll(/\bstyles\.([A-Za-z_]\w*)/g)].map((match) => match[1]));
    const defined = new Set(
      styleRules(sheet).flatMap((rule) =>
        [...rule.selector.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((match) => match[1]),
      ),
    );
    expect(used.size).toBeGreaterThan(5);
    expect([...used].sort()).toEqual([...defined].sort());
  });

  it('moves only for visitors who have not asked for reduced motion', () => {
    expect(sheet).toContain('prefers-reduced-motion');
    const animated = styleRules(sheet).filter((rule) => STARTS_ANIMATION.test(rule.body));
    // The light band on the lead action and the ring of the phone icon, at least.
    expect(animated.length).toBeGreaterThanOrEqual(2);
    for (const rule of animated) {
      expect(rule.media.some((prelude) => MOTION_ALLOWED.test(prelude)), rule.selector).toBe(true);
    }
    expect(bodyOf(sheet, '.lead::before', MOTION_ALLOWED)).toMatch(/animation:\s*leadCue 7s [^;]*\binfinite/);
    expect(styleRules(sheet).some((rule) => /prefers-reduced-motion:\s*reduce/.test(rule.media.join(' ')))).toBe(true);
  });

  it('has no glow pulse: no keyframe animates a shadow', () => {
    const keyframes = rulesOf(sheet).filter(isKeyframes);
    expect(keyframes.length).toBeGreaterThanOrEqual(2);
    for (const frames of keyframes) expect(frames.body, frames.selector).not.toMatch(/box-shadow|filter/);
  });

  it('paints its content from the first frame: only a decorative band ever starts transparent', () => {
    const transparent = styleRules(sheet).filter((rule) => /(?:^|[;\s])opacity:\s*0(?:\.0+)?\s*(?:;|$)/.test(rule.body));
    for (const rule of transparent) {
      for (const selector of rule.selector.split(',')) expect(selector).toMatch(/::(?:before|after)\s*$/);
    }
    for (const rule of styleRules(sheet).filter((entry) => !/::(?:before|after)/.test(entry.selector))) {
      expect(rule.body, rule.selector).not.toMatch(/visibility:\s*hidden/);
    }
  });

  it('keeps keyboard focus visible and never removes an outline', () => {
    expect(sheet).not.toMatch(/outline:\s*(?:none|0)\b/);
    const focus = styleRules(sheet).filter((rule) => /:focus-visible$/.test(rule.selector) && /outline:/.test(rule.body));
    expect(focus.length).toBeGreaterThan(0);
    for (const rule of focus) {
      expect(rule.body, rule.selector).toMatch(/outline:\s*3px solid/);
      expect(px(rule.body, 'outline-offset'), rule.selector).toBeGreaterThanOrEqual(2);
    }
  });

  it('lifts on hover only where there is a pointer, and presses to 0.98', () => {
    const hover = styleRules(sheet).filter((rule) => /:hover/.test(rule.selector));
    expect(hover.length).toBeGreaterThan(0);
    for (const rule of hover) {
      expect(rule.media.some((prelude) => /hover:\s*hover/.test(prelude)), rule.selector).toBe(true);
    }
    expect(withoutComments(sheet)).toMatch(/:active\s*\{[^}]*transform:\s*scale\(\.98\)/);
  });
});

describe('the EmergencyActions stylesheet', () => {
  const sheet = read(ACTIONS_CSS);

  it('fills the lead action orange with dark text, and outlines the other', () => {
    const lead = bodyOf(sheet, '.lead');
    expect(lead).toMatch(/background-color:\s*var\(--ea-accent\)/);
    expect(lead).toMatch(/(?:^|[;\s])color:\s*var\(--ea-bg\)/);
    expect(contrast(hexVar(sheet, '--ea-bg'), hexVar(sheet, '--ea-accent'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(hexVar(sheet, '--ea-bg'), hexVar(sheet, '--ea-accent-hover'))).toBeGreaterThanOrEqual(4.5);

    const second = bodyOf(sheet, '.second');
    expect(bodyOf(sheet, '.action')).toMatch(/border:\s*2px solid/);
    expect(second).toMatch(/border-color:\s*var\(--ea-text\)/);
    expect(second).toMatch(/background-color:\s*var\(--ea-surface\)/);
    expect(contrast(hexVar(sheet, '--ea-text'), hexVar(sheet, '--ea-surface'))).toBeGreaterThanOrEqual(7);
  });

  it('keeps every tap target tall enough on a phone', () => {
    const hero = bodyOf(sheet, '.actions');
    expect(px(hero, '--ea-lead-min')).toBeGreaterThanOrEqual(72);
    expect(px(hero, '--ea-second-min')).toBeGreaterThanOrEqual(64);
    expect(px(hero, '--ea-lead-min')).toBeGreaterThan(px(hero, '--ea-second-min'));

    const compact = bodyOf(sheet, ".actions[data-size='compact']");
    expect(px(compact, '--ea-lead-min')).toBeGreaterThanOrEqual(56);
    expect(px(compact, '--ea-second-min')).toBeGreaterThanOrEqual(56);
    expect(px(compact, '--ea-lead-min')).toBeLessThan(px(hero, '--ea-lead-min'));

    expect(bodyOf(sheet, '.lead')).toMatch(/min-height:\s*var\(--ea-lead-min\)/);
    expect(bodyOf(sheet, '.second')).toMatch(/min-height:\s*var\(--ea-second-min\)/);
    expect(px(bodyOf(sheet, '.whatsapp'), 'min-height')).toBeGreaterThanOrEqual(48);
  });

  it('is at least 88px tall from 560px up', () => {
    const wide = bodyOf(sheet, '.actions', /min-width:\s*560px/);
    expect(px(wide, '--ea-lead-min')).toBeGreaterThanOrEqual(88);
    expect(px(wide, '--ea-second-min')).toBeGreaterThanOrEqual(88);
  });

  it('never wraps or cuts the number', () => {
    expect(bodyOf(sheet, '.number')).toMatch(/white-space:\s*nowrap/);
    expect(bodyOf(sheet, '.action')).toMatch(/min-width:\s*min-content/);
    expect(bodyOf(sheet, '.pair')).toMatch(/flex-wrap:\s*wrap/);
    expect(px(bodyOf(sheet, '.pair'), 'gap')).toBe(10);
  });

  it('rings the phone a few seconds after the band has passed', () => {
    const band = bodyOf(sheet, '.lead::before', MOTION_ALLOWED).match(/animation:\s*leadCue 7s \S+ ([\d.]+)s infinite/);
    const ring = bodyOf(sheet, '.call .iconBox svg', MOTION_ALLOWED).match(
      /animation:\s*callRing 7s \S+ ([\d.]+)s infinite/,
    );
    expect(band).not.toBeNull();
    expect(ring).not.toBeNull();
    expect(Number(ring![1]) - Number(band![1])).toBeGreaterThanOrEqual(2);
  });
});

describe('the StickyMobileEmergencyBar stylesheet', () => {
  const sheet = read(BAR_CSS);
  const barRule = () => bodyOf(sheet, '.bar');

  it('is fixed above the cookie banner and the phone safe area', () => {
    const bar = barRule();
    expect(sheet).toContain('var(--tr-cookie-h');
    expect(bar).toMatch(/position:\s*fixed/);
    expect(bar).toMatch(/(?:^|[;\s])bottom:\s*0;/);
    expect(bar).toMatch(/transform:\s*translateY\(calc\(var\(--tr-cookie-h, 0px\) \* -1\)\)/);
    expect(bar).toMatch(/(?:^|[;\s])left:\s*0;/);
    expect(bar).toMatch(/(?:^|[;\s])right:\s*0;/);
    expect(bar).toMatch(/z-index:\s*60;/);
    expect(bar).toMatch(/padding:\s*0 0 env\(safe-area-inset-bottom, 0px\)/);
    expect(bar).toMatch(/transition:\s*transform /);
    expect(bar).toMatch(/border-top:\s*1px solid/);
  });

  it('shows on phones only', () => {
    expect(barRule()).toMatch(/display:\s*none/);
    expect(bodyOf(sheet, '.bar', /max-width:\s*767px/)).toMatch(/display:\s*block/);
  });

  it('has two equal buttons at least 50px tall in a bar no taller than 66px', () => {
    const row = bodyOf(sheet, '.row');
    expect(row).toMatch(/grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
    const button = px(bodyOf(sheet, '.button'), 'min-height');
    expect(button).toBeGreaterThanOrEqual(50);

    const padding = row.match(/padding:\s*(\d+)px \d+px (\d+)px;/);
    expect(padding).not.toBeNull();
    const borderTop = px(barRule(), 'border-top');
    expect(borderTop + Number(padding![1]) + button + Number(padding![2])).toBeLessThanOrEqual(66);
  });

  it('fills the lead button orange with dark text, and outlines the other', () => {
    const lead = bodyOf(sheet, '.lead');
    expect(lead).toMatch(/background-color:\s*var\(--sb-accent\)/);
    expect(lead).toMatch(/(?:^|[;\s])color:\s*var\(--sb-bg\)/);
    expect(contrast(hexVar(sheet, '--sb-bg'), hexVar(sheet, '--sb-accent'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(hexVar(sheet, '--sb-bg'), hexVar(sheet, '--sb-accent-hover'))).toBeGreaterThanOrEqual(4.5);
    expect(bodyOf(sheet, '.second')).toMatch(/border-color:\s*var\(--sb-text\)/);
    expect(bodyOf(sheet, '.number')).toMatch(/white-space:\s*nowrap/);
  });
});
