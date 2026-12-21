import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  booking: null as Record<string, unknown> | null,
  patches: [] as Record<string, unknown>[],
  locks: [] as string[],
  opsPush: vi.fn(),
  failUpdate: false,
}));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPushInBackground: (...args: unknown[]) => state.opsPush(...args) }));
vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.booking ? [state.booking] : []) }) }) }),
  update: () => ({ set: (patch: Record<string, unknown>) => ({ where: async () => {
    if (state.failUpdate) throw new Error('database unavailable');
    state.patches.push(patch);
  } }) }),
} }));
vi.mock('@/lib/payments/stripe-payment-lock', () => ({ withStripePaymentLock: async (key: string, work: () => Promise<unknown>) => { state.locks.push(key); return work(); } }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'test', logSecurityRejection: vi.fn(), RATE_LIMITS: { locationShare: {} }, rateLimitedResponse: vi.fn(),
}));

import { POST } from '@/app/api/location-share/[token]/tyre-size/route';

const token = 'x'.repeat(64);
const answer = (body: unknown, useToken = token) => POST(new Request(`https://example.test/api/location-share/${useToken}/tyre-size`, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
}), { params: Promise.resolve({ token: useToken }) });
const priceFields = { basePrice: '100.00', totalPrice: '120.00', tyreSize: null, selectedTyreProductId: null };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T16:00:00Z'));
  state.booking = {
    id: 'quick-1', bookingId: null, status: 'location_received', customerName: 'Sam', serviceType: 'fit',
    locationLinkToken: token, locationLinkUsed: true, locationLinkExpiry: new Date('2026-12-14T17:00:00Z'),
    priceBreakdown: { total: 120, pricingContext: 'assisted_chat', workspaceSourceApp: 'tyre_rescue' },
    ...priceFields,
  };
  state.patches = [];
  state.locks = [];
  state.opsPush.mockReset();
  state.failUpdate = false;
});
afterEach(() => vi.useRealTimers());

it('keeps a typed size on the quote and tells staff, without touching the tyres or the price', async () => {
  const response = await answer({ answer: 'size', size: '2055516' });
  expect(response.status).toBe(200);
  // No location on this quote yet, so no "Get price".
  expect(await response.json()).toEqual({ success: true, answer: 'size', priceStep: { offer: false } });
  expect(state.locks).toEqual(['quick-book:quick-1']);
  expect(state.patches).toHaveLength(1);
  // Not updatedAt either: a newer one marks a saved scheduled quote for review.
  expect(Object.keys(state.patches[0])).toEqual(['priceBreakdown']);
  expect(state.patches[0].priceBreakdown).toEqual({
    total: 120, pricingContext: 'assisted_chat', workspaceSourceApp: 'tyre_rescue',
    customerTyreReport: { answer: 'size', sizes: ['205/55/R16'], at: '2026-12-14T16:00:00.000Z' },
  });
  expect(state.opsPush).toHaveBeenCalledWith({
    kind: 'customer_tyre_size',
    title: 'Customer tyre size received',
    body: 'Sam: 205/55 R16. Add it to the quote in Assisted Chat.',
    data: { quickBookingId: 'quick-1' },
  });
});

it("saves the size a puncture repair customer types on a quote without one, as no later step does", async () => {
  state.booking!.serviceType = 'repair';
  expect((await answer({ answer: 'size', size: '2055516' })).status).toBe(200);
  expect(state.patches[0]).toMatchObject({ tyreSize: '205/55/R16' });
  // Nothing else: not the price, not updatedAt.
  expect(Object.keys(state.patches[0]).sort()).toEqual(['priceBreakdown', 'tyreSize']);
  // A "Yes" to a size the page showed before staff took it off the quote does not put it back.
  state.booking!.priceBreakdown = { total: 120 };
  expect((await answer({ answer: 'confirm', sizes: ['195/65R15'] })).status).toBe(200);
  expect(Object.keys(state.patches[1])).toEqual(['priceBreakdown']);
});

it("saves a repair customer's size over one on the quote that cannot be read", async () => {
  state.booking!.serviceType = 'repair';
  state.booking!.tyreSize = '205/55';
  expect((await answer({ answer: 'size', size: '2055516' })).status).toBe(200);
  expect(state.patches[0]).toMatchObject({ tyreSize: '205/55/R16' });
  expect(Object.keys(state.patches[0]).sort()).toEqual(['priceBreakdown', 'tyreSize']);
  // The app's draft keeps its own size, so staff still add it there.
  expect(state.opsPush.mock.calls[0][0]).toMatchObject({
    title: 'Customer tyre size received',
    body: 'Sam: 205/55 R16. Add it to the quote in Assisted Chat.',
  });
});

