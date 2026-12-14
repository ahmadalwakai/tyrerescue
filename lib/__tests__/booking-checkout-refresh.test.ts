import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  updates: [] as Record<string, unknown>[],
  inserts: [] as Record<string, unknown>[],
  checkout: vi.fn(),
  event: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: {
  update: () => ({ set: (patch: Record<string, unknown>) => ({ where: async () => { state.updates.push(patch); } }) }),
  insert: () => ({ values: (row: Record<string, unknown>) => ({ onConflictDoNothing: async () => { state.inserts.push(row); } }) }),
} }));
vi.mock('@/lib/stripe', () => ({ createCheckoutSession: state.checkout }));
vi.mock('@/lib/payments/payment-summary', () => ({ recordPaymentEvent: state.event }));

import { refreshBookingCheckout } from '@/lib/payments/booking-checkout-refresh';

type Booking = Parameters<typeof refreshBookingCheckout>[0];
const booking = (changes: Partial<Booking> = {}) => ({
  id: 'b1', refNumber: 'TR-1', status: 'awaiting_payment', paymentType: 'full', totalAmount: '94.80',
  customerEmail: null, stripePiId: 'cs_old', ...changes,
}) as Booking;
const urls = { successUrl: 'https://s.test/ok', cancelUrl: 'https://s.test/back', source: 'website' as const, kind: 'location_link_checkout' };

beforeEach(() => {
  state.updates = [];
  state.inserts = [];
  state.event.mockReset();
  state.checkout.mockReset().mockResolvedValue({
    sessionId: 'cs_new', paymentIntentId: null, checkoutUrl: 'https://checkout.stripe.test/new', amountInPence: 9480, expiresAt: null,
  });
});

it('reuses or replaces the open payment page for the booking\'s own amount, and records it', async () => {
  expect(await refreshBookingCheckout(booking(), urls)).toEqual({ ok: true, checkoutUrl: 'https://checkout.stripe.test/new', sessionId: 'cs_new' });
  expect(state.checkout).toHaveBeenCalledWith(
    94.8,
    { bookingId: 'b1', refNumber: 'TR-1', customerEmail: 'phone-booking@tyrerescue.uk', source: 'website' },
    { existingStripeRef: 'cs_old', successUrl: 'https://s.test/ok', cancelUrl: 'https://s.test/back' },
  );
  expect(state.updates).toEqual([{ stripePiId: 'cs_new' }]);
  expect(state.inserts[0]).toMatchObject({ bookingId: 'b1', stripePiId: 'cs_new', amount: '94.80', status: 'pending', stripePayload: { kind: 'location_link_checkout' } });
  expect(state.event).toHaveBeenCalledWith(expect.objectContaining({ bookingId: 'b1', eventType: 'link_sent', amountPence: 9480, metadata: { kind: 'location_link_checkout' } }));
});

it('refuses a Stripe page whose amount is not the booking\'s', async () => {
  state.checkout.mockResolvedValue({ sessionId: 'cs_new', paymentIntentId: null, checkoutUrl: 'x', amountInPence: 100, expiresAt: null });
  expect(await refreshBookingCheckout(booking(), urls)).toMatchObject({ ok: false, status: 500, code: 'PAYMENT_AMOUNT_MISMATCH' });
  expect(state.updates).toHaveLength(0);
});

it.each([
  ['a deposit booking', { paymentType: 'deposit' }, 400],
  ['a paid booking', { status: 'paid' }, 409],
])('makes no payment page for %s', async (_label, changes, status) => {
  expect(await refreshBookingCheckout(booking(changes as Partial<Booking>), urls)).toMatchObject({ ok: false, status });
  expect(state.checkout).not.toHaveBeenCalled();
});

it('writes nothing for an open page reused as it is, when asked, and records it for staff as before', async () => {
  state.checkout.mockResolvedValue({ sessionId: 'cs_old', paymentIntentId: null, checkoutUrl: 'https://checkout.stripe.test/open', amountInPence: 9480, expiresAt: null });
  expect(await refreshBookingCheckout(booking(), { ...urls, recordWhenReused: false })).toEqual({ ok: true, checkoutUrl: 'https://checkout.stripe.test/open', sessionId: 'cs_old' });
  expect(state.updates).toHaveLength(0);
  expect(state.inserts).toHaveLength(0);
  expect(state.event).not.toHaveBeenCalled();

  // The admin's retry is unchanged.
  await refreshBookingCheckout(booking(), { ...urls, kind: 'quick_book_checkout_retry' });
  expect(state.updates).toHaveLength(1);
  expect(state.event).toHaveBeenCalledTimes(1);
});
