import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { id: 'admin-1' } as { id: string } | null,
  booking: null as Record<string, unknown> | null,
  patches: [] as Record<string, unknown>[],
  locks: [] as string[],
  finalize: vi.fn(),
  sms: vi.fn(),
  opsPush: vi.fn(),
}));
vi.mock('@/app/api/mobile/admin/_lib', () => ({
  getMobileAdminUser: async () => state.user,
  unauthorizedResponse: () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
}));
vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.booking ? [{ ...state.booking }] : []) }) }) }),
  update: () => ({ set: (patch: Record<string, unknown>) => ({ where: async () => {
    state.patches.push(patch);
    Object.assign(state.booking!, patch);
  } }) }),
} }));
vi.mock('@/lib/payments/stripe-payment-lock', () => ({
  withStripePaymentLock: async (key: string, work: (client: unknown) => Promise<unknown>) => { state.locks.push(key); return work({ lockClient: true }); },
}));
vi.mock('@/lib/stripe', () => ({ StripePaymentConflict: class StripePaymentConflict extends Error {} }));
vi.mock('@/lib/quick-book-finalize', () => ({ finalizeQuickBookingLocked: state.finalize }));
vi.mock('@/lib/voodoo-sms', () => ({ sendVoodooSms: state.sms }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'test', logSecurityRejection: vi.fn(), RATE_LIMITS: { locationShare: {} }, rateLimitedResponse: vi.fn(),
}));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPushInBackground: (...args: unknown[]) => state.opsPush(...args) }));

import { POST as ASK } from '@/app/api/location-share/[token]/discount/route';
import { POST as CONFIRM } from '@/app/api/mobile/admin/price-confirmations/[id]/route';
import { POST as DECLINE } from '@/app/api/mobile/admin/price-confirmations/[id]/decline/route';

const id = '40000000-0000-4000-8000-000000000002';
const token = 'd'.repeat(64);
const NOW = new Date('2026-12-15T22:00:00Z');
const line = { id: 'tyre-1', productId: 'p1', unitPrice: 55, brand: 'Budget', pattern: 'P', sizeDisplay: '205/55/R16', requestedSize: '205/55/R16', normalizedSize: '205/55/R16', quantity: 1, service: 'fit' };

/** What finalize works out for the quote as it stands: £94.80 plus any admin adjustment. */
function breakdownFor(adjustment: number) {
  const total = Math.round((94.8 + adjustment) * 100) / 100;
  return {
    subtotal: Math.round((79 + adjustment) * 100) / 100, vatAmount: 15.8, total, bookingType: 'emergency', scheduledAt: null,
    lineItems: [
      { label: '205/55 R16 tyre x1', amount: 55, type: 'tyre' },
      { label: 'Call-out', amount: 24, type: 'callout' },
      ...(adjustment ? [{ label: 'Admin adjustment', amount: adjustment, type: adjustment > 0 ? 'surcharge' : 'discount', code: 'ADMIN_ADJUSTMENT' }] : []),
      { label: 'Total', amount: total, type: 'total' },
    ],
    tyreLines: [line],
    pricingDistanceMiles: 7.4,
    adminAdjustmentAmount: adjustment,
  };
}

/** Staff confirmed £100.00 for a price worked out at £94.80: a +£5.20 adjustment. */
const firstConfirmation = {
  at: '2026-12-15T21:50:00.000Z', by: 'admin-1', workedOutPence: 9480, totalPence: 10_000,
  adjustment: { before: null, after: '5.20', reasonBefore: null, reasonAfter: 'Price set by staff' },
};
const liveQuote = { totalPence: 10_000, quotedAt: '2026-12-15T21:50:00.000Z', expiresAt: '2026-12-15T22:50:00.000Z', etaMinutes: 19 };