it("leaves a size already on a repair quote to staff, and a fitting's size to the price step", async () => {
  state.booking!.serviceType = 'repair';
  state.booking!.tyreSize = '195/65R15';
  expect((await answer({ answer: 'size', size: '2055516' })).status).toBe(200);
  expect(Object.keys(state.patches[0])).toEqual(['priceBreakdown']);
  // The alert is true to the quote: it still has the staff's size.
  expect(state.opsPush.mock.calls[0][0]).toMatchObject({
    title: 'Customer tyre size differs',
    body: 'Sam says 205/55 R16, but the quote has 195/65 R15. Check it before sending the price.',
  });
  // A "Yes" to a size the page showed before staff changed it does not put it back.
  state.booking!.priceBreakdown = { total: 120 };
  expect((await answer({ answer: 'confirm', sizes: ['205/55R16'] })).status).toBe(200);
  expect(Object.keys(state.patches[1])).toEqual(['priceBreakdown']);
  // Nor one confirmed as it is.
  state.booking!.priceBreakdown = { total: 120 };
  expect((await answer({ answer: 'confirm' })).status).toBe(200);
  expect(Object.keys(state.patches[2])).toEqual(['priceBreakdown']);
  state.booking!.serviceType = 'fit';
  state.booking!.tyreSize = null;
  state.booking!.priceBreakdown = { total: 120 };
  expect((await answer({ answer: 'size', size: '225/45 R17' })).status).toBe(200);
  expect(Object.keys(state.patches[3])).toEqual(['priceBreakdown']);
});

it('confirms the size already on the quote', async () => {
  state.booking!.tyreSize = '205/55R16';
  expect((await answer({ answer: 'confirm' })).status).toBe(200);
  expect(state.patches[0].priceBreakdown).toMatchObject({ customerTyreReport: { answer: 'confirm', sizes: ['205/55/R16'] } });
  expect(state.opsPush.mock.calls[0][0]).toMatchObject({ title: 'Customer confirmed tyre size', body: 'Sam confirmed 205/55 R16.' });
});

it('warns staff when the customer gives a different size from the quote', async () => {
  state.booking!.tyreSize = '205/55R16';
  expect((await answer({ answer: 'size', size: '225/45 R17' })).status).toBe(200);
  expect(state.opsPush.mock.calls[0][0]).toMatchObject({
    title: 'Customer tyre size differs',
    body: 'Sam says 225/45 R17, but the quote has 205/55 R16. Check it before sending the price.',
  });
});

it('confirms what the customer saw, and warns staff when the quote changed meanwhile', async () => {
  state.booking!.tyreSize = '205/55R16';
  const same = await answer({ answer: 'confirm', sizes: ['205/55 R16'] });
  expect(same.status).toBe(200);
  expect(await same.json()).toEqual({ success: true, answer: 'confirm', priceStep: { offer: false } });
  expect(state.patches[0].priceBreakdown).toMatchObject({ customerTyreReport: { answer: 'confirm', sizes: ['205/55/R16'] } });

  state.booking!.priceBreakdown = { total: 120 };
  state.booking!.tyreSize = '225/45R17';
  const changed = await answer({ answer: 'confirm', sizes: ['205/55 R16'] });
  expect(changed.status).toBe(200);
  expect(await changed.json()).toEqual({ success: true, answer: 'confirm', priceStep: { offer: false } });
  expect(state.patches[1].priceBreakdown).toMatchObject({ customerTyreReport: { answer: 'size', sizes: ['205/55/R16'] } });
  expect(state.opsPush.mock.calls[1][0]).toMatchObject({
    title: 'Customer tyre size differs',
    body: 'Sam says 205/55 R16, but the quote has 225/45 R17. Check it before sending the price.',
  });
});

it('warns staff when the quote gained a size the customer never saw', async () => {
  state.booking!.tyreSize = '205/55R16';
  const line = (size: string) => ({ id: size, productId: 'p1', unitPrice: 60, brand: 'B', pattern: 'P', sizeDisplay: size, requestedSize: size, normalizedSize: size, quantity: 1, service: 'fit' });
  state.booking!.priceBreakdown = { tyreLines: [line('205/55/R16'), line('225/45/R17')] };
  expect((await answer({ answer: 'confirm', sizes: ['205/55 R16'] })).status).toBe(200);
  expect(state.patches[0].priceBreakdown).toMatchObject({ customerTyreReport: { answer: 'size', sizes: ['205/55/R16'] } });
  expect(state.opsPush.mock.calls[0][0]).toMatchObject({ title: 'Customer tyre size differs' });
});

it('keeps a confirmed size when the admin cleared the quote\'s size meanwhile', async () => {
  const response = await answer({ answer: 'confirm', sizes: ['205/55 R16'] });
  expect(response.status).toBe(200);
  expect(state.patches[0].priceBreakdown).toMatchObject({ customerTyreReport: { answer: 'size', sizes: ['205/55/R16'] } });
  expect(state.opsPush.mock.calls[0][0]).toMatchObject({ title: 'Customer tyre size received' });
});

