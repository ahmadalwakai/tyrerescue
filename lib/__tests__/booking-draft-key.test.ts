import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { load } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BookingHelpLine, trackBookingHelpCall, type BookingHelpLineProps } from '@/components/booking/BookingHelpLine';
import { trackCallClick } from '@/lib/analytics/gtag';
import { BOOKING_DRAFT_KEY } from '@/lib/booking/draft-key';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { CUSTOMER_BRANDS } from '@/lib/config/site';
import { colorTokens } from '@/lib/design-tokens';

vi.mock('@/lib/analytics/gtag', () => ({ trackCallClick: vi.fn() }));

const ROOT = resolve(__dirname, '../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

// ── What the browser downloads with a route file ──
// Server modules are followed only to find the 'use client' files they render.
// Those files, and everything they import statically, go to the browser with
// the page. import() is a separate chunk fetched on demand, so it is not followed.

const STATIC_IMPORT = /^[ \t]*(?:import|export)\s+(?!type[\s{])(?:[^'";]*?\bfrom\s*)?['"]([^'"]+)['"]/gm;
const USE_CLIENT = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use client\1/;
const CODE_FILE = /\.[cm]?[jt]sx?$/;
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.json', '.css'];

function staticImports(file: string): string[] {
  return CODE_FILE.test(file) ? [...read(file).matchAll(STATIC_IMPORT)].map((match) => match[1]) : [];
}

const isLocalSpecifier = (specifier: string) => specifier.startsWith('@/') || specifier.startsWith('.');

function resolveLocal(specifier: string, importer: string): string | null {
  if (!isLocalSpecifier(specifier)) return null;
  const base = specifier.startsWith('@/')
    ? join(ROOT, specifier.slice(2))
    : resolve(ROOT, dirname(importer), specifier);
  const candidates = [...EXTENSIONS.map((ext) => base + ext), join(base, 'index.ts'), join(base, 'index.tsx')];
  const found = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  return found ? relative(ROOT, found).replace(/\\/g, '/') : null;
}

interface Reached {
  /** Every module reached, with the module that imports it (null for a start). */
  importedBy: Map<string, string | null>;
  /** The reached modules that are files of this repo rather than packages. */
  files: Set<string>;
}

function follow(starts: string[], expand: (file: string) => boolean = () => true): Reached {
  const importedBy = new Map<string, string | null>(starts.map((start) => [start, null]));
  const files = new Set(starts);
  const queue = [...starts];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (!expand(file)) continue;
    for (const specifier of staticImports(file)) {
      const local = resolveLocal(specifier, file);
      const target = local ?? specifier;
      if (importedBy.has(target)) continue;
      importedBy.set(target, file);
      if (local) {
        files.add(local);
        queue.push(local);
      }
    }
  }
  return { importedBy, files };
}

function browserModulesOf(routeFile: string) {
  const isClientFile = (file: string) => USE_CLIENT.test(read(file));
  const server = follow([routeFile], (file) => !isClientFile(file));
  const client = follow([...server.files].filter(isClientFile));
  // Up through the client files to the one the server renders, then up to the route file.
  const chain = (module: string) => {
    const steps = [module];
    for (const { importedBy } of [client, server]) {
      for (let from = importedBy.get(steps[0]); from; from = importedBy.get(steps[0])) steps.unshift(from);
    }
    return steps.join(' > ');
  };
  return { modules: [...client.importedBy.keys()], chain };
}

const HEAVY_MODULE =
  /^(?:components\/booking\/|lib\/data\/|lib\/areas\.ts$|mapbox-gl(?:\/|$)|@stripe\/|recharts(?:\/|$))/;

const DRAFT_KEY_IMPORT = /import\s*\{[^}]*\bBOOKING_DRAFT_KEY\b[^}]*\}\s*from\s*['"]@\/lib\/booking\/draft-key['"]/;
// A module path under components/booking, written with the alias or from components/ui.
const WIZARD_FOLDER_PATH = /['"](?:@\/components|\.\.)\/booking\//;

describe('the booking draft key', () => {
  it('keeps the value customers already have unfinished bookings saved under', () => {
    expect(BOOKING_DRAFT_KEY).toBe('tyrerescue_booking_draft');
  });

  it('is the key the Tyre Rescue wizard saves under', () => {
    expect(CUSTOMER_BRANDS.tyre_rescue.bookingDraftKey).toBe(BOOKING_DRAFT_KEY);
  });

  it('lives in a module that imports nothing', () => {
    expect(staticImports('lib/booking/draft-key.ts')).toEqual([]);
    expect(read('lib/booking/draft-key.ts')).not.toMatch(/\bimport\s*\(|\brequire\s*\(/);
  });

  it('is still exported from the booking wizard, which reads it from that module', () => {
    const wizard = read('components/booking/BookingWizard.tsx');
    expect(wizard).toMatch(DRAFT_KEY_IMPORT);
    expect(wizard).toMatch(/^export\s*\{[^}]*\bBOOKING_DRAFT_KEY\b[^}]*\}/m);
    expect(wizard).not.toContain(`'${BOOKING_DRAFT_KEY}'`);
  });

  it.each(['components/ui/BookingReminder.tsx', 'components/ui/WhatsAppQuickHelpSheet.tsx'])(
    'is read by %s from that module, with nothing imported from the wizard folder',
    (file) => {
      const source = read(file);
      expect(source).toMatch(DRAFT_KEY_IMPORT);
      expect(source).not.toMatch(WIZARD_FOLDER_PATH);
      expect(source).not.toContain(`'${BOOKING_DRAFT_KEY}'`);
    },
  );
});

describe('what every page downloads with the root layout', () => {
  const { modules, chain } = browserModulesOf('app/layout.tsx');
  const heavy = (reached: string[]) => reached.filter((module) => HEAVY_MODULE.test(module));

  // The guard at the end passes when the trace finds nothing heavy. These two
  // make sure that is not because the trace found nothing at all.
  it('is traced into the client components the layout renders, with every import resolved', () => {
    expect(modules.some((module) => module.startsWith('components/'))).toBe(true);
    expect(modules).toContain('react');
    expect(modules.filter(isLocalSpecifier)).toEqual([]);
  });

  it('is traced by something that does find the wizard, on the booking page', () => {
    const bookingPage = browserModulesOf('app/(public)/book/page.tsx');
    expect(heavy(bookingPage.modules).map(bookingPage.chain)).toContain(
      'app/(public)/book/page.tsx > components/booking/BookingWizard.tsx',
    );
  });

  it('has none of the booking wizard, the map, card payments, charts or the big data files', () => {
    expect(heavy(modules).map(chain)).toEqual([]);
  });
});

describe('the cookie banner height variable', () => {
  it('is declared on the root element as 0px, for the banner to set while it is on screen', () => {
    const root = read('app/globals.css').match(/:root\s*\{([^}]*)\}/);
    expect(root).not.toBeNull();
    expect(root![1]).toMatch(/--tr-cookie-h:\s*0px;/);
  });
});

describe('BookingHelpLine', () => {
  const render = (props: BookingHelpLineProps) => load(renderToString(createElement(BookingHelpLine, props)));
  const styleOf = (props: BookingHelpLineProps, selector: string) => render(props)(selector).attr('style') ?? '';
  const source = read('components/booking/BookingHelpLine.tsx');

  afterEach(() => {
    vi.mocked(trackCallClick).mockReset();
  });

  it('is one paragraph: the lead, then a link that calls the business line', () => {
    const $ = render({ step: 'pricing' });
    expect($('p')).toHaveLength(1);
    expect($('p').text()).toBe(`Stuck, or want to check something? Call ${BUSINESS_PHONE_DISPLAY}`);
    const link = $('p a');
    expect(link).toHaveLength(1);
    expect(link.attr('href')).toBe(`tel:${BUSINESS_PHONE_TEL}`);
    expect(link.text()).toBe(`Call ${BUSINESS_PHONE_DISPLAY}`);
  });

  it('keeps the digits alone in their own element, where call tracking can swap them', () => {
    const $ = render({ step: 'pricing' });
    const digits = $('a span');
    expect(digits).toHaveLength(1);
    expect(digits.contents().toArray().map((node) => node.type)).toEqual(['text']);
    expect(digits.text()).toBe(BUSINESS_PHONE_DISPLAY);
    // The link is named by its own text, so its name follows a swapped number.
    expect($('a').attr('aria-label')).toBeUndefined();
  });

  it('shows the lead it is given, or none', () => {
    expect(render({ step: 'payment', lead: 'Card not going through?' })('p').text()).toBe(
      `Card not going through? Call ${BUSINESS_PHONE_DISPLAY}`,
    );
    expect(render({ step: 'payment', lead: '' })('p').text()).toBe(`Call ${BUSINESS_PHONE_DISPLAY}`);
  });

  it('gives the link a tap target 48px high and never hides keyboard focus', () => {
    const link = styleOf({ step: 'pricing' }, 'a');
    expect(link).toContain('display:inline-block');
    expect(link).toContain('min-height:48px');
    expect(source).toContain("matches(':focus-visible')");
    expect(source).not.toMatch(/outline:\s*['"`]?(?:none|0)\b/);
  });

  it('is plain muted text by default, and a bordered box on the card colour when boxed', () => {
    const muted = styleOf({ step: 'pricing' }, 'p');
    expect(muted).toContain(`color:${colorTokens.muted}`);
    expect(muted).not.toMatch(/border|background/);

    const boxed = styleOf({ step: 'pricing', tone: 'boxed' }, 'p');
    expect(boxed).toContain(`background:${colorTokens.card}`);
    expect(boxed).toContain(`border:1px solid ${colorTokens.border}`);
  });

  it('counts the call under its step', () => {
    expect(source).toContain('onClick={() => trackBookingHelpCall(step)}');
    trackBookingHelpCall('pricing');
    expect(trackCallClick).toHaveBeenCalledTimes(1);
    expect(trackCallClick).toHaveBeenCalledWith('booking_help:pricing');
  });

  it('never lets a tracking failure reach the tap', () => {
    vi.mocked(trackCallClick).mockImplementation(() => {
      throw new Error('analytics is down');
    });
    expect(() => trackBookingHelpCall('pricing')).not.toThrow();
  });

  it('takes the number from the business constants and types none of its own', () => {
    expect(source.startsWith("'use client';")).toBe(true);
    expect(source).toMatch(
      /import\s*\{\s*BUSINESS_PHONE_DISPLAY,\s*BUSINESS_PHONE_TEL\s*\}\s*from\s*'@\/lib\/config\/business-contact';/,
    );
    expect(source).toContain('href={`tel:${BUSINESS_PHONE_TEL}`}');
    expect(source).toContain('<span>{BUSINESS_PHONE_DISPLAY}</span>');
    expect(source.match(/tel:/g)).toHaveLength(1);
    expect(source).not.toMatch(/(?:\+?44[\s-]?|0)\d{2,4}[\s-]?\d{3}[\s-]?\d{3,4}/);
  });
});