const ask = (body: unknown) => ASK(
  new Request(`https://example.test/api/location-share/${token}/discount`, { method: 'POST', body: JSON.stringify(body) }),
  { params: Promise.resolve({ token }) },
);
const confirm = (body: unknown) => CONFIRM(
  new Request(`https://example.test/api/mobile/admin/price-confirmations/${id}`, { method: 'POST', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) },
);
const decline = (body: unknown) => DECLINE(
  new Request(`https://example.test/api/mobile/admin/price-confirmations/${id}/decline`, { method: 'POST', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) },
);
const breakdown = () => state.booking!.priceBreakdown as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  state.user = { id: 'admin-1' };
  state.patches = [];
  state.locks = [];
  state.opsPush.mockReset();
  state.booking = {
    id, bookingId: null, status: 'location_received', customerName: 'Sam', customerPhone: '07700900123', serviceType: 'fit',
    locationLinkToken: token, locationLinkUsed: true, locationLinkExpiry: new Date('2026-12-15T22:45:00Z'),
    locationLat: '55.85', locationLng: '-4.20', distanceKm: '11.91', tyreCount: 1, basePrice: '79.00',
    adminAdjustmentAmount: '5.20', adminAdjustmentReason: 'Price set by staff',
    priceBreakdown: {
      ...breakdownFor(5.2),
      customerTyreReport: { answer: 'size', sizes: ['205/55/R16'], at: '2026-12-15T21:45:00.000Z' },
      customerQuote: liveQuote,
      customerPriceConfirmed: firstConfirmation,
    },
  };
  state.finalize.mockReset().mockImplementation(async () => {
    const adjustment = Number(state.booking!.adminAdjustmentAmount ?? 0);
    const next = breakdownFor(adjustment);
    return { status: 200, body: { dryRun: true, totalPence: Math.round(next.total * 100), breakdown: next, distanceKm: 11.91, etaMinutes: null, selectedTyreSnapshot: { productId: 'p1', unitPrice: 55, brand: 'Budget', pattern: 'P' } } };
  });
  state.sms.mockReset().mockResolvedValue({ ok: true, provider: 'voodoo' });
});
afterEach(() => vi.useRealTimers());

describe('the customer asks for a discount', () => {
  it('waits for staff with the budget, keeps the price payable, and alerts the iPhones', async () => {
    const response = await ask({ budgetPence: 8_000, totalPence: 10_000 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, pending: true });
    expect(state.locks).toEqual([`quick-book:${id}`]);
    expect(breakdown()).toMatchObject({
      customerQuote: liveQuote,
      customerPriceProposal: {
        totalPence: 10_000, proposedAt: NOW.toISOString(), etaMinutes: 19, remindedAt: null,
        discount: { budgetPence: 8_000, fromPence: 10_000 },
      },
      customerDiscount: { budgetPence: 8_000, fromPence: 10_000, askedAt: NOW.toISOString(), answeredAt: null, outcome: null, toPence: null },
      customerPageSeenAt: NOW.toISOString(),
    });
    expect(state.opsPush).toHaveBeenCalledWith({
      kind: 'price_needs_confirm',
      title: 'Discount request',
      body: 'Sam asked for a discount: budget £80.00, price £100.00 for 1 x 205/55 R16 Budget. Open to choose a price.',
      data: { quickBookingId: id, proposedAt: NOW.toISOString() },
    });
    // The link was open long enough already: unchanged.
    expect(state.booking!.locationLinkExpiry).toEqual(new Date('2026-12-15T22:45:00Z'));
  });

  it('keeps the link open while staff can answer a request made late in the price\'s hold', async () => {
    state.booking!.locationLinkExpiry = new Date('2026-12-15T22:05:00Z');
    await ask({ budgetPence: 8_000, totalPence: 10_000 });
    // An hour to answer, less the grace the link has after it closes.
    expect(state.booking!.locationLinkExpiry).toEqual(new Date('2026-12-15T22:30:00Z'));
  });

  it('needs nobody when the price already meets the budget', async () => {
    expect(await (await ask({ budgetPence: 10_000, totalPence: 10_000 })).json()).toEqual({ ok: true, withinBudget: true });
    expect(breakdown()).not.toHaveProperty('customerPriceProposal');
    // Nothing saved: a budget typed wrong does not use up the one request.
    expect(breakdown()).not.toHaveProperty('customerDiscount');
    expect(state.patches).toEqual([]);
    expect(state.opsPush).not.toHaveBeenCalled();
  });

  it('is asked once, about the price on screen, for a price staff confirmed', async () => {
    const refusal = async (body: unknown) => {
      const response = await ask(body);
      return { status: response.status, code: (await response.json()).code };
    };
    expect(await refusal({ budgetPence: 8_000, totalPence: 9_480 })).toEqual({ status: 409, code: 'PRICE_CHANGED' });
    expect(await refusal({ budgetPence: 50, totalPence: 10_000 })).toEqual({ status: 400, code: 'BAD_BUDGET' });
    expect(await refusal({ budgetPence: 80.5, totalPence: 10_000 })).toEqual({ status: 400, code: 'BAD_BUDGET' });
    await ask({ budgetPence: 8_000, totalPence: 10_000 });
    expect(await refusal({ budgetPence: 7_000, totalPence: 10_000 })).toEqual({ status: 409, code: 'ALREADY_ASKED' });

    state.booking!.priceBreakdown = { ...breakdownFor(0), customerTyreReport: breakdown().customerTyreReport, customerQuote: liveQuote };
    expect(await refusal({ budgetPence: 8_000, totalPence: 10_000 })).toEqual({ status: 409, code: 'NOT_AVAILABLE' });
    state.booking!.priceBreakdown = { ...breakdown(), customerPriceConfirmed: firstConfirmation, customerQuote: { ...liveQuote, expiresAt: '2026-12-15T21:59:00.000Z' } };
    expect(await refusal({ budgetPence: 8_000, totalPence: 10_000 })).toEqual({ status: 409, code: 'QUOTE_EXPIRED' });
    state.booking!.bookingId = 'b1';
    expect(await refusal({ budgetPence: 8_000, totalPence: 10_000 })).toEqual({ status: 409, code: 'FINALIZED' });
    expect(state.opsPush).toHaveBeenCalledTimes(1);
  });
});

