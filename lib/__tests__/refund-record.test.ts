import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  existingRefund: [] as unknown[],
  refundRows: [] as Record<string, unknown>[],
  events: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  const query = { from: () => query, where: () => query, limit: async () => state.existingRefund };
  return {
    ...actual,
    db: {
      select: () => query,
      insert: () => ({ values: async (row: Record<string, unknown>) => { state.refundRows.push(row); } }),
    },
  };
});
vi.mock('@/lib/payments/payment-summary', () => ({
  recordPaymentEvent: async (input: Record<string, unknown>) => { state.events.push(input); },
}));

const { recordStripeRefund, fullRefundIdempotencyKey } = await import('@/lib/payments/refund-record');

const booking = { id: '66666666-6666-4666-8666-666666666666', refNumber: 'TR-REFUND' };
const refund = (overrides: Record<string, unknown> = {}) => ({
  id: 're_test', amount: 9500, currency: 'gbp', status: 'succeeded', payment_intent: 'pi_paid', ...overrides,
}) as never;

beforeEach(() => {
  state.existingRefund = [];
  state.refundRows = [];
  state.events = [];
});

describe('recordStripeRefund', () => {
  it('records the amount Stripe refunded, not the booking total, in both stores', async () => {
    const result = await recordStripeRefund({ booking, refund: refund(), reason: 'Customer cancelled', actorUserId: 'admin-1', source: 'admin' });
    expect(result.amountPence).toBe(9500);
    expect(state.refundRows[0]).toMatchObject({ stripeRefundId: 're_test', amount: '95.00', issuedBy: 'admin-1' });
    expect(state.events[0]).toMatchObject({
      eventType: 'refund_succeeded', amountPence: 9500, stripePaymentIntentId: 'pi_paid',
      metadata: { stripeRefundId: 're_test', actorUserId: 'admin-1' },
    });
  });

  it('records a refund Stripe has not completed as refund_created, which does not reduce what was paid', async () => {
    await recordStripeRefund({ booking, refund: refund({ status: 'pending' }), reason: 'r', actorUserId: 'a', source: 'admin' });
    expect(state.events[0]).toMatchObject({ eventType: 'refund_created', status: 'pending' });
  });

  it('does not insert a second legacy refunds row when a request is retried', async () => {
    state.existingRefund = [{ id: 'already-recorded' }];
    await recordStripeRefund({ booking, refund: refund(), reason: 'r', actorUserId: 'a', source: 'admin' });
    expect(state.refundRows).toHaveLength(0);
    expect(state.events).toHaveLength(1);
  });

  it('uses one stable Stripe idempotency key per booking and PaymentIntent', () => {
    expect(fullRefundIdempotencyKey(booking.id, 'pi_paid')).toBe(fullRefundIdempotencyKey(booking.id, 'pi_paid'));
    expect(fullRefundIdempotencyKey(booking.id, 'pi_paid')).not.toBe(fullRefundIdempotencyKey(booking.id, 'pi_other'));
  });
});
