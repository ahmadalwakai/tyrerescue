import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  booking: null as Record<string, unknown> | null,
  bookingRow: null as Record<string, unknown> | null,
  patches: [] as Record<string, unknown>[],
  locks: [] as string[],
  opsPush: vi.fn(),
  pricing: vi.fn(),
  finalize: vi.fn(),
  confirmReady: false as boolean | 'fail',
  pageSeen: vi.fn(),
}));
vi.mock('@/lib/location-share/price-confirmation-store', () => ({
  adminPriceConfirmationReady: async () => {
    if (state.confirmReady === 'fail') throw new Error('connection lost');
    return state.confirmReady;
  },
  markCustomerPageSeen: (...args: unknown[]) => state.pageSeen(...args),
}));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPushInBackground: (...args: unknown[]) => state.opsPush(...args) }));
vi.mock('@/lib/db', async () => {
  const { getTableName } = await import('drizzle-orm');
  return { db: {
  select: () => ({ from: (table: Parameters<typeof getTableName>[0]) => ({ where: () => ({ limit: async () => {
    const row = getTableName(table) === 'bookings' ? state.bookingRow : state.booking;
    return row ? [row] : [];
  } }) }) }),
  update: () => ({ set: (patch: Record<string, unknown>) => ({ where: async () => { state.patches.push(patch); } }) }),
} };
});
vi.mock('@/lib/payments/stripe-payment-lock', () => ({
  withStripePaymentLock: async (key: string, work: (client: unknown) => Promise<unknown>) => { state.locks.push(key); return work({ lockClient: true }); },
}));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'test', logSecurityRejection: vi.fn(), RATE_LIMITS: { locationShare: {} }, rateLimitedResponse: vi.fn(),
}));
vi.mock('@/lib/quick-book-pricing', async (importOriginal) => ({ ...(await importOriginal<object>()), calculateQuickBookPricing: state.pricing }));
vi.mock('@/lib/quick-book-finalize', () => ({ finalizeQuickBookingLocked: state.finalize }));

import { GET, POST } from '@/app/api/location-share/[token]/quote/route';
import { QuickBookPricingError } from '@/lib/quick-book-pricing';

const token = 'q'.repeat(64);
const getPrice = (useToken = token, headers: Record<string, string> = {}) => POST(
  new Request(`https://example.test/api/location-share/${useToken}/quote`, { method: 'POST', headers }),
  { params: Promise.resolve({ token: useToken }) },
);
const line = { id: 'tyre-1', productId: 'p1', unitPrice: 55, brand: 'Budget', pattern: 'P', sizeDisplay: '205/55/R16', requestedSize: '205/55/R16', normalizedSize: '205/55/R16', quantity: 1, service: 'fit' };
const pricedBreakdown = {
  subtotal: 79, vatAmount: 15.8, total: 94.8, bookingType: 'emergency', scheduledAt: null,
  lineItems: [
    { label: '205/55 R16 tyre x1', amount: 55, type: 'tyre' },
    { label: 'Call-out', amount: 24, type: 'callout' },
    { label: 'Total', amount: 94.8, type: 'total' },
  ],
  tyreLines: [line],
  pricingDistanceMiles: 7.4, pricingDurationMinutes: 19,
  customerTyreReport: { answer: 'size', sizes: ['205/55/R16'], at: '2026-12-14T15:58:00.000Z' },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T16:00:00Z'));
  state.booking = {
    id: 'quick-1', bookingId: null, status: 'location_received', customerName: 'Sam', serviceType: 'fit',
    locationLinkToken: token, locationLinkUsed: true, locationLinkExpiry: new Date('2026-12-14T17:00:00Z'),
    locationLat: '55.85', locationLng: '-4.20', distanceKm: '12.00', tyreSize: null, tyreCount: 1, basePrice: null,
    priceBreakdown: {
      pricingContext: 'assisted_chat', workspaceSourceApp: 'tyre_rescue', bookingType: 'emergency',
      serviceOrigin: { lat: 55.9, lng: -4.3, etaMinutes: 22 },
      customerTyreReport: { answer: 'size', sizes: ['205/55/R16'], at: '2026-12-14T15:58:00.000Z' },
    },
  };
  state.patches = [];
  state.locks = [];
  state.confirmReady = false;
  state.pageSeen.mockReset();
  state.opsPush.mockReset();
  state.pricing.mockReset().mockResolvedValue({
    tyreLineSelections: [line], normalizedTyreSize: '205/55/R16',
    selectedTyreSnapshot: { productId: 'p1', unitPrice: 55, brand: 'Budget', pattern: 'P' },
  });
  state.finalize.mockReset().mockResolvedValue({ status: 200, body: {
    dryRun: true, totalPence: 9480, breakdown: pricedBreakdown, distanceKm: 11.91, etaMinutes: 19,
    selectedTyreSnapshot: { productId: 'p1', unitPrice: 55, brand: 'Budget', pattern: 'P' },
  } });
});
afterEach(() => vi.useRealTimers());

