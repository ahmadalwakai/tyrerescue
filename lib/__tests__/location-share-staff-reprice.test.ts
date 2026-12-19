import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  check: null as null | { ok: true; check: Record<string, unknown> } | { ok: false; status: number; body: Record<string, unknown> },
  offer: true,
  summary: true,
  updates: [] as Record<string, unknown>[],
  row: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/db', () => ({
  db: {
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { state.updates.push(values); state.row = { ...state.row, ...values }; } }) }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.row ? [state.row] : []) }) }) }),
  },
}));
vi.mock('@/lib/location-share/customer-price-check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/location-share/customer-price-check')>()),
  checkCustomerPrice: async () => state.check,
}));
vi.mock('@/lib/location-share/customer-price', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/location-share/customer-price')>()),
  customerPriceStep: () => (state.offer ? { offer: true } : { offer: false, reason: 'location_first' }),
  customerPriceSummary: () => (state.summary ? { totalPence: 1 } : null),
}));

import { customerAwaitsPrice, keepCustomerLinkState, showStaffPriceToCustomer } from '@/lib/location-share/staff-reprice';

const NOW = new Date('2026-12-20T10:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000).toISOString();
const liveQuote = { totalPence: 12_000, quotedAt: minutes(-5), expiresAt: minutes(10), etaMinutes: 20 };
const proposal = (extra: Record<string, unknown> = {}) => ({ totalPence: 12_000, proposedAt: minutes(-2), etaMinutes: 20, remindedAt: null, discount: null, ...extra });
const discount = (outcome: string | null) => ({ budgetPence: 9_000, fromPence: 12_000, askedAt: minutes(-3), answeredAt: outcome ? minutes(-1) : null, outcome, toPence: outcome === 'price' ? 10_000 : null });

describe('the location link through an admin reprice', () => {
  it("keeps the link's own state and an answered discount, never the old price", () => {
    const before = {
      customerQuote: liveQuote,
      customerPriceProposal: proposal(),
      customerPageSeenAt: minutes(-1),
      customerPriceConfirmed: { at: minutes(-5), by: 'staff', workedOutPence: 12_000, totalPence: 12_000 },
      customerPriceDeclined: { at: minutes(-4) },
      customerDiscount: discount('price'),
    };
    const next = keepCustomerLinkState({ total: 150, subtotal: 140 }, before);
    expect(next).toEqual({
      total: 150, subtotal: 140,
      customerPageSeenAt: before.customerPageSeenAt,
      customerPriceConfirmed: before.customerPriceConfirmed,
      customerPriceDeclined: before.customerPriceDeclined,
      customerDiscount: before.customerDiscount,
    });
    expect(keepCustomerLinkState({ total: 1 }, { customerDiscount: discount(null) })).toEqual({ total: 1 });
    expect(keepCustomerLinkState({ total: 1 }, null)).toEqual({ total: 1 });
  });

  it('knows when the customer had a price in front of them or on its way', () => {
    expect(customerAwaitsPrice({ customerQuote: liveQuote }, NOW)).toBe(true);
    expect(customerAwaitsPrice({ customerPriceProposal: proposal() }, NOW)).toBe(true);
    expect(customerAwaitsPrice({ customerQuote: { ...liveQuote, expiresAt: minutes(-1) } }, NOW)).toBe(false);
    expect(customerAwaitsPrice({ customerPriceProposal: proposal({ proposedAt: minutes(-61) }) }, NOW)).toBe(false);
    expect(customerAwaitsPrice({}, NOW)).toBe(false);
    // Staff chose to call, or a discount is still with staff: left as it is.
    expect(customerAwaitsPrice({ customerQuote: liveQuote, customerPriceDeclined: { at: minutes(-1) } }, NOW)).toBe(false);
    expect(customerAwaitsPrice({ customerQuote: liveQuote, customerDiscount: discount('call') }, NOW)).toBe(false);
    expect(customerAwaitsPrice({ customerQuote: liveQuote, customerPriceProposal: proposal({ discount: { budgetPence: 9_000, fromPence: 12_000 } }) }, NOW)).toBe(false);
  });
});

describe('showing the price staff set', () => {
  const booking = (extra: Record<string, unknown> = {}) => ({
    id: 'qb-1', bookingId: null, totalPrice: '150.00', basePrice: '140.00',
    adminAdjustmentAmount: null, adminAdjustmentReason: null,
    locationLinkExpiry: new Date(NOW.getTime() + 5 * 60_000),
    priceBreakdown: { total: 150, customerPriceProposal: proposal(), customerPageSeenAt: minutes(-1) },
    ...extra,
  }) as never;
  const lockClient = {} as never;
  const okCheck = (totalPence: number) => ({ ok: true as const, check: { totalPence, breakdown: { total: totalPence / 100, subtotal: 140 }, snapshot: null, distanceKm: 8, etaMinutes: 25 } });

  beforeEach(() => {
    state.check = okCheck(15_000);
    state.offer = true;
    state.summary = true;
    state.updates = [];
    state.row = { id: 'qb-1' };
  });

  it('puts the price staff now see in front of the customer, held for an hour, as confirmed by them', async () => {
    const row = await showStaffPriceToCustomer({ booking: booking(), lockClient, requestUrl: 'https://x.invalid/api', staffId: 'admin-7', now: NOW });
    expect(state.updates).toHaveLength(1);
    const saved = state.updates[0].priceBreakdown as Record<string, unknown>;
    expect(saved.customerQuote).toEqual({ totalPence: 15_000, quotedAt: NOW.toISOString(), expiresAt: minutes(60), etaMinutes: 25 });
    expect(saved.customerPriceProposal).toBeUndefined();
    expect(saved.customerPageSeenAt).toBe(minutes(-1));
    expect(saved.customerPriceConfirmed).toEqual({ at: NOW.toISOString(), by: 'admin-7', workedOutPence: 15_000, totalPence: 15_000 });
    expect(state.updates[0].totalPrice).toBe('150.00');
    // The link stays open while the price is held.
    expect((state.updates[0].locationLinkExpiry as Date).getTime()).toBeGreaterThan(NOW.getTime() + 5 * 60_000);
    expect(row).toMatchObject({ id: 'qb-1' });
  });

  it('keeps the note of an adjustment an earlier confirmation set, while it is still in place', async () => {
    const adjustment = { before: null, after: '-10.00', reasonBefore: null, reasonAfter: 'Price set by staff' };
    await showStaffPriceToCustomer({
      booking: booking({
        adminAdjustmentAmount: '-10.00', adminAdjustmentReason: 'Price set by staff',
        priceBreakdown: { total: 150, customerPriceConfirmed: { at: minutes(-30), by: 'admin-1', workedOutPence: 16_000, totalPence: 15_000, adjustment } },
      }),
      lockClient, requestUrl: 'https://x.invalid/api', staffId: 'admin-7', now: NOW,
    });
    expect((state.updates[0].priceBreakdown as Record<string, Record<string, unknown>>).customerPriceConfirmed.adjustment).toEqual(adjustment);
  });

  it('shows nothing when the customer would pay another amount, the price fails, or the link is not at the price step', async () => {
    state.check = okCheck(14_999);
    expect(await showStaffPriceToCustomer({ booking: booking(), lockClient, requestUrl: 'https://x.invalid/api', staffId: 'a', now: NOW })).toBeNull();
    state.check = { ok: false, status: 409, body: { error: 'no' } };
    expect(await showStaffPriceToCustomer({ booking: booking(), lockClient, requestUrl: 'https://x.invalid/api', staffId: 'a', now: NOW })).toBeNull();
    state.check = okCheck(15_000);
    state.offer = false;
    expect(await showStaffPriceToCustomer({ booking: booking(), lockClient, requestUrl: 'https://x.invalid/api', staffId: 'a', now: NOW })).toBeNull();
    state.offer = true;
    expect(await showStaffPriceToCustomer({ booking: booking({ bookingId: 'b-1' }), lockClient, requestUrl: 'https://x.invalid/api', staffId: 'a', now: NOW })).toBeNull();
    state.summary = false;
    expect(await showStaffPriceToCustomer({ booking: booking(), lockClient, requestUrl: 'https://x.invalid/api', staffId: 'a', now: NOW })).toBeNull();
    expect(state.updates).toHaveLength(0);
  });
});
