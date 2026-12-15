import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ booking: null as Record<string, unknown> | null }));
vi.mock('@/lib/customer-booking-access', () => ({ signCustomerBookingAccessToken: async () => 'signed' }));
vi.mock('@/lib/payments/payment-summary', () => ({
  getBookingPaymentSummary: async () => ({}),
  isPaymentFullySettledForInvoice: () => false,
}));
vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.booking ? [state.booking] : []) }) }) }),
} }));

import {
  answeredDiscount,
  discountOptions,
  discountPush,
  discountReadySms,
  readCustomerDiscount,
} from '@/lib/location-share/price-discount';
import { proposalPush, readPriceProposal } from '@/lib/location-share/price-confirmation';
import { customerPricePageState, discountStateFor } from '@/lib/location-share/customer-price-state';
import type { PriceStepBooking } from '@/lib/location-share/customer-price';

const now = new Date('2026-12-15T22:00:00Z');
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

describe('the three prices staff can pick', () => {
  it('goes from the budget (never over a fifth off) to 5% off, half way between, in whole pounds', () => {
    // £128.40 shown, budget £90: low is the floor (£103, a fifth off rounded up).
    expect(discountOptions(12_840, 9_000)).toEqual([
      { level: 'low', totalPence: 10_300 },
      { level: 'medium', totalPence: 11_200 },
      { level: 'high', totalPence: 12_100 },
    ]);
    // A budget over the floor is the low price, as typed.
    expect(discountOptions(12_840, 11_550)).toEqual([
      { level: 'low', totalPence: 11_550 },
      { level: 'medium', totalPence: 11_800 },
      { level: 'high', totalPence: 12_100 },
    ]);
  });

  it('shows prices that come out the same once, under the higher name', () => {
    // A budget between 5% off and the price: one green choice, the budget.
    expect(discountOptions(12_840, 12_500)).toEqual([{ level: 'high', totalPence: 12_500 }]);
    // A budget a pound under 5% off: low and high, medium the same as one of them.
    const close = discountOptions(12_840, 12_000);
    expect(close.map((option) => option.totalPence)).toEqual([...new Set(close.map((option) => option.totalPence))]);
    expect(close.every((option) => option.totalPence < 12_840 && option.totalPence >= 12_000)).toBe(true);
  });

  it('never offers the price itself or more, and nothing for a price too small to take money off', () => {
    for (const [from, budget] of [[12_840, 100], [9_480, 9_479], [2_000, 1_000], [100_000, 50_000]]) {
      const options = discountOptions(from, budget);
      expect(options.length).toBeGreaterThan(0);
      expect(options.every((option) => option.totalPence < from && option.totalPence >= Math.ceil(from * 0.8 / 100) * 100 - 100)).toBe(true);
      expect(options.map((option) => option.totalPence)).toEqual([...options.map((option) => option.totalPence)].sort((a, b) => a - b));
    }
    expect(discountOptions(150, 100)).toEqual([]);
  });
});

describe('the request on the quote', () => {
  it('reads a whole request, and its answer', () => {
    const asked = { budgetPence: 9_000, fromPence: 12_840, askedAt: minutesAgo(2) };
    expect(readCustomerDiscount({ customerDiscount: asked }))
      .toEqual({ ...asked, answeredAt: null, outcome: null, toPence: null });
    const read = readCustomerDiscount({ customerDiscount: asked })!;
    expect(answeredDiscount(read, 'price', 11_200, now))
      .toEqual({ ...asked, answeredAt: now.toISOString(), outcome: 'price', toPence: 11_200 });
    expect(answeredDiscount(read, 'call', 11_200, now)).toMatchObject({ outcome: 'call', toPence: null });
    expect(readCustomerDiscount({ customerDiscount: { ...asked, budgetPence: 0 } })).toBeNull();
    expect(readCustomerDiscount({ customerDiscount: { budgetPence: 9_000, fromPence: 12_840 } })).toBeNull();
    expect(readCustomerDiscount({ customerDiscount: { ...asked, outcome: 'maybe' } })).toMatchObject({ outcome: null });
  });

  it('is a price proposal with a discount part; one that cannot be read is no proposal', () => {
    const proposal = { totalPence: 12_840, proposedAt: minutesAgo(1), etaMinutes: null, discount: { budgetPence: 9_000, fromPence: 12_840 } };
    expect(readPriceProposal({ customerPriceProposal: proposal })).toEqual({ ...proposal, remindedAt: null });
    expect(readPriceProposal({ customerPriceProposal: { ...proposal, discount: { budgetPence: 'lots' } } })).toBeNull();
  });

  it('alerts staff with the budget and the price, and texts the new price', () => {
    const ask = { budgetPence: 9_000, fromPence: 12_840 };
    expect(discountPush('Sam', ask, ['1 x 205/55 R16 Budget'])).toEqual({
      title: 'Discount request',
      body: 'Sam asked for a discount: budget £90.00, price £128.40 for 1 x 205/55 R16 Budget. Open to choose a price.',
    });
    expect(discountPush(null, ask, [], 'reminder').title).toBe('Discount request still waiting');
    expect(discountPush(' ', ask, [], 'overdue')).toEqual({
      title: 'Call the customer about a discount',
      body: 'A customer was told we will call: budget £90.00, price £128.40. Call them, or send a price.',
    });
    expect(proposalPush('Sam', { totalPence: 12_840, discount: ask }, [])).toEqual(discountPush('Sam', ask, []));
    expect(proposalPush('Sam', { totalPence: 12_840, discount: null }, []).title).toBe('Confirm the price');
    expect(discountReadySms(11_200, 'https://x/locate/t', true))
      .toBe('Tyre Rescue: your new price is ready, £112.00. Tap to book and pay: https://x/locate/t');
    // The price kept: not called new.
    expect(discountReadySms(12_840, 'https://x/locate/t', false))
      .toBe('Tyre Rescue: we checked your price, and £128.40 is our best price for this job. Tap to book and pay: https://x/locate/t');
  });
});