it('chooses the tyre for the customer\'s size, then prices it with the finalize code without making a booking', async () => {
  const response = await getPrice();
  expect(response.status).toBe(200);
  expect(state.locks).toEqual(['quick-book:quick-1']);

  // The tyre is chosen the way the admin's "Get price" chooses it, by the
  // catalogue's own size form: "205/55 R16" matched no tyre in production.
  expect(state.pricing).toHaveBeenCalledWith(expect.objectContaining({
    serviceType: 'fit', tyreSize: '205/55/R16', tyreLines: [{ id: 'tyre-1', size: '205/55/R16', quantity: 1 }],
    tyreCount: 1, resolveTyreFromSize: true, requireTyreForFit: true, pricingContext: 'assisted_chat',
  }));
  expect(state.patches[0]).toMatchObject({
    tyreSize: '205/55/R16', tyreCount: 1, selectedTyreProductId: 'p1', selectedTyreUnitPrice: '55.00', selectedTyreBrand: 'Budget',
    priceBreakdown: expect.objectContaining({ tyreLines: [line] }),
  });

  expect(state.finalize).toHaveBeenCalledTimes(1);
  expect(state.finalize.mock.calls[0][0]).toMatchObject({
    id: 'quick-1', lockClient: { lockClient: true }, actor: { userId: null, role: 'customer' },
    paymentMethod: 'stripe', customerEmailMode: 'walk_in_customer', bodyTyreLines: null,
    bodyTiming: { bookingType: 'emergency', scheduledAt: null }, dryRun: true,
  });
  expect(state.finalize.mock.calls[0][0].useStoredDistance).toBeUndefined();

  // Saved as a finalize would save it, with the quote the customer may pay.
  const saved = state.patches[1];
  expect(saved).toMatchObject({ totalPrice: '94.80', basePrice: '79.00', distanceKm: '11.91', selectedTyreProductId: 'p1' });
  expect(saved.priceBreakdown).toMatchObject({
    pricingDistanceMiles: 7.4, pricingDurationMinutes: 19, serviceOrigin: { etaMinutes: 22 },
    customerQuote: { totalPence: 9480, quotedAt: '2026-12-14T16:00:00.000Z', expiresAt: '2026-12-14T16:15:00.000Z', etaMinutes: 19 },
  });

  expect(await response.json()).toEqual({ priced: true, price: {
    totalPence: 9480, total: 94.8, subtotal: 79, vatAmount: 15.8,
    lines: [{ label: '205/55 R16 tyre x1', amount: 55 }, { label: 'Call-out', amount: 24 }],
    tyres: [{ size: '205/55 R16', brand: 'Budget', quantity: 1 }],
    bookingType: 'emergency', scheduledAt: null, etaMinutes: 19, expiresAt: '2026-12-14T16:15:00.000Z',
  } });
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('shows the same price again while it can still be paid', async () => {
  state.booking!.priceBreakdown = {
    ...pricedBreakdown,
    customerQuote: { totalPence: 9480, quotedAt: '2026-12-14T15:55:00.000Z', expiresAt: '2026-12-14T16:10:00.000Z', etaMinutes: 19 },
  };
  const response = await getPrice();
  expect(await response.json()).toMatchObject({ priced: true, price: { totalPence: 9480, expiresAt: '2026-12-14T16:10:00.000Z' } });
  expect(state.finalize).not.toHaveBeenCalled();
  expect(state.patches).toHaveLength(0);
});

it('does not let a caller\'s headers choose the workspace', async () => {
  await getPrice(token, { 'x-workspace-source-app': 'kerbside' });
  expect(state.finalize.mock.calls[0][0].request.headers.get('x-workspace-source-app')).toBeNull();
});

it('puts the quote\'s tyres back when the chosen tyre cannot be priced', async () => {
  Object.assign(state.booking!, { tyreSize: '205/55R16', selectedTyreProductId: null, selectedTyreUnitPrice: null, selectedTyreBrand: null, selectedTyrePattern: null });
  state.finalize.mockResolvedValue({ status: 422, body: { error: 'Weather needs a manual quote' } });
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.patches[0]).toMatchObject({ selectedTyreProductId: 'p1' });
  expect(state.patches[1]).toEqual({
    tyreSize: '205/55R16', tyreCount: 1, selectedTyreProductId: null, selectedTyreUnitPrice: null, selectedTyreBrand: null, selectedTyrePattern: null,
    priceBreakdown: state.booking!.priceBreakdown,
  });
  expect(state.patches[2].priceBreakdown).not.toHaveProperty('tyreLines');
});

it('never replaces tyres the admin priced with a different size from the customer', async () => {
  state.booking!.tyreSize = '225/45R17';
  state.booking!.priceBreakdown = { ...(state.booking!.priceBreakdown as object), tyreLines: [{ ...line, sizeDisplay: '225/45/R17', requestedSize: '225/45/R17', normalizedSize: '225/45/R17' }] };
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.pricing).not.toHaveBeenCalled();
  expect(state.finalize).not.toHaveBeenCalled();
  expect(state.patches.every((patch) => !('tyreSize' in patch))).toBe(true);
  expect(state.opsPush).toHaveBeenCalledTimes(1);
});

