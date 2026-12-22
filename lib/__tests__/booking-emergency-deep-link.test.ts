import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type FunctionComponent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button, ChakraProvider } from '@chakra-ui/react';
import { load, type CheerioAPI } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BookPage from '@/app/(public)/book/page';
import {
  BookingWizard,
  loadDraft,
  planDraftResume,
  RESUME_AT_SAVED_STEP_MS,
  type BookingWizardProps,
  type DraftEnvelope,
  type DraftResumePlan,
} from '@/components/booking/BookingWizard';
import {
  LocationCheckProblem,
  readLocationCheck,
  StepLocation,
  type LocationValidation,
} from '@/components/booking/StepLocation';
import {
  getStepsForBookingType,
  initialWizardState,
  type WizardState,
  type WizardStep,
} from '@/components/booking/types';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { CUSTOMER_BRANDS } from '@/lib/config/site';
import { system } from '@/lib/theme';

// The page reads the request's host to pick the brand, and the wizard reads the
// router and the session. None of them exists outside a request or a browser.
const request = vi.hoisted(() => ({ host: 'www.tyrerescue.uk' }));

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: request.host }),
}));

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push() {}, replace() {}, back() {}, forward() {}, refresh() {}, prefetch() {} }),
  usePathname: () => '/book',
}));

vi.mock('next-auth/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next-auth/react')>()),
  useSession: () => ({ data: null, status: 'unauthenticated', update: async () => null }),
}));

