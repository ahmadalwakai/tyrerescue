import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  quick: null as Record<string, unknown> | null,
  booking: null as Record<string, unknown> | null,
  patches: [] as Record<string, unknown>[],
  locks: [] as string[],
  /** Runs when the quote's lock is taken: the admin acting meanwhile. */
  onQuoteLock: null as null | (() => void),
  opsPush: vi.fn(),
  finalize: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPushInBackground: (...args: unknown[]) => state.opsPush(...args) }));
vi.mock('@/lib/db', async () => {
  const { getTableName } = await import('drizzle-orm');
  return { db: {
    select: () => ({ from: (table: Parameters<typeof getTableName>[0]) => ({ where: () => ({ limit: async () => {
      const row = getTableName(table) === 'bookings' ? state.booking : state.quick;
      return row ? [row] : [];
    } }) }) }),
    update: () => ({ set: (patch: Record<string, unknown>) => ({ where: async () => { state.patches.push(patch); } }) }),
  } };
});
vi.mock('@/lib/payments/stripe-payment-lock', () => ({
  withStripePaymentLock: async (key: string, work: (client: unknown) => Promise<unknown>) => {
    state.locks.push(key);
    if (key.startsWith('quick-book:')) state.onQuoteLock?.();
    return work({ lockClient: true });
  },
}));
vi.mock('@/lib/payments/booking-checkout-refresh', () => ({ refreshBookingCheckout: state.refresh }));
vi.mock('@/lib/stripe', () => ({ StripePaymentConflict: class StripePaymentConflict extends Error { code = 'STRIPE_PAYMENT_IN_PROGRESS'; } }));
vi.mock('@/lib/customer-booking-access', () => ({ signCustomerBookingAccessToken: async ({ refNumber }: { refNumber: string }) => `signed.${refNumber}` }));
vi.mock('@/lib/payments/payment-summary', () => ({
  getBookingPaymentSummary: async () => ({}),
  isPaymentFullySettledForInvoice: (_summary: unknown, status: string) => status === 'paid',
}));
vi.mock('@/lib/config/site', () => ({ getAppOrigin: () => 'https://www.example.test' }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'test', logSecurityRejection: vi.fn(), RATE_LIMITS: { locationShare: {} }, rateLimitedResponse: vi.fn(),
}));
vi.mock('@/lib/quick-book-finalize', () => ({ finalizeQuickBookingLocked: state.finalize }));

import { POST } from '@/app/api/location-share/[token]/pay/route';
import { StripePaymentConflict } from '@/lib/stripe';

const token = 'p'.repeat(64);
const pay = (body: unknown = { totalPence: 9480 }, useToken = token) => POST(
  new Request(`https://example.test/api/location-share/${useToken}/pay`, { method: 'POST', body: JSON.stringify(body) }),
  { params: Promise.resolve({ token: useToken }) },
);
const liveQuote = { totalPence: 9480, quotedAt: '2026-12-14T15:55:00.000Z', expiresAt: '2026-12-14T16:10:00.000Z', etaMinutes: 19 };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T16:00:00Z'));
  state.quick = {
    id: 'quick-1', bookingId: null, status: 'location_received', customerName: 'Sam', serviceType: 'assess',
    locationLinkToken: token, locationLinkUsed: true, locationLinkExpiry: new Date('2026-12-14T17:00:00Z'),
    locationLat: '55.85', locationLng: '-4.20', tyreSize: null, tyreCount: 1,
    priceBreakdown: { bookingType: 'emergency', total: 94.8, customerQuote: liveQuote },
  };
  state.booking = { id: 'b1', refNumber: 'TR-1', status: 'awaiting_payment', paymentType: 'full', totalAmount: '94.80', subtotal: '79.00', vatAmount: '15.80', stripePiId: 'cs_1' };
  state.patches = [];
  state.locks = [];
  state.onQuoteLock = null;
  state.opsPush.mockReset();
  state.refresh.mockReset().mockResolvedValue({ ok: true, checkoutUrl: 'https://checkout.stripe.test/again', sessionId: 'cs_1' });
  state.finalize.mockReset().mockResolvedValue({ status: 200, body: { bookingId: 'b1', refNumber: 'TR-1', paymentUrl: 'https://checkout.stripe.test/new' } });
});
afterEach(() => vi.useRealTimers());