it('prices the quote\'s own tyres when the customer confirmed them', async () => {
  state.booking!.tyreSize = '205/55R16';
  state.booking!.priceBreakdown = {
    ...(state.booking!.priceBreakdown as object), tyreLines: [{ ...line, quantity: 2 }],
    customerTyreReport: { answer: 'confirm', sizes: ['205/55/R16'], at: '2026-12-14T15:58:00.000Z' },
  };
  expect((await getPrice()).status).toBe(200);
  expect(state.pricing).not.toHaveBeenCalled();
  expect(state.finalize).toHaveBeenCalledTimes(1);
});

it('does not show the drive time for a scheduled job', async () => {
  state.booking!.priceBreakdown = { ...(state.booking!.priceBreakdown as object), bookingType: 'scheduled', scheduledAt: '2026-12-15T10:00:00.000Z' };
  state.finalize.mockResolvedValue({ status: 200, body: {
    dryRun: true, totalPence: 9480, breakdown: { ...pricedBreakdown, bookingType: 'scheduled', scheduledAt: '2026-12-15T10:00:00.000Z' },
    distanceKm: 11.91, etaMinutes: 19,
  } });
  const body = await (await getPrice()).json();
  expect(state.finalize.mock.calls[0][0].bodyTiming).toEqual({ bookingType: 'scheduled', scheduledAt: '2026-12-15T10:00:00.000Z' });
  expect(body.price).toMatchObject({ bookingType: 'scheduled', scheduledAt: '2026-12-15T10:00:00.000Z', etaMinutes: null });
});