afterEach(() => {
  request.host = 'www.tyrerescue.uk';
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ── Fixtures ──

const NOW = Date.UTC(2026, 11, 21, 21, 30);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** What the page gives the wizard for /book?service=emergency. */
const LINK_STATE = { bookingType: 'emergency', serviceType: 'fit' } as const satisfies Partial<WizardState>;
const LINK_STEP: WizardStep = 'location';

/** An emergency booking filled in as far as the customer's own details. */
const TYPED = {
  bookingType: 'emergency',
  serviceType: 'repair',
  address: '12 Byres Road, Glasgow, G11 5JY',
  lat: 55.8721,
  lng: -4.2936,
  distanceMiles: 2.4,
  vehicleReg: 'AB12CDE',
  tyreSize: { width: '205', aspect: '55', rim: '16' },
  quantity: 2,
  customerName: 'Jo Bloggs',
  customerEmail: 'jo@example.com',
  customerPhone: '07700 900123',
} as const satisfies Partial<WizardState>;

function draft({
  state = {},
  step = 'tyre-details',
  age = 5 * MINUTE,
}: { state?: Partial<WizardState>; step?: WizardStep; age?: number } = {}): DraftEnvelope {
  return {
    version: 1,
    state: { ...initialWizardState, ...TYPED, ...state },
    currentStep: step,
    updatedAt: NOW - age,
  };
}

function fromEmergencyLink(saved: DraftEnvelope | null): DraftResumePlan {
  return planDraftResume({
    mode: 'same-booking-type',
    entryState: LINK_STATE,
    entryStep: LINK_STEP,
    draft: saved,
    now: NOW,
  });
}

const KEEP_PAGE_ENTRY: DraftResumePlan = { state: null, step: null };

const STEPS_AFTER_THE_ADDRESS: WizardStep[] = ['eligibility', 'tyre-details', 'pricing', 'customer-details'];

// ── The resume decision ──

describe('emergency link: an unfinished emergency booking is kept', () => {
  it('is the link every emergency "book" button uses', () => {
    expect(EMERGENCY_BOOKING_HREF).toBe('/book?service=emergency');
  });

  it('keeps what the customer typed', () => {
    const saved = draft();
    const plan = fromEmergencyLink(saved);

    expect(plan.state).toEqual(saved.state);
    expect(plan.state).toMatchObject({
      address: TYPED.address,
      lat: TYPED.lat,
      lng: TYPED.lng,
      distanceMiles: TYPED.distanceMiles,
      vehicleReg: TYPED.vehicleReg,
      tyreSize: TYPED.tyreSize,
      quantity: TYPED.quantity,
      customerName: TYPED.customerName,
      customerEmail: TYPED.customerEmail,
      customerPhone: TYPED.customerPhone,
    });
  });

  it("lets the draft's own service win over the link's default", () => {
    expect(LINK_STATE.serviceType).toBe('fit');
    expect(fromEmergencyLink(draft()).state?.serviceType).toBe('repair');
    // Not chosen yet stays not chosen: the tyre details step asks.
    expect(fromEmergencyLink(draft({ state: { serviceType: null } })).state?.serviceType).toBeNull();
  });

  it('gives a draft saved by an older wizard the fields it does not have', () => {
    const saved = draft();
    const older: Partial<WizardState> = { ...saved.state };
    delete older.fulfillmentOption;
    delete older.quoteNotice;

    const plan = fromEmergencyLink({ ...saved, state: older as WizardState });

    expect(plan.state).toEqual(saved.state);
  });

  it.each(STEPS_AFTER_THE_ADDRESS)('reopens a draft saved in the last 30 minutes at its own step: %s', (step) => {
    expect(fromEmergencyLink(draft({ step, age: 29 * MINUTE })).step).toBe(step);
  });

  it('counts exactly 30 minutes as recent and anything over as old', () => {
    expect(RESUME_AT_SAVED_STEP_MS).toBe(30 * MINUTE);
    expect(fromEmergencyLink(draft({ step: 'pricing', age: RESUME_AT_SAVED_STEP_MS })).step).toBe('pricing');
    expect(fromEmergencyLink(draft({ step: 'pricing', age: RESUME_AT_SAVED_STEP_MS + 1 })).step).toBe('location');
  });

  it.each([31 * MINUTE, 2 * HOUR, 23 * HOUR])(
    'reopens an older draft at the address step, with its answers kept (%d ms old)',
    (age) => {
      for (const step of [...STEPS_AFTER_THE_ADDRESS, 'payment'] as WizardStep[]) {
        const saved = draft({ step, age });
        expect(fromEmergencyLink(saved)).toEqual({ state: saved.state, step: 'location' });
      }
    },
  );

  it('reopens a saved payment step at the details step, as the scheduled flow does', () => {
    expect(fromEmergencyLink(draft({ step: 'payment' })).step).toBe('customer-details');

    const scheduled = draft({ state: { bookingType: 'scheduled' }, step: 'payment' });
    const plainBook = planDraftResume({ mode: true, draft: scheduled, now: NOW });
    expect(plainBook.step).toBe('customer-details');
  });

  it('never opens the payment step, whatever was saved', () => {
    const everyStep = getStepsForBookingType('scheduled').map((step) => step.key).concat('eligibility');
    for (const step of everyStep) {
      for (const age of [0, 29 * MINUTE, 31 * MINUTE, 23 * HOUR]) {
        expect(fromEmergencyLink(draft({ step, age })).step).not.toBe('payment');
      }
    }
  });

  it.each(['service-type', 'location'] as WizardStep[])(
    'opens at the address step when the draft was left on %s',
    (step) => {
      const saved = draft({ step });
      expect(fromEmergencyLink(saved)).toEqual({ state: saved.state, step: 'location' });
    },
  );

  it.each(['tyre-selection', 'schedule'] as WizardStep[])(
    'opens at the address step when the saved step is not part of an emergency booking: %s',
    (step) => {
      expect(getStepsForBookingType('emergency').map((entry) => entry.key)).not.toContain(step);
      const saved = draft({ step });
      expect(fromEmergencyLink(saved)).toEqual({ state: saved.state, step: 'location' });
    },
  );

  it.each([...STEPS_AFTER_THE_ADDRESS, 'payment'] as WizardStep[])(
    'opens at the address step when the draft has no position to work from: %s',
    (step) => {
      for (const missing of [{ lat: null, lng: null }, { lat: null }, { lng: null }] as Partial<WizardState>[]) {
        const saved = draft({ step, state: missing });
        expect(fromEmergencyLink(saved)).toEqual({ state: saved.state, step: 'location' });
      }
    },
  );

  it('treats a draft with no timestamp as old', () => {
    const saved = { ...draft({ step: 'pricing' }), updatedAt: undefined } as unknown as DraftEnvelope;
    expect(fromEmergencyLink(saved)).toEqual({ state: saved.state, step: 'location' });
  });
});

describe('emergency link: everything else starts as it did before', () => {
  it('starts afresh with no draft', () => {
    expect(fromEmergencyLink(null)).toEqual(KEEP_PAGE_ENTRY);
  });

  it('ignores a scheduled draft, at any step and any age', () => {
    for (const step of getStepsForBookingType('scheduled').map((entry) => entry.key)) {
      for (const age of [0, 5 * MINUTE, 23 * HOUR]) {
        const saved = draft({ state: { bookingType: 'scheduled' }, step, age });
        expect(fromEmergencyLink(saved)).toEqual(KEEP_PAGE_ENTRY);
      }
    }
  });

  it('ignores a draft with no booking type chosen', () => {
    expect(fromEmergencyLink(draft({ state: { bookingType: null }, step: 'service-type' }))).toEqual(KEEP_PAGE_ENTRY);
  });

  it('ignores a draft it cannot read, without failing', () => {
    const noState = { version: 1, currentStep: 'pricing', updatedAt: NOW } as unknown as DraftEnvelope;
    expect(fromEmergencyLink(noState)).toEqual(KEEP_PAGE_ENTRY);
  });

  it('ignores the draft when the entry also carries an address, a registration, a size or a quantity', () => {
    const extras: Partial<WizardState>[] = [
      { address: 'G1 1AA' },
      { vehicleReg: 'AB12CDE' },
      { tyreSize: { width: '205', aspect: '55', rim: '16' } },
      { quantity: 2 },
    ];
    for (const extra of extras) {
      const plan = planDraftResume({
        mode: 'same-booking-type',
        entryState: { ...LINK_STATE, ...extra },
        entryStep: LINK_STEP,
        draft: draft(),
        now: NOW,
      });
      expect(plan).toEqual(KEEP_PAGE_ENTRY);
    }
  });

  it('ignores the draft when the entry names no booking type', () => {
    for (const entryState of [undefined, {}, { serviceType: 'fit' }] as (Partial<WizardState> | undefined)[]) {
      const plan = planDraftResume({ mode: 'same-booking-type', entryState, draft: draft(), now: NOW });
      expect(plan).toEqual(KEEP_PAGE_ENTRY);
    }
  });
});

/**
 * The wizard's hydration rule as it was before the emergency link learned to
 * resume, kept here word for word as the reference for the two old modes.
 */
function resumeAsBefore(
  resumeDraft: boolean,
  entry: Partial<WizardState> | undefined,
  initialStep: WizardStep | undefined,
  saved: DraftEnvelope | null,
): DraftResumePlan {
  const used = resumeDraft ? saved : null;
  if (!used) return { state: null, step: null };
  const merged = { ...initialWizardState, ...used.state, ...entry };
  const draftTypeMatchesEntry = entry?.bookingType
    ? used.state.bookingType === entry.bookingType
    : used.state.bookingType !== 'emergency';
  let step: WizardStep | null = null;
  if (!initialStep && used.currentStep && draftTypeMatchesEntry) {
    step = used.currentStep === 'payment' ? 'customer-details' : used.currentStep;
  }
  return { state: merged, step };
}

describe('plain /book and links with details behave exactly as before', () => {
  const entries: (Partial<WizardState> | undefined)[] = [
    undefined,
    { bookingType: 'emergency', serviceType: 'fit' },
    { bookingType: 'scheduled', serviceType: 'fit' },
    { bookingType: 'scheduled', serviceType: 'repair' },
    { address: 'G1 1AA' },
    { bookingType: 'emergency', serviceType: 'fit', address: 'G1 1AA', quantity: 2 },
  ];
  const allSteps: WizardStep[] = [
    'service-type',
    'location',
    'eligibility',
    'tyre-details',
    'tyre-selection',
    'schedule',
    'pricing',
    'customer-details',
    'payment',
  ];
  const drafts: (DraftEnvelope | null)[] = [null];
  for (const bookingType of ['emergency', 'scheduled', null] as WizardState['bookingType'][]) {
    for (const step of allSteps) {
      for (const age of [MINUTE, 45 * MINUTE, 23 * HOUR]) {
        drafts.push(draft({ state: { bookingType }, step, age }));
      }
    }
  }

  it.each([true, false])('resumeDraft=%s gives the same result as the old rule for every entry and draft', (mode) => {
    let compared = 0;
    for (const entryState of entries) {
      for (const entryStep of [undefined, 'location'] as (WizardStep | undefined)[]) {
        for (const saved of drafts) {
          expect(planDraftResume({ mode, entryState, entryStep, draft: saved, now: NOW })).toEqual(
            resumeAsBefore(mode, entryState, entryStep, saved),
          );
          compared += 1;
        }
      }
    }
    expect(compared).toBe(entries.length * 2 * drafts.length);
  });

  it('plain /book reopens a scheduled draft at its step, however old', () => {
    const saved = draft({ state: { bookingType: 'scheduled' }, step: 'schedule', age: 23 * HOUR });
    expect(planDraftResume({ mode: true, draft: saved, now: NOW })).toEqual({ state: saved.state, step: 'schedule' });
  });

  it('plain /book keeps an emergency draft on the service chooser', () => {
    const saved = draft({ step: 'pricing' });
    expect(planDraftResume({ mode: true, draft: saved, now: NOW })).toEqual({ state: saved.state, step: null });
  });

  it('a link with details ignores every draft', () => {
    const entryState: Partial<WizardState> = { ...LINK_STATE, address: 'G1 1AA' };
    for (const saved of [draft(), draft({ state: { bookingType: 'scheduled' }, step: 'schedule' })]) {
      expect(planDraftResume({ mode: false, entryState, entryStep: 'location', draft: saved, now: NOW })).toEqual(
        KEEP_PAGE_ENTRY,
      );
    }
  });
});

// ── The wizard's own expiry rules come first ──

function stubStorage(entries: Record<string, unknown>): Map<string, string> {
  const store = new Map(Object.entries(entries).map(([key, value]) => [key, JSON.stringify(value)]));
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  return store;
}

describe('emergency link: a draft the wizard has thrown away is not resumed', () => {
  const key = CUSTOMER_BRANDS.tyre_rescue.bookingDraftKey;

  it('reads the saved draft in the format the wizard has always written', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const saved = draft({ step: 'tyre-details', age: 23 * HOUR });
    stubStorage({ [key]: saved });

    expect(Object.keys(saved).sort()).toEqual(['currentStep', 'state', 'updatedAt', 'version']);
    expect(loadDraft(key)).toEqual(saved);
    expect(fromEmergencyLink(loadDraft(key))).toEqual({ state: saved.state, step: 'location' });
  });

  it('starts afresh when the draft is more than 24 hours old', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const store = stubStorage({ [key]: draft({ age: 24 * HOUR + MINUTE }) });

    expect(loadDraft(key)).toBeNull();
    expect(store.has(key)).toBe(false);
    expect(fromEmergencyLink(loadDraft(key))).toEqual(KEEP_PAGE_ENTRY);
  });

  it('starts afresh when the draft is from another version of the wizard', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    stubStorage({ [key]: { ...draft(), version: 2 } });

    expect(fromEmergencyLink(loadDraft(key))).toEqual(KEEP_PAGE_ENTRY);
  });

  it('keeps each brand to its own draft', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const dukeKey = CUSTOMER_BRANDS.duke_street_tyres.bookingDraftKey;
    expect(dukeKey).not.toBe(key);

    stubStorage({ [key]: draft() });
    expect(fromEmergencyLink(loadDraft(dukeKey))).toEqual(KEEP_PAGE_ENTRY);
    expect(fromEmergencyLink(loadDraft(key)).step).toBe('tyre-details');

    const dukeDraft = draft({ step: 'pricing' });
    stubStorage({ [dukeKey]: dukeDraft });
    expect(fromEmergencyLink(loadDraft(key))).toEqual(KEEP_PAGE_ENTRY);
    expect(fromEmergencyLink(loadDraft(dukeKey))).toEqual({ state: dukeDraft.state, step: 'pricing' });
  });
});