describe('staff answer it', () => {
  beforeEach(async () => {
    await ask({ budgetPence: 8_000, totalPence: 10_000 });
    state.patches = [];
  });

  it('sends a lower price: paying charges it, and a later price goes back to before both', async () => {
    const response = await confirm({ totalPence: 9_000, proposedAt: NOW.toISOString() });
    expect(response.status).toBe(200);
    // The page asked a moment ago: it shows the price, no text.
    expect(await response.json()).toEqual({ ok: true, totalPence: 9_000, textSent: false, pageOpen: true });
    expect(state.sms).not.toHaveBeenCalled();
    expect(state.booking).toMatchObject({ adminAdjustmentAmount: '-4.80', adminAdjustmentReason: 'Price set by staff' });
    expect(breakdown()).not.toHaveProperty('customerPriceProposal');
    expect(breakdown()).toMatchObject({
      customerQuote: { totalPence: 9_000 },
      customerDiscount: { budgetPence: 8_000, fromPence: 10_000, outcome: 'price', toPence: 9_000, answeredAt: NOW.toISOString() },
      customerPriceConfirmed: {
        workedOutPence: 10_000, totalPence: 9_000,
        // Before the first confirmation: no adjustment at all.
        adjustment: { before: null, after: '-4.80', reasonBefore: null, reasonAfter: 'Price set by staff' },
      },
    });
  });

  it('keeps the price: the earlier confirmation\'s adjustment stays the one to undo', async () => {
    await confirm({ totalPence: 10_000, proposedAt: NOW.toISOString() });
    expect(state.booking).toMatchObject({ adminAdjustmentAmount: '5.20' });
    expect(breakdown()).toMatchObject({
      customerQuote: { totalPence: 10_000 },
      customerDiscount: { outcome: 'price', toPence: 10_000 },
      customerPriceConfirmed: { totalPence: 10_000, adjustment: firstConfirmation.adjustment },
    });
  });

  it('never answers a discount with a higher price', async () => {
    const response = await confirm({ totalPence: 10_500, proposedAt: NOW.toISOString() });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ABOVE_PRICE' });
    expect(breakdown()).toHaveProperty('customerPriceProposal');
    expect(state.booking).toMatchObject({ adminAdjustmentAmount: '5.20' });
  });

  it('texts "our best price", not "new price", when the price is kept', async () => {
    breakdown().customerPageSeenAt = '2026-12-15T21:58:00.000Z';
    await confirm({ totalPence: 10_000, proposedAt: NOW.toISOString() });
    expect(state.sms).toHaveBeenCalledWith({
      to: '07700900123',
      message: `Tyre Rescue: we checked your price, and £100.00 is our best price for this job. Tap to book and pay: https://www.tyrerescue.uk/locate/${token}`,
    });
  });

  it('texts the new price to a customer who closed the page', async () => {
    breakdown().customerPageSeenAt = '2026-12-15T21:58:00.000Z';
    expect(await (await confirm({ totalPence: 9_000, proposedAt: NOW.toISOString() })).json()).toMatchObject({ textSent: true, pageOpen: false });
    expect(state.sms).toHaveBeenCalledWith({
      to: '07700900123',
      message: `Tyre Rescue: your new price is ready, £90.00. Tap to book and pay: https://www.tyrerescue.uk/locate/${token}`,
    });
  });

  it('"we\'ll call" leaves the price as it was, payable, with no "we will call" page', async () => {
    expect((await decline({ proposedAt: NOW.toISOString() })).status).toBe(200);
    expect(breakdown()).not.toHaveProperty('customerPriceProposal');
    expect(breakdown()).not.toHaveProperty('customerPriceDeclined');
    expect(breakdown()).toMatchObject({ customerQuote: liveQuote, customerDiscount: { outcome: 'call', toPence: null } });
  });
});