it('prices the van tyre when the size typed without its C has no tyre of its own', async () => {
  // Production, 2026-12-15: "235/65 R16" typed for a van; only the R16C is stocked.
  const van = { ...line, productId: 'p-van', unitPrice: 100, sizeDisplay: '235/65/R16C', requestedSize: '235/65/R16C', normalizedSize: '235/65/R16C' };
  state.booking!.priceBreakdown = { ...(state.booking!.priceBreakdown as object), customerTyreReport: { answer: 'size', sizes: ['235/65/R16'], at: '2026-12-14T15:58:00.000Z' } };
  state.pricing
    .mockRejectedValueOnce(new QuickBookPricingError('No active tyre product found for 235/65/R16', 400, 'NO_TYRE'))
    .mockResolvedValueOnce({ tyreLineSelections: [van], normalizedTyreSize: '235/65/R16C', selectedTyreSnapshot: { productId: 'p-van', unitPrice: 100, brand: 'Budget', pattern: 'P' } });
  const response = await getPrice();
  expect(response.status).toBe(200);
  expect(state.pricing).toHaveBeenCalledTimes(2);
  expect(state.pricing.mock.calls[0][0]).toMatchObject({ tyreSize: '235/65/R16', tyreLines: [{ id: 'tyre-1', size: '235/65/R16', quantity: 1 }] });
  expect(state.pricing.mock.calls[1][0]).toMatchObject({ tyreSize: '235/65/R16C', tyreLines: [{ id: 'tyre-1', size: '235/65/R16C', quantity: 1 }] });
  expect(state.patches[0]).toMatchObject({ tyreSize: '235/65/R16C', selectedTyreProductId: 'p-van', priceBreakdown: expect.objectContaining({ tyreLines: [van] }) });
  expect(state.finalize).toHaveBeenCalledTimes(1);
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('tells staff when neither the typed size nor its van tyre is stocked, and tries nothing else', async () => {
  state.booking!.priceBreakdown = { ...(state.booking!.priceBreakdown as object), customerTyreReport: { answer: 'size', sizes: ['235/65/R16'], at: '2026-12-14T15:58:00.000Z' } };
  state.pricing.mockRejectedValue(new QuickBookPricingError('No active tyre product found', 400, 'NO_TYRE'));
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.pricing).toHaveBeenCalledTimes(2);
  expect(state.finalize).not.toHaveBeenCalled();
  expect(state.opsPush).toHaveBeenCalledTimes(1);
});

it('never swaps a van size for a car tyre, and retries only when there is no tyre', async () => {
  state.booking!.priceBreakdown = { ...(state.booking!.priceBreakdown as object), customerTyreReport: { answer: 'size', sizes: ['235/65/R16C'], at: '2026-12-14T15:58:00.000Z' } };
  state.pricing.mockRejectedValue(new QuickBookPricingError('No active tyre product found for 235/65/R16C', 400, 'NO_TYRE'));
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.pricing).toHaveBeenCalledTimes(1);

  // Any other pricing error is not a missing tyre: no van tyre is tried.
  state.pricing.mockReset().mockRejectedValue(new QuickBookPricingError('Distance too far', 400));
  state.booking!.priceBreakdown = { ...(state.booking!.priceBreakdown as object), customerTyreReport: { answer: 'size', sizes: ['235/65/R16'], at: '2026-12-14T15:58:00.000Z' } };
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.pricing).toHaveBeenCalledTimes(1);
});

it('prices the admin\'s van tyre as it is when the customer left the C off', async () => {
  const van = { ...line, sizeDisplay: '235/65/R16C', requestedSize: '235/65/R16C', normalizedSize: '235/65/R16C' };
  state.booking!.tyreSize = '235/65/R16C';
  state.booking!.priceBreakdown = { ...(state.booking!.priceBreakdown as object), tyreLines: [van],
    customerTyreReport: { answer: 'size', sizes: ['235/65/R16'], at: '2026-12-14T15:58:00.000Z' } };
  expect((await getPrice()).status).toBe(200);
  expect(state.pricing).not.toHaveBeenCalled();
  expect(state.finalize).toHaveBeenCalledTimes(1);
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('tells staff, once, when there is no tyre for the size', async () => {
  state.pricing.mockRejectedValue(new QuickBookPricingError('No tyre in stock for 205/55 R16', 400));
  const first = await getPrice();
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.finalize).not.toHaveBeenCalled();
  expect(state.opsPush).toHaveBeenCalledTimes(1);
  expect(state.opsPush).toHaveBeenCalledWith({
    kind: 'customer_needs_price',
    title: 'Customer is waiting for a price',
    body: 'Sam asked for a price on the location link. Call them with it.',
    data: { quickBookingId: 'quick-1' },
  });

  // Tapping again does not ring the phones again.
  state.booking!.priceBreakdown = state.patches.at(-1)!.priceBreakdown;
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.opsPush).toHaveBeenCalledTimes(1);
});

