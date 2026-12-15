import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { id: 'admin-1' } as { id: string } | null,
  booking: null as Record<string, unknown> | null,
  patches: [] as Record<string, unknown>[],
  locks: [] as string[],
  finalize: vi.fn(),
  sms: vi.fn(),
}));
vi.mock('@/app/api/mobile/admin/_lib', () => ({
  getMobileAdminUser: async () => state.user,
  unauthorizedResponse: () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
}));
vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.booking ? [{ ...state.booking }] : []) }) }) }),
  update: () => ({ set: (patch: Record<string, unknown>) => ({ where: async () => {
    state.patches.push(patch);
    // The next price check reads the quote as it now stands.
    Object.assign(state.booking!, patch);
  } }) }),
} }));
vi.mock('@/lib/payments/stripe-payment-lock', () => ({
  withStripePaymentLock: async (key: string, work: (client: unknown) => Promise<unknown>) => { state.locks.push(key); return work({ lockClient: true }); },
}));
vi.mock('@/lib/stripe', () => ({ StripePaymentConflict: class StripePaymentConflict extends Error {} }));
vi.mock('@/lib/quick-book-finalize', () => ({ finalizeQuickBookingLocked: state.finalize }));
vi.mock('@/lib/voodoo-sms', () => ({ sendVoodooSms: state.sms }));

import { POST } from '@/app/api/mobile/admin/price-confirmations/[id]/route';
import { POST as DECLINE } from '@/app/api/mobile/admin/price-confirmations/[id]/decline/route';

const id = '40000000-0000-4000-8000-000000000001';
const token = 't'.repeat(64);
const NOW = new Date('2026-12-15T20:00:00Z');
const line = { id: 'tyre-1', productId: 'p1', unitPrice: 55, brand: 'Budget', pattern: 'P', sizeDisplay: '205/55/R16', requestedSize: '205/55/R16', normalizedSize: '205/55/R16', quantity: 1, service: 'fit' };
const proposal = { totalPence: 9480, proposedAt: '2026-12-15T19:58:00.000Z', etaMinutes: 19, remindedAt: null };

/** What finalize works out for the quote as it stands: the base price plus any admin adjustment. */
function breakdownFor(adjustment: number) {
  const total = Math.round((94.8 + adjustment) * 100) / 100;
  return {
    subtotal: Math.round((79 + adjustment) * 100) / 100, vatAmount: 15.8, total, bookingType: 'emergency', scheduledAt: null,
    lineItems: [
      { label: '205/55 R16 tyre x1', amount: 55, type: 'tyre' },
      { label: 'Call-out', amount: 24, type: 'callout' },
      ...(adjustment ? [{ label: 'Admin adjustment - Price set by staff', amount: adjustment, type: adjustment > 0 ? 'surcharge' : 'discount', code: 'ADMIN_ADJUSTMENT' }] : []),
      { label: 'Total', amount: total, type: 'total' },
    ],
    tyreLines: [line],
    pricingDistanceMiles: 7.4,
    adminAdjustmentAmount: adjustment,
  };
}

const confirm = (body: unknown, useId = id) => POST(
  new Request(`https://example.test/api/mobile/admin/price-confirmations/${useId}`, { method: 'POST', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id: useId }) },
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  state.user = { id: 'admin-1' };
  state.patches = [];
  state.locks = [];
  state.booking = {
    id, bookingId: null, status: 'location_received', customerName: 'Sam', customerPhone: '07700900123', serviceType: 'fit',
    locationLinkToken: token, locationLinkUsed: true, locationLinkExpiry: new Date('2026-12-15T21:00:00Z'),
    locationLat: '55.85', locationLng: '-4.20', distanceKm: '11.91', tyreCount: 1, basePrice: '79.00',
    adminAdjustmentAmount: null, adminAdjustmentReason: null,
    priceBreakdown: {
      ...breakdownFor(0),
      customerTyreReport: { answer: 'size', sizes: ['205/55/R16'], at: '2026-12-15T19:57:00.000Z' },
      customerPriceProposal: proposal,
    },
  };
  state.finalize.mockReset().mockImplementation(async () => {
    const adjustment = Number(state.booking!.adminAdjustmentAmount ?? 0);
    const breakdown = breakdownFor(adjustment);
    return { status: 200, body: { dryRun: true, totalPence: Math.round(breakdown.total * 100), breakdown, distanceKm: 11.91, etaMinutes: null, selectedTyreSnapshot: { productId: 'p1', unitPrice: 55, brand: 'Budget', pattern: 'P' } } };
  });
  state.sms.mockReset().mockResolvedValue({ ok: true, provider: 'voodoo' });
});
afterEach(() => vi.useRealTimers());