describe('what the page says about discounts', () => {
  const confirmed = { customerPriceConfirmed: { at: minutesAgo(5) } };
  const asked = (extra: Record<string, unknown> = {}) => ({
    customerDiscount: { budgetPence: 9_000, fromPence: 12_840, askedAt: minutesAgo(3), answeredAt: minutesAgo(1), ...extra },
  });

  it('asks "are you happy" only beside a price staff confirmed, and only once', () => {
    expect(discountStateFor(confirmed, 12_840)).toEqual({ canAskDiscount: true, discount: null });
    // A price the page worked out by itself (no staff to answer).
    expect(discountStateFor({}, 12_840)).toEqual({ canAskDiscount: false, discount: null });
    expect(discountStateFor({ ...confirmed, ...asked({ outcome: null, answeredAt: null }) }, 12_840))
      .toEqual({ canAskDiscount: false, discount: null });
  });

  it('shows the answer beside the price it was about, and not beside a later price', () => {
    expect(discountStateFor({ ...confirmed, ...asked({ outcome: 'price', toPence: 11_200 }) }, 11_200))
      .toEqual({ canAskDiscount: false, discount: { fromPence: 12_840, toPence: 11_200, outcome: 'price' } });
    expect(discountStateFor({ ...confirmed, ...asked({ outcome: 'price', toPence: 11_200 }) }, 13_000))
      .toEqual({ canAskDiscount: false, discount: null });
    expect(discountStateFor({ ...confirmed, ...asked({ outcome: 'call' }) }, 12_840))
      .toEqual({ canAskDiscount: false, discount: { fromPence: 12_840, toPence: null, outcome: 'call' } });
    expect(discountStateFor({ ...confirmed, ...asked({ outcome: 'within_budget' }) }, 12_840))
      .toMatchObject({ discount: { outcome: 'within_budget' } });
  });
});

describe('the page while staff decide on a discount', () => {
  beforeEach(() => { state.booking = null; });
  const quote = (breakdown: Record<string, unknown>): PriceStepBooking => ({
    bookingId: null, status: 'location_received', serviceType: 'fit', tyreSize: null, tyreCount: 1,
    locationLinkUsed: true, locationLat: '55.85', locationLng: '-4.20',
    locationLinkExpiry: new Date('2026-12-15T23:00:00Z'),
    priceBreakdown: {
      customerTyreReport: { answer: 'size', sizes: ['205/55/R16'], at: minutesAgo(10) },
      subtotal: 107, vatAmount: 21.4, total: 128.4, lineItems: [],
      customerPriceConfirmed: { at: minutesAgo(5) },
      ...breakdown,
    },
  } as PriceStepBooking);
  const live = { customerQuote: { totalPence: 12_840, quotedAt: minutesAgo(5), expiresAt: '2026-12-15T22:55:00.000Z', etaMinutes: 19 } };
  const discountProposal = (minutes: number) => ({
    customerPriceProposal: { totalPence: 12_840, proposedAt: minutesAgo(minutes), etaMinutes: 19, discount: { budgetPence: 9_000, fromPence: 12_840 } },
    customerDiscount: { budgetPence: 9_000, fromPence: 12_840, askedAt: minutesAgo(minutes) },
  });

  it('offers the confirmed price with the question', async () => {
    expect(await customerPricePageState(quote(live), now))
      .toMatchObject({ state: 'offer', price: { totalPence: 12_840 }, canAskDiscount: true, discount: null });
  });

  it('waits for the answer with the price shown before still payable, and says we will call after ten minutes', async () => {
    expect(await customerPricePageState(quote({ ...live, ...discountProposal(2) }), now))
      .toMatchObject({ state: 'discount', price: { totalPence: 12_840 }, budgetPence: 9_000, overdue: false });
    expect(await customerPricePageState(quote({ ...live, ...discountProposal(11) }), now))
      .toMatchObject({ state: 'discount', overdue: true });
    // The price shown before has expired: still waiting, nothing to pay meanwhile.
    expect(await customerPricePageState(quote(discountProposal(2)), now))
      .toEqual({ state: 'discount', price: null, budgetPence: 9_000, overdue: false });
    // Left over an hour: the price, with no promise about the discount.
    expect(await customerPricePageState(quote({ ...live, ...discountProposal(61) }), now))
      .toMatchObject({ state: 'offer', canAskDiscount: false, discount: null });
  });

  it('after "we\'ll call", keeps the price payable, then says we will call once it has expired', async () => {
    const called = { customerDiscount: { budgetPence: 9_000, fromPence: 12_840, askedAt: minutesAgo(8), answeredAt: minutesAgo(1), outcome: 'call', toPence: null } };
    expect(await customerPricePageState(quote({ ...live, ...called }), now))
      .toMatchObject({ state: 'offer', price: { totalPence: 12_840 }, canAskDiscount: false, discount: { outcome: 'call' } });
    // No new price is worked out behind the call.
    expect(await customerPricePageState(quote(called), now)).toEqual({ state: 'manual' });
  });
});