it('tells staff when the finalize code will not price it (weather, distance)', async () => {
  state.finalize.mockResolvedValue({ status: 422, body: { error: 'Weather needs a manual quote' } });
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.opsPush).toHaveBeenCalledTimes(1);
  expect(state.patches.at(-1)!.priceBreakdown).not.toHaveProperty('customerQuote');
});

it.each([
  ['"I can\'t find it"', { customerTyreReport: { answer: 'unknown', sizes: [], at: '2026-12-14T15:58:00.000Z' } }],
  ['several new sizes', { customerTyreReport: { answer: 'size', sizes: ['205/55/R16', '225/45/R17'], at: '2026-12-14T15:58:00.000Z' } }],
])('tells staff for %s', async (_label, breakdown) => {
  state.booking!.priceBreakdown = breakdown;
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.opsPush).toHaveBeenCalledTimes(1);
  expect(state.pricing).not.toHaveBeenCalled();
});

it('tells staff when the address could not be found on the map', async () => {
  Object.assign(state.booking!, { locationLat: '55.8642', locationLng: '-4.2518' });
  expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
  expect(state.finalize).not.toHaveBeenCalled();
});

it.each([
  ['no location yet', { locationLinkUsed: false }, 'LOCATION_FIRST'],
  ['no tyre size yet', { priceBreakdown: {} }, 'SIZE_FIRST'],
  ['a closed link', { locationLinkExpiry: new Date('2026-12-14T15:00:00Z') }, 'CLOSED'],
])('refuses for %s, before pricing anything', async (_label, changes, code) => {
  Object.assign(state.booking!, changes);
  const response = await getPrice();
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe(code);
  expect(state.pricing).not.toHaveBeenCalled();
  expect(state.finalize).not.toHaveBeenCalled();
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('shows the booking already made from the quote instead of a new price', async () => {
  Object.assign(state.booking!, { bookingId: 'b1', priceBreakdown: pricedBreakdown });
  state.bookingRow = { status: 'awaiting_payment', paymentType: 'full', totalAmount: '94.80', subtotal: '79.00', vatAmount: '15.80' };
  const response = await getPrice();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'FINALIZED', state: { state: 'awaiting_payment', price: { totalPence: 9480 } } });
  expect(state.pricing).not.toHaveBeenCalled();
  expect(state.finalize).not.toHaveBeenCalled();
});