it('makes the booking at the price the customer saw, priced from the stored inputs, and sends them to Stripe', async () => {
  const response = await pay();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ checkoutUrl: 'https://checkout.stripe.test/new' });
  expect(state.locks).toEqual(['quick-book:quick-1']);

  const options = state.finalize.mock.calls[0][0];
  expect(options).toMatchObject({
    id: 'quick-1', lockClient: { lockClient: true }, actor: { userId: null, role: 'customer' },
    paymentMethod: 'stripe', customerEmailMode: 'walk_in_customer', bodyTyreLines: null,
    bodyTiming: { bookingType: 'emergency', scheduledAt: null },
    useStoredDistance: true, expectedTotalPence: 9480, paymentSource: 'website',
    notificationTitle: 'Customer is paying online',
  });
  expect(options.dryRun).toBeUndefined();
  // After paying: the booking page, opened with its own access token. Back: this link.
  expect(await options.checkoutUrls({ bookingId: 'b1', refNumber: 'TR-1' })).toEqual({
    successUrl: 'https://www.example.test/success/TR-1?accessToken=signed.TR-1',
    cancelUrl: `https://www.example.test/locate/${token}?payment=cancelled`,
  });

  expect(state.opsPush).toHaveBeenCalledWith({
    kind: 'customer_paying',
    title: 'Customer is paying online',
    body: 'Sam is paying £94.80 from the location link.',
    data: { quickBookingId: 'quick-1', bookingId: 'b1' },
  });
});

it('never charges an amount the page sent that is not the quoted one', async () => {
  const response = await pay({ totalPence: 100 });
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('PRICE_CHANGED');
  expect(state.finalize).not.toHaveBeenCalled();
});

it.each([
  ['an expired price', () => { (state.quick!.priceBreakdown as Record<string, unknown>).customerQuote = { ...liveQuote, expiresAt: '2026-12-14T15:59:59.000Z' }; }],
  ['no price yet', () => { state.quick!.priceBreakdown = { bookingType: 'emergency' }; }],
])('asks for the price again for %s', async (_label, arrange) => {
  arrange();
  const response = await pay();
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('QUOTE_EXPIRED');
  expect(state.finalize).not.toHaveBeenCalled();
});

it.each([{}, { totalPence: 'x' }, { totalPence: -5 }, { totalPence: 12.5 }])('asks for the price again when the page sent no amount: %j', async (body) => {
  const response = await pay(body);
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('QUOTE_EXPIRED');
  expect(state.locks).toHaveLength(0);
  expect(state.finalize).not.toHaveBeenCalled();
});

it('forgets a price that changed while being paid, so the page shows the new one', async () => {
  state.finalize.mockResolvedValue({ status: 409, body: { code: 'PRICE_CHANGED', totalPence: 9900 } });
  const response = await pay();
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('PRICE_CHANGED');
  expect(state.patches).toHaveLength(1);
  expect(state.patches[0].priceBreakdown).toEqual({ bookingType: 'emergency', total: 94.8 });
  expect(state.opsPush).not.toHaveBeenCalled();
});

it('gives the phone number when the booking cannot be made, and tells staff once', async () => {
  state.finalize.mockResolvedValue({ status: 422, body: { error: 'Weather needs a manual quote' } });
  const response = await pay();
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ code: 'PAYMENT_UNAVAILABLE', error: expect.stringContaining('0333 015 2519') });
  expect(state.opsPush).toHaveBeenCalledWith({
    kind: 'customer_needs_price',
    title: 'Customer could not pay online',
    body: 'Sam tried to pay on the location link, but the booking could not be made. Call them.',
    data: { quickBookingId: 'quick-1' },
  });
  state.quick!.priceBreakdown = state.patches.at(-1)!.priceBreakdown;
  expect((await pay()).status).toBe(502);
  expect(state.opsPush).toHaveBeenCalledTimes(1);
});

