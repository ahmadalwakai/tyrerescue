import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  booking: {} as Record<string, unknown>,
  patches: [] as Record<string, unknown>[],
  locks: [] as string[],
  available: true,
  pricing: vi.fn(),
  garageDistance: vi.fn(),
  driverDistance: vi.fn(),
  weather: vi.fn(),
  opsPush: vi.fn(),
  saved: vi.fn(),
  failUpdate: false,
  storedLines: [] as unknown[],
  expireQuotes: vi.fn(),
}));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPushInBackground: (...args: unknown[]) => state.opsPush(...args) }));
vi.mock('@/lib/location-share/expire-saved-quotes', () => ({ expireSavedQuotesForNewJob: (...args: unknown[]) => state.expireQuotes(...args) }));
vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [state.booking] }) }) }),
  update: () => ({ set: (patch: Record<string, unknown>) => ({ where: async () => {
    if (state.failUpdate) throw new Error('database unavailable');
    state.patches.push(patch); state.saved();
  } }) }),
} }));
vi.mock('@/lib/payments/stripe-payment-lock', () => ({ withStripePaymentLock: async (key: string, work: () => Promise<unknown>) => { state.locks.push(key); return work(); } }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'test', logSecurityRejection: vi.fn(), RATE_LIMITS: { locationShare: {} }, rateLimitedResponse: vi.fn(),
}));
vi.mock('@/lib/availability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/availability')>();
  return { ...actual, validateScheduledSlotForBooking: async () => state.available
    ? { ok: true, slot: { id: 'slot-1', date: '2026-07-22', timeStart: '11:00' } }
    : { ok: false, code: 'SLOT_FULL', message: 'Selected scheduled time is fully booked.' } };
});
vi.mock('@/lib/quick-book-pricing', () => ({
  calculateQuickBookPricing: (...args: unknown[]) => state.pricing(...args), extractQuickBookTyreSnapshot: () => null,
  extractQuickBookTyreLineSelections: () => state.storedLines, tyreLineInputsFromSelections: (lines: unknown[]) => lines,
}));
vi.mock('@/lib/quick-book-distance', () => ({
  resolveQuickBookDistance: (...args: unknown[]) => state.driverDistance(...args), distanceResultToKm: () => 8,
}));
vi.mock('@/lib/mapbox', () => ({ resolveDistance: (...args: unknown[]) => state.garageDistance(...args) }));
vi.mock('@/lib/weather', () => ({ getWeatherPricingContext: (...args: unknown[]) => state.weather(...args) }));

import { GET, POST } from '@/app/api/location-share/[token]/route';
const token = 'x'.repeat(64);
const timing = { bookingType: 'scheduled', scheduledAt: '2026-07-22T10:00:00.000Z' };
const submit = () => POST(new Request('https://example.test/api/location-share/' + token, {
  method: 'POST', body: JSON.stringify({ lat: 55.86, lng: -4.25, address: '12 High Street' }),
}), { params: Promise.resolve({ token }) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-21T09:00:00Z'));
  state.booking = {
    id: 'quick-1', bookingId: null, status: 'pending_location', locationLinkToken: token, locationLinkUsed: false,
    locationLinkExpiry: new Date('2026-07-21T11:00:00Z'), priceBreakdown: { ...timing, pricingContext: 'scheduled_mobile_fitting', total: 100 },
    serviceType: 'fit', tyreSize: '205/55R16', tyreCount: 1, basePrice: '100', totalPrice: '120', adminAdjustmentAmount: '0',
  };
  state.available = true;
  state.patches = [];
  state.locks = [];
  state.pricing.mockReset().mockResolvedValue({ breakdown: { subtotal: 100, total: 120, distanceMiles: 5 }, tyreLineSelections: [] });
  const distance = { distanceMiles: 5, pricingDistanceMiles: 5, originLat: 55.8, originLng: -4.2, distanceSource: 'garage', selectedDriverId: null, durationMinutes: 20 };
  state.garageDistance.mockReset().mockResolvedValue(distance);
  state.driverDistance.mockReset().mockResolvedValue(distance);
  state.weather.mockReset().mockResolvedValue({ current: true });
  state.opsPush.mockReset();
  state.saved.mockReset();
  state.failUpdate = false;
  state.storedLines = [];
  state.expireQuotes.mockReset().mockResolvedValue(0);
});
afterEach(() => vi.useRealTimers());