it('answers "already made" when the admin finalized it meanwhile', async () => {
  state.finalize.mockResolvedValue({ status: 409, body: { error: 'Already finalized', bookingId: 'b1' } });
  const response = await getPrice();
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('FINALIZED');
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('rejects a bad or unknown link', async () => {
  expect((await getPrice('short')).status).toBe(400);
  state.booking = null;
  expect((await getPrice()).status).toBe(404);
  expect(state.locks).toHaveLength(0);
});

describe('once staff confirm prices from Assisted Chat', () => {
  beforeEach(() => { state.confirmReady = true; });

  it('keeps the price for staff, tells their iPhones, and shows the customer nothing of it', async () => {
    const response = await getPrice();
    expect(await response.json()).toEqual({ priced: false, reason: 'confirming', overdue: false });

    const saved = state.patches[1];
    expect(saved).toMatchObject({ totalPrice: '94.80', basePrice: '79.00', distanceKm: '11.91', selectedTyreProductId: 'p1' });
    expect(saved.priceBreakdown).toMatchObject({
      pricingDistanceMiles: 7.4,
      customerPriceProposal: { totalPence: 9480, proposedAt: '2026-12-14T16:00:00.000Z', etaMinutes: 19, remindedAt: null },
    });
    expect(saved.priceBreakdown).not.toHaveProperty('customerQuote');
    expect(state.opsPush).toHaveBeenCalledTimes(1);
    expect(state.opsPush).toHaveBeenCalledWith({
      kind: 'price_needs_confirm',
      title: 'Confirm the price',
      body: 'Sam: £94.80 for 1 x 205/55 R16 Budget. Open to confirm or change it.',
      // Which price it is, so the app can tell this alert from an earlier one's.
      data: { quickBookingId: 'quick-1', proposedAt: '2026-12-14T16:00:00.000Z' },
    });
    expect(state.pageSeen).toHaveBeenCalledWith('quick-1', saved.priceBreakdown, new Date('2026-12-14T16:00:00Z'));
  });

  it('drops an old price the customer could have paid, so only the confirmed one is shown', async () => {
    state.booking!.priceBreakdown = {
      ...pricedBreakdown,
      customerQuote: { totalPence: 9000, quotedAt: '2026-12-14T15:30:00.000Z', expiresAt: '2026-12-14T15:45:00.000Z', etaMinutes: 19 },
    };
    await getPrice();
    const saved = state.patches.at(-1)!;
    expect(saved.priceBreakdown).not.toHaveProperty('customerQuote');
    expect(saved.priceBreakdown).toHaveProperty('customerPriceProposal.totalPence', 9480);
  });

  it('keeps the customer waiting on a price already with staff, without pricing or alerting again', async () => {
    state.booking!.priceBreakdown = {
      ...pricedBreakdown,
      customerPriceProposal: { totalPence: 9480, proposedAt: '2026-12-14T15:55:00.000Z', etaMinutes: 19, remindedAt: null },
    };
    expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'confirming', overdue: false });
    expect(state.finalize).not.toHaveBeenCalled();
    expect(state.pricing).not.toHaveBeenCalled();
    expect(state.patches).toHaveLength(0);
    expect(state.opsPush).not.toHaveBeenCalled();
    expect(state.pageSeen).toHaveBeenCalledTimes(1);
  });

  it('says it is overdue after ten minutes, and prices it again after an hour', async () => {
    state.booking!.priceBreakdown = {
      ...pricedBreakdown,
      customerPriceProposal: { totalPence: 9480, proposedAt: '2026-12-14T15:49:00.000Z', etaMinutes: 19, remindedAt: null },
    };
    expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'confirming', overdue: true });

    state.booking!.priceBreakdown = {
      ...pricedBreakdown,
      customerPriceProposal: { totalPence: 9000, proposedAt: '2026-12-14T14:59:00.000Z', etaMinutes: 19, remindedAt: '2026-12-14T15:02:00.000Z' },
    };
    expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'confirming', overdue: false });
    expect(state.finalize).toHaveBeenCalledTimes(1);
    expect(state.patches.at(-1)!.priceBreakdown).toHaveProperty('customerPriceProposal', {
      totalPence: 9480, proposedAt: '2026-12-14T16:00:00.000Z', etaMinutes: 19, remindedAt: null, discount: null,
    });
    expect(state.opsPush).toHaveBeenCalledTimes(1);
  });

  it('shows a confirmed price straight away while it can be paid', async () => {
    state.booking!.priceBreakdown = {
      ...pricedBreakdown,
      customerQuote: { totalPence: 9480, quotedAt: '2026-12-14T15:55:00.000Z', expiresAt: '2026-12-14T16:55:00.000Z', etaMinutes: 19 },
    };
    expect(await (await getPrice()).json()).toMatchObject({ priced: true, price: { totalPence: 9480 } });
    expect(state.finalize).not.toHaveBeenCalled();
  });

  it('a job it cannot price still goes to staff to call, as before', async () => {
    state.finalize.mockResolvedValue({ status: 422, body: { error: 'Weather needs a manual quote' } });
    expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
    expect(state.opsPush).toHaveBeenCalledWith(expect.objectContaining({ kind: 'customer_needs_price' }));
  });

  it('asks the customer to try again, and shows no price, when it cannot tell whether staff confirm', async () => {
    state.confirmReady = 'fail';
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await getPrice();
    quiet.mockRestore();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'We could not work out your price. Please try again.' });
    expect(state.finalize).not.toHaveBeenCalled();
    expect(state.patches).toEqual([]);
    expect(state.opsPush).not.toHaveBeenCalled();
  });

  it('does not work out a price staff chose to give by phone', async () => {
    state.booking!.priceBreakdown = { ...pricedBreakdown, customerPriceDeclined: { at: '2026-12-14T15:58:00.000Z', by: 'admin-1' } };
    expect(await (await getPrice()).json()).toEqual({ priced: false, reason: 'manual' });
    expect(state.finalize).not.toHaveBeenCalled();
    expect(state.patches).toEqual([]);
    expect(state.opsPush).not.toHaveBeenCalled();
  });

  const confirmedBefore = {
    at: '2026-12-14T14:50:00.000Z', by: 'admin-1', workedOutPence: 9480, totalPence: 9000,
    adjustment: { before: null, after: '-4.80', reasonBefore: null, reasonAfter: 'Price set by staff' },
  };

  it('works a price out again without the total an earlier confirmation set', async () => {
    Object.assign(state.booking!, { adminAdjustmentAmount: '-4.80', adminAdjustmentReason: 'Price set by staff' });
    state.booking!.priceBreakdown = {
      ...pricedBreakdown,
      customerQuote: { totalPence: 9000, quotedAt: '2026-12-14T14:50:00.000Z', expiresAt: '2026-12-14T15:50:00.000Z', etaMinutes: 19 },
      customerPriceConfirmed: confirmedBefore,
    };
    await getPrice();
    // Put back before the price is worked out.
    expect(state.patches[0]).toMatchObject({ adminAdjustmentAmount: null, adminAdjustmentReason: null });
    expect(state.patches[0].priceBreakdown).not.toHaveProperty('customerPriceConfirmed');
    expect(state.finalize).toHaveBeenCalledTimes(1);
    expect(state.patches.at(-1)!.priceBreakdown).not.toHaveProperty('customerPriceConfirmed');
  });

  it('keeps an adjustment staff changed after the confirmation', async () => {
    Object.assign(state.booking!, { adminAdjustmentAmount: '-10.00', adminAdjustmentReason: 'Price set by staff' });
    state.booking!.priceBreakdown = { ...pricedBreakdown, customerPriceConfirmed: confirmedBefore };
    await getPrice();
    expect(state.patches[0]).not.toHaveProperty('adminAdjustmentAmount');
    expect(state.patches[0].priceBreakdown).not.toHaveProperty('customerPriceConfirmed');
  });
});

