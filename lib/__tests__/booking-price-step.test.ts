import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, isValidElement, type ComponentProps, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { load } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SizeNotOnVansView,
  StepPricing,
  cartHasCarTyreForVan,
  clockTime,
  findCheapestMatchingTyre,
  heldByOwnQuote,
  isVanTyre,
  pickEmergencyTyreForSize,
  quoteHoldsStock,
  rememberStockHold,
} from '@/components/booking/StepPricing';
import { BookingHelpLine } from '@/components/booking/BookingHelpLine';
import { initialWizardState, type WizardState } from '@/components/booking/types';
import { pickEmergencyTyre } from '@/lib/budget-inventory';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { formatPrice, type PricingBreakdown } from '@/lib/pricing-engine';
import { system } from '@/lib/theme';

const read = (file: string) => readFileSync(resolve(__dirname, '../..', file), 'utf8');
const source = read('components/booking/StepPricing.tsx');

// ── The tyre an emergency quote is priced with ──

type ListedTyre = {
  id: string;
  sizeDisplay: string;
  priceNew: number | null;
  stockNew: number | null;
  tier?: string | null;
  isOrderOnly?: boolean;
  isLocalStock?: boolean | null;
};

// A tyre as /api/tyres lists it: a budget tyre we hold, ready to fit.
const listed = (id: string, sizeDisplay: string, priceNew: number, over: Partial<ListedTyre> = {}): ListedTyre => ({
  id,
  sizeDisplay,
  priceNew,
  stockNew: 4,
  tier: 'budget',
  isOrderOnly: false,
  isLocalStock: true,
  ...over,
});

// One width, profile and rim sold both as a car tyre and as a van (C) tyre.
// The car tyre is the cheaper one, which is how a van came to be quoted it.
const carTyre = listed('car', '195/75/R16', 60);
const vanTyre = listed('van', '195/75/R16C', 85);
const dearVanTyre = listed('van-dear', '195/75/R16C', 110);

describe('emergency tyre for a van (C) size', () => {
  it('is the van tyre, not the cheaper car tyre of the same width, profile and rim', () => {
    expect(pickEmergencyTyre([carTyre, vanTyre], 1)?.id).toBe('car');
    expect(pickEmergencyTyreForSize([carTyre, vanTyre], 1, true)?.id).toBe('van');
    expect(pickEmergencyTyreForSize([vanTyre, carTyre], 1, true)?.id).toBe('van');
  });

  it('is the cheapest of the van tyres', () => {
    expect(pickEmergencyTyreForSize([dearVanTyre, carTyre, vanTyre], 1, true)?.id).toBe('van');
  });

  it('is no tyre at all when no van tyre can be fitted now, never a car tyre', () => {
    const notFittableNow: ListedTyre[] = [
      listed('van-out', '195/75/R16C', 85, { stockNew: 0 }),
      listed('van-short', '195/75/R16C', 85, { stockNew: 1 }),
      listed('van-premium', '195/75/R16C', 85, { tier: 'premium' }),
      listed('van-order', '195/75/R16C', 85, { isOrderOnly: true }),
      listed('van-not-ours', '195/75/R16C', 85, { isLocalStock: false }),
      listed('van-unpriced', '195/75/R16C', 0),
    ];
    expect(pickEmergencyTyreForSize([carTyre], 1, true)).toBeNull();
    expect(pickEmergencyTyreForSize([], 1, true)).toBeNull();
    expect(pickEmergencyTyreForSize([carTyre, ...notFittableNow], 2, true)).toBeNull();
    for (const van of notFittableNow) {
      expect(pickEmergencyTyreForSize([carTyre, van], 2, true), van.id).toBeNull();
    }
  });

  it('never returns a car tyre, whatever the list holds', () => {
    const pool = [carTyre, vanTyre, dearVanTyre, listed('car-2', '195/75/R16', 40), listed('van-out', '195/75/R16C', 30, { stockNew: 0 })];
    for (let mask = 0; mask < 2 ** pool.length; mask += 1) {
      const tyres = pool.filter((_, index) => mask & (1 << index));
      for (const quantity of [1, 2, 4, 5]) {
        const picked = pickEmergencyTyreForSize(tyres, quantity, true);
        if (picked) expect(picked.sizeDisplay.endsWith('C'), `${mask}/${quantity}`).toBe(true);
      }
    }
  });
});

describe('emergency tyre for any other size', () => {
  const lists: ListedTyre[][] = [
    [],
    [carTyre],
    [vanTyre],
    [carTyre, vanTyre],
    [vanTyre, carTyre, dearVanTyre],
    // The van tyre is the cheaper one here: it was picked before, and still is.
    [listed('car-dear', '195/75/R16', 95), vanTyre],
    [listed('car-out', '195/75/R16', 50, { stockNew: 0 }), listed('car-premium', '195/75/R16', 45, { tier: 'premium' })],
    [listed('car-one', '205/55/R16', 55, { stockNew: 1 }), listed('car-four', '205/55/R16', 70)],
  ];

  it.each([
    ['left out, as in a car size or a draft saved before the flag existed', undefined],
    ['false', false],
    ['null', null],
    ['a string, which is not the flag', 'true'],
    ['a number, which is not the flag', 1],
  ])('is picked exactly as before when the flag is %s', (_name, flag) => {
    for (const tyres of lists) {
      for (const quantity of [1, 2, 4]) {
        expect(pickEmergencyTyreForSize(tyres, quantity, flag)).toBe(pickEmergencyTyre(tyres, quantity));
      }
    }
  });

  it('still takes the cheapest budget tyre, car or van', () => {
    expect(pickEmergencyTyreForSize([carTyre, vanTyre], 1, undefined)?.id).toBe('car');
    expect(pickEmergencyTyreForSize([listed('car-dear', '195/75/R16', 95), vanTyre], 1, undefined)?.id).toBe('van');
  });
});

