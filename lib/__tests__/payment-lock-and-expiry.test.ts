import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (sql: string, params: unknown[]) => { rows: unknown[] } | null;
const state = vi.hoisted(() => ({
  log: [] as Array<{ sql: string; params: unknown[] }>,
  handlers: [] as Handler[],
  released: [] as unknown[],
}));

vi.mock('@neondatabase/serverless', () => ({
  neon: vi.fn(() => vi.fn()),
  Pool: vi.fn(function MockPool() {
    return {
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          state.log.push({ sql, params });
          for (const handler of state.handlers) {
            const result = handler(sql, params);
            if (result) return result;
          }
          return { rows: [] };
        },
        release: (destroy?: unknown) => { state.released.push(destroy); },
      }),
      end: async () => {},
    };
  }),
}));

const { withStripePaymentLock } = await import('@/lib/payments/stripe-payment-lock');
const { persistStripeWebhook } = await import('@/lib/payments/stripe-webhook-store');
const { StripePaymentConflict } = await import('@/lib/stripe');

beforeEach(() => {
  state.log = [];
  state.handlers = [];
  state.released = [];
});

const statements = () => state.log.map((entry) => entry.sql);

describe('withStripePaymentLock', () => {
  it('bounds only the lock wait and resets the timeout before running the work', async () => {
    const result = await withStripePaymentLock('booking-1', async (client) => {
      await client.query('SELECT work');
      return 'done';
    });
    expect(result).toBe('done');
    const sql = statements();
    expect(sql.indexOf("SET lock_timeout = '15s'")).toBeLessThan(sql.findIndex((s) => s.includes('pg_advisory_lock')));
    expect(sql.indexOf('RESET lock_timeout')).toBeLessThan(sql.indexOf('SELECT work'));
    expect(state.released).toEqual([true]);
  });

  it('turns a lock wait timeout into a retryable payment conflict and never runs the work', async () => {
    state.handlers.push((sql) => {
      if (sql.includes('pg_advisory_lock')) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      return null;
    });
    const work = vi.fn();
    await expect(withStripePaymentLock('booking-1', work)).rejects.toBeInstanceOf(StripePaymentConflict);
    expect(work).not.toHaveBeenCalled();
    expect(state.released).toEqual([true]);
  });
});

describe('persistStripeWebhook expired checkout', () => {
  const bookingId = '77777777-7777-4777-8777-777777777777';
  const booking = {
    id: bookingId, ref_number: 'TR-EXPIRY', status: 'awaiting_payment', total_amount: '120.00',
    payment_type: 'full', deposit_amount_pence: null, deposit_paid_at: null,
    stripe_pi_id: 'cs_expired', stripe_deposit_pi_id: null,
  };
  const input = {
    eventId: 'reconcile:cron:cs_expired:expired', eventType: 'server_reconciliation.stripe_payment',
    createdAt: new Date(), outcome: 'expired' as const, source: 'system' as const,
    payment: {
      bookingId, refNumber: 'TR-EXPIRY', project: 'tyrerescue', paymentIntentId: null,
      sessionId: 'cs_expired', amountPence: 12000, currency: 'gbp', purpose: 'full' as const,
    },
  };

  function givenBooking(expiryAlreadyRecorded: boolean) {
    state.handlers.push((sql) => {
      if (sql.includes('FROM bookings WHERE id = $1 FOR UPDATE')) return { rows: [booking] };
      if (sql.includes('SELECT * FROM payments WHERE booking_id')) {
        return { rows: [{ stripe_pi_id: 'cs_expired', amount: '120.00', currency: 'gbp', status: 'pending', stripe_payload: null }] };
      }
      if (sql.includes('INSERT INTO payment_events')) return { rows: expiryAlreadyRecorded ? [] : [{ id: 'new-event' }] };
      return null;
    });
  }

  const expiredUpdate = () => state.log.find((entry) => entry.sql.includes("SET status = 'expired'"));

  it('moves the pending attempt out of the reconciliation queue', async () => {
    givenBooking(false);
    await expect(persistStripeWebhook(input)).resolves.toMatchObject({ state: 'applied' });
    expect(expiredUpdate()?.params).toEqual([bookingId, ['cs_expired']]);
    expect(expiredUpdate()?.sql).toContain("status = 'pending'");
  });

  it('also settles the attempt when the expiry event was already on file (the stuck-row case)', async () => {
    givenBooking(true);
    await expect(persistStripeWebhook(input)).resolves.toMatchObject({ state: 'duplicate' });
    expect(expiredUpdate()).toBeDefined();
    expect(statements().at(-1)).toBe('COMMIT');
  });

  it('never marks anything expired for a successful payment', async () => {
    givenBooking(false);
    state.handlers.unshift((sql) => (sql.includes('SELECT * FROM payments WHERE booking_id')
      ? { rows: [{ stripe_pi_id: 'pi_ok', amount: '120.00', currency: 'gbp', status: 'pending', stripe_payload: null }] }
      : null));
    await persistStripeWebhook({
      ...input, eventId: 'evt_ok', outcome: 'succeeded',
      payment: { ...input.payment, paymentIntentId: 'pi_ok', sessionId: null },
    });
    expect(expiredUpdate()).toBeUndefined();
  });
});