// ── The page decides which links may resume ──

type Query = Record<string, string | string[] | undefined>;

async function openBookPage(query: Query): Promise<{ element: ReactElement; props: BookingWizardProps }> {
  const searchParams = Promise.resolve(query) as unknown as Parameters<typeof BookPage>[0]['searchParams'];
  const element = (await BookPage({ searchParams })) as ReactElement<BookingWizardProps>;
  expect(element.type).toBe(BookingWizard);
  return { element, props: element.props };
}

describe('/book: which links resume a draft', () => {
  it('/book?service=emergency resumes an emergency draft and still opens at the address step', async () => {
    const { props } = await openBookPage({ service: 'emergency' });

    expect(props.resumeDraft).toBe('same-booking-type');
    expect(props.initialStep).toBe('location');
    expect(props.initialState).toEqual({ bookingType: 'emergency', serviceType: 'fit' });
    expect(props.sourceApp).toBe('tyre_rescue');
  });

  it('click and campaign parameters do not stop the resume', async () => {
    const { props } = await openBookPage({
      service: 'emergency',
      gclid: 'test-click-id',
      gbraid: 'test-braid',
      utm_source: 'google',
      utm_campaign: 'glasgow-emergency',
    });

    expect(props.resumeDraft).toBe('same-booking-type');
  });

  it.each([
    { postcode: 'G1 1AA' },
    { postcode: 'not a postcode' },
    { postcode: '' },
    { vrm: 'AB12CDE' },
    { vrm: '' },
    { size: '205/55R16' },
    { size: 'not a size' },
    { qty: '2' },
    { qty: '' },
    { postcode: 'G1 1AA', vrm: 'AB12CDE', size: '205/55R16', qty: '4' },
  ] as Query[])('an emergency link that also carries %o starts afresh, as before', async (extra) => {
    const { props } = await openBookPage({ service: 'emergency', ...extra });

    expect(props.resumeDraft).toBe(false);
    expect(props.initialStep).toBe('location');
    expect(props.initialState).toMatchObject({ bookingType: 'emergency', serviceType: 'fit' });
  });

  it('plain /book resumes as before', async () => {
    const { props } = await openBookPage({});

    expect(props.resumeDraft).toBe(true);
    expect(props.initialStep).toBeUndefined();
    expect(props.initialState).toBeUndefined();
  });

  it.each(['fitting', 'punctureRepair'])('/book?service=%s starts afresh as before', async (service) => {
    const { props } = await openBookPage({ service });

    expect(props.resumeDraft).toBe(false);
    expect(props.initialStep).toBe('location');
    expect(props.initialState?.bookingType).toBe('scheduled');
  });

  it('only the bare emergency link changed: every other combination keeps the old rule', async () => {
    const services = [undefined, 'emergency', 'fitting', 'punctureRepair', 'something-else'];
    const postcodes = [undefined, 'G1 1AA', 'not a postcode', ''];
    const vrms = [undefined, 'AB12CDE', ''];
    const sizes = [undefined, '205/55R16', 'not a size'];
    const quantities = [undefined, '2', 'x'];
    let checked = 0;

    for (const host of ['www.tyrerescue.uk', 'www.dukestreettyres.com']) {
      request.host = host;
      for (const service of services) {
        for (const postcode of postcodes) {
          for (const vrm of vrms) {
            for (const size of sizes) {
              for (const qty of quantities) {
                const { props } = await openBookPage({ service, postcode, vrm, size, qty });
                const bareEmergencyLink =
                  service === 'emergency' && [postcode, vrm, size, qty].every((value) => value === undefined);
                // Before: resume exactly when the link gave the wizard nothing to start from.
                const before = props.initialState === undefined;
                expect(props.resumeDraft).toBe(bareEmergencyLink ? 'same-booking-type' : before);
                expect(props.initialStep).toBe(props.initialState?.bookingType ? 'location' : undefined);
                checked += 1;
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(2 * services.length * postcodes.length * vrms.length * sizes.length * quantities.length);
  });

  it('the second brand gets the same rule with its own draft', async () => {
    request.host = 'www.dukestreettyres.com';
    const onItsSite = await openBookPage({ service: 'emergency' });
    expect(onItsSite.props.sourceApp).toBe('duke_street_tyres');
    expect(onItsSite.props.resumeDraft).toBe('same-booking-type');

    request.host = 'www.tyrerescue.uk';
    const byParameter = await openBookPage({ service: 'emergency', sourceApp: 'duke_street_tyres' });
    expect(byParameter.props.sourceApp).toBe('duke_street_tyres');
    expect(byParameter.props.resumeDraft).toBe('same-booking-type');
  });
});

// ── What the customer sees ──

// ChakraProviderProps makes `children` required, which createElement's third
// argument does not satisfy.
const Theme = ChakraProvider as FunctionComponent<{ value: typeof system; children?: ReactNode }>;

const stylesheets = new WeakMap<CheerioAPI, string>();

function render(element: ReactElement): CheerioAPI {
  const $ = load(renderToStaticMarkup(createElement(Theme, { value: system }, element)));
  // The renderer puts each stylesheet beside the first element that uses it.
  // Set them aside, so that siblings and text read as the customer sees them.
  const css = $('style')
    .map((_, el) => $(el).text())
    .get()
    .join('\n');
  stylesheets.set($, css);
  $('style').remove();
  return $;
}

function visibleText($: CheerioAPI): string {
  return $.root().text();
}

function renderWizard(props: BookingWizardProps): CheerioAPI {
  return render(createElement(BookingWizard, props));
}

const SWITCH_LINK = 'Not urgent? Book a time slot instead';

function switchLink($: CheerioAPI) {
  return $('button').filter((_, el) => $(el).text() === SWITCH_LINK);
}

interface CssRule {
  selector: string;
  body: string;
  /** The @media, @layer and @supports blocks the rule sits in, outermost first. */
  inside: string[];
}

function cssRules(css: string, inside: string[] = []): CssRule[] {
  const rules: CssRule[] = [];
  let depth = 0;
  let start = 0;
  let selector = '';
  for (let i = 0; i < css.length; i += 1) {
    if (css[i] === '{') {
      if (depth === 0) {
        selector = css.slice(start, i).trim();
        start = i + 1;
      }
      depth += 1;
    } else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        const body = css.slice(start, i);
        if (/^@(media|layer|supports)\b/.test(selector)) rules.push(...cssRules(body, [...inside, selector]));
        else rules.push({ selector, body, inside });
        start = i + 1;
      }
    }
  }
  return rules;
}

/**
 * Rules for one class that sit outside any @layer or @media block. A
 * component's own style props land there and win over its recipe, which is
 * inside @layer.
 */
function ownRules($: CheerioAPI, className: string): CssRule[] {
  return cssRules(stylesheets.get($) ?? '').filter(
    (rule) =>
      rule.inside.length === 0 && (rule.selector === `.${className}` || rule.selector.startsWith(`.${className}:`)),
  );
}

const MOTION_ALLOWED = '@media (prefers-reduced-motion: no-preference)';

/** Every animation a stylesheet starts: its keyframes name and the blocks the rule sits in. */
function startedAnimations($: CheerioAPI): { name: string; value: string; inside: string[] }[] {
  return cssRules(stylesheets.get($) ?? '').flatMap((rule) =>
    rule.selector.startsWith('@')
      ? []
      : [...rule.body.matchAll(/(?:^|;)\s*animation(?:-name)?\s*:\s*([^;]+)/g)].map((match) => ({
          name: match[1].trim().split(/\s+/)[0],
          value: match[1].trim(),
          inside: rule.inside,
        })),
  );
}

function ownStyle($: CheerioAPI, className: string): string {
  return ownRules($, className)
    .filter((rule) => rule.selector === `.${className}`)
    .map((rule) => rule.body)
    .join(';');
}

describe('first paint of /book?service=emergency', () => {
  it('shows the address step of an emergency booking, with the way to a time slot', async () => {
    const { element } = await openBookPage({ service: 'emergency' });
    const $ = render(element);
    const text = visibleText($);

    expect(text).toContain('Step 2 of 7');
    expect(text).toContain('WHERE ARE YOU?');
    expect(switchLink($)).toHaveLength(1);
  });

  it('plain /book still opens on the service chooser, without that line', async () => {
    const { element } = await openBookPage({});
    const $ = render(element);
    const text = visibleText($);

    expect(text).toContain('Emergency Callout');
    expect(text).toContain('Schedule a Fitting');
    expect(text).not.toContain('WHERE ARE YOU?');
    expect(switchLink($)).toHaveLength(0);
  });
});

describe('each step the emergency link can reopen renders from a saved draft', () => {
  function reopenAt(step: WizardStep): CheerioAPI {
    const plan = fromEmergencyLink(draft({ step }));
    expect(plan.step).toBe(step === 'payment' ? 'customer-details' : step);
    // What the wizard does with the plan once it has read the draft.
    return renderWizard({ initialState: plan.state ?? undefined, initialStep: plan.step ?? undefined, resumeDraft: false });
  }

  it('address step: the saved address is confirmed and Continue is offered', () => {
    const plan = fromEmergencyLink(draft({ step: 'tyre-details', age: 2 * HOUR }));
    expect(plan.step).toBe('location');
    const $ = renderWizard({ initialState: plan.state ?? undefined, initialStep: plan.step ?? undefined, resumeDraft: false });
    const text = visibleText($);

    expect(text).toContain('Step 2 of 7');
    expect(text).toContain(TYPED.address);
    expect(text).toContain('CONTINUE');
    expect(switchLink($)).toHaveLength(1);
  });

  it('availability step: starts its check from the saved position', () => {
    const text = visibleText(reopenAt('eligibility'));

    expect(text).toContain('Step 3 of 7');
    expect(text).toContain('CHECKING AVAILABILITY');
  });

  it('tyre details step', () => {
    expect(visibleText(reopenAt('tyre-details'))).toContain('Step 4 of 7');
  });

  it('quote step', () => {
    expect(visibleText(reopenAt('pricing'))).toContain('Step 5 of 7');
  });

  it.each(['customer-details', 'payment'] as WizardStep[])('details step (saved on %s): the typed details are back', (step) => {
    const $ = reopenAt(step);

    expect(visibleText($)).toContain('Step 6 of 7');
    expect($(`input[value="${TYPED.customerName}"]`)).toHaveLength(1);
    expect($(`input[value="${TYPED.customerEmail}"]`)).toHaveLength(1);
    expect($(`input[value="${TYPED.customerPhone}"]`)).toHaveLength(1);
  });
});

// ── The address step ──

function renderLocation(state: Partial<WizardState>, onSwitchToScheduled?: () => void): CheerioAPI {
  return render(
    createElement(StepLocation, {
      state: { ...initialWizardState, ...state },
      updateState: () => {},
      goToNext: () => {},
      goToPrev: () => {},
      onSwitchToScheduled,
    }),
  );
}

describe('address step: the way from an emergency booking to a time slot', () => {
  const noop = () => {};

  it('says this is an emergency callout and offers a time slot instead', () => {
    const $ = renderLocation({ bookingType: 'emergency' }, noop);
    const link = switchLink($);
    const note = link.prev('p').text();

    expect(link).toHaveLength(1);
    expect(link.parent().children()).toHaveLength(2);
    expect(note).toMatch(/^Emergency callout\b/);
    expect(note).toMatch(/\bfitter\b/);
  });

  it('makes no promise about price or time', () => {
    const $ = renderLocation({ bookingType: 'emergency' }, noop);
    const line = switchLink($).parent().text();

    expect(line).not.toMatch(/[£$€\d!]/);
    expect(line).not.toMatch(/\b(fee|charge|price|cost|free|minute|min|hour|eta)s?\b/i);
  });

  it('sits at the top of the step, above the heading', () => {
    const $ = renderLocation({ bookingType: 'emergency' }, noop);
    const text = visibleText($);

    expect(text.indexOf(SWITCH_LINK)).toBeGreaterThan(-1);
    expect(text.indexOf(SWITCH_LINK)).toBeLessThan(text.indexOf('WHERE ARE YOU?'));
  });

  it('is readable at once: nothing around it animates in', () => {
    const $ = renderLocation({ bookingType: 'emergency' }, noop);
    const animated = switchLink($)
      .parents()
      .filter((_, el) => /animation|opacity/.test($(el).attr('style') ?? ''));

    expect(animated).toHaveLength(0);
  });

  it('is a real button, 48px tall, with a visible keyboard focus ring', () => {
    const $ = renderLocation({ bookingType: 'emergency' }, noop);
    const link = switchLink($);
    const className = link.attr('class') ?? '';

    expect(className).toMatch(/^css-[a-z0-9]+$/);
    expect(ownStyle($, className)).toContain('min-height:48px');
    const focus = ownRules($, className).filter((rule) => rule.selector.includes(':focus-visible'));
    expect(focus).toHaveLength(1);
    expect(focus[0].body).toMatch(/outline:2px solid/);
  });

  it('is not shown on a scheduled booking, or when the wizard gives no way to switch', () => {
    expect(switchLink(renderLocation({ bookingType: 'scheduled' }, noop))).toHaveLength(0);
    expect(switchLink(renderLocation({ bookingType: null }, noop))).toHaveLength(0);
    expect(switchLink(renderLocation({ bookingType: 'emergency' }))).toHaveLength(0);
  });
});

describe('address step: the box under an address that did not pass the check', () => {
  const OUT_OF_AREA =
    'This address may be outside our current online booking area. We cover all of Scotland — call us to confirm availability for your location.';

  function renderProblem(validation: LocationValidation): CheerioAPI {
    return render(createElement(LocationCheckProblem, { validation, onRetry: () => {} }));
  }

  it.each([
    [429, 'Too many attempts. Please wait a minute and try again.'],
    [500, 'Unable to check this location right now. Please try again.'],
    [503, 'Unable to check this location right now. Please try again.'],
    [400, 'Unable to check this location right now. Please try again.'],
  ])('a %d answer is a failed check, not a verdict on the address', (status, message) => {
    const check = readLocationCheck(status, false, { error: 'not a verdict' });
    expect(check).toEqual({ valid: false, checkFailed: true, distanceMiles: 0, message });

    const text = visibleText(renderProblem(check));
    expect(text).toContain(message);
    expect(text).not.toContain('outside our current online booking area');
  });

  it('an answer with no verdict in it is a failed check too', () => {
    for (const body of [null, undefined, {}, { valid: 'yes' }, 'Bad gateway']) {
      expect(readLocationCheck(200, true, body)).toMatchObject({ valid: false, checkFailed: true });
    }
  });

  it('an error answer is a failed check even when its body reads like a verdict', () => {
    for (const valid of [true, false]) {
      const check = readLocationCheck(500, false, { valid, distanceMiles: 3, message: 'from an error page' });
      expect(check).toEqual({
        valid: false,
        checkFailed: true,
        distanceMiles: 0,
        message: 'Unable to check this location right now. Please try again.',
      });
    }
  });

  it('a failed check offers another go and the phone line', () => {
    const $ = renderProblem(readLocationCheck(429, false, null));
    const retry = $('button').filter((_, el) => $(el).text() === 'Try Again');
    const call = $(`a[href="tel:${BUSINESS_PHONE_TEL}"]`);

    expect(retry).toHaveLength(1);
    expect(ownStyle($, (retry.attr('class') ?? '').split(/\s+/).pop() ?? '')).toContain('height:48px');
    expect(call).toHaveLength(1);
    expect(call.text()).toBe(`Call ${BUSINESS_PHONE_DISPLAY}`);
    // The digits sit alone in their own element, so call tracking can swap them.
    expect(call.find('span').text()).toBe(BUSINESS_PHONE_DISPLAY);
    expect(call.find('span').children()).toHaveLength(0);
  });

  it('a real out-of-area answer keeps the out-of-area text and its call link', () => {
    const verdict = readLocationCheck(200, true, {
      valid: false,
      distanceMiles: 240,
      message: 'We do not currently cover your area (240 miles). Call 0131 287 7618 to discuss.',
    });
    expect(verdict).toMatchObject({ valid: false, checkFailed: false, distanceMiles: 240 });

    const $ = renderProblem(verdict);
    const text = visibleText($);
    expect(text).toContain(OUT_OF_AREA);
    expect(text).not.toContain('We do not currently cover your area');
    expect(text).not.toContain('Try Again');
    const call = $('a[href^="tel:"]');
    expect(call).toHaveLength(1);
    expect(call.attr('href')).toBe('tel:01312877618');
    expect(call.text().trim()).toBe('0131 287 7618');
  });

  it('an address inside the area is passed through as the server gave it', () => {
    const body = { valid: true, distanceMiles: 3.2, estimatedMinutes: 12, message: 'Location is 3 miles from garage' };
    expect(readLocationCheck(200, true, body)).toEqual({ ...body, checkFailed: false });
  });
});

// ── Wiring that cannot be exercised without a browser ──

function source(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf8').replace(/\r\n/g, '\n');
}

/** The source between two markers, so a check reads the view it is about and nothing else. */
function between(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  expect(start, `marker not found: ${from}`).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, `marker not found: ${to}`).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe('wizard wiring for the emergency link', () => {
  const wizard = source('components/booking/BookingWizard.tsx');

  it('reads the draft and applies the plan when it opens', () => {
    const hydration = between(wizard, '// Restore state from localStorage on mount', 'setIsHydrated(true);');

    expect(wizard).toContain('resumeDraft?: DraftResumeMode;');
    expect(hydration).toContain('const draft = resumeMode ? loadDraft(bookingDraftKey) : null;');
    expect(hydration).toMatch(
      /planDraftResume\(\{\s*mode: resumeMode,\s*entryState: entry,\s*entryStep: initialStep,\s*draft,\s*now: Date\.now\(\),\s*\}\)/,
    );
    expect(hydration).toContain('if (plan.state) setState(plan.state);');
    expect(hydration).toContain('if (plan.step) setCurrentStep(plan.step);');
  });

  it('runs the old sessionStorage migration only on a plain resume, as before', () => {
    const hydration = between(wizard, '// Restore state from localStorage on mount', 'setIsHydrated(true);');

    expect(hydration).toMatch(/if \(!draft && resumeMode === true\) \{\s*\/\/ One-time migration/);
    expect(hydration.match(/sessionStorage\.getItem/g)).toHaveLength(1);
  });

  it('keeps the draft key and the saved format', () => {
    expect(wizard).toContain("import { BOOKING_DRAFT_KEY } from '@/lib/booking/draft-key';");
    expect(wizard).toContain('const bookingDraftKey = brand.bookingDraftKey;');
    expect(wizard).toContain('const DRAFT_VERSION = 1;');
    expect(between(wizard, 'const envelope: DraftEnvelope = {', '};').replace(/\s+/g, ' ')).toBe(
      'const envelope: DraftEnvelope = { version: DRAFT_VERSION, state: safe, currentStep, updatedAt: Date.now(), ',
    );
  });

  it('the switch to a time slot opens the service chooser and changes nothing else', () => {
    expect(wizard).toMatch(
      /const switchToScheduled = useCallback\(\(\) => \{\s*goToStep\('service-type'\);\s*\}, \[goToStep\]\);/,
    );
  });

  it('offers the switch on the address and quote steps of an emergency booking only', () => {
    expect(wizard).toContain(
      "const onSwitchToScheduled = state.bookingType === 'emergency' ? switchToScheduled : undefined;",
    );
    expect(between(wizard, '<StepLocation', '/>')).toContain('onSwitchToScheduled={onSwitchToScheduled}');
    expect(between(wizard, '<StepPricing', '/>')).toContain('onSwitchToScheduled={onSwitchToScheduled}');
    expect(wizard.match(/onSwitchToScheduled=\{onSwitchToScheduled\}/g)).toHaveLength(2);
  });

  it('leaves booking-start and step-view tracking where they were', () => {
    expect(wizard.match(/trackBookingStart\(\)/g)).toHaveLength(1);
    expect(wizard).toContain("if (currentStep === 'service-type') trackBookingStart();");
    expect(wizard.match(/trackBookingStepView\(/g)).toHaveLength(1);
    expect(wizard).toContain('trackBookingStepView(currentStep, stepNumber, state.bookingType);');
  });
});

describe('address step wiring', () => {
  const step = source('components/booking/StepLocation.tsx');

  it('the link calls the wizard', () => {
    const line = between(step, "{state.bookingType === 'emergency' && onSwitchToScheduled && (", '{/* Header */}');

    expect(line).toContain('onClick={onSwitchToScheduled}');
    expect(line).toContain(SWITCH_LINK);
  });

  it('shows a saved address that arrives after the step is on screen', () => {
    expect(step).toContain('if (shownLocationKey !== savedLocationKey) {');
    const sync = between(step, 'if (shownLocationKey !== savedLocationKey) {', '\n  }\n');

    expect(sync).toContain("setAddress(state.address || '');");
    expect(sync).toContain('setSelectedLocation(savedSelection(state));');
    expect(sync).toContain('setValidation(savedValidation(state));');
  });

  it('every way the address check can fail reaches the box as a failed check', () => {
    const check = between(step, 'const validateLocation = async', 'const retryValidation');

    expect(check).toContain('const check = readLocationCheck(res.status, res.ok, await res.json());');
    expect(check).toContain("setValidation(failedLocationCheck('Unable to validate location. Please try again.'));");
    expect(step).toContain('<LocationCheckProblem validation={validation} onRetry={retryValidation} />');
    expect(between(step, 'const retryValidation = () => {', '};')).toContain(
      'void validateLocation(selectedLocation.lat, selectedLocation.lng, selectedLocation.address);',
    );
  });

  it('keeps the out-of-area call link and its tracking label', () => {
    expect(step).toContain("onClick={() => trackCallClick('booking_step_location_out_of_area')}");
  });

  it('a failed address search offers the phone line', () => {
    const searchError = between(step, '{!isSearching && searchError &&', '{!isSearching && !searchError &&');

    expect(searchError).toContain('<BookingHelpLine step="location" />');
  });
});

describe('help line in the error states of the later steps', () => {
  it('availability check failed', () => {
    const step = source('components/booking/StepEligibility.tsx');
    const errorView = between(step, '// Error state', '// Not eligible');

    expect(errorView).toMatch(/<BookingHelpLine step="eligibility"/);
    expect(errorView).toContain('Try Again');
  });

  it('availability step keeps the owner-approved wording', () => {
    const step = source('components/booking/StepEligibility.tsx');

    expect(step).toContain("{result!.etaLabel || '45 min - 1 hour'}");
    expect(step).toContain('ESTIMATED ARRIVAL');
    expect(step).toContain('Driver response window');
    expect(step).toContain('Your driver will confirm acceptance within 1 hour of dispatch');
    expect(step).toContain("onClick={() => trackCallClick('booking_step_eligibility')}");
  });

  it('booking could not be created', () => {
    const step = source('components/booking/StepCustomerDetails.tsx');
    const errorBox = between(step, '{submitError && (', '\n      )}');

    expect(errorBox).toContain('{submitError}');
    expect(errorBox).toContain('<BookingHelpLine step="customer_details" />');
  });

  it('payment failed: the line is there and does not say whether money was taken', () => {
    const step = source('components/booking/StepPayment.tsx');
    const errorBox = between(step, '{errorMessage && (', '\n        )}');

    expect(errorBox).toContain('{errorMessage}');
    expect(errorBox).toMatch(/<BookingHelpLine step="payment" lead="[^"]+" \/>/);
    // confirmPayment can fail on a lost connection, so the code cannot promise either way.
    expect(step).not.toMatch(/no (money|payment) (was|has been) taken|not been charged|have not charged|was not charged/i);
  });

  it('payment step opened without its details', () => {
    const wizard = source('components/booking/BookingWizard.tsx');
    const missing = between(wizard, 'Missing payment information.', '<StepPayment');

    expect(missing).toContain('<BookingHelpLine step="payment" />');
  });

  it('none of these steps offers a call back', () => {
    for (const file of [
      'components/booking/BookingWizard.tsx',
      'components/booking/StepLocation.tsx',
      'components/booking/StepEligibility.tsx',
      'components/booking/StepCustomerDetails.tsx',
      'components/booking/StepPayment.tsx',
    ]) {
      expect(source(file), file).not.toMatch(/call[- ]?me[- ]?back|call you back|request a call|call[- ]back/i);
    }
  });
});

// ── Motion ──

describe('motion: a step is readable as soon as it is on the page', () => {
  const FILES = [
    'components/booking/BookingWizard.tsx',
    'components/booking/StepLocation.tsx',
    'components/booking/StepEligibility.tsx',
    'components/booking/StepCustomerDetails.tsx',
    'components/booking/StepPayment.tsx',
  ];

  /** Pulses app/globals.css switches off for people who asked for less motion, by class name. */
  const GUARDED_PULSES: Record<string, string> = {
    gpsPing: 'gps-ping',
    gpsPulse: 'gps-pulse',
    mapMarkerPulse: 'map-marker-pulse',
    mapMarkerPing: 'map-marker-ring',
  };
  const GUARDED_CLASS = new RegExp(`\\b(${Object.values(GUARDED_PULSES).join('|')})\\b`);

  function expectPaintedAsItStays($: CheerioAPI): void {
    expect($('[style*="opacity"]')).toHaveLength(0);
    const animatedInline = $('[style*="animation"]')
      .map((_, el) => $(el).attr('class') ?? '')
      .get();
    for (const className of animatedInline) expect(className).toMatch(GUARDED_CLASS);

    const always = startedAnimations($).filter((animation) => !animation.inside.includes(MOTION_ALLOWED));
    // Chakra's own loading spinner is the one animation that runs for everybody.
    expect(always.filter((animation) => animation.value !== 'var(--chakra-animations-spin)')).toEqual([]);
  }

  function reopened(step: WizardStep, age = 0): CheerioAPI {
    const plan = fromEmergencyLink(draft({ step, age }));
    return renderWizard({ initialState: plan.state ?? undefined, initialStep: plan.step ?? undefined, resumeDraft: false });
  }

  it.each(FILES)('%s sets nothing to start invisible and fade or slide in', (file) => {
    const text = source(file);

    expect(text).not.toMatch(/fadeUp|fadeIn|slideIn|scaleIn|stepEnter|@\/lib\/animations/);
    // What is left is the ring that pings round a map marker and the route line on the map.
    for (const line of text.split('\n').filter((each) => /opacity/i.test(each))) {
      expect(line.trim(), file).toMatch(/^ring\.style\.opacity = '0';$|'line-opacity': 0\.75/);
    }
  });

  it('the first screen of the emergency link is painted as it will stay', async () => {
    const { element } = await openBookPage({ service: 'emergency' });
    const $ = render(element);

    expect(switchLink($)).toHaveLength(1);
    expectPaintedAsItStays($);
  });

  it('the card that holds each step has no animation, fade or transform of its own', async () => {
    const { element } = await openBookPage({ service: 'emergency' });
    const $ = render(element);
    const card = switchLink($).closest('[aria-live="polite"]');
    const className = card.attr('class') ?? '';

    expect(card).toHaveLength(1);
    expect(card.attr('style')).toBeUndefined();
    expect(className).toMatch(/^css-[a-z0-9]+$/);
    expect(ownStyle($, className)).toContain('border-radius');
    for (const rule of cssRules(stylesheets.get($) ?? '').filter((each) => each.selector.startsWith(`.${className}`))) {
      expect(rule.body).not.toMatch(/animation|opacity|transform|translate/);
    }
  });

  it('a saved address, the availability check and the details form are painted as they will stay', () => {
    const address = reopened('tyre-details', 2 * HOUR);
    expect(visibleText(address)).toContain(TYPED.address);
    expectPaintedAsItStays(address);

    const availability = reopened('eligibility');
    expect(visibleText(availability)).toContain('CHECKING AVAILABILITY');
    expectPaintedAsItStays(availability);

    const details = reopened('customer-details');
    expect(details(`input[value="${TYPED.customerName}"]`)).toHaveLength(1);
    expectPaintedAsItStays(details);
  });

  it('the pulses that repeat run only when motion is allowed', () => {
    const wizard = startedAnimations(reopened('eligibility'));
    for (const name of ['indicatorPulse', 'pulseGlow']) {
      const started = wizard.filter((animation) => animation.name === name);
      expect(started.length, name).toBeGreaterThan(0);
      for (const animation of started) expect(animation.inside, name).toContain(MOTION_ALLOWED);
    }

    for (const file of FILES) {
      const lines = source(file).split('\n');
      lines.forEach((line, index) => {
        if (!/\banimation\s*[:=]|\.animation\b|\binfinite\b/.test(line)) return;
        if (/^\s*_motionSafe=\{.*\binfinite' \}/.test(line)) return;
        const pulse = Object.keys(GUARDED_PULSES).find((name) => line.includes(`'${name} `));
        expect(pulse, `${file}:${index + 1} animates for people who asked for less motion`).toBeDefined();
        // The element carries the class the stylesheet switches off.
        expect(lines.slice(Math.max(0, index - 12), index).join('\n'), `${file}:${index + 1}`).toContain(
          GUARDED_PULSES[pulse as string],
        );
      });
    }

    expect(source('app/globals.css')).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.gps-pulse, \.gps-ping, \.map-marker-pulse, \.map-marker-ring \{ animation: none !important; \}\s*\}/,
    );
  });

  it('the arrival estimate and the Continue button keep their pulse for everybody else', () => {
    const step = source('components/booking/StepEligibility.tsx');

    expect(step).toContain("_motionSafe={{ animation: 'neonHeartbeat 2s ease-in-out infinite' }}");
    expect(step).toContain("_motionSafe={{ animation: 'btnPulse 2s ease-in-out 0.5s infinite' }}");
    expect(step).toContain("_motionSafe={{ animation: 'pulseGlow 2s infinite' }}");
    expect(source('components/booking/BookingWizard.tsx')).toContain(
      "_motionSafe={isActive ? { animation: 'indicatorPulse 2s ease-in-out infinite' } : undefined}",
    );

    // The same prop on a button, as the Continue button of the availability step has it.
    const pulse = 'btnPulse 2s ease-in-out 0.5s infinite';
    const $ = render(createElement(Button, { _motionSafe: { animation: pulse } }, 'CONTINUE'));
    const started = startedAnimations($).filter((animation) => animation.value === pulse);
    expect(started).toHaveLength(1);
    expect(started[0].inside).toEqual([MOTION_ALLOWED]);
    expect($('button').attr('style')).toBeUndefined();
  });
});
