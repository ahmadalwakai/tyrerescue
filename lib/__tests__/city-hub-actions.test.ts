import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement, isValidElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import ServiceCityPage from '@/app/(public)/[service]/[city]/page';
import ServiceAreaPage from '@/app/(public)/[service]/[city]/[area]/page';
import { EmergencyActions } from '@/components/conversion/EmergencyActions';
import { StickyMobileEmergencyBar } from '@/components/conversion/StickyMobileEmergencyBar';
import { getAreasForCity, services } from '@/lib/areas';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import { cities } from '@/lib/cities';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { buildWhatsAppHref } from '@/lib/contact/whatsapp-options';

const tracked = vi.hoisted(() => ({ log: [] as string[] }));

// Every tracking call is written down as one line, in the order it happens.
vi.mock('@/lib/analytics/gtag', () => ({
  event: ({ action, category, label }: { action: string; category: string; label?: string }) => {
    tracked.log.push(`event ${action} ${category} ${label}`);
  },
  trackBookingStart: () => {
    tracked.log.push('booking start');
  },
  trackCallClick: (label: string) => {
    tracked.log.push(`call ${label}`);
  },
  trackWhatsAppClick: (label: string) => {
    tracked.log.push(`whatsapp ${label}`);
  },
}));

// Chakra is replaced by plain elements that keep what a click needs. With asChild the single
// child is rendered in place of the wrapper, as Chakra does.
vi.mock('@chakra-ui/react', async () => {
  const react = await import('react');
  type MockProps = { as?: string; asChild?: boolean; children?: ReactNode; href?: string; onClick?: () => void };
  const primitive = (fallback: string) => ({ as, asChild, children, href, onClick }: MockProps) => {
    if (asChild && react.isValidElement<MockProps>(children)) {
      return react.cloneElement(children, {
        href: children.props.href ?? href,
        onClick: children.props.onClick ?? onClick,
      });
    }
    return react.createElement(as ?? fallback, { href, onClick }, children);
  };
  return {
    Box: primitive('div'), Container: primitive('div'), Text: primitive('p'),
    Flex: primitive('div'), SimpleGrid: primitive('div'), Link: primitive('a'),
  };
});
vi.mock('next/link', () => ({
  default: ({ href, onClick, children }: { href: string; onClick?: () => void; children?: ReactNode }) =>
    createElement('a', { href, onClick }, children),
}));
vi.mock('@/components/ui/Nav', () => ({ Nav: () => null }));
vi.mock('@/components/ui/Footer', () => ({ Footer: () => null }));
vi.mock('@/components/ui/Breadcrumbs', () => ({ Breadcrumbs: () => null }));