it('does not let a caller\'s headers choose the workspace', async () => {
  await POST(new Request(`https://example.test/api/location-share/${token}/pay`, {
    method: 'POST', body: JSON.stringify({ totalPence: 9480 }), headers: { 'x-workspace-source-app': 'kerbside' },
  }), { params: Promise.resolve({ token }) });
  expect(state.finalize.mock.calls[0][0].request.headers.get('x-workspace-source-app')).toBeNull();
});

it('refuses on a closed link', async () => {
  state.quick!.locationLinkExpiry = new Date('2026-12-14T15:00:00Z');
  const response = await pay();
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('CLOSED');
  expect(state.finalize).not.toHaveBeenCalled();
});

it('pays a booking already made from the quote through its own payment page, never a second booking', async () => {
  state.quick!.bookingId = 'b1';
  const response = await pay();
  expect(await response.json()).toEqual({ checkoutUrl: 'https://checkout.stripe.test/again' });
  expect(state.locks).toEqual(['b1']);
  expect(state.finalize).not.toHaveBeenCalled();
  expect(state.refresh).toHaveBeenCalledWith(state.booking, {
    successUrl: 'https://www.example.test/success/TR-1?accessToken=signed.TR-1',
    cancelUrl: `https://www.example.test/locate/${token}?payment=cancelled`,
    source: 'website',
    kind: 'location_link_checkout',
    recordWhenReused: false,
  });
});

it('pays a booking already made only at the amount the page showed', async () => {
  state.quick!.bookingId = 'b1';
  // The admin finalized at £99.60 while the page still showed £94.80.
  state.booking!.totalAmount = '99.60';
  const changed = await pay({ totalPence: 9480 });
  expect(changed.status).toBe(409);
  expect((await changed.json()).code).toBe('PRICE_CHANGED');
  // Back from Stripe with no amount on screen: shown first, never paid blind.
  expect((await pay({})).status).toBe(409);
  expect(state.refresh).not.toHaveBeenCalled();
  expect((await pay({ totalPence: 9960 })).status).toBe(200);
  expect(state.refresh).toHaveBeenCalledTimes(1);
});

it.each([
  ['an expired link', { locationLinkExpiry: new Date('2026-12-14T15:00:00Z') }],
  ['a link never used', { locationLinkUsed: false }],
])('takes no payment for a booking already made through %s', async (_label, changes) => {
  Object.assign(state.quick!, { bookingId: 'b1', ...changes });
  const response = await pay();
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('CLOSED');
  expect(state.locks).toHaveLength(0);
  expect(state.refresh).not.toHaveBeenCalled();
});

it('pays the booking the admin made while this request waited', async () => {
  state.onQuoteLock = () => { state.quick!.bookingId = 'b1'; };
  const response = await pay();
  expect(await response.json()).toEqual({ checkoutUrl: 'https://checkout.stripe.test/again' });
  expect(state.locks).toEqual(['quick-book:quick-1', 'b1']);
  expect(state.finalize).not.toHaveBeenCalled();
});

it('says where a booking already made stands', async () => {
  state.quick!.bookingId = 'b1';
  state.booking!.status = 'paid';
  // With its reference and the booking's own access token for the invoice link.
  const links = { refNumber: 'TR-1', accessToken: 'signed.TR-1', invoiceAvailable: false };
  expect(await (await pay()).json()).toEqual({ state: 'paid', booking: { ...links, invoiceAvailable: true } });
  // Dispatched before it was paid: not "paid", no invoice, and no payment page.
  state.booking!.status = 'driver_assigned';
  expect(await (await pay()).json()).toEqual({ state: 'booked', booking: links });
  state.booking!.status = 'cancelled';
  expect((await pay()).status).toBe(409);
  state.booking!.status = 'awaiting_payment';
  state.booking!.paymentType = 'cash';
  expect(await (await pay()).json()).toEqual({ state: 'pay_on_site', booking: links });
  expect(state.refresh).not.toHaveBeenCalled();
});

it('asks the customer to wait while a payment is being checked', async () => {
  state.finalize.mockRejectedValue(new StripePaymentConflict('busy'));
  const response = await pay();
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('PAYMENT_IN_PROGRESS');
});

it('rejects a bad or unknown link', async () => {
  expect((await pay(undefined, 'short')).status).toBe(400);
  state.quick = null;
  expect((await pay()).status).toBe(404);
  expect(state.locks).toHaveLength(0);
});