it('rejects a confirmation of sizes that are not tyre sizes', async () => {
  state.booking!.tyreSize = '205/55R16';
  for (const sizes of [[], ['nonsense'], ['205/55 R16', 'x'.repeat(41)]]) {
    expect((await answer({ answer: 'confirm', sizes })).status).toBe(400);
  }
  expect(state.locks).toHaveLength(0);
});

it('refuses to confirm a quote with no size', async () => {
  const response = await answer({ answer: 'confirm' });
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('NOTHING_TO_CONFIRM');
  expect(state.patches).toHaveLength(0);
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('asks staff to call when the customer cannot find it, and still takes the size later', async () => {
  expect((await answer({ answer: 'unknown' })).status).toBe(200);
  expect(state.opsPush.mock.calls[0][0]).toMatchObject({ title: 'Customer could not find tyre size' });
  state.booking!.priceBreakdown = state.patches[0].priceBreakdown;

  // Again: nothing is saved and the staff phones do not ring a second time.
  const again = await answer({ answer: 'unknown' });
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ success: true, answer: 'unknown' });
  expect(state.patches).toHaveLength(1);
  expect(state.opsPush).toHaveBeenCalledTimes(1);

  expect((await answer({ answer: 'size', size: '205/55 R16' })).status).toBe(200);
  expect(state.patches[1].priceBreakdown).toMatchObject({ customerTyreReport: { answer: 'size', sizes: ['205/55/R16'] } });
});

it('goes on to the price each time a repair customer cannot find it, as a repair is priced without the size', async () => {
  Object.assign(state.booking!, { serviceType: 'repair', locationLat: '55.86', locationLng: '-4.25' });
  const toPrice = { success: true, answer: 'unknown', priceStep: { offer: true } };
  expect(await (await answer({ answer: 'unknown' })).json()).toEqual(toPrice);
  state.booking!.priceBreakdown = state.patches[0].priceBreakdown;
  // Again, from a page left open on the size: nothing is saved, no phone rings, and it still goes on.
  expect(await (await answer({ answer: 'unknown' })).json()).toEqual(toPrice);
  expect(state.patches).toHaveLength(1);
  expect(state.opsPush).toHaveBeenCalledTimes(1);
});

it('takes one size per link', async () => {
  state.booking!.priceBreakdown = { customerTyreReport: { answer: 'size', sizes: ['205/55/R16'], at: '2026-12-14T15:00:00.000Z' } };
  const response = await answer({ answer: 'size', size: '225/45 R17' });
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('ALREADY_ANSWERED');
  expect(state.patches).toHaveLength(0);
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('rejects what is not a tyre size before reading the quote', async () => {
  for (const body of [{ answer: 'size', size: 'no idea' }, { answer: 'size' }, { answer: 'maybe' }, 'not json', { answer: 'size', size: 'x'.repeat(41) }]) {
    const response = await answer(body);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/does not look like a tyre size/);
  }
  expect(state.locks).toHaveLength(0);
  expect(state.patches).toHaveLength(0);
});

it('needs the location first', async () => {
  state.booking!.locationLinkUsed = false;
  const response = await answer({ answer: 'size', size: '205/55 R16' });
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('LOCATION_FIRST');
  expect(state.patches).toHaveLength(0);
});

it('closes once the booking is made, for a job without a tyre, and after the link\'s grace time', async () => {
  for (const change of [
    { bookingId: 'booking-1' },
    { status: 'dispatched' },
    { serviceType: 'assess' },
    { locationLinkExpiry: new Date('2026-12-14T15:29:59Z') },
  ]) {
    state.booking = { ...state.booking!, locationLinkExpiry: new Date('2026-12-14T17:00:00Z'), bookingId: null, status: 'location_received', serviceType: 'fit', ...change };
    const response = await answer({ answer: 'size', size: '205/55 R16' });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('CLOSED');
  }
  expect(state.patches).toHaveLength(0);
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('rejects an unknown or malformed link', async () => {
  expect((await answer({ answer: 'unknown' }, 'short')).status).toBe(400);
  state.booking = null;
  expect((await answer({ answer: 'unknown' })).status).toBe(404);
});

it('sends no alert when the answer could not be saved', async () => {
  state.failUpdate = true;
  expect((await answer({ answer: 'size', size: '205/55 R16' })).status).toBe(503);
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('offers "Get price" after a single size on a shared location, and not after "I can\'t find it"', async () => {
  state.booking = { ...state.booking!, locationLat: '55.86', locationLng: '-4.25' };
  expect(await (await answer({ answer: 'size', size: '2055516' })).json()).toMatchObject({ priceStep: { offer: true } });
  state.booking!.priceBreakdown = { total: 120 };
  expect(await (await answer({ answer: 'unknown' })).json()).toMatchObject({ priceStep: { offer: false } });
});
