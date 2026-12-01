import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  candidates: [] as Array<{ id: string; ref_number: string; stripe_pi_id: string | null }>,
  clientQueries: [] as Array<{ text: string; values?: unknown[] }>,
  poolQueries: [] as string[],
  updateRowCount: 1,
  retrieve: vi.fn(),
  cancel: vi.fn(),
  persist: vi.fn(),
  notify: vi.fn(),
  settle: vi.fn(),
  release: vi.fn(),
}));

vi.mock('@neondatabase/serverless', () => ({
  Pool: class {
    async query(text: string) {
      mocks.poolQueries.push(text);
      return { rows: mocks.candidates };
    }
    async connect() {
      return {
        query: async (text: string, values?: unknown[]) => {
          mocks.clientQueries.push({ text, values });
          if (text.startsWith('UPDATE bookings')) return { rowCount: mocks.updateRowCount, rows: [] };
          return { rowCount: 0, rows: [] };
        },
        release: () => {},
      };
    }
    async end() {}
  },
}));
vi.mock('@/lib/security/cron-auth', () => ({
  isAuthorizedCronRequest: (request: Request) => request.headers.get('authorization') === 'Bearer ok',
}));
vi.mock('@/lib/stripe', () => ({
  stripe: { paymentIntents: { retrieve: mocks.retrieve, cancel: mocks.cancel } },
}));
vi.mock('@/lib/payments/stripe-webhook-store', () => ({ persistStripeWebhook: mocks.persist }));
vi.mock('@/lib/payments/payment-success-notifications', () => ({
  notifySuccessfulPayment: mocks.notify,
  settleStockAfterPayment: mocks.settle,
}));
vi.mock('@/lib/inventory/stock-service', () => ({ releaseReservations: mocks.release }));

import { GET } from '@/app/api/cron/expire-unpaid-checkouts/route';
import { lapsedPublicCheckoutSql } from '@/lib/bookings/unpaid-checkout';

const bookingId = '44444444-4444-4444-8444-444444444444';
const candidate = { id: bookingId, ref_number: 'TYR-2026-12345', stripe_pi_id: 'pi_isolated' };
const metadata = { bookingId, refNumber: candidate.ref_number, project: 'tyrerescue', source: 'website' };

function intent(status: string, overrides: Record<string, unknown> = {}) {
  return { object: 'payment_intent', id: 'pi_isolated', amount: 9000, amount_received: status === 'succeeded' ? 9000 : 0,
    currency: 'gbp', status, metadata, ...overrides };
}
const authorized = () => new Request('http://localhost/api/cron/expire-unpaid-checkouts', { headers: { authorization: 'Bearer ok' } });
const cancelledBooking = () => mocks.clientQueries.some((q) => q.text.startsWith('UPDATE bookings'));

