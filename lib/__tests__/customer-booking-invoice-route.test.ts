import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  booking: null as null | { id: string; refNumber: string; userId: string | null },
  authorized: true,
  limited: false,
  where: [] as unknown[],
  invoiceCalls: [] as Array<{ source: string; options?: unknown }>,
  authOptions: [] as unknown[],
}));

vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: (where: unknown) => { state.where.push(where); return { limit: async () => (state.booking ? [state.booking] : []) }; } }) }),
} }));
vi.mock('@/lib/customer-booking-access', () => ({
  authorizeCustomerBooking: async (_request: unknown, _booking: unknown, options?: unknown) => {
    state.authOptions.push(options);
    return state.authorized;
  },
}));
vi.mock('@/lib/security/rate-limit', () => ({
  checkRateLimit: async () => ({ ok: !state.limited }),
}));
vi.mock('@/lib/security/request-meta', () => ({ getClientIp: () => '203.0.113.9' }));
vi.mock('@/lib/invoices/booking-customer-invoice-response', () => ({
  bookingCustomerInvoiceResponse: async (_where: unknown, source: string, options?: unknown) => {
    state.invoiceCalls.push({ source, options });
    return new Response('%PDF', { status: 200, headers: { 'Content-Type': 'application/pdf' } });
  },
}));

import { GET } from '@/app/api/customer-booking/[ref]/invoice/route';

const get = (ref = 'TR-123') => GET(
  new Request(`https://example.test/api/customer-booking/${ref}/invoice?accessToken=t`),
  { params: Promise.resolve({ ref }) },
);

beforeEach(() => {
  state.booking = { id: 'b1', refNumber: 'TR-123', userId: null };
  state.authorized = true;
  state.limited = false;
  state.where = [];
  state.invoiceCalls = [];
  state.authOptions = [];
});

it('gives the invoice PDF to the holder of the booking\'s access link', async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get('Content-Type')).toBe('application/pdf');
  // The location page's view-only token may open it; the PDF leaves the phone off,
  // since the link may have been forwarded.
  expect(state.authOptions).toEqual([{ allowLinkScope: true }]);
  expect(state.invoiceCalls).toEqual([{ source: 'customer-link', options: { showPhone: false } }]);
});

it('opens nothing for a reference alone, an unknown booking or too many tries', async () => {
  state.authorized = false;
  expect((await get()).status).toBe(404);
  state.authorized = true;
  state.booking = null;
  expect((await get()).status).toBe(404);
  state.booking = { id: 'b1', refNumber: 'TR-123', userId: null };
  state.limited = true;
  expect((await get()).status).toBe(429);
  expect(state.invoiceCalls).toHaveLength(0);
});

it('refuses an empty or oversized reference without a lookup', async () => {
  expect((await get('   ')).status).toBe(404);
  expect((await get('X'.repeat(41))).status).toBe(404);
  expect(state.where).toHaveLength(0);
});
