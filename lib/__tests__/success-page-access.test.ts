// Renders the real /success/[ref] server component with an isolated booking;
// no database, Stripe or session store is contacted.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  session: null as null | { user: { id: string; role: string } },
}));

const booking = {
  id: '55555555-5555-4555-8555-555555555555', refNumber: 'TYR-2026-24680', userId: 'user-owner',
  stripePiId: 'pi_isolated_owner', sourceApp: 'tyre_rescue', sourceLabel: 'Tyre Rescue', status: 'paid',
  bookingType: 'scheduled', serviceType: 'repair', addressLine: 'Private road', distanceMiles: '3',
  customerName: 'Private Person', customerEmail: 'private@isolated.invalid', scheduledAt: null, createdAt: new Date(),
  subtotal: '50', vatAmount: '0', totalAmount: '50',
};

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (state.cookies.has(name) ? { value: state.cookies.get(name) } : undefined) }),
}));
vi.mock('@/lib/auth', () => ({ auth: async () => state.session }));
vi.mock('@/lib/payments/payment-summary', () => ({
  getBookingPaymentSummary: async () => ({}),
  isPaymentFullySettledForInvoice: () => false,
}));
vi.mock('@/lib/db', () => {
  const chain: Record<string, unknown> = {};
  for (const key of ['select', 'from', 'leftJoin', 'where', 'orderBy']) chain[key] = () => chain;
  chain.limit = async () => [booking];
  chain.then = (resolve: (rows: unknown[]) => unknown) => resolve([]);
  return { db: chain };
});
vi.mock('@/app/(public)/success/[ref]/SuccessContent', () => ({ SuccessContent: () => null }));

import SuccessPage from '@/app/(public)/success/[ref]/page';
import { customerBookingAccessCookieName, signCustomerBookingAccessToken } from '@/lib/customer-booking-access';

process.env.CUSTOMER_BOOKING_ACCESS_SECRET = 'isolated-test-secret-with-at-least-32-chars';

async function render(query: Record<string, string> = {}) {
  const element = await SuccessPage({
    params: Promise.resolve({ ref: booking.refNumber }),
    searchParams: Promise.resolve(query),
  });
  return JSON.stringify(element, (_key, value) => (typeof value === 'function' ? value.name : value));
}
const showsPrivateDetails = (html: string) => html.includes('private@isolated.invalid');

describe('/success/[ref] access gate', () => {
  beforeEach(() => {
    state.cookies.clear();
    state.session = null;
  });

  it('hides customer details from a visitor who only knows the reference', async () => {
    const html = await render();
    expect(html).toContain('PrivateBookingNotice');
    expect(showsPrivateDetails(html)).toBe(false);
  });

  it('shows details to the device that made the booking (access cookie)', async () => {
    const token = await signCustomerBookingAccessToken({ bookingId: booking.id, refNumber: booking.refNumber });
    state.cookies.set(customerBookingAccessCookieName(booking.refNumber), token);
    expect(showsPrivateDetails(await render())).toBe(true);
  });

  it('rejects a token signed for a different booking', async () => {
    const token = await signCustomerBookingAccessToken({ bookingId: '66666666-6666-4666-8666-666666666666', refNumber: 'TYR-2026-11111' });
    state.cookies.set(customerBookingAccessCookieName(booking.refNumber), token);
    expect(showsPrivateDetails(await render())).toBe(false);
  });

  it('shows details on the Stripe return only with this booking\'s payment secret', async () => {
    expect(showsPrivateDetails(await render({ payment_intent_client_secret: 'pi_isolated_owner_secret_abc' }))).toBe(true);
    expect(showsPrivateDetails(await render({ payment_intent_client_secret: 'pi_someone_else_secret_abc' }))).toBe(false);
  });

  it('shows details to the owning customer account and to staff only', async () => {
    state.session = { user: { id: 'user-owner', role: 'customer' } };
    expect(showsPrivateDetails(await render())).toBe(true);
    state.session = { user: { id: 'user-other', role: 'customer' } };
    expect(showsPrivateDetails(await render())).toBe(false);
    state.session = { user: { id: 'staff', role: 'admin' } };
    expect(showsPrivateDetails(await render())).toBe(true);
  });

  it('passes a booking token on only to a viewer who proved it: the link, the cookie or the owner', async () => {
    const tokenIn = (html: string) => /"accessToken":"[^"]+"/.test(html);
    // A short token (the location page's): passed on as it is, never swapped for a 30-day one.
    const token = await signCustomerBookingAccessToken({
      bookingId: booking.id, refNumber: booking.refNumber, expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    });
    const viaLink = await render({ accessToken: token });
    expect(viaLink).toContain(`"accessToken":"${token}"`);
    // A Stripe return or a staff view shows the booking but carries no token.
    expect(tokenIn(await render({ payment_intent_client_secret: 'pi_isolated_owner_secret_abc' }))).toBe(false);
    state.session = { user: { id: 'staff', role: 'admin' } };
    expect(tokenIn(await render())).toBe(false);
    state.session = { user: { id: 'user-owner', role: 'customer' } };
    expect(tokenIn(await render())).toBe(true);
  });
});