it('confirms the price as worked out: the link shows it for an hour, and a closed page gets a text', async () => {
  const response = await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, totalPence: 9480, textSent: true, pageOpen: false });
  expect(state.locks).toEqual([`quick-book:${id}`]);

  // Worked out again as paying will, from the stored distance.
  expect(state.finalize).toHaveBeenCalledTimes(1);
  expect(state.finalize.mock.calls[0][0]).toMatchObject({ id, dryRun: true, useStoredDistance: true, actor: { userId: null, role: 'customer' } });
  expect(state.patches).toHaveLength(1);
  const saved = state.patches[0];
  expect(saved).toMatchObject({ totalPrice: '94.80', basePrice: '79.00' });
  expect(saved).not.toHaveProperty('adminAdjustmentAmount');
  expect(saved.priceBreakdown).not.toHaveProperty('customerPriceProposal');
  expect(saved.priceBreakdown).toMatchObject({
    customerQuote: { totalPence: 9480, quotedAt: NOW.toISOString(), expiresAt: '2026-12-15T21:00:00.000Z', etaMinutes: 19 },
    customerPriceConfirmed: { at: NOW.toISOString(), by: 'admin-1', workedOutPence: 9480, totalPence: 9480 },
    customerTyreReport: { answer: 'size' },
  });
  expect(state.sms).toHaveBeenCalledWith({
    to: '07700900123',
    message: `Tyre Rescue: your price is ready, £94.80. Tap to book and pay: https://www.tyrerescue.uk/locate/${token}`,
  });
});

it('sends no text to a customer whose page is open: it shows the price by itself', async () => {
  (state.booking!.priceBreakdown as Record<string, unknown>).customerPageSeenAt = new Date(NOW.getTime() - 5_000).toISOString();
  expect(await (await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt })).json())
    .toEqual({ ok: true, totalPence: 9480, textSent: false, pageOpen: true });
  expect(state.sms).not.toHaveBeenCalled();
});

it('keeps a changed total as the admin adjustment, so paying charges exactly that', async () => {
  const response = await confirm({ totalPence: 9000, proposedAt: proposal.proposedAt });
  expect(await response.json()).toMatchObject({ ok: true, totalPence: 9000 });
  expect(state.patches[0]).toEqual({ adminAdjustmentAmount: '-4.80', adminAdjustmentReason: 'Price set by staff' });
  expect(state.finalize).toHaveBeenCalledTimes(2);
  const saved = state.patches[1];
  expect(saved).toMatchObject({ totalPrice: '90.00' });
  expect(saved.priceBreakdown).toMatchObject({
    total: 90, adminAdjustmentAmount: -4.8,
    customerQuote: { totalPence: 9000 },
    customerPriceConfirmed: {
      workedOutPence: 9480, totalPence: 9000,
      // Noted, so a price worked out again later starts without it.
      adjustment: { before: null, after: '-4.80', reasonBefore: null, reasonAfter: 'Price set by staff' },
    },
  });
});

it('notes no adjustment when the total is confirmed as worked out', async () => {
  await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt });
  expect((state.patches[0].priceBreakdown as Record<string, Record<string, unknown>>).customerPriceConfirmed).not.toHaveProperty('adjustment');
});

it('keeps the link open for as long as the price is held, so the text and Pay still work', async () => {
  // The link closes 30 minutes after its expiry: 20:10 here, before the hour is up.
  state.booking!.locationLinkExpiry = new Date('2026-12-15T19:40:00Z');
  await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt });
  expect(state.patches[0].locationLinkExpiry).toEqual(new Date('2026-12-15T20:30:00Z'));
});

it('leaves a link that is open long enough as it is', async () => {
  await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt });
  expect(state.patches[0]).not.toHaveProperty('locationLinkExpiry');
});

const decline = (body: unknown) => DECLINE(
  new Request(`https://example.test/api/mobile/admin/price-confirmations/${id}/decline`, { method: 'POST', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) },
);

it('"Don\'t send, we\'ll call": puts the price aside without it reaching the customer', async () => {
  const response = await decline({ proposedAt: proposal.proposedAt });
  expect(response.status).toBe(200);
  expect(state.locks).toEqual([`quick-book:${id}`]);
  expect(state.patches).toHaveLength(1);
  const saved = state.patches[0].priceBreakdown as Record<string, unknown>;
  expect(saved).not.toHaveProperty('customerPriceProposal');
  expect(saved).not.toHaveProperty('customerQuote');
  expect(saved.customerPriceDeclined).toEqual({ at: NOW.toISOString(), by: 'admin-1', workedOutPence: 9480 });
  expect(saved.customerTyreReport).toMatchObject({ answer: 'size' });
  expect(state.sms).not.toHaveBeenCalled();
});

it('refuses to put aside a price that was worked out again, or is no longer waiting', async () => {
  const changed = await decline({ proposedAt: '2026-12-15T19:59:00.000Z' });
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ code: 'PRICE_CHANGED' });
  delete (state.booking!.priceBreakdown as Record<string, unknown>).customerPriceProposal;
  expect(await (await decline({ proposedAt: proposal.proposedAt })).json()).toMatchObject({ code: 'NOT_WAITING' });
  state.user = null;
  expect((await decline({ proposedAt: proposal.proposedAt })).status).toBe(401);
  expect(state.patches).toEqual([]);
});