describe('the page asking whether its price is confirmed', () => {
  const ask = (useToken = token) => GET(
    new Request(`https://example.test/api/location-share/${useToken}/quote`),
    { params: Promise.resolve({ token: useToken }) },
  );

  it('says it is still being confirmed, and notes the page is open', async () => {
    state.booking!.priceBreakdown = {
      ...pricedBreakdown,
      customerPriceProposal: { totalPence: 9480, proposedAt: '2026-12-14T15:58:00.000Z', etaMinutes: 19, remindedAt: null },
    };
    const response = await ask();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ priceStep: { state: 'confirming', overdue: false } });
    expect(state.pageSeen).toHaveBeenCalledTimes(1);
    expect(state.patches).toHaveLength(0);
  });

  it('gives the confirmed price once there is one', async () => {
    state.booking!.priceBreakdown = {
      ...pricedBreakdown,
      customerQuote: { totalPence: 9480, quotedAt: '2026-12-14T15:59:00.000Z', expiresAt: '2026-12-14T16:59:00.000Z', etaMinutes: 19 },
    };
    expect(await (await ask()).json()).toMatchObject({ priceStep: { state: 'offer', price: { totalPence: 9480, expiresAt: '2026-12-14T16:59:00.000Z' } } });
    expect(state.pageSeen).not.toHaveBeenCalled();
  });

  it('says we will call when staff chose to give the price by phone', async () => {
    state.booking!.priceBreakdown = { ...pricedBreakdown, customerPriceDeclined: { at: '2026-12-14T15:58:00.000Z', by: 'admin-1' } };
    expect(await (await ask()).json()).toEqual({ priceStep: { state: 'manual' } });
  });

  it('tells nothing about a link not used, or an unknown one', async () => {
    state.booking!.locationLinkUsed = false;
    expect((await ask()).status).toBe(404);
    expect((await ask('x'.repeat(10))).status).toBe(400);
  });
});
