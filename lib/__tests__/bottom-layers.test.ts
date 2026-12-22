import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { continueBookingHref } from '@/components/ui/BookingReminder';
import { publishBannerHeight } from '@/components/ui/CookieBanner';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';

/*
  Three things are fixed to the bottom of a phone screen: the cookie banner, the Call bar and
  the unfinished-booking card. The banner publishes its height in --tr-cookie-h and the other
  two sit that far up, so it cannot cover them.
*/

const root = process.cwd();

function readSource(relativePath: string): string {
  return readFileSync(join(root, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

type CssRule = { readonly at: string; readonly selector: string; readonly body: string };

/** Every style rule of a stylesheet, with the @media or @supports it sits in. */
function parseRules(css: string, at = ''): CssRule[] {
  const rules: CssRule[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const open = css.indexOf('{', cursor);
    if (open === -1) break;
    const prelude = (css.slice(cursor, open).split(/[;}]/).pop() ?? '').replace(/\s+/g, ' ').trim();
    let depth = 1;
    let end = open + 1;
    while (end < css.length && depth > 0) {
      if (css[end] === '{') depth += 1;
      else if (css[end] === '}') depth -= 1;
      end += 1;
    }
    const body = css.slice(open + 1, end - 1);
    if (/^@(media|supports)\b/.test(prelude)) rules.push(...parseRules(body, `${at} ${prelude}`.trim()));
    else rules.push({ at, selector: prelude, body });
    cursor = end;
  }
  return rules;
}

const PHONES = '@media (max-width: 767px)';
const MOTION_ALLOWED = '@media (prefers-reduced-motion: no-preference)';
const MOTION_REDUCED = '@media (prefers-reduced-motion: reduce)';

const globalsCss = readSource('app/globals.css');
const cssRules = parseRules(globalsCss.replace(/\/\*[\s\S]*?\*\//g, ''));

/** The declarations of every rule that names this selector, inside the given @media (or outside any). */
function declarations(selector: string, at = ''): string {
  return cssRules
    .filter((rule) => rule.at === at && rule.selector.split(',').map((part) => part.trim()).includes(selector))
    .map((rule) => rule.body)
    .join('\n');
}

function valueOf(body: string, property: string): string | undefined {
  const match = new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+)`).exec(body);
  return match?.[1].trim();
}

const bannerSource = readSource('components/ui/CookieBanner.tsx');
const barSource = readSource('components/ui/FloatingContactBar.tsx');
const reminderSource = readSource('components/ui/BookingReminder.tsx');

/** The three first choices of the banner, as written in the source. */
function firstChoices() {
  const buttons = bannerSource.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
  return buttons
    .filter((button) => /className="cookie-consent-choice[ "]/.test(button))
    .map((button) => ({
      label: (button.replace(/<\/button>$/, '').split('>').pop() ?? '').trim(),
      onClick: /onClick=\{\(\) => ([^}]+)\}/.exec(button)?.[1].trim(),
      classes: (/className="([^"]+)"/.exec(button)?.[1] ?? '').split(' '),
      source: button,
    }));
}

describe('the cookie banner publishes its height', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function fakePage({
    withResizeObserver = true,
    devicePixelRatio = 1,
  }: { withResizeObserver?: boolean; devicePixelRatio?: number | null } = {}) {
    const properties = new Map<string, string>();
    const writes: Array<[string, string]> = [];
    const listeners = new Map<string, Set<() => void>>();
    const observers: Array<{ callback: () => void; observed: unknown[]; disconnected: boolean }> = [];
    let height = 0;

    const banner = { getBoundingClientRect: () => ({ height }) } as unknown as HTMLElement;

    vi.stubGlobal('document', {
      documentElement: {
        style: {
          setProperty: (name: string, value: string) => {
            properties.set(name, value);
            writes.push([name, value]);
          },
        },
      },
    });
    vi.stubGlobal('window', {
      devicePixelRatio: devicePixelRatio ?? undefined,
      addEventListener: (type: string, listener: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(listener);
      },
      removeEventListener: (type: string, listener: () => void) => {
        listeners.get(type)?.delete(listener);
      },
    });
    vi.stubGlobal(
      'ResizeObserver',
      withResizeObserver
        ? class {
            private readonly record: { callback: () => void; observed: unknown[]; disconnected: boolean };
            constructor(callback: () => void) {
              this.record = { callback, observed: [], disconnected: false };
              observers.push(this.record);
            }
            observe(target: unknown) {
              this.record.observed.push(target);
            }
            disconnect() {
              this.record.disconnected = true;
            }
          }
        : undefined,
    );

    return {
      banner,
      writes,
      observers,
      setHeight: (next: number) => {
        height = next;
      },
      published: () => properties.get('--tr-cookie-h'),
      fire: (type: string) => listeners.get(type)?.forEach((listener) => listener()),
      listening: (type: string) => listeners.get(type)?.size ?? 0,
    };
  }

  it('writes the height of the banner in px on the html element as soon as the banner is there', () => {
    const page = fakePage();
    page.setHeight(120);

    publishBannerHeight(page.banner);

    expect(page.writes).toEqual([['--tr-cookie-h', '120px']]);
  });

  it('rounds the height to a whole screen pixel, so a bar lifted by it stays sharp', () => {
    // [height the browser reports, screen pixels per CSS pixel, what is published]
    const cases: Array<[number, number, string]> = [
      [119.875, 1, '120px'],
      [104.25, 1, '104px'],
      [135.75, 1, '136px'],
      [119.875, 2, '120px'],
      [135.5, 2, '135.5px'],
      [119.875, 3, '120px'],
      [119.875, 2.625, '120px'],
      // An exact half goes down: that is where the browser draws the banner's top edge.
      [135.5, 1, '135px'],
      [131.5, 1, '131px'],
      [104.25, 2, '104px'],
    ];
    for (const [height, devicePixelRatio, expected] of cases) {
      const page = fakePage({ devicePixelRatio });
      page.setHeight(height);
      publishBannerHeight(page.banner);
      expect(page.published(), `${height}px at ${devicePixelRatio}x`).toBe(expected);
    }

    // On any screen: a whole number of screen pixels, and never more than half of one away.
    for (const devicePixelRatio of [1, 1.25, 1.5, 2, 2.625, 2.75, 3, 3.5, 4]) {
      for (const height of [98, 103.75, 104.25, 112, 119.875, 131.5, 135.5, 151.125, 268.5, 293.5, 304.5]) {
        const page = fakePage({ devicePixelRatio });
        page.setHeight(height);
        publishBannerHeight(page.banner);
        const published = page.published() ?? '';
        expect(published).toMatch(/^\d+(\.\d+)?px$/);
        const onScreen = parseFloat(published) * devicePixelRatio;
        expect(Math.abs(onScreen - Math.round(onScreen))).toBeLessThan(1e-9);
        expect(Math.abs(parseFloat(published) - height) * devicePixelRatio).toBeLessThanOrEqual(0.5 + 1e-9);
      }
    }
  });

  it('treats a browser that does not say how dense its screen is as one screen pixel per pixel', () => {
    const page = fakePage({ devicePixelRatio: null });
    page.setHeight(119.875);

    publishBannerHeight(page.banner);

    expect(page.published()).toBe('120px');
  });

  it('follows the banner when its size changes, on window resize and when the phone is turned', () => {
    const page = fakePage();
    page.setHeight(120);
    publishBannerHeight(page.banner);

    expect(page.observers).toHaveLength(1);
    expect(page.observers[0].observed).toEqual([page.banner]);

    page.setHeight(305);
    page.observers[0].callback();
    expect(page.published()).toBe('305px');

    page.setHeight(136);
    page.fire('resize');
    expect(page.published()).toBe('136px');

    page.setHeight(104);
    page.fire('orientationchange');
    expect(page.published()).toBe('104px');
  });

  it('does not write again while the height stays the same', () => {
    const page = fakePage();
    page.setHeight(120);
    publishBannerHeight(page.banner);

    page.fire('resize');
    page.fire('resize');
    page.observers[0].callback();
    // Less than half a screen pixel is no change either.
    page.setHeight(120.25);
    page.fire('resize');

    expect(page.writes).toHaveLength(1);
  });

  it('goes back to 0px and stops listening when the banner leaves the page', () => {
    const page = fakePage();
    page.setHeight(120);
    const stop = publishBannerHeight(page.banner);

    stop();

    expect(page.published()).toBe('0px');
    expect(page.observers[0].disconnected).toBe(true);
    expect(page.listening('resize')).toBe(0);
    expect(page.listening('orientationchange')).toBe(0);

    page.setHeight(300);
    page.fire('resize');
    page.fire('orientationchange');
    expect(page.published()).toBe('0px');
  });

  it('works in a browser without ResizeObserver', () => {
    const page = fakePage({ withResizeObserver: false });
    page.setHeight(120);

    const stop = publishBannerHeight(page.banner);
    expect(page.published()).toBe('120px');

    page.setHeight(136);
    page.fire('resize');
    expect(page.published()).toBe('136px');

    stop();
    expect(page.published()).toBe('0px');
  });

  it('is started and stopped by the banner element itself, so every way of hiding it resets the height', () => {
    expect(bannerSource).toContain("const COOKIE_HEIGHT_VAR = '--tr-cookie-h';");
    expect(bannerSource).toContain('root.style.setProperty(COOKIE_HEIGHT_VAR, height);');
    expect(bannerSource).toContain("root.style.setProperty(COOKIE_HEIGHT_VAR, '0px');");
    expect(bannerSource).toContain("typeof ResizeObserver === 'undefined'");
    expect(bannerSource).toContain('ref={bannerRef}');
    // One banner element: its ref is given the element when it appears and null when it goes.
    expect(bannerSource.match(/ref=\{bannerRef\}/g)).toHaveLength(1);
    expect(bannerSource).toContain('stopPublishingHeight.current?.();');
    expect(bannerSource).toContain('stopPublishingHeight.current = banner ? publishBannerHeight(banner) : null;');
  });
});

describe('the cookie banner still asks the same question', () => {
  it('offers the same three choices in the same order, each one tap', () => {
    expect(firstChoices().map(({ label, onClick }) => [label, onClick])).toEqual([
      ['Customise', 'setExpanded(true)'],
      ['Reject All', 'saveConsent(false, false)'],
      ['Accept All', 'saveConsent(true, true)'],
    ]);
  });

  it('gives Reject All the same row, size and area to tap as Accept All', () => {
    const [, reject, accept] = firstChoices();

    // Both take their size from the one class, and neither sets a size of its own.
    expect(reject.classes).toContain('cookie-consent-choice');
    expect(accept.classes).toContain('cookie-consent-choice');
    for (const choice of [reject, accept]) {
      expect(choice.source).not.toMatch(/\b(padding|minHeight|height|width|minWidth|flex)\w*\s*:/);
    }
    const sharedLook = /const btnLook: React\.CSSProperties = \{([\s\S]*?)\n {2}\};/.exec(bannerSource)?.[1];
    expect(sharedLook).toContain('fontSize: 13,');
    expect(sharedLook).not.toMatch(/\b(padding|minHeight|height|width)\w*\s*:/);

    // On phones the three share one grid row of equal columns.
    const row = declarations('.cookie-consent-banner .cookie-consent-choices', PHONES);
    expect(valueOf(row, 'display')).toBe('grid');
    expect(valueOf(row, 'grid-template-columns')).toBe('repeat(3, minmax(0, 1fr))');
    expect(valueOf(row, 'width')).toBe('100%');
    expect(bannerSource.match(/className="cookie-consent-choices"/g)).toHaveLength(1);

    // The area to tap is the button's own box and 4px above and below it. It is measured from
    // inside the border: the outlined buttons have a 1px border and the filled one has none.
    expect(reject.classes).not.toContain('cookie-consent-choice-filled');
    expect(accept.classes).toContain('cookie-consent-choice-filled');
    expect(reject.source).toContain('style={btnLook}');
    expect(bannerSource).toContain('border: `1px solid ${c.border}`,');
    expect(accept.source).toContain("border: 'none',");
    expect(valueOf(declarations('.cookie-consent-choice::before', PHONES), 'inset')).toBe('-5px -1px');
    expect(valueOf(declarations('.cookie-consent-choice-filled::before', PHONES), 'inset')).toBe('-4px 0');
  });

  it('keeps every first choice at least 44px tall on phones and 48px tall on wider screens', () => {
    expect(valueOf(declarations('.cookie-consent-choice'), 'min-height')).toBe('48px');
    expect(valueOf(declarations('.cookie-consent-choice'), 'padding')).toBe('10px 20px');
    expect(valueOf(declarations('.cookie-consent-choice', PHONES), 'min-height')).toBe('44px');
    expect(declarations('.cookie-consent-choice', PHONES)).not.toMatch(/display\s*:\s*none/);
  });

  it('stores the same answer, and grants nothing until there is one', () => {
    expect(bannerSource).toContain("from '@/lib/analytics/consent'");
    expect(bannerSource).toContain('essential: true,');
    expect(bannerSource).toContain("version: '2',");
    expect(bannerSource).toContain('saveStoredConsent(consent);');
    expect(bannerSource).toContain("window.dispatchEvent(new CustomEvent('cookie-consent-updated'));");
    expect(bannerSource).toContain('useState({ analytics: false, marketing: false })');
    expect(bannerSource).toContain('onClick={() => saveConsent(preferences.analytics, preferences.marketing)}');
  });

  it('shows under the same conditions as before', () => {
    expect(bannerSource).toContain("const HIDDEN_PREFIXES = ['/locate/'];");
    expect(bannerSource).toContain(
      'if (!show || customerPromptOpen || HIDDEN_PREFIXES.some((p) => pathname.startsWith(p))) return null;',
    );
    expect(bannerSource).toContain('const timer = setTimeout(() => setShow(true), 1000);');
  });

  it('cannot be closed without an answer and never closes by itself', () => {
    // The only timer is the one that shows the banner, and the only thing that hides it is an answer.
    expect(bannerSource.match(/setTimeout\(/g)).toHaveLength(1);
    expect(bannerSource.match(/setShow\(false\)/g)).toHaveLength(1);
    expect(/const saveConsent = useCallback\(([\s\S]*?)\}, \[\]\);/.exec(bannerSource)?.[1]).toContain('setShow(false);');
    expect(bannerSource).not.toMatch(/CloseButton|aria-label="(Close|Dismiss)[^"]*"/);
  });

  it('shows the whole title and message, with the link to the cookie policy', () => {
    expect(bannerSource).toContain("useState('We use cookies')");
    expect(bannerSource).toContain(
      "'We use essential cookies to make this site work. With your consent, we also use analytics cookies to improve your experience.'",
    );
    expect(bannerSource).toContain('{bannerTitle}');
    expect(bannerSource).toContain('{bannerMessage}');
    expect(bannerSource).toMatch(/<Link\s+href="\/cookie-policy"[\s\S]*?>\s*Learn more\s*<\/Link>/);
    expect(bannerSource).not.toMatch(/(display|visibility)=\{\{[^}]*'(none|hidden)'/);
    expect(bannerSource).not.toMatch(/lineClamp|truncate|textOverflow|sr-only|srOnly/);
  });

  it('names the banner and its two switches for screen readers', () => {
    expect(bannerSource).toContain('aria-label="Cookie consent"');
    expect(bannerSource).toContain('aria-label={label}');
    expect(bannerSource).toContain('label="Analytics cookies"');
    expect(bannerSource).toContain('label="Marketing cookies"');
  });
});

describe('the cookie banner is compact on phones', () => {
  it('uses 12px padding, a 1px rule and small type below 768px, and the old layout from there up', () => {
    expect(bannerSource).toContain('className="cookie-consent-banner"');
    expect(bannerSource).toContain("px={{ base: '12px', md: '24px' }}");
    expect(bannerSource).toContain("pt={{ base: '12px', md: '24px' }}");
    expect(bannerSource).toContain("pb={{ base: 'calc(12px + env(safe-area-inset-bottom, 0px))', md: '24px' }}");
    expect(bannerSource).toContain("borderTopWidth={{ base: '1px', md: '2px' }}");
    expect(bannerSource).toContain("fontSize={{ base: '12.5px', md: '14px' }}");
    expect(bannerSource).toContain("fontSize={{ base: '12.5px', md: '13px' }}");
  });

  it('never grows past the screen when the preferences are open', () => {
    const banner = declarations('.cookie-consent-banner');
    expect(valueOf(banner, 'max-height')).toBe('85vh');
    expect(valueOf(banner, 'overflow-y')).toBe('auto');
    expect(valueOf(declarations('.cookie-consent-banner', '@supports (max-height: 85dvh)'), 'max-height')).toBe('85dvh');
  });

  it('lets a finger that starts on the banner scroll the page', () => {
    // A scroll container with overscroll-behavior keeps the drag to itself, even when it has
    // nothing to scroll. Most phone visitors never answer the banner, so it must not do that.
    const bannerRules = cssRules.filter((rule) => rule.selector.includes('cookie-consent'));
    expect(bannerRules.length).toBeGreaterThan(8);
    for (const rule of bannerRules) {
      expect(rule.body).not.toMatch(/overscroll-behavior|touch-action/);
    }
    expect(bannerSource).not.toMatch(/overscrollBehavior|touchAction/);
  });

  it('shows keyboard focus on its buttons and its link', () => {
    const focus = declarations('.cookie-consent-banner button:focus-visible');
    expect(valueOf(focus, 'outline')).toBe('2px solid #FAFAFA');
    expect(declarations('.cookie-consent-banner a:focus-visible')).toBe(focus);
  });

  it('gives the switches and the text link a taller area to tap on phones', () => {
    expect(bannerSource).toContain('className="cookie-consent-toggle"');
    expect(bannerSource).toContain('className="cookie-consent-link"');
    // A 24px switch with 12px above and below; a 15px link with 33px above.
    expect(valueOf(declarations('.cookie-consent-toggle::before', PHONES), 'inset')).toBe('-12px -6px');
    expect(valueOf(declarations('.cookie-consent-link::before', PHONES), 'inset')).toBe('-33px 0 -4px');
    expect(valueOf(declarations('.cookie-consent-link', PHONES), 'white-space')).toBe('nowrap');
    for (const selector of ['.cookie-consent-choice::before', '.cookie-consent-toggle::before', '.cookie-consent-link::before']) {
      expect(valueOf(declarations(selector, PHONES), 'position')).toBe('absolute');
      expect(valueOf(declarations(selector, PHONES), 'content')).toBe("''");
    }
  });
});

describe('the Call bar and the dock sit on top of the cookie banner', () => {
  const LIFT = 'translateY(calc(var(--tr-cookie-h, 0px) * -1))';

  it('lifts the phone bar by the height of the banner', () => {
    expect(barSource).toContain('var(--tr-cookie-h');
    expect(barSource).toContain(`transform: typing ? 'translateY(120%)' : '${LIFT}',`);
    expect(barSource).toContain("transition: 'transform 0.2s ease',");
  });

  it('lifts the desktop dock by the same height', () => {
    const dock = /<Box\b[^>]*className="floating-action-stack"[^>]*>/.exec(barSource)?.[0] ?? '';
    expect(dock).toContain(`transform="${LIFT}"`);
    expect(dock).toContain('transition="transform 0.2s ease"');
    expect(dock).toContain('bottom="24px"');
  });

  it('keeps the back-to-top button above the bar', () => {
    expect(barSource).toContain("bottom: 'calc(env(safe-area-inset-bottom, 0px) + 76px + var(--tr-cookie-h, 0px))',");
  });

  it('still hides on the pages that have their own bar, and keeps its number and WhatsApp link', () => {
    expect(barSource).toContain("const HIDDEN_ROUTES = ['/emergency'];");
    expect(barSource).toContain(
      "const HIDDEN_PREFIXES = ['/admin', '/dashboard', '/driver', '/emergency-tyre-fitting', '/puncture-repair/', '/locate/', '/success/'];",
    );
    expect(barSource).toContain("'/puncture-repair/'");
    expect(barSource).toContain('HIDDEN_ROUTES.includes(pathname)');
    expect(barSource).toContain('pathname.startsWith(p)');
    expect(barSource).toContain('const PHONE_NUMBER: string = BUSINESS_PHONE_DISPLAY;');
    expect(barSource).toContain('buildWhatsAppHref(FALLBACK_WHATSAPP_MESSAGE, WHATSAPP_PHONE)');
    expect(barSource).not.toContain('NEXT_PUBLIC_PHONE_NUMBER');
  });

  it('keeps the class names that other code relies on', () => {
    for (const name of [
      'sticky-cta-bar',
      'sticky-cta-top',
      'floating-call-btn',
      'floating-wa-btn',
      'booking-flow-call-btn',
      'floating-action-stack',
    ]) {
      expect(barSource).toMatch(new RegExp(`['" ]${name}['" ]`));
    }
  });
});