it('shared location repricing preserves the appointment and uses garage distance without current weather', async () => {
  const response = await submit();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject(timing);
  expect(state.locks).toEqual(['quick-book:quick-1']);
  expect(state.garageDistance).toHaveBeenCalledWith({ lat: 55.86, lng: -4.25 }, []);
  expect(state.driverDistance).not.toHaveBeenCalled();
  expect(state.weather).not.toHaveBeenCalled();
  expect(state.pricing.mock.calls[0][0]).toMatchObject({ pricingContext: 'scheduled_mobile_fitting', bookingDate: new Date(timing.scheduledAt), weatherContext: null, durationMinutes: null });
  expect(state.patches[0].priceBreakdown).toMatchObject(timing);
});

it('customer location repricing preserves the admin-selected workspace rather than relabeling the booking', async () => {
  state.booking.priceBreakdown = { ...timing, workspaceSourceApp: 'duke_street_tyres', workspaceSourceLabel: 'Untrusted stale label' };
  expect((await submit()).status).toBe(200);
  expect(state.patches[0].priceBreakdown).toMatchObject({ ...timing, workspaceSourceApp: 'duke_street_tyres', workspaceSourceLabel: 'Duke Street Tyres' });
});

it('unavailable scheduled slots prevent writes when the customer submits their location', async () => {
  state.available = false;
  expect((await submit()).status).toBe(409);
  expect(state.patches).toHaveLength(0);
  expect(state.pricing).not.toHaveBeenCalled();
});

it('location sharing cannot change an already-created booking', async () => {
  state.booking.bookingId = 'confirmed-booking';
  expect((await submit()).status).toBe(409);
  expect(state.patches).toHaveLength(0);
});

it('legacy emergency sharing retains its driver-distance and weather behavior', async () => {
  state.booking.priceBreakdown = { pricingContext: 'emergency_mobile_fitting', total: 100 };
  expect((await submit()).status).toBe(200);
  expect(state.driverDistance).toHaveBeenCalled();
  expect(state.weather).toHaveBeenCalled();
  expect(state.patches[0].priceBreakdown).toMatchObject({ bookingType: 'emergency', scheduledAt: null, pricingContext: 'emergency_mobile_fitting' });
});

it('keeps the vehicle saved on the quote', async () => {
  const vehicle = { registration: 'AB12CDE', make: 'Ford' };
  state.booking.priceBreakdown = { ...timing, vehicle };
  expect((await submit()).status).toBe(200);
  expect(state.patches[0].priceBreakdown).toMatchObject({ vehicle });
});

const share = (body: Record<string, unknown>) => POST(new Request('https://example.test/api/location-share/' + token, {
  method: 'POST', body: JSON.stringify({ lat: 55.86, lng: -4.25, ...body }),
}), { params: Promise.resolve({ token }) });

it('tells the staff iPhones once the customer has shared their location', async () => {
  state.booking.customerName = 'Sam Driver';
  state.booking.locationPostcode = 'G2 2BB';
  expect((await share({ address: '12 High Street, Glasgow g11aa, UK' })).status).toBe(200);
  expect(state.opsPush).toHaveBeenCalledOnce();
  expect(state.opsPush).toHaveBeenCalledWith({
    kind: 'location_shared',
    title: 'Customer location received',
    // The postcode the customer typed, never their street address.
    body: 'Sam Driver shared their location near G1 1AA. Open Assisted Chat to continue.',
    data: { quickBookingId: 'quick-1' },
  });
  // The alert follows the saved location, never precedes it.
  expect(state.saved).toHaveBeenCalledOnce();
  expect(state.saved.mock.invocationCallOrder[0]).toBeLessThan(state.opsPush.mock.invocationCallOrder[0]);
});

it('labels the postcode as the quote\'s when the share came from GPS, and copes without a name', async () => {
  // The locate page sends coordinates only, with no address.
  state.booking.customerName = '  ';
  state.booking.locationPostcode = 'g311pd';
  expect((await share({})).status).toBe(200);
  expect(state.opsPush.mock.calls[0][0].body).toBe('The customer shared their location (quote postcode G31 1PD). Open Assisted Chat to continue.');
});