it('adds to an adjustment the quote already had, and keeps its reason', async () => {
  Object.assign(state.booking!, { adminAdjustmentAmount: '10.00', adminAdjustmentReason: 'Locking nut' });
  (state.booking!.priceBreakdown as Record<string, unknown>).customerPriceProposal = { ...proposal, totalPence: 10_480 };
  await confirm({ totalPence: 11_000, proposedAt: proposal.proposedAt });
  expect(state.patches[0]).toEqual({ adminAdjustmentAmount: '15.20', adminAdjustmentReason: 'Locking nut' });
  expect(state.patches[1].priceBreakdown).toMatchObject({ customerQuote: { totalPence: 11_000 } });
});

it('puts the adjustment back when the total cannot be set, and shows the customer nothing', async () => {
  state.finalize
    .mockImplementationOnce(async () => ({ status: 200, body: { dryRun: true, totalPence: 9480, breakdown: breakdownFor(0), distanceKm: 11.91 } }))
    .mockImplementationOnce(async () => ({ status: 400, body: { error: 'Payment links need a quote of at least £1.00.', code: 'PAYMENT_AMOUNT_TOO_LOW' } }));
  const response = await confirm({ totalPence: 50, proposedAt: proposal.proposedAt });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'Payment links need a quote of at least £1.00.', code: 'TOTAL_REFUSED' });
  expect(state.patches).toEqual([
    { adminAdjustmentAmount: '-94.30', adminAdjustmentReason: 'Price set by staff' },
    { adminAdjustmentAmount: null, adminAdjustmentReason: null },
  ]);
  expect(state.booking!.priceBreakdown).toHaveProperty('customerPriceProposal');
  expect(state.sms).not.toHaveBeenCalled();
});

it('confirms what the admin typed even if the worked-out price moved since', async () => {
  // Weather or stock changed the base price to £99.80 after the pop-up opened.
  state.finalize.mockImplementation(async () => {
    const adjustment = Number(state.booking!.adminAdjustmentAmount ?? 0);
    const breakdown = { ...breakdownFor(adjustment + 5), adminAdjustmentAmount: adjustment };
    return { status: 200, body: { dryRun: true, totalPence: Math.round(breakdown.total * 100), breakdown, distanceKm: 11.91 } };
  });
  expect(await (await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt })).json()).toMatchObject({ ok: true, totalPence: 9480 });
  expect(state.patches[0]).toMatchObject({ adminAdjustmentAmount: '-5.00' });
  expect(state.patches[1].priceBreakdown).toMatchObject({ customerQuote: { totalPence: 9480 } });
});

it('refuses a price that was worked out again, already confirmed, booked or closed', async () => {
  let response = await confirm({ totalPence: 9480, proposedAt: '2026-12-15T19:00:00.000Z' });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'PRICE_CHANGED' });

  delete (state.booking!.priceBreakdown as Record<string, unknown>).customerPriceProposal;
  response = await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt });
  expect(await response.json()).toMatchObject({ code: 'NOT_WAITING' });

  state.booking!.bookingId = '50000000-0000-4000-8000-000000000001';
  expect(await (await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt })).json()).toMatchObject({ code: 'BOOKED' });

  state.booking!.bookingId = null;
  (state.booking!.priceBreakdown as Record<string, unknown>).customerPriceProposal = proposal;
  state.booking!.locationLinkExpiry = new Date(NOW.getTime() - 31 * 60_000);
  expect(await (await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt })).json()).toMatchObject({ code: 'CLOSED' });

  expect(state.finalize).not.toHaveBeenCalled();
  expect(state.patches).toHaveLength(0);
  expect(state.sms).not.toHaveBeenCalled();
});

it('asks for a sign-in, a real quote and a sensible total', async () => {
  state.user = null;
  expect((await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt })).status).toBe(401);
  state.user = { id: 'admin-1' };
  expect((await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt }, 'not-a-quote')).status).toBe(404);
  for (const totalPence of [0, -100, 94.8, 500_001, '9480']) {
    expect((await confirm({ totalPence, proposedAt: proposal.proposedAt })).status).toBe(400);
  }
  expect(state.patches).toHaveLength(0);
});

it('still confirms when the text cannot be sent', async () => {
  state.sms.mockResolvedValue({ ok: false, provider: 'voodoo', error: 'disabled' });
  expect(await (await confirm({ totalPence: 9480, proposedAt: proposal.proposedAt })).json())
    .toEqual({ ok: true, totalPence: 9480, textSent: false, pageOpen: false });
  expect(state.patches[0].priceBreakdown).toHaveProperty('customerQuote.totalPence', 9480);
});
