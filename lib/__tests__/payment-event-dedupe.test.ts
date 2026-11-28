import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ lookups: 0, existing: [] as unknown[], inserted: [] as Record<string, unknown>[] }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  const query = {
    from: () => query, where: () => query, orderBy: () => query,
    limit: async () => { state.lookups += 1; return state.existing; },
  };
  return {
    ...actual,
    db: {
      select: () => query,
      insert: () => ({
        values: (row: Record<string, unknown>) => ({
          onConflictDoNothing: async () => { state.inserted.push(row); },
        }),
      }),
    },
  };
});

const { recordPaymentEvent } = await import('@/lib/payments/payment-summary');

const base = { bookingId: '55555555-5555-4555-8555-555555555555', bookingRef: 'TR-DEDUPE', source: 'admin' as const, currency: 'gbp' };

beforeEach(() => {
  state.lookups = 0;
  state.existing = [];
  state.inserted = [];
});

describe('recordPaymentEvent duplicate handling', () => {
  it('records a second cash receipt for the same booking and source (part payments)', async () => {
    state.existing = [{ id: 'earlier-cash' }];
    await recordPaymentEvent({ ...base, eventType: 'cash_confirmed', amountPence: 5000 });
    expect(state.lookups).toBe(0);
    expect(state.inserted).toHaveLength(1);
  });

  it('deduplicates a manual receipt retried with the same idempotency key', async () => {
    state.existing = [{ id: 'same-request' }];
    await recordPaymentEvent({ ...base, eventType: 'manual_paid', amountPence: 12000, metadata: { idempotencyKey: 'req-1' } });
    expect(state.lookups).toBe(1);
    expect(state.inserted).toHaveLength(0);
  });

  it('records each refund on a shared PaymentIntent separately, keyed by refund id', async () => {
    await recordPaymentEvent({ ...base, eventType: 'refund_succeeded', amountPence: 2000, stripePaymentIntentId: 'pi_shared', metadata: { stripeRefundId: 're_1' } });
    expect(state.lookups).toBe(1);
    expect(state.inserted).toHaveLength(1);
  });

  it('keeps source-based deduplication for non-receipt events such as repeated checks', async () => {
    state.existing = [{ id: 'earlier-check' }];
    await recordPaymentEvent({ ...base, eventType: 'payment_needs_checking' });
    expect(state.lookups).toBe(1);
    expect(state.inserted).toHaveLength(0);
  });
});