it('never names a placeholder or a phone number as the customer', async () => {
  for (const name of ['Walk-in customer', '07700 900123']) {
    state.booking.customerName = name;
    state.booking.locationLinkUsed = false;
    expect((await share({})).status).toBe(200);
  }
  expect(state.opsPush.mock.calls.map(([push]) => push.body)).toEqual([
    'The customer shared their location. Open Assisted Chat to continue.',
    'The customer shared their location. Open Assisted Chat to continue.',
  ]);
});

it('leaves the place out when neither the address nor the quote has a postcode', async () => {
  state.booking.customerName = 'Sam';
  expect((await share({ address: 'Unit 4, Somewhere Lane' })).status).toBe(200);
  expect(state.opsPush.mock.calls[0][0].body).toBe('Sam shared their location. Open Assisted Chat to continue.');
});

it.each([
  ['M8 2nd exit, near G51 4BN', 'G51 4BN'],
  ['B4 2nd floor, Glasgow G2 1AA', 'G2 1AA'],
  ['On the A82 1st lay-by', 'A82 1ST'],
  ['Flat 3/2, 10 Argyle St, Glasgow G2 8AG', 'G2 8AG'],
])('takes the last postcode in a typed address: %s', async (address, postcode) => {
  state.booking.customerName = 'Sam';
  expect((await share({ address })).status).toBe(200);
  expect(state.opsPush.mock.calls[0][0].body).toBe(`Sam shared their location near ${postcode}. Open Assisted Chat to continue.`);
});

it('sends no alert when the location was not saved', async () => {
  state.booking.locationLinkUsed = true;
  expect((await submit()).status).toBe(409);
  state.booking.locationLinkUsed = false;
  state.booking.locationLinkExpiry = new Date('2026-07-21T08:00:00Z');
  expect((await submit()).status).toBe(410);
  state.booking.locationLinkExpiry = new Date('2026-07-21T11:00:00Z');
  state.booking.bookingId = 'confirmed-booking';
  expect((await submit()).status).toBe(409);
  state.booking.bookingId = null;
  state.available = false;
  expect((await submit()).status).toBe(409);
  state.available = true;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state.failUpdate = true;
  expect((await submit()).status).toBe(503);
  expect(state.patches).toHaveLength(0);
  expect(state.opsPush).not.toHaveBeenCalled();
});

const read = () => GET(new Request('https://example.test/api/location-share/' + token), { params: Promise.resolve({ token }) });

it('goes on to the tyre size after the location, offering the size on the quote', async () => {
  const response = await submit();
  expect(response.status).toBe(200);
  expect((await response.json()).tyreStep).toEqual({ ask: true, quoteSizes: ['205/55 R16'] });
});

it('does not ask for a tyre size on a job without a tyre', async () => {
  state.booking.serviceType = 'assess';
  expect((await (await submit()).json()).tyreStep).toEqual({ ask: false, quoteSizes: [] });
});

it('keeps the customer\'s tyre answer when the location reprices the quote', async () => {
  const customerTyreReport = { answer: 'unknown', sizes: [], at: '2026-07-21T08:59:00.000Z' };
  state.booking.priceBreakdown = { ...timing, customerTyreReport };
  expect((await submit()).status).toBe(200);
  expect(state.patches[0].priceBreakdown).toMatchObject({ customerTyreReport });
});

it('asks a returning customer for the tyre size until it has been given', async () => {
  state.booking.customerName = 'Sam';
  state.booking.locationLinkUsed = true;
  expect(await (await read()).json()).toEqual({
    status: 'already_shared', customerName: 'Sam', needsSize: true, tyreStep: { ask: true, quoteSizes: ['205/55 R16'] }, service: 'fit',
  });
  state.booking.priceBreakdown = { ...timing, customerTyreReport: { answer: 'confirm', sizes: ['205/55/R16'], at: '2026-07-21T08:59:00.000Z' } };
  // Once answered, a used link says nothing about the customer or the quote.
  expect(await (await read()).json()).toEqual({ status: 'already_shared' });
});