describe('telling a van tyre from a car tyre', () => {
  it('reads the C that ends the size, in every shape a size is written', () => {
    for (const size of ['195/75/R16C', '195/75/r16c', '195/75 R16C', '195/75R16C', '195/75 R16 C', '175/R16C', '215/65/R16C 109/107T']) {
      expect(isVanTyre({ sizeDisplay: size }), size).toBe(true);
    }
  });

  it('takes nothing else for a van tyre', () => {
    for (const size of ['195/75/R16', '205/55/R16', '155/R13', '205/55 R16 91V', '205/55/R16 Continental', 'C', '', null, undefined]) {
      expect(isVanTyre({ sizeDisplay: size }), String(size)).toBe(false);
    }
    expect(isVanTyre({})).toBe(false);
  });

  it('is the only thing the tyre list offers: it has no van field of its own', () => {
    const route = read('app/api/tyres/route.ts');
    expect(route).toContain('sizeDisplay: tyreProducts.sizeDisplay,');
    expect(route).not.toMatch(/isCommercial|commercial:/);
    // The list is asked for by whole numbers, so a C size and its car size come back together.
    expect(route).toContain("const rimNum = parseInt(rim, 10);");
  });

  it('is applied where the emergency tyre is looked up, and nowhere is the unfiltered pick called', () => {
    expect(source).toContain('const tyre = pickEmergencyTyreForSize(tyres, quantity, tyreSize.commercial);');
    expect(source.match(/pickEmergencyTyre\(/g)).toHaveLength(1);
    expect(source).toContain('return pickEmergencyTyre(commercial === true ?');
    // Both the first quote and a refreshed one hand the whole size, flag included, to the lookup.
    expect(source.match(/await findCheapestMatchingTyre\(\s+state\.tyreSize,\s+state\.quantity \|\| 1,\s+svc,\s+state\.lastQuoteId,\s+\);/g)).toHaveLength(2);
  });

  it('spots a car tyre left in the cart of a van size', () => {
    const van = { width: '195', aspect: '75', rim: '16', commercial: true };
    const car = { width: '195', aspect: '75', rim: '16' };
    expect(cartHasCarTyreForVan(van, [carTyre])).toBe(true);
    expect(cartHasCarTyreForVan(van, [vanTyre, carTyre])).toBe(true);
    expect(cartHasCarTyreForVan(van, [vanTyre])).toBe(false);
    expect(cartHasCarTyreForVan(van, [])).toBe(false);
    // Without the flag nothing is dropped: a car size, and a draft saved before the flag existed.
    expect(cartHasCarTyreForVan(car, [carTyre])).toBe(false);
    expect(cartHasCarTyreForVan(car, [vanTyre])).toBe(false);
    expect(cartHasCarTyreForVan({ ...car, commercial: 'true' }, [carTyre])).toBe(false);
  });

  it('drops that tyre before anything is quoted or continued, only on an emergency booking that is not a repair', () => {
    const guard = source.slice(source.indexOf('// A van size with a car tyre still in the cart'), source.indexOf('// Already have a valid quote'));
    expect(guard).toContain('!isRepairIntent &&');
    expect(guard).toContain("state.bookingType === 'emergency' &&");
    expect(guard).toContain('cartHasCarTyreForVan(state.tyreSize, state.selectedTyres)');
    expect(guard).toMatch(/updateState\(\{ selectedTyres: \[\], quoteId: null, breakdown: null, quoteExpiresAt: null \}\);\s+return;/);
  });
});

// ── Looking the tyre up in the tyre list ──

type ListedProduct = ListedTyre & { brand: string; pattern: string };
const product = (tyre: ListedTyre): ListedProduct => ({ ...tyre, brand: 'Brand', pattern: `Pattern ${tyre.id}` });

function tyreListAnswers(body: unknown, ok = true) {
  const fetchMock = vi.fn(async () => ({ ok, json: async () => body }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const vanSize = { width: '195', aspect: '75', rim: '16', commercial: true };
const carSize = { width: '195', aspect: '75', rim: '16' };
const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

describe('looking up the emergency tyre', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks the tyre list by width, profile and rim as before: the van flag is not sent', async () => {
    const fetchMock = tyreListAnswers({ tyres: [product(carTyre), product(vanTyre)] });
    await findCheapestMatchingTyre(vanSize, 1, 'fit', null);
    await findCheapestMatchingTyre(carSize, 1, 'fit', null);
    expect(fetchMock.mock.calls).toEqual([
      ['/api/tyres?width=195&aspect=75&rim=16&limit=20'],
      ['/api/tyres?width=195&aspect=75&rim=16&limit=20'],
    ]);
  });

  it('quotes a van size with the van tyre and any other size with the cheapest tyre, as before', async () => {
    tyreListAnswers({ tyres: [product(carTyre), product(vanTyre)] });
    expect(await findCheapestMatchingTyre(vanSize, 2, 'fit', null)).toEqual({
      tyre: { tyreId: 'van', brand: 'Brand', pattern: 'Pattern van', sizeDisplay: '195/75/R16C', unitPrice: 85, quantity: 2, service: 'fit' },
      noneInStock: false,
    });
    expect(await findCheapestMatchingTyre(carSize, 1, 'assess', null)).toEqual({
      tyre: { tyreId: 'car', brand: 'Brand', pattern: 'Pattern car', sizeDisplay: '195/75/R16', unitPrice: 60, quantity: 1, service: 'assess' },
      noneInStock: false,
    });
  });

  it('finds no tyre for a van size the list holds only as a car tyre, and knows the size is not in stock', async () => {
    tyreListAnswers({ tyres: [product(carTyre)], pagination: { totalPages: 1 } });
    expect(await findCheapestMatchingTyre(vanSize, 1, 'fit', null)).toEqual({ tyre: null, noneInStock: true });
    tyreListAnswers({ tyres: [] });
    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', null)).toEqual({ tyre: null, noneInStock: true });
    tyreListAnswers({});
    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', null)).toEqual({ tyre: null, noneInStock: true });
  });

  it('does not take a list it could not read, or one cut short, as proof the size is not in stock', async () => {
    tyreListAnswers({ error: 'Failed to fetch tyres' }, false);
    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', null)).toEqual({ tyre: null, noneInStock: false });
    tyreListAnswers({ tyres: [product(listed('premium', '195/75/R16', 120, { tier: 'premium' }))], pagination: { totalPages: 2 } });
    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', null)).toEqual({ tyre: null, noneInStock: false });
  });

  it('does not call a size out of stock when it is held only by the last quote of the same customer', async () => {
    // The list takes live holds off the stock it shows: the one tyre we have is held by quote "own".
    const heldTyre = product(listed('held', '195/75/R16', 60, { stockNew: 0 }));
    rememberStockHold({ quoteId: 'own', expiresAt: inAnHour(), tyreDetails: [{ tyreId: 'held', quantity: 1 }], specialOrderRequired: false });
    tyreListAnswers({ tyres: [heldTyre] });

    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', 'own')).toEqual({ tyre: null, noneInStock: false });
    // Two were never there to hold, and another customer's hold is not ours to count.
    expect(await findCheapestMatchingTyre(carSize, 2, 'fit', 'own')).toEqual({ tyre: null, noneInStock: true });
    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', 'someone-else')).toEqual({ tyre: null, noneInStock: true });
    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', null)).toEqual({ tyre: null, noneInStock: true });
    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', undefined)).toEqual({ tyre: null, noneInStock: true });
  });

  it('still knows a van size is not in stock when the last quote held the car tyre of that size', async () => {
    // Quoted the car tyre first, then the customer went back and chose the C size.
    rememberStockHold({ quoteId: 'own-car', expiresAt: inAnHour(), tyreDetails: [{ tyreId: 'car', quantity: 1 }], specialOrderRequired: false });
    tyreListAnswers({ tyres: [product(listed('car', '195/75/R16', 60, { stockNew: 0 }))] });

    expect(await findCheapestMatchingTyre(vanSize, 1, 'fit', 'own-car')).toEqual({ tyre: null, noneInStock: true });
    expect(await findCheapestMatchingTyre(carSize, 1, 'fit', 'own-car')).toEqual({ tyre: null, noneInStock: false });
  });

  it('counts that hold only while it lasts, only on the tyre it holds, and never to put a car tyre on a van', () => {
    const until = '2026-12-21T14:32:00.000Z';
    const during = new Date(until).getTime() - 1;
    rememberStockHold({ quoteId: 'own-timed', expiresAt: until, tyreDetails: [{ tyreId: 'held', quantity: 2 }], specialOrderRequired: false });
    const held = listed('held', '195/75/R16', 60, { stockNew: 0 });
    const other = listed('other', '195/75/R16', 60, { stockNew: 0 });

    expect(heldByOwnQuote([held], 1, undefined, 'own-timed', during)).toBe(true);
    expect(heldByOwnQuote([held], 2, undefined, 'own-timed', during)).toBe(true);
    expect(heldByOwnQuote([held], 3, undefined, 'own-timed', during)).toBe(false);
    expect(heldByOwnQuote([other], 1, undefined, 'own-timed', during)).toBe(false);
    expect(heldByOwnQuote([held], 1, undefined, 'own-timed', new Date(until).getTime())).toBe(false);
    expect(heldByOwnQuote([held], 1, undefined, 'own-timed', during + 60_000)).toBe(false);
    expect(heldByOwnQuote([held], 1, true, 'own-timed', during)).toBe(false);
    expect(heldByOwnQuote([held], 1, undefined, 'never-quoted', during)).toBe(false);
    // It only explains a missing tyre. It never changes which tyre is picked.
    expect(held.stockNew).toBe(0);
    expect(source.match(/heldByOwnQuote\(/g)).toHaveLength(1);
    expect(source).toMatch(
      /if \(!tyre\) \{[^}]*noneInStock: !cutShort && !heldByOwnQuote\(tyres, quantity, tyreSize\.commercial, lastQuoteId\),/,
    );
  });
});

// ── The stock hold ──

describe('the tyre held with a quote', () => {
  const expiresAt = '2026-12-21T14:32:00.000Z';

  it('is claimed only when the quote response reserves every tyre on it', () => {
    expect(quoteHoldsStock({ quoteId: 'q', expiresAt, tyreDetails: [{ tyreId: 't' }], specialOrderRequired: false })).toBe(true);
    // A repair: no tyre, no reservation.
    expect(quoteHoldsStock({ quoteId: 'q', expiresAt, tyreDetails: [], specialOrderRequired: false })).toBe(false);
    // A tyre that is ordered in is priced without a reservation.
    expect(quoteHoldsStock({ quoteId: 'q', expiresAt, tyreDetails: [{ tyreId: 't' }], specialOrderRequired: true })).toBe(false);
    expect(quoteHoldsStock({ quoteId: 'q', expiresAt, tyreDetails: [{ tyreId: 't' }] })).toBe(false);
    expect(quoteHoldsStock({ quoteId: 'q', tyreDetails: [{ tyreId: 't' }], specialOrderRequired: false })).toBe(false);
    expect(quoteHoldsStock({ quoteId: 'q', expiresAt })).toBe(false);
    expect(quoteHoldsStock(null)).toBe(false);
    expect(quoteHoldsStock('held')).toBe(false);
  });

  it('matches what the quote route does: a reservation per tyre that is not ordered in, ending with the quote', () => {
    const route = read('app/api/bookings/quote/route.ts');
    expect(route).toContain('if (preOrderMap.get(selection.tyreId)) continue;');
    expect(route).toMatch(/INSERT INTO inventory_reservations \(id, tyre_id, booking_id, quantity, expires_at, released\)\s+VALUES \(\$1, \$2, NULL, \$3, \$4, false\)`,\s+\[reservationId, selection\.tyreId, selection\.quantity, expiresAt\]/);
    expect(route).toContain('specialOrderRequired: hasSpecialOrder,');
    expect(route).toContain('const hasSpecialOrder = snapshotSelections.some((s) => Boolean(s.isPreOrder));');
    expect(route.match(/expiresAt: expiresAt\.toISOString\(\),/g)).toHaveLength(2);
    // The repair path answers with no tyres and makes no reservation.
    expect(route).toMatch(/tyreDetails: \[\],\s+specialOrderRequired: false,/);
  });

  it('gives the time from the response, on the clock the customer reads', () => {
    const date = new Date(expiresAt);
    const expected = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    expect(clockTime(expiresAt)).toBe(expected);
    expect(clockTime('2026-12-21T00:05:00')).toBe('00:05');
    expect(clockTime('2026-12-21T23:59:00')).toBe('23:59');
  });

  it('gives no time for a date it cannot read', () => {
    expect(clockTime(null)).toBeNull();
    expect(clockTime(undefined)).toBeNull();
    expect(clockTime('')).toBeNull();
    expect(clockTime('soon')).toBeNull();
  });
});

// ── What the customer sees ──

// The provider's props type asks for children; createElement takes them as its third argument.
const theme = { value: system } as ComponentProps<typeof ChakraProvider>;
const render = (node: ReactElement) => {
  const $ = load(renderToStaticMarkup(createElement(ChakraProvider, theme, node)));
  // Chakra writes its style rules into the markup when rendered on a server.
  $('style').remove();
  return $;
};
const noop = () => {};

const line = (type: 'tyre' | 'service', amount: number, extra: { quantity?: number; unitPrice?: number } = {}) => ({
  label: 'internal',
  type,
  amount,
  code: 'LINE_SUBTOTAL' as const,
  ...extra,
});
const breakdown = {
  lineItems: [line('tyre', 90, { quantity: 1, unitPrice: 90 }), line('service', 55)],
  total: 145,
  vatAmount: 0,
} as unknown as PricingBreakdown;

// A label no customer would be shown: the screen must print what the state holds, not a figure of its own.
const ETA_FROM_AVAILABILITY_STEP = 'label-saved-by-the-availability-step';

const emergencyQuote: WizardState = {
  ...initialWizardState,
  bookingType: 'emergency',
  serviceType: 'fit',
  conditionAssessment: 'replacement',
  address: '1 Test Street, Glasgow',
  lat: 55.86,
  lng: -4.25,
  tyreSize: { width: '205', aspect: '55', rim: '16' },
  selectedTyres: [{ tyreId: 't1', brand: 'Brand', pattern: 'Pattern', sizeDisplay: '205/55/R16', quantity: 1, unitPrice: 90, service: 'fit' }],
  quoteId: 'quote-not-held',
  breakdown,
  quoteExpiresAt: '2026-12-21T14:32:00.000Z',
  emergencyEtaLabel: ETA_FROM_AVAILABILITY_STEP,
};

const scheduledQuote: WizardState = {
  ...emergencyQuote,
  bookingType: 'scheduled',
  fittingLocation: 'mobile',
  scheduledDate: '2026-12-22',
  scheduledTime: '10:00',
};

const quoteView = (state: WizardState, onSwitchToScheduled?: () => void) =>
  render(createElement(StepPricing, { state, updateState: noop, goToNext: noop, goToPrev: noop, onSwitchToScheduled }));

const buttonNamed = ($: ReturnType<typeof render>, name: string) =>
  $('button').filter((_, element) => $(element).text().trim() === name);

type AnyElement = ReactElement<Record<string, unknown>>;

function everyElement(node: unknown, found: AnyElement[] = []): AnyElement[] {
  if (Array.isArray(node)) {
    for (const child of node) everyElement(child, found);
  } else if (isValidElement<Record<string, unknown>>(node)) {
    found.push(node);
    everyElement(node.props.children, found);
  }
  return found;
}

// Markup shows neither a click handler nor the props given to a child component. The
// element tree does. The step uses hooks, so it is called inside a render of its own.
function elementsOf(make: () => ReactElement): AnyElement[] {
  const made: ReactElement[] = [];
  const Probe = () => {
    const tree = make();
    made.push(tree);
    return tree;
  };
  renderToStaticMarkup(createElement(ChakraProvider, theme, createElement(Probe)));
  return everyElement(made[0]);
}

function press(elements: AnyElement[], name: string): void {
  const matches = elements.filter((element) => typeof element.props.onClick === 'function' && element.props.children === name);
  expect(matches.map((element) => element.props.children), name).toEqual([name]);
  (matches[0].props.onClick as () => void)();
}

const helpLineSteps = (elements: AnyElement[]) =>
  elements.filter((element) => element.type === BookingHelpLine).map((element) => element.props.step);

const REASSURANCES = [
  'The price you see is the price you pay',
  'Secure card payment',
  'Track your fitter live as they travel to you',
];
const SWITCH_LINK = 'Not urgent? Book a time slot instead';

describe('emergency quote view', () => {
  it('keeps the price lines, the total and the way on', () => {
    const $ = quoteView(emergencyQuote);
    const text = $.root().text();
    expect(text).toContain('Your quote');
    expect(text).toContain(`Total: ${formatPrice(145)}`);
    expect(text).toContain('Emergency callout and fitting');
    expect(text).toContain(formatPrice(55));
    const next = buttonNamed($, 'Continue to details');
    expect(next).toHaveLength(1);
    expect(next.attr('disabled')).toBeUndefined();
    expect(buttonNamed($, 'Back')).toHaveLength(1);
  });

  it('shows the arrival estimate the availability step saved, under the words that step uses', () => {
    const $ = quoteView(emergencyQuote);
    const label = $('p').filter((_, element) => $(element).text() === 'Estimated arrival');
    expect(label).toHaveLength(1);
    expect(label.parent().text()).toBe(`Estimated arrival${ETA_FROM_AVAILABILITY_STEP}`);
    const availabilityStep = read('components/booking/StepEligibility.tsx');
    expect(availabilityStep).toMatch(/estimated arrival/i);
    expect(availabilityStep).toMatch(/emergencyEtaLabel:\s*\S/);
  });

  it('prints no arrival estimate of its own when the state holds none', () => {
    for (const emergencyEtaLabel of [null, '', '   ']) {
      expect(quoteView({ ...emergencyQuote, emergencyEtaLabel }).root().text()).not.toContain('Estimated arrival');
    }
    const fromState = source.slice(source.indexOf('const arrivalEstimate ='), source.indexOf('const heldUntil ='));
    expect(fromState).toContain("typeof state.emergencyEtaLabel === 'string' ? state.emergencyEtaLabel.trim() : ''");
    // No response time is typed anywhere in the step.
    expect(source).not.toMatch(/\d\s*(?:-|–|to)?\s*\d*\s*(?:min(?:ute)?s?|hours?|hrs?)\b/i);
  });

  it('says the three things the site already promises, as a list', () => {
    const $ = quoteView(emergencyQuote);
    expect($('ul > li').toArray().map((item) => $(item).text())).toEqual(REASSURANCES);
    // The ticks are decoration.
    expect($('ul > li svg').toArray().every((icon) => $(icon).attr('aria-hidden') === 'true')).toBe(true);
  });

  it('makes no price promise on a quote with no tyre on it: a repair that fails needs a tyre the quote does not cover', () => {
    const repairQuote: WizardState = {
      ...emergencyQuote,
      serviceType: 'repair',
      conditionAssessment: 'repair',
      selectedTyres: [],
      quoteId: 'quote-repair-only',
      breakdown: { lineItems: [line('service', 55)], total: 55, vatAmount: 0 } as unknown as PricingBreakdown,
    };
    const $ = quoteView(repairQuote);
    expect($('ul > li').toArray().map((item) => $(item).text())).toEqual(REASSURANCES.slice(1));
    expect($.root().text()).toContain(`Total: ${formatPrice(55)}`);
  });

  it('repeats promises the site makes elsewhere, not new ones', () => {
    // Other pages are free to change their wording, so one source still standing is enough.
    const saidOnSite = (sources: Array<[file: string, phrase: string]>) =>
      sources.filter(([file, phrase]) => {
        try {
          return read(file).includes(phrase);
        } catch {
          return false;
        }
      });

    expect(saidOnSite([
      ['app/(public)/mobile-tyre-fitting-price/[city]/page.tsx', 'the price you see is the price you pay'],
      ['app/(public)/HomePage.tsx', 'The price you see before you pay is the price you pay.'],
    ])).not.toHaveLength(0);
    expect(saidOnSite([
      ['app/(public)/cookie-policy/CookieContent.tsx', 'Secure card payment'],
      ['components/booking/StepPayment.tsx', 'Your payment is secured by Stripe.'],
      ['app/(public)/help/HelpContent.tsx', 'Online card payments are processed securely through Stripe.'],
      ['components/home/HomeConversionHero.tsx', 'Secure payment'],
    ])).not.toHaveLength(0);
    expect(saidOnSite([
      ['app/(public)/HomePage.tsx', 'Track your fitter in real-time as they travel to you.'],
      ['app/(public)/success/[ref]/SuccessContent.tsx', 'Follow your driver live on the map.'],
      ['lib/content/faq.ts', 'you can track their arrival in real time on our live tracking page'],
    ])).not.toHaveLength(0);
  });

  it('offers a call under the buttons, with the business number in its own element', () => {
    const $ = quoteView(emergencyQuote);
    const call = $(`a[href="tel:${BUSINESS_PHONE_TEL}"]`);
    expect(call).toHaveLength(1);
    expect(call.text()).toBe(`Call ${BUSINESS_PHONE_DISPLAY}`);
    expect(call.closest('p').text()).toContain('Want to talk it through first?');
    expect(call.find('span').text()).toBe(BUSINESS_PHONE_DISPLAY);
    expect(source).toContain('<BookingHelpLine step="pricing" tone="boxed" lead="Want to talk it through first?" />');
    const html = $.html();
    expect(html.indexOf('Continue to details')).toBeLessThan(html.indexOf('Want to talk it through first?'));
  });

  it('offers a time slot instead only when the wizard gives it the way there', () => {
    expect(buttonNamed(quoteView(emergencyQuote), SWITCH_LINK)).toHaveLength(0);
    expect(quoteView(emergencyQuote).root().text()).not.toContain('time slot');

    const $ = quoteView(emergencyQuote, noop);
    const link = buttonNamed($, SWITCH_LINK);
    expect(link).toHaveLength(1);
    expect(link.attr('type')).toBe('button');

    const block = source.slice(source.indexOf('<BookingHelpLine step="pricing" tone="boxed"'), source.lastIndexOf('</VStack>'));
    expect(block).toMatch(/\{onSwitchToScheduled && \(\s+<Button/);
    expect(block).toContain('onClick={onSwitchToScheduled}');
    expect(block).toContain(SWITCH_LINK);
  });

  it('wires each button to one thing, and reports a call from the help line as the pricing step', () => {
    const calls: string[] = [];
    const updates: Array<Partial<WizardState>> = [];
    const stepWith = (state: WizardState) => elementsOf(() => StepPricing({
      state,
      updateState: (update) => { updates.push(update); },
      goToNext: () => { calls.push('next'); },
      goToPrev: () => { calls.push('prev'); },
      onSwitchToScheduled: () => { calls.push('switch'); },
    }));

    const elements = stepWith(emergencyQuote);
    press(elements, 'Back');
    press(elements, 'Continue to details');
    press(elements, SWITCH_LINK);
    expect(calls).toEqual(['prev', 'next', 'switch']);
    expect(updates).toEqual([]);
    expect(helpLineSteps(elements)).toEqual(['pricing']);

    // Continue still clears a notice about a changed quote before it moves on.
    press(stepWith({ ...emergencyQuote, quoteNotice: 'Your quote was updated.' }), 'Continue to details');
    expect(updates).toEqual([{ quoteNotice: null }]);
    expect(calls).toEqual(['prev', 'next', 'switch', 'next']);
  });

  it('says nothing about a held tyre unless the quote response confirmed the hold', () => {
    expect(quoteView(emergencyQuote).root().text()).not.toContain('held for you');

    // A repair quote reserves nothing, so it is not remembered as a hold.
    rememberStockHold({ quoteId: 'quote-repair', expiresAt: emergencyQuote.quoteExpiresAt, tyreDetails: [], specialOrderRequired: false });
    expect(quoteView({ ...emergencyQuote, quoteId: 'quote-repair' }).root().text()).not.toContain('held for you');
  });

  it('says the tyre is held until the time the quote response gave', () => {
    const expiresAt = '2026-12-21T14:32:00.000Z';
    rememberStockHold({ quoteId: 'quote-held', expiresAt, tyreDetails: [{ tyreId: 't1' }], specialOrderRequired: false });
    const held = { ...emergencyQuote, quoteId: 'quote-held', quoteExpiresAt: expiresAt };

    expect(quoteView(held).root().text()).toContain(`This tyre is held for you until ${clockTime(expiresAt)}.`);

    const two = { ...held, selectedTyres: [{ ...held.selectedTyres[0], quantity: 2 }] };
    expect(quoteView(two).root().text()).toContain(`These tyres are held for you until ${clockTime(expiresAt)}.`);

    // Another quote, or a time that cannot be read, gets no such line.
    expect(quoteView({ ...held, quoteId: 'quote-other' }).root().text()).not.toContain('held for you');
    expect(quoteView({ ...held, quoteExpiresAt: 'soon' }).root().text()).not.toContain('held for you');
    // The time is formatted from the response, never typed.
    expect(source).toMatch(/held for you until \{heldUntil\}\./);
    expect(source).toContain('? clockTime(state.quoteExpiresAt)');
    expect(source).toContain('isEmergency && !isExpired && state.quoteId !== null && stockHolds.has(state.quoteId)');
  });

  it('is readable at once: nothing on the step fades in', () => {
    expect(source).not.toMatch(/anim\.|fadeUp|fadeIn|opacity/);
    expect(source).not.toContain("from '@/lib/animations'");
  });
});

describe('scheduled quote view', () => {
  it('gets none of the emergency additions, with or without a way to switch', () => {
    for (const $ of [quoteView(scheduledQuote), quoteView(scheduledQuote, noop)]) {
      const text = $.root().text();
      expect(text).toContain(`Total: ${formatPrice(145)}`);
      expect(text).toContain('Fitting and travel to you');
      expect(text).not.toContain('Estimated arrival');
      expect(text).not.toContain(ETA_FROM_AVAILABILITY_STEP);
      expect(text).not.toContain('held for you');
      expect(text).not.toContain('time slot');
      expect($('ul')).toHaveLength(0);
      expect($('a[href^="tel:"]')).toHaveLength(0);
      expect(buttonNamed($, 'Continue to details')).toHaveLength(1);
      expect(buttonNamed($, 'See the price at the shop')).toHaveLength(1);
    }
  });

  it('has no help line of its own, and its buttons still go back and on', () => {
    const calls: string[] = [];
    const elements = elementsOf(() => StepPricing({
      state: scheduledQuote,
      updateState: noop,
      goToNext: () => { calls.push('next'); },
      goToPrev: () => { calls.push('prev'); },
      onSwitchToScheduled: noop,
    }));
    expect(helpLineSteps(elements)).toEqual([]);
    press(elements, 'Back');
    press(elements, 'Continue to details');
    expect(calls).toEqual(['prev', 'next']);
  });

  it('is not told a tyre is held, even for a quote that holds one', () => {
    const expiresAt = '2026-12-21T14:32:00.000Z';
    rememberStockHold({ quoteId: 'quote-held-scheduled', expiresAt, tyreDetails: [{ tyreId: 't1' }], specialOrderRequired: false });
    expect(quoteView({ ...scheduledQuote, quoteId: 'quote-held-scheduled', quoteExpiresAt: expiresAt }).root().text()).not.toContain('held for you');
  });
});

describe('when the size is not on the emergency vans', () => {
  const view = (props: { quantity?: number; commercial?: boolean; onSwitchToScheduled?: () => void } = {}) =>
    render(createElement(SizeNotOnVansView, {
      size: props.commercial
        ? { width: '195', aspect: '75', rim: '16', commercial: true }
        : { width: '205', aspect: '55', rim: '16' },
      quantity: props.quantity ?? 1,
      onBack: noop,
      onSwitchToScheduled: props.onSwitchToScheduled,
    }));

  it('says so plainly, naming the size as it is printed on the tyre', () => {
    expect(view().root().text()).toContain('Size 205/55 R16 is not on our emergency vans right now.');
    expect(view({ commercial: true }).root().text()).toContain('Size 195/75 R16C is not on our emergency vans right now.');
  });

  it('does not say the size is missing when one tyre may be there and two were asked for', () => {
    const text = view({ quantity: 2 }).root().text();
    expect(text).toContain('We do not have 2 tyres in size 205/55 R16 on our emergency vans right now.');
    expect(text).not.toContain('Size 205/55 R16 is not on');
    // Asking for fewer may work, so the way back names the number as well as the size.
    expect(text).toContain('Go back to change the size or the number of tyres.');
    expect(text).not.toContain('If that is not your size');
  });

  it('offers a call first', () => {
    const $ = view();
    const call = $(`a[href="tel:${BUSINESS_PHONE_TEL}"]`);
    expect(call).toHaveLength(1);
    expect(call.text()).toBe(`Call ${BUSINESS_PHONE_DISPLAY}`);
    expect(call.closest('p').text()).toContain('We can still help.');
    expect(source).toContain('<BookingHelpLine step="pricing_no_tyre" tone="boxed" lead="We can still help." />');
  });

  it('offers a time slot instead only when the wizard gives it the way there', () => {
    const without = view();
    expect(without.root().text()).not.toContain('time slot');
    expect(buttonNamed(without, 'Book a time slot instead')).toHaveLength(0);

    const $ = view({ onSwitchToScheduled: noop });
    expect($.root().text()).toContain('Not urgent? A booked time slot has more tyres to choose from.');
    expect(buttonNamed($, 'Book a time slot instead')).toHaveLength(1);
  });

  it('lets the customer go back to correct the size', () => {
    const $ = view();
    expect($.root().text()).toContain('If that is not your size, go back and change it.');
    expect($.root().text()).not.toContain('number of tyres');
    expect(buttonNamed($, 'Back')).toHaveLength(1);
    expect(source).toContain('onBack={goToPrev}');
  });

  it('wires each button to one thing, and reports a call from the help line under its own step', () => {
    const calls: string[] = [];
    const elements = everyElement(SizeNotOnVansView({
      size: { width: '205', aspect: '55', rim: '16' },
      quantity: 1,
      onBack: () => { calls.push('back'); },
      onSwitchToScheduled: () => { calls.push('switch'); },
    }));
    press(elements, 'Book a time slot instead');
    press(elements, 'Back');
    expect(calls).toEqual(['switch', 'back']);
    expect(helpLineSteps(elements)).toEqual(['pricing_no_tyre']);
  });

  it('names no size when it does not hold a whole one', () => {
    const text = render(createElement(SizeNotOnVansView, {
      size: { width: '205', aspect: '', rim: '16' },
      quantity: 2,
      onBack: noop,
    })).root().text();
    expect(text).toContain('This tyre size is not on our emergency vans right now.');
    expect(text).toContain('If that is not your size, go back and change it.');
    expect(text).not.toMatch(/205|R16/);
  });

  it('has no retry button: asking again cannot put a tyre on the vans', () => {
    const $ = view({ onSwitchToScheduled: noop });
    expect($('button').toArray().map((button) => $(button).text())).toEqual(['Book a time slot instead', 'Back']);
    const viewSource = source.slice(
      source.indexOf('export function SizeNotOnVansView'),
      source.indexOf('function apiErrorMessage'),
    );
    expect(viewSource).not.toMatch(/retry|again/i);
    expect(source.match(/onClick=\{handleManualRetry\}/g)).toHaveLength(2);
  });

  it('sends a new quote request on Retry, but never beside one that is still running', () => {
    const handler = source.slice(
      source.indexOf('const handleManualRetry = useCallback'),
      source.indexOf('const canChangeFittingLocation'),
    );
    // Clearing quote fields that are already empty re-runs nothing: the counter does.
    expect(handler).toContain('if (!requestRunningRef.current) setRetryCount((count) => count + 1);');
    expect(source).toMatch(/handleSlotUnavailable,\s*retryCount,\s*\]\);/);
    expect(source).toMatch(/inFlightRef\.current = true;\s*requestRunningRef\.current = true;/);
    expect(source).toMatch(/finally \{\s*inFlightRef\.current = false;\s*requestRunningRef\.current = false;/);
    // The effect's cleanup resets inFlightRef only, so the running flag outlives a re-run.
    expect(source).toMatch(/return \(\) => \{\s*inFlightRef\.current = false;\s*\};/);
  });

  it('is shown only when the tyre list was read and held nothing, not when the list failed to load', () => {
    expect(source).toContain('if (!res.ok) return { tyre: null, noneInStock: false };');
    expect(source.match(/tyreListHasNone = lookup\.noneInStock;/g)).toHaveLength(2);
    expect(source.match(/'NO_MATCHING_TYRE', tyreListHasNone\);/g)).toHaveLength(2);
    expect(source).toContain('if (repairQuoteError && sizeNotOnVans) {');
    expect(source.match(/setSizeNotOnVans\(isSizeNotOnVans\(/g)).toHaveLength(2);
  });
});

// The opening tag of each <Button>, read past the braces of its props ("onClick={() => ...}").
function buttonOpeningTags(code: string): string[] {
  const tags: string[] = [];
  let from = 0;
  for (;;) {
    const start = code.indexOf('<Button', from);
    if (start === -1) return tags;
    let depth = 0;
    let end = start;
    for (; end < code.length; end += 1) {
      const char = code[end];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      else if (char === '>' && depth === 0) break;
    }
    tags.push(code.slice(start, end + 1));
    from = end + 1;
  }
}

describe('what the price step must not change or say', () => {
  it('types no price', () => {
    expect(source).not.toMatch(/(?:£|&pound;|\\u00a3)\s*\d/i);
    // Every figure on the screen comes from the quote, through the price formatter.
    expect(quoteView(emergencyQuote, noop).root().text().match(/£/g)).toHaveLength(3);
  });

  it('keeps the error reports and the two call links it already had, under the same labels', () => {
    expect(source.match(/trackBookingStepError\('pricing', quoteErrorCode\(\w+\), state\.bookingType\);/g)).toHaveLength(2);
    expect(source.match(/'NO_MATCHING_TYRE'/g)).toHaveLength(2);
    expect(source.match(/href="tel:01312877618"/g)).toHaveLength(2);
    expect(source).toContain("onClick={() => trackCallClick('booking_step_pricing_quote_error')}");
    expect(source).toContain("onClick={() => trackCallClick('booking_step_pricing_timeout')}");
  });

  it('asks for the tyre list and the quote as before', () => {
    expect(source).toMatch(/new URLSearchParams\(\{\s+width: tyreSize\.width,\s+aspect: tyreSize\.aspect,\s+rim: tyreSize\.rim,\s+limit: '20',\s+\}\);/);
    expect(source.match(/fetch\(API\.BOOKINGS_QUOTE, \{/g)).toHaveLength(2);
    expect(source.match(/replacesQuoteId: state\.lastQuoteId \?\? undefined,/g)).toHaveLength(2);

    // The van flag picks the tyre. The size and the flag are never sent with the quote.
    const firstBody = source.slice(source.indexOf('const payload = {'), source.indexOf('const visitCount'));
    const refreshStart = source.indexOf('const vc3');
    const refreshBody = source.slice(refreshStart, source.indexOf('const data = await res.json();', refreshStart));
    for (const body of [firstBody, refreshBody]) {
      expect(body).toContain('tyreSelections:');
      expect(body).not.toMatch(/tyreSize|commercial/);
    }
  });

  it('offers no call back and no WhatsApp link of its own', () => {
    expect(source).not.toMatch(/\bcall[ -]back\b|\bcall (?:me|you) back\b|request a call/i);
    expect(source).not.toMatch(/wa\.me|whatsapp/i);
    for (const $ of [quoteView(emergencyQuote, noop), quoteView(scheduledQuote, noop)]) {
      expect($.root().text()).not.toMatch(/call\s?-?\s?back|whatsapp/i);
    }
  });

  it('gives every button it adds a tap target 48px high', () => {
    const helpLine = '<BookingHelpLine step="pricing" tone="boxed"';
    const noTyreView = source.slice(source.indexOf('export function SizeNotOnVansView'), source.indexOf('function apiErrorMessage'));
    const navigation = source.slice(source.indexOf('{/* Navigation */}'), source.indexOf(helpLine));
    const afterNavigation = source.slice(source.indexOf(helpLine));
    expect(buttonOpeningTags(noTyreView)).toHaveLength(2);
    expect(buttonOpeningTags(navigation)).toHaveLength(2);
    expect(buttonOpeningTags(afterNavigation)).toHaveLength(1);
    for (const tag of [...buttonOpeningTags(noTyreView), ...buttonOpeningTags(navigation), ...buttonOpeningTags(afterNavigation)]) {
      expect(tag, tag).toContain('minH="48px"');
    }
  });
});
