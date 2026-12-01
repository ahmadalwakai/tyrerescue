import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ paidRows: [] as unknown[] }));

vi.mock('@/lib/db', () => {
  const chain = { from: () => chain, where: () => chain, limit: async () => state.paidRows };
  return { db: { select: () => chain }, bookings: {}, bookingStatusHistory: {} };
});
vi.mock('@/lib/stripe', () => ({ stripe: {} }));

const { guardManualStatus } = await import('@/lib/bookings/admin-status-guards');
const { getStatusAfterDriverUnassignment } = await import('@/lib/bookings/assignment-status');

beforeEach(() => { state.paidRows = []; });

describe('setting a refund status by hand', () => {
  it('is refused when the booking holds a card payment, with a pointer to Refund', async () => {
    state.paidRows = [{ id: 'p1' }];
    for (const status of ['cancelled_refund_pending', 'refunded', 'refunded_partial']) {
      const result = await guardManualStatus('b1', status);
      expect(result.ok, status).toBe(false);
      expect(!result.ok && result.error).toContain('Use Refund');
    }
  });

  it('is allowed for a cash or bank-transfer job, which has no other way to record a refund', async () => {
    for (const status of ['cancelled_refund_pending', 'refunded', 'refunded_partial']) {
      expect(await guardManualStatus('b1', status), status).toEqual({ ok: true });
    }
  });

  it('never interferes with ordinary statuses', async () => {
    state.paidRows = [{ id: 'p1' }];
    for (const status of ['paid', 'driver_assigned', 'completed', 'cancelled']) {
      expect(await guardManualStatus('b1', status), status).toEqual({ ok: true });
    }
  });
});

describe('status after a driver is removed', () => {
  const summary = (overrides: Record<string, unknown>) => ({
    state: 'needs_checking', reason: 'unknown', remainingBalancePence: null, depositPaidPence: null, ...overrides,
  }) as never;

  it('keeps a part-refunded booking paid instead of sending it back to awaiting payment', () => {
    expect(getStatusAfterDriverUnassignment(summary({ reason: 'partially_refunded' }))).toBe('paid');
    expect(getStatusAfterDriverUnassignment(summary({ reason: 'partially_refunded', remainingBalancePence: 5000, depositPaidPence: 2000 })))
      .toBe('deposit_paid');
  });

  it('leaves other unclear payments awaiting payment, as before', () => {
    expect(getStatusAfterDriverUnassignment(summary({ reason: 'refunded' }))).toBe('awaiting_payment');
    expect(getStatusAfterDriverUnassignment(summary({ reason: 'link_expired' }))).toBe('awaiting_payment');
    expect(getStatusAfterDriverUnassignment(summary({ state: 'paid' }))).toBe('paid');
  });
});