it('shows a repair customer who could not find the size their price, and does not ask again', async () => {
  // A repair is priced without the size. Staff confirmed the price and texted this same link.
  Object.assign(state.booking, {
    customerName: 'Sam', locationLinkUsed: true, serviceType: 'repair', locationLat: '55.86', locationLng: '-4.25',
    priceBreakdown: {
      total: 94.8, subtotal: 79, vatAmount: 15.8,
      customerTyreReport: { answer: 'unknown', sizes: [], at: '2026-07-21T08:40:00.000Z' },
      customerQuote: { totalPence: 9480, quotedAt: '2026-07-21T08:50:00.000Z', expiresAt: '2026-07-21T09:50:00.000Z', etaMinutes: null },
    },
  });
  const repair = await (await read()).json();
  expect(repair).toMatchObject({ status: 'already_shared', service: 'repair', priceStep: { state: 'offer', price: { totalPence: 9480 } } });
  expect(repair).not.toHaveProperty('tyreStep');
  // A new tyre cannot be priced without the size, so it is still asked for.
  state.booking.serviceType = 'fit';
  expect(await (await read()).json()).toMatchObject({ tyreStep: { ask: true } });
  // So is a repair customer who has not answered yet.
  Object.assign(state.booking, { serviceType: 'repair', priceBreakdown: { total: 94.8 } });
  expect(await (await read()).json()).toMatchObject({ tyreStep: { ask: true } });
});

it('greets by first name, never by a placeholder, and says whether the size step is drawn', async () => {
  state.booking.customerName = 'Sam Driver';
  expect(await (await read()).json()).toEqual({ status: 'pending', customerName: 'Sam', needsSize: true, chooseService: true });
  state.booking.customerName = 'Walk-in customer';
  expect(await (await read()).json()).toMatchObject({ customerName: 'there' });
  state.booking.customerName = '07700 900123';
  expect(await (await read()).json()).toMatchObject({ customerName: 'there' });
  state.booking.serviceType = 'locking_nut';
  expect(await (await read()).json()).toMatchObject({ needsSize: false });
});

it('takes a retry whose first try was saved on to the tyre size', async () => {
  state.booking.locationLinkUsed = true;
  const response = await submit();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'ALREADY_SHARED', tyreStep: { ask: true, quoteSizes: ['205/55 R16'] } });
  // Even when the appointment has filled up since: the location is already saved.
  state.available = false;
  expect(await (await submit()).json()).toMatchObject({ code: 'ALREADY_SHARED' });
  expect(state.patches).toHaveLength(0);
  expect(state.opsPush).not.toHaveBeenCalled();
});