describe('the unfinished-booking card sits above the bar and the banner', () => {
  it('leaves room for the Call bar on phones and adds the height of the banner everywhere', () => {
    expect(reminderSource).toContain('var(--tr-cookie-h');
    expect(reminderSource).toContain('className="booking-reminder-card"');
    expect(reminderSource).toContain("base: 'calc(env(safe-area-inset-bottom, 0px) + 76px + var(--tr-cookie-h, 0px))',");
    expect(reminderSource).toContain("md: 'calc(24px + var(--tr-cookie-h, 0px))',");
  });

  it('is readable from the first frame: it rises into place and never fades in', () => {
    expect(reminderSource).not.toMatch(/fadeUp|opacity/);
    const keyframes = cssRules.find((rule) => rule.selector === '@keyframes bookingReminderRise');
    expect(keyframes?.body).toContain('translateY');
    expect(keyframes?.body).not.toContain('opacity');
    expect(valueOf(declarations('.booking-reminder-card', MOTION_ALLOWED), 'animation')).toMatch(/^bookingReminderRise /);
    // Outside that media query the card is only moved, never animated.
    expect(declarations('.booking-reminder-card')).not.toMatch(/animation/);
    expect(valueOf(declarations('.booking-reminder-card'), 'transition')).toBe('bottom 0.2s ease');
  });

  it('makes its three controls 48px tall to tap', () => {
    // 36px controls with a 1px border: 7px beyond the padding edge is 6px beyond the border.
    expect(reminderSource).toContain("const TAP_AREA = { content: '\"\"', position: 'absolute', inset: '-7px -1px' } as const;");
    expect(reminderSource.match(/_before=\{TAP_AREA\}/g)).toHaveLength(2);
    expect(reminderSource).toContain("_before={{ ...TAP_AREA, inset: '-7px' }}");
    expect(reminderSource.match(/h="36px"/g)).toHaveLength(2);
  });

  it('sends an emergency draft back into the emergency booking, and any other draft to /book', () => {
    expect(EMERGENCY_BOOKING_HREF).toBe('/book?service=emergency');
    expect(continueBookingHref({ state: { bookingType: 'emergency' } })).toBe(EMERGENCY_BOOKING_HREF);
    expect(continueBookingHref({ state: { bookingType: 'scheduled' } })).toBe('/book');
    expect(continueBookingHref({ state: { bookingType: null } })).toBe('/book');
    expect(continueBookingHref({})).toBe('/book');
    expect(continueBookingHref(null)).toBe('/book');
  });

  it('reads the draft again when Continue booking is pressed', () => {
    expect(reminderSource).toContain('window.location.href = continueBookingHref(hasActiveDraft());');
    expect(reminderSource).toContain("import { BOOKING_DRAFT_KEY } from '@/lib/booking/draft-key';");
    expect(reminderSource).not.toContain("'tyrerescue_booking_draft'");
  });
});

describe('the page and the reduced-motion setting', () => {
  it('lets the end of a page scroll clear of the bar and the banner on phones', () => {
    expect(valueOf(declarations('body', PHONES), 'padding-bottom')).toBe(
      'calc(60px + env(safe-area-inset-bottom, 0px) + var(--tr-cookie-h, 0px))',
    );
  });

  it('starts with no banner height', () => {
    expect(valueOf(declarations(':root'), '--tr-cookie-h')).toBe('0px');
  });

  it('moves the bottom layers at once for people who asked for less motion', () => {
    const selectors = ['.sticky-cta-bar', '.floating-action-stack', '.booking-reminder-card'];
    for (const selector of selectors) {
      expect(valueOf(declarations(selector, MOTION_REDUCED), 'transition')).toBe('none !important');
    }
  });

  it('still hides the bars and the banner while the app-install prompt is open', () => {
    for (const name of ['sticky-cta-bar', 'sticky-cta-top', 'cookie-consent-banner']) {
      expect(declarations(`body[data-customer-install-prompt-open="true"] .${name}`)).toContain('pointer-events: none !important;');
    }
  });
});