const ROOT = resolve(__dirname, '../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

const CITY_CONTENT = 'components/seo/ServiceCityContent.tsx';
const AREA_CONTENT = 'components/seo/ServiceAreaContent.tsx';
const FLOATING_BAR = 'components/ui/FloatingContactBar.tsx';

type Props = Record<string, unknown>;

interface Action {
  href: string;
  text: string;
  /** What one click on the link records. */
  tracked: string[];
}

interface PageActions {
  /** Every link that books, calls or opens WhatsApp, in page order. */
  actions: Action[];
  /** The props of each place a component is used, in page order. */
  uses: (component: unknown) => Props[];
}

const ACTION_HREF = /^(?:tel:|https:\/\/wa\.me\/|\/book(?:[/?#]|$)|\/emergency(?:[/?#]|$))/;

/**
 * Walks a tree of hook-free components down to its links without a DOM, and clicks each
 * link that books, calls or opens WhatsApp.
 */
function readActions(tree: ReactNode): PageActions {
  const actions: Action[] = [];
  const used: { component: unknown; props: Props }[] = [];

  const walk = (node: ReactNode, text: string[]): void => {
    if (typeof node === 'string' || typeof node === 'number') {
      text.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) walk(child, text);
      return;
    }
    if (!isValidElement<Props>(node)) return;
    if (typeof node.type === 'function') {
      used.push({ component: node.type, props: node.props });
      walk((node.type as (props: Props) => ReactNode)(node.props), text);
      return;
    }
    // A memo or forwardRef component cannot be called here, and its links would be missed.
    if (typeof node.type === 'object') throw new Error('The page holds a component this walk cannot render');

    const own: string[] = [];
    walk(node.props.children as ReactNode, own);
    text.push(...own);

    const href = node.props.href;
    if (node.type === 'a' && typeof href === 'string' && ACTION_HREF.test(href)) {
      tracked.log.length = 0;
      (node.props.onClick as (() => void) | undefined)?.();
      actions.push({ href, text: own.join('').replace(/\s+/g, ' ').trim(), tracked: [...tracked.log] });
    }
  };

  walk(tree, []);
  return {
    actions,
    uses: (component) => used.filter((use) => use.component === component).map((use) => use.props),
  };
}

async function cityHub(service: string, city: string): Promise<PageActions> {
  return readActions(await ServiceCityPage({ params: Promise.resolve({ service, city }) }));
}

async function areaPage(service: string, city: string, area: string): Promise<PageActions> {
  return readActions(await ServiceAreaPage({ params: Promise.resolve({ service, city, area }) }));
}

const TEL = `tel:${BUSINESS_PHONE_TEL}`;
const call = (label: string) => [`call ${label}`];
const whatsapp = (label: string) => [`whatsapp ${label}`];
/** A link to the service chooser. The wizard records the start itself when the customer moves on. */
const chooserBooking = (label: string) => [`event booking_cta_click conversion ${label}`];
/** A link that opens the wizard past the chooser, so the click also records the start. */
const emergencyBooking = (label: string) => ['booking start', ...chooserBooking(label)];

const serviceBySlug = (slug: string) => {
  const service = services.find((candidate) => candidate.slug === slug);
  if (!service) throw new Error(`No service ${slug} in lib/areas.ts`);
  return service;
};

const urgentServices = [serviceBySlug('emergency-tyre-fitting'), serviceBySlug('puncture-repair')];
const scheduledService = serviceBySlug('mobile-tyre-fitting');

describe('emergency and puncture city hubs', () => {
  it('names the kind of help and the city in the WhatsApp first message', async () => {
    const emergency = await cityHub('emergency-tyre-fitting', 'glasgow');
    const puncture = await cityHub('puncture-repair', 'glasgow');
    expect(emergency.uses(EmergencyActions)[0].whatsappMessage).toBe('Hi, I need emergency tyre fitting in Glasgow.');
    expect(puncture.uses(EmergencyActions)[0].whatsappMessage).toBe('Hi, I need puncture repair in Glasgow.');
  });

  it.each(urgentServices)('gives every $slug hub the shared pair in the hero and one bar for phones', async (service) => {
    for (const city of cities) {
      const page = await cityHub(service.slug, city.slug);
      // No lead is passed, so the shared default decides which action comes first.
      expect(page.uses(EmergencyActions), city.slug).toEqual([{
        source: `city_hero:${city.slug}`,
        whatsappMessage: `Hi, I need ${service.name.toLowerCase()} in ${city.name}.`,
      }]);
      expect(page.uses(StickyMobileEmergencyBar), city.slug).toEqual([{ source: `city_sticky:${city.slug}` }]);
    }
  });

  it.each(urgentServices)('tracks every action on a $slug hub and books an emergency job from each Book button', async (service) => {
    for (const city of cities) {
      const { actions } = await cityHub(service.slug, city.slug);
      const hero = `city_hero:${city.slug}`;
      const lower = `city_cta_book:${city.slug}`;
      const bar = `city_sticky:${city.slug}`;
      const message = `Hi, I need ${service.name.toLowerCase()} in ${city.name}.`;

      expect(actions.map(({ href, tracked: recorded }) => ({ href, tracked: recorded })), city.slug).toEqual([
        // The hero pair with its WhatsApp link.
        { href: EMERGENCY_BOOKING_HREF, tracked: emergencyBooking(hero) },
        { href: TEL, tracked: call(hero) },
        { href: buildWhatsAppHref(message), tracked: whatsapp(hero) },
        // BOOK NOW under the price.
        { href: EMERGENCY_BOOKING_HREF, tracked: emergencyBooking(lower) },
        // The closing band: the number, CALL NOW and BOOK ONLINE.
        { href: TEL, tracked: call(`city_cta_main:${city.slug}`) },
        { href: TEL, tracked: call(`city_cta_button:${city.slug}`) },
        { href: EMERGENCY_BOOKING_HREF, tracked: emergencyBooking(lower) },
        // The bar for phones.
        { href: EMERGENCY_BOOKING_HREF, tracked: emergencyBooking(bar) },
        { href: TEL, tracked: call(bar) },
      ]);
      expect(actions.slice(3, 7).map((action) => action.text), city.slug)
        .toEqual(['BOOK NOW', `CALL ${BUSINESS_PHONE_DISPLAY}`, 'CALL NOW', 'BOOK ONLINE']);
    }
  });
});

describe('mobile fitting city hub', () => {
  it('keeps its four hero buttons, tracks each one and sends the emergency one straight to the wizard', async () => {
    for (const city of cities) {
      const page = await cityHub(scheduledService.slug, city.slug);
      const hero = `city_hero:${city.slug}`;
      const lower = `city_cta_book:${city.slug}`;

      expect(page.actions, city.slug).toEqual([
        { href: TEL, text: 'CALL NOW', tracked: call(hero) },
        { href: EMERGENCY_BOOKING_HREF, text: 'EMERGENCY CALLOUT', tracked: emergencyBooking(`city_hero_emergency:${city.slug}`) },
        { href: '/book', text: 'SCHEDULE A FITTING', tracked: chooserBooking(`city_hero_schedule:${city.slug}`) },
        { href: buildWhatsAppHref(`Hi, I need mobile tyre fitting in ${city.name}.`), text: 'WHATSAPP US', tracked: whatsapp(hero) },
        { href: '/book', text: 'BOOK NOW', tracked: chooserBooking(lower) },
        { href: TEL, text: `CALL ${BUSINESS_PHONE_DISPLAY}`, tracked: call(`city_cta_main:${city.slug}`) },
        { href: TEL, text: 'CALL NOW', tracked: call(`city_cta_button:${city.slug}`) },
        { href: '/book', text: 'BOOK ONLINE', tracked: chooserBooking(lower) },
      ]);
      expect(page.uses(EmergencyActions), city.slug).toEqual([]);
    }
  });
});

describe('mobile fitting area pages', () => {
  it('tracks every action and sends the emergency button straight to the wizard', async () => {
    let pages = 0;
    for (const city of cities) {
      for (const area of getAreasForCity(city.slug)) {
        const page = await areaPage(scheduledService.slug, city.slug, area.slug);
        const where = `${city.slug}/${area.slug}`;
        const hero = `area_hero:${area.slug}`;
        const lower = `area_cta_book:${area.slug}`;

        expect(page.actions, where).toEqual([
          { href: TEL, text: 'CALL NOW', tracked: call(hero) },
          { href: EMERGENCY_BOOKING_HREF, text: 'EMERGENCY CALLOUT', tracked: emergencyBooking(`area_hero_emergency:${area.slug}`) },
          { href: '/book', text: 'SCHEDULE A FITTING', tracked: chooserBooking(`area_hero_schedule:${area.slug}`) },
          { href: buildWhatsAppHref(`Hi, I need mobile tyre fitting in ${area.name}, ${city.name}.`), text: 'WHATSAPP US', tracked: whatsapp(hero) },
          { href: '/book', text: 'BOOK NOW', tracked: chooserBooking(lower) },
          { href: TEL, text: `CALL ${BUSINESS_PHONE_DISPLAY}`, tracked: call(`area_cta_main:${area.slug}`) },
          { href: TEL, text: 'CALL NOW', tracked: call(`area_cta_button:${area.slug}`) },
          { href: '/book', text: 'BOOK ONLINE', tracked: chooserBooking(lower) },
        ]);
        expect(page.uses(StickyMobileEmergencyBar), where).toEqual([]);
        pages += 1;
      }
    }
    expect(pages).toBeGreaterThan(cities.length);
  });

  it('names the kind of help, the area and the city in the WhatsApp first message', async () => {
    const { actions } = await areaPage('mobile-tyre-fitting', 'glasgow', 'govan');
    const link = actions.find((action) => action.text === 'WHATSAPP US');
    expect(new URL(link!.href).searchParams.get('text')).toBe('Hi, I need mobile tyre fitting in Govan, Glasgow.');
  });
});

describe('one bottom bar on phones', () => {
  const floatingBar = read(FLOATING_BAR);
  const listed = (name: string): string[] => {
    const declared = floatingBar.match(new RegExp(`const ${name} = \\[([^\\]]*)\\];`));
    if (!declared) throw new Error(`${name} is not declared in ${FLOATING_BAR}`);
    return [...declared[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  };
  /** Whether the site-wide bar leaves a path alone, by its own two lists. */
  const floatingBarHiddenOn = (pathname: string) =>
    listed('HIDDEN_ROUTES').includes(pathname) || listed('HIDDEN_PREFIXES').some((prefix) => pathname.startsWith(prefix));

  it('reads the site-wide bar the way the bar reads itself', () => {
    expect(floatingBar).toContain('HIDDEN_ROUTES.includes(pathname) || HIDDEN_PREFIXES.some((p) => pathname.startsWith(p))');
    expect(floatingBarHiddenOn('/emergency')).toBe(true);
    expect(floatingBarHiddenOn('/')).toBe(false);
  });

  it('shows the hub bar exactly where the site-wide bar hides itself', async () => {
    for (const service of services) {
      for (const city of cities) {
        const pathname = `/${service.slug}/${city.slug}`;
        const page = await cityHub(service.slug, city.slug);
        expect(page.uses(StickyMobileEmergencyBar).length, pathname).toBe(floatingBarHiddenOn(pathname) ? 1 : 0);
      }
    }
  });

  it('leaves the mobile fitting area pages to the site-wide bar', () => {
    expect(floatingBarHiddenOn('/mobile-tyre-fitting/glasgow/govan')).toBe(false);
    expect(read(AREA_CONTENT)).not.toContain('StickyMobileEmergencyBar');
  });
});

describe('the two components as written', () => {
  const city = read(CITY_CONTENT);
  const area = read(AREA_CONTENT);
  const both: [string, string][] = [[CITY_CONTENT, city], [AREA_CONTENT, area]];

  it.each(both)('%s is a client component, so its click handlers run', (_file, source) => {
    expect(source.startsWith("'use client';")).toBe(true);
  });

  it.each(both)('%s links to no landing page on the way to a booking', (_file, source) => {
    expect(source).not.toMatch(/["'`]\/emergency(?=["'`/?#])/);
    expect(source).toContain('href={EMERGENCY_BOOKING_HREF}');
  });

  it('renders the shared pair and the shared bar once each in the city hub', () => {
    expect(city.match(/<EmergencyActions\b/g)).toHaveLength(1);
    expect(city.match(/<StickyMobileEmergencyBar\b/g)).toHaveLength(1);
    expect(city).toContain('<EmergencyActions source={`city_hero:${city.slug}`} whatsappMessage={whatsappMessage} />');
    expect(city).toContain('<StickyMobileEmergencyBar source={`city_sticky:${city.slug}`} />');
  });

  it('keeps the call labels that reports already use', () => {
    for (const label of ['city_hero:', 'city_cta_main:', 'city_cta_button:']) {
      expect(city, label).toContain(`trackCallClick(\`${label}\${city.slug}\`)`);
    }
    for (const label of ['area_hero:', 'area_cta_main:', 'area_cta_button:']) {
      expect(area, label).toContain(`trackCallClick(\`${label}\${area.slug}\`)`);
    }
  });

  it.each(both)('%s builds its WhatsApp link only through buildWhatsAppHref', (_file, source) => {
    expect(source).not.toMatch(/wa\.me|api\.whatsapp\.com|whatsapp:\/\//i);
    expect(source).toContain('href={buildWhatsAppHref(whatsappMessage)}');
  });

  it.each(both)('%s types no price and no phone number', (_file, source) => {
    expect(source).not.toMatch(/£\s*\d/);
    expect(source).not.toMatch(/&pound;|&#163;|\\u00a3/i);
    expect(source).not.toMatch(/\b0\d{3}\s?\d{3}\s?\d{4}\b|\+44/);
    expect(source).toContain('const PHONE_HREF = `tel:${BUSINESS_PHONE_TEL}`;');
  });

  it.each(both)('%s offers no call back', (_file, source) => {
    expect(source).not.toMatch(/call\s?-?\s?back|CallMeBack/i);
  });
});