describe('the customer chooses a new tyre or a puncture repair', () => {
  it('asks on a fitting or a repair, never on a job staff chose without a tyre', async () => {
    expect(await (await read()).json()).toMatchObject({ status: 'pending', chooseService: true });
    state.booking.serviceType = 'repair';
    expect(await (await read()).json()).toMatchObject({ chooseService: true });
    state.booking.serviceType = null;
    expect(await (await read()).json()).toMatchObject({ chooseService: true });
    for (const serviceType of ['assess', 'locking_nut']) {
      state.booking.serviceType = serviceType;
      expect(await (await read()).json()).toMatchObject({ chooseService: false });
    }
  });

  it('turns a fitting into a puncture repair: priced, saved and told to staff as one', async () => {
    state.booking.customerName = 'Sam';
    const response = await share({ address: '12 High Street, Glasgow G1 1AA', service: 'repair' });
    expect(response.status).toBe(200);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ serviceType: 'repair' });
    expect(state.patches[0]).toMatchObject({ serviceType: 'repair', locationLinkUsed: true });
    expect(state.opsPush.mock.calls[0][0].body)
      .toBe('Sam shared their location near G1 1AA and chose a puncture repair. Open Assisted Chat to continue.');
    // A repair still asks for the size, for the fitter.
    expect((await response.json()).tyreStep).toEqual({ ask: true, quoteSizes: ['205/55 R16'] });
  });

  it('turns a repair into a tyre replacement', async () => {
    state.booking.serviceType = 'repair';
    expect((await share({ service: 'fit' })).status).toBe(200);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ serviceType: 'fit' });
    expect(state.patches[0]).toMatchObject({ serviceType: 'fit' });
    expect(state.opsPush.mock.calls[0][0].body).toContain(' and chose a new tyre.');
  });

  it('prices a repair of several tyres that the customer turns into a replacement as one new tyre', async () => {
    // Front and rear repairs are saved as two on the quote, with the front size only.
    state.booking.serviceType = 'repair';
    state.booking.tyreCount = 2;
    expect((await share({ service: 'fit' })).status).toBe(200);
    const input = state.pricing.mock.calls[0][0];
    expect(input).toMatchObject({ serviceType: 'fit', tyreSize: '205/55R16', tyreCount: 1, resolveTyreFromSize: true });
    expect(input).not.toHaveProperty('tyreLines');
    expect(state.patches[0]).toMatchObject({ serviceType: 'fit', tyreCount: 1 });
    // And when it cannot be priced, the price step works from one tyre too.
    state.booking.locationLinkUsed = false;
    state.pricing.mockRejectedValue(new Error('pricing unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await share({ service: 'fit' })).status).toBe(200);
    expect(state.patches[1]).toMatchObject({ serviceType: 'fit', tyreCount: 1 });
    expect(state.patches[1].priceBreakdown).toMatchObject({ tyreLines: [] });
  });

  it("expires the quotes saved for the other job, before the change is saved", async () => {
    expect((await share({ service: 'repair' })).status).toBe(200);
    expect(state.expireQuotes).toHaveBeenCalledOnce();
    expect(state.expireQuotes).toHaveBeenCalledWith('quick-1', new Date('2026-07-21T09:00:00Z'));
    expect(state.expireQuotes.mock.invocationCallOrder[0]).toBeLessThan(state.saved.mock.invocationCallOrder[0]);
  });

  it('leaves saved quotes alone when the job stays as quoted', async () => {
    expect((await share({ service: 'fit' })).status).toBe(200);
    state.booking.locationLinkUsed = false;
    expect((await submit()).status).toBe(200);
    state.booking.locationLinkUsed = false;
    state.booking.serviceType = 'locking_nut';
    expect((await share({ service: 'repair' })).status).toBe(200);
    expect(state.expireQuotes).not.toHaveBeenCalled();
  });

  it('saves nothing when the saved quotes cannot be expired', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    state.expireQuotes.mockRejectedValue(new Error('database unavailable'));
    expect((await share({ service: 'repair' })).status).toBe(503);
    expect(state.patches).toHaveLength(0);
    expect(state.opsPush).not.toHaveBeenCalled();
  });

  it('writes no service when the choice is the quote\'s own, and still tells staff what was chosen', async () => {
    state.booking.customerName = 'Sam';
    expect((await share({ service: 'fit' })).status).toBe(200);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ serviceType: 'fit' });
    expect(state.patches[0]).not.toHaveProperty('serviceType');
    expect(state.opsPush.mock.calls[0][0].body).toBe('Sam shared their location and chose a new tyre. Open Assisted Chat to continue.');
  });

  it('keeps a job staff chose without a tyre, whatever the page sends', async () => {
    state.booking.serviceType = 'locking_nut';
    state.booking.customerName = 'Sam';
    expect((await share({ service: 'repair' })).status).toBe(200);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ serviceType: 'locking_nut' });
    expect(state.patches[0]).not.toHaveProperty('serviceType');
    expect(state.opsPush.mock.calls[0][0].body).toBe('Sam shared their location. Open Assisted Chat to continue.');
  });

  it('refuses a service the page does not offer, and saves nothing', async () => {
    expect((await share({ service: 'assess' })).status).toBe(400);
    expect((await share({ service: 'locking_nut' })).status).toBe(400);
    expect(state.patches).toHaveLength(0);
    expect(state.opsPush).not.toHaveBeenCalled();
  });

  it('does not change the service of a link already used, says what it is booked for, and tells staff', async () => {
    state.booking.locationLinkUsed = true;
    state.booking.customerName = 'Sam';
    const response = await share({ service: 'repair' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ALREADY_SHARED', bookedService: 'fit', tyreStep: { ask: true } });
    expect(state.patches).toHaveLength(0);
    expect(state.expireQuotes).not.toHaveBeenCalled();
    expect(state.opsPush).toHaveBeenCalledWith({
      kind: 'customer_service_choice',
      title: 'Customer asked for a puncture repair',
      body: 'Sam asked for a puncture repair after sharing their location, but the quote is still for a new tyre. Call them to check.',
      data: { quickBookingId: 'quick-1' },
    });
  });

  it('gives the job a used link is for with its steps, so a page whose choice was not applied says so', async () => {
    state.booking.locationLinkUsed = true;
    state.booking.customerName = 'Sam';
    expect(await (await read()).json()).toMatchObject({ status: 'already_shared', tyreStep: { ask: true }, service: 'fit' });
    // The price step of a repair whose location and size were given.
    Object.assign(state.booking, { serviceType: 'repair', locationLat: '55.86', locationLng: '-4.25',
      priceBreakdown: { ...timing, customerTyreReport: { answer: 'size', sizes: ['205/55/R16'], at: '2026-07-21T08:59:00.000Z' } } });
    expect(await (await read()).json()).toMatchObject({ status: 'already_shared', priceStep: { state: 'offer' }, service: 'repair' });
    // Not on a job the customer was not asked to choose.
    state.booking.serviceType = 'locking_nut';
    const lockingNut = await (await read()).json();
    expect(lockingNut).toMatchObject({ status: 'already_shared', priceStep: { state: 'offer' } });
    expect(lockingNut).not.toHaveProperty('service');
  });

  it('does not change the service of a booking already made, says what it is for, and tells staff', async () => {
    state.booking.customerName = 'Sam';
    for (const booked of [{ bookingId: 'confirmed-booking' }, { bookingId: null, status: 'dispatched' }]) {
      Object.assign(state.booking, booked);
      const response = await share({ service: 'repair' });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'This booking has already been created.', code: 'ALREADY_BOOKED', bookedService: 'fit' });
    }
    expect(state.patches).toHaveLength(0);
    expect(state.expireQuotes).not.toHaveBeenCalled();
    expect(state.opsPush).toHaveBeenCalledTimes(2);
    expect(state.opsPush).toHaveBeenCalledWith({
      kind: 'customer_service_choice',
      title: 'Customer asked for a puncture repair',
      body: 'Sam asked for a puncture repair on their link, but the booking is already made for a new tyre. Call them to check.',
      data: { quickBookingId: 'quick-1' },
    });
  });

  it('says nothing more on a booking already made when the choice is the same, or none', async () => {
    state.booking.bookingId = 'confirmed-booking';
    for (const body of [{ service: 'fit' }, {}]) {
      const response = await share(body);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'This booking has already been created.', code: 'ALREADY_BOOKED' });
    }
    state.booking.serviceType = 'assess';
    expect(await (await share({ service: 'repair' })).json()).not.toHaveProperty('bookedService');
    expect(state.opsPush).not.toHaveBeenCalled();
  });

  it('says nothing more on a link already used when the choice is the same, or none', async () => {
    state.booking.locationLinkUsed = true;
    for (const body of [{ service: 'fit' }, {}]) {
      const response = await share(body);
      expect(response.status).toBe(409);
      expect(await response.json()).not.toHaveProperty('bookedService');
    }
    state.booking.serviceType = 'assess';
    expect(await (await share({ service: 'repair' })).json()).not.toHaveProperty('bookedService');
    expect(state.opsPush).not.toHaveBeenCalled();
  });

  it('keeps the choice on the quote, so a staff edit cannot undo it unnoticed', async () => {
    expect((await share({ service: 'repair' })).status).toBe(200);
    expect(state.patches[0].priceBreakdown).toMatchObject({ customerService: { service: 'repair', at: '2026-07-21T09:00:00.000Z' } });
  });

  it('leaves staff free to change the job when the customer keeps the one they quoted, or chooses nothing', async () => {
    // Nothing to undo: the app's draft is for the same job, so an edit that changes it is meant.
    expect((await share({ service: 'fit' })).status).toBe(200);
    expect(state.patches[0].priceBreakdown).not.toHaveProperty('customerService');
    state.booking.locationLinkUsed = false;
    expect((await submit()).status).toBe(200);
    expect(state.patches[1].priceBreakdown).not.toHaveProperty('customerService');
    state.booking.serviceType = 'locking_nut';
    expect((await share({ service: 'repair' })).status).toBe(200);
    expect(state.patches[2].priceBreakdown).not.toHaveProperty('customerService');
  });

  it('keeps an earlier change when the link is sent again and the customer stays with it, or chooses nothing', async () => {
    const customerService = { service: 'repair', at: '2026-07-21T08:30:00.000Z' };
    Object.assign(state.booking, { serviceType: 'repair', priceBreakdown: { ...timing, customerService } });
    for (const body of [{ service: 'repair' }, {}]) {
      expect((await share(body)).status).toBe(200);
      expect(state.patches.at(-1)!.priceBreakdown).toMatchObject({ customerService });
    }
    // Changed again: the new choice stands.
    expect((await share({ service: 'fit' })).status).toBe(200);
    expect(state.patches.at(-1)!.priceBreakdown).toMatchObject({ customerService: { service: 'fit', at: '2026-07-21T09:00:00.000Z' } });
  });

  const twoTyres = [{ id: 'tyre-1', productId: 'tyre-product-1', quantity: 2, service: 'fit', normalizedSize: '205/55/R16' }];

  it('prices a fitting for two tyres that the customer turns into a repair as one repair', async () => {
    state.storedLines = twoTyres;
    state.booking.tyreCount = 2;
    expect((await share({ service: 'repair' })).status).toBe(200);
    const input = state.pricing.mock.calls[0][0];
    expect(input).toMatchObject({ serviceType: 'repair', tyreCount: 1 });
    expect(input).not.toHaveProperty('tyreLines');
    expect(input).not.toHaveProperty('selectedTyreSnapshots');
    // Saved with the price, so paying (finalize) counts one repair too.
    expect(state.patches[0]).toMatchObject({ serviceType: 'repair', tyreCount: 1 });
  });

  it('drops the new tyres when the repair cannot be priced, so paying counts one repair', async () => {
    state.booking.priceBreakdown = { ...timing, pricingContext: 'scheduled_mobile_fitting', total: 100, tyreLines: twoTyres };
    state.booking.tyreCount = 2;
    state.pricing.mockRejectedValue(new Error('pricing unavailable'));
    expect((await share({ service: 'repair' })).status).toBe(200);
    expect(state.patches[0]).toMatchObject({ serviceType: 'repair', tyreCount: 1 });
    expect(state.patches[0].priceBreakdown).toMatchObject({ tyreLines: [], customerService: { service: 'repair' } });
    // A fitting the customer keeps keeps its tyres.
    state.booking.locationLinkUsed = false;
    expect((await share({ service: 'fit' })).status).toBe(200);
    expect(state.patches[1].priceBreakdown).toMatchObject({ tyreLines: twoTyres });
  });

  it('keeps the tyres of a fitting the customer keeps', async () => {
    state.storedLines = twoTyres;
    state.booking.tyreCount = 2;
    expect((await share({ service: 'fit' })).status).toBe(200);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ serviceType: 'fit', tyreCount: 2, tyreLines: twoTyres, resolveTyreFromSize: false });
    expect(state.patches[0]).not.toHaveProperty('tyreCount');
  });

  it('drops a price staff set by hand for the other job', async () => {
    state.booking.adminAdjustmentAmount = '25.00';
    state.booking.adminAdjustmentReason = 'Manual admin price override';
    expect((await share({ service: 'repair' })).status).toBe(200);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ adminAdjustmentAmount: 0, adminAdjustmentReason: null });
    expect(state.patches[0]).toMatchObject({ adminAdjustmentAmount: '0.00', adminAdjustmentReason: null });
  });

  it('keeps a locking wheel nut charge through the change, and a hand-set price when the job stays', async () => {
    state.booking.adminAdjustmentAmount = '25.00';
    state.booking.adminAdjustmentReason = 'Locking wheel nut removal';
    expect((await share({ service: 'repair' })).status).toBe(200);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ adminAdjustmentAmount: 25, adminAdjustmentReason: 'Locking wheel nut removal' });
    expect(state.patches[0]).not.toHaveProperty('adminAdjustmentAmount');
    state.booking.locationLinkUsed = false;
    state.booking.adminAdjustmentReason = 'Manual admin price override';
    expect((await share({ service: 'fit' })).status).toBe(200);
    expect(state.pricing.mock.calls[1][0]).toMatchObject({ adminAdjustmentAmount: 25, adminAdjustmentReason: 'Manual admin price override' });
    expect(state.patches[1]).not.toHaveProperty('adminAdjustmentAmount');
  });
});