describe('expire unpaid website checkouts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.candidates = [{ ...candidate }];
    mocks.clientQueries = [];
    mocks.poolQueries = [];
    mocks.updateRowCount = 1;
    mocks.persist.mockResolvedValue({ state: 'applied', bookingId });
    mocks.notify.mockResolvedValue(undefined);
    mocks.settle.mockResolvedValue({ ok: true, retry: false });
    mocks.release.mockResolvedValue({ success: true, releasedCount: 1, restoredProducts: [] });
  });

  it('rejects calls without the cron secret', async () => {
    const res = await GET(new Request('http://localhost/api/cron/expire-unpaid-checkouts'));
    expect(res.status).toBe(401);
    expect(mocks.poolQueries).toHaveLength(0);
  });

  it('only selects lapsed public checkouts with no driver and no pending admin payment link', async () => {
    mocks.candidates = [];
    await GET(authorized());
    const sql = mocks.poolQueries[0];
    expect(sql).toContain("b.status = 'awaiting_payment'");
    expect(sql).toContain('b.driver_id IS NULL');
    expect(sql).toContain("pe.source = 'public_booking'");
    expect(sql).toContain("p.status IN ('pending', 'succeeded', 'paid')");
    expect(sql).toContain("INTERVAL '40 minutes'");
  });

  it('recovers a payment that succeeded but was never recorded instead of cancelling it', async () => {
    mocks.retrieve.mockResolvedValue(intent('succeeded'));
    const body = await (await GET(authorized())).json();
    expect(body).toMatchObject({ recovered: 1, expired: 0 });
    expect(mocks.persist).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'succeeded', eventId: 'reconcile:expiry:pi_isolated:succeeded' }));
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ bookingId }), true);
    expect(mocks.settle).toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(cancelledBooking()).toBe(false);
  });

  it('never cancels a succeeded intent that does not provably belong to the booking', async () => {
    mocks.retrieve.mockResolvedValue(intent('succeeded', { amount_received: 1 }));
    const body = await (await GET(authorized())).json();
    expect(body).toMatchObject({ inFlight: 1, recovered: 0, expired: 0 });
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(cancelledBooking()).toBe(false);
  });

  it('leaves a payment Stripe is still processing alone', async () => {
    for (const status of ['processing', 'requires_capture']) {
      mocks.retrieve.mockResolvedValueOnce(intent(status));
    }
    mocks.candidates = [{ ...candidate }, { ...candidate }];
    const body = await (await GET(authorized())).json();
    expect(body).toMatchObject({ inFlight: 2, expired: 0 });
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(cancelledBooking()).toBe(false);
  });

  it('closes a checkout abandoned at the bank (3-D Secure) prompt', async () => {
    mocks.retrieve.mockResolvedValue(intent('requires_action'));
    mocks.cancel.mockResolvedValue(intent('canceled'));
    const body = await (await GET(authorized())).json();
    expect(body).toMatchObject({ expired: 1, inFlight: 0 });
    expect(mocks.cancel).toHaveBeenCalledWith('pi_isolated', { cancellation_reason: 'abandoned' });
    expect(cancelledBooking()).toBe(true);
  });

  it('pushes a checkout it could not close to the back of the queue', async () => {
    mocks.retrieve.mockResolvedValue(intent('processing'));
    await GET(authorized());
    const requeue = mocks.poolQueries.find((sql) => sql.startsWith('UPDATE bookings SET updated_at'));
    expect(requeue).toContain("status = 'awaiting_payment'");
  });

  it('does not requeue a checkout it closed', async () => {
    mocks.retrieve.mockResolvedValue(intent('requires_payment_method'));
    mocks.cancel.mockResolvedValue(intent('canceled'));
    await GET(authorized());
    expect(mocks.poolQueries.some((sql) => sql.startsWith('UPDATE bookings SET updated_at'))).toBe(false);
  });

  it('cancels the intent, then the booking, and releases the stock hold', async () => {
    mocks.retrieve.mockResolvedValue(intent('requires_payment_method'));
    mocks.cancel.mockResolvedValue(intent('canceled'));
    const body = await (await GET(authorized())).json();
    expect(body).toMatchObject({ expired: 1 });
    expect(mocks.cancel).toHaveBeenCalledWith('pi_isolated', { cancellation_reason: 'abandoned' });
    const update = mocks.clientQueries.find((q) => q.text.startsWith('UPDATE bookings'));
    expect(update?.text).toContain("WHERE id = $1 AND status = 'awaiting_payment' AND driver_id IS NULL");
    expect(mocks.clientQueries.some((q) => q.text.includes('INSERT INTO booking_status_history'))).toBe(true);
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({ bookingId, restoreStock: false }));
  });

  it('keeps the booking when Stripe refuses the cancel (customer may be paying now)', async () => {
    mocks.retrieve.mockResolvedValue(intent('requires_payment_method'));
    mocks.cancel.mockRejectedValue(new Error('isolated: intent is processing'));
    const body = await (await GET(authorized())).json();
    expect(body).toMatchObject({ inFlight: 1, expired: 0 });
    expect(cancelledBooking()).toBe(false);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('does not release stock if the booking changed status before the guarded update', async () => {
    mocks.retrieve.mockResolvedValue(intent('canceled'));
    mocks.updateRowCount = 0;
    const body = await (await GET(authorized())).json();
    expect(body).toMatchObject({ inFlight: 1, expired: 0 });
    expect(mocks.release).not.toHaveBeenCalled();
  });
});

describe('lapsed public checkout predicate', () => {
  it('rejects unsafe aliases and durations', () => {
    expect(() => lapsedPublicCheckoutSql('b; drop table x', 40)).toThrow();
    expect(() => lapsedPublicCheckoutSql('b', 0)).toThrow();
    expect(() => lapsedPublicCheckoutSql('b', 1.5)).toThrow();
  });
  it('covers only unpaid public checkouts older than the window', () => {
    const sql = lapsedPublicCheckoutSql('bookings', 60);
    expect(sql).toContain("bookings.status IN ('pricing_ready', 'awaiting_payment')");
    expect(sql).toContain("INTERVAL '60 minutes'");
    expect(sql).toContain("pe.source = 'public_booking'");
  });
});
