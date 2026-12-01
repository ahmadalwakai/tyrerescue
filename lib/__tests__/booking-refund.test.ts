import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeIntent { captured: number; refunded: number; created: number; status?: string; last4?: string }
type FakeRefund = { id: string; amount: number; currency: string; status: string; payment_intent: string; metadata: Record<string, string> };

const state = vi.hoisted(() => ({
  paymentRows: [] as Array<{ stripePiId: string | null; bookingId?: string }>,
  eventRows: [] as Array<{ paymentIntentId: string | null; bookingId?: string }>,
  bookingRows: [] as Array<Record<string, unknown>>,
  historyRows: [] as Array<Record<string, unknown>>,
  intents: {} as Record<string, { captured: number; refunded: number; created: number; status?: string; last4?: string }>,
  missingIntents: new Set<string>(),
  stripeRefunds: {} as Record<string, Array<{ id: string; amount: number; currency: string; status: string; payment_intent: string; metadata: Record<string, string> }>>,
  failRefundFor: new Set<string>(),
  /** Stripe took the refund but the call still threw (a timeout). */
  timeoutAfterAcceptFor: new Set<string>(),
  casResult: [] as boolean[],
  createRefund: vi.fn(),
  override: vi.fn(),
  restoreStock: vi.fn(),
  recordRefund: vi.fn(),
  driverRemoved: vi.fn(),
  adminNotification: vi.fn(),
  customerPush: vi.fn(),
}));

vi.mock('@/lib/db', async () => {
  const schema = await import('@/lib/db/schema');
  const rowsFor = (table: unknown) =>
    table === schema.payments ? state.paymentRows
      : table === schema.paymentEvents ? state.eventRows
        : table === schema.bookings ? state.bookingRows
          : table === schema.bookingStatusHistory ? state.historyRows
            : [];
  const select = () => {
    let table: unknown;
    const chain = {
      from: (t: unknown) => { table = t; return chain; },
      where: () => chain,
      limit: () => chain,
      then: (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
        Promise.resolve(rowsFor(table)).then(resolve, reject),
    };
    return chain;
  };
  return { db: { select }, bookings: schema.bookings, bookingStatusHistory: schema.bookingStatusHistory, users: schema.users };
});

vi.mock('@/lib/stripe', () => ({
  stripe: {
    paymentIntents: {
      retrieve: async (id: string) => {
        if (state.missingIntents.has(id)) throw Object.assign(new Error('isolated: no such intent'), { code: 'resource_missing' });
        const intent = state.intents[id];
        if (!intent) throw new Error('isolated: Stripe unavailable');
        return {
          id,
          status: intent.status ?? 'succeeded',
          created: intent.created,
          amount_received: intent.captured,
          latest_charge: {
            amount_captured: intent.captured,
            amount_refunded: intent.refunded,
            payment_method_details: { card: { last4: intent.last4 ?? '4242' } },
          },
        };
      },
    },
    // Newest first, as Stripe returns them.
    refunds: { list: async ({ payment_intent }: { payment_intent: string }) => ({ data: [...(state.stripeRefunds[payment_intent] ?? [])].reverse() }) },
    checkout: { sessions: { retrieve: async () => ({ payment_intent: null }) } },
  },
  createRefund: state.createRefund,
}));
vi.mock('@/lib/bookings/admin-status-guards', () => ({ overrideBookingStatus: state.override }));
vi.mock('@/lib/inventory/stock-service', () => ({ restoreBookingStock: state.restoreStock }));
vi.mock('@/lib/payments/refund-record', () => ({
  recordStripeRefund: state.recordRefund,
  fullRefundIdempotencyKey: (bookingId: string, pi: string) => `tyrerescue:refund:${bookingId}:${pi}:full`,
}));
vi.mock('@/lib/bookings/job-change-notifications', () => ({ notifyDriverJobRemoved: state.driverRemoved }));
vi.mock('@/lib/notifications', () => ({ createAdminNotification: state.adminNotification }));
vi.mock('@/lib/notifications/customer-push', () => ({ notifyCustomerBookingStatus: state.customerPush }));

const {
  applyRefundMadeInStripe,
  parseRefundAmountPence,
  parseRefundRequestId,
  refundBookingCardPayments,
} = await import('@/lib/payments/booking-refund');

const bookingId = '77777777-7777-4777-8777-777777777777';
const admin = '88888888-8888-4888-8888-888888888888';
const press = 'aaaaaaaa-1111-4111-8111-111111111111';
const baseBooking = {
  id: bookingId,
  refNumber: 'TYR-2026-REFUNDAA',
  status: 'paid',
  stripePiId: 'pi_balance' as string | null,
  stripeDepositPiId: null as string | null,
  completedAt: null as Date | null,
  driverId: 'driver-1' as string | null,
  addressLine: '1 Test Street',
};
const statusMoves = () => state.override.mock.calls.map(([call]) => `${call.fromStatus}>${call.toStatus}`);
const intent = (captured: number, refunded = 0, created = 1): FakeIntent => ({ captured, refunded, created });
const sentTo = () => state.createRefund.mock.calls.map(([pi, amountPounds]) => [pi, amountPounds]);

beforeEach(() => {
  vi.clearAllMocks();
  state.paymentRows = [];
  state.eventRows = [];
  state.bookingRows = [];
  state.historyRows = [];
  state.intents = { pi_balance: intent(9000, 0, 200) };
  state.missingIntents = new Set();
  state.stripeRefunds = {};
  state.failRefundFor = new Set();
  state.timeoutAfterAcceptFor = new Set();
  state.casResult = [];
  let refundCount = 0;
  state.createRefund.mockImplementation(async (pi: string, amountPounds: number | undefined, reason: string, _key: string, metadata?: Record<string, string>) => {
    if (state.failRefundFor.has(pi)) throw new Error('isolated: Stripe refused');
    const target = state.intents[pi];
    const amount = amountPounds === undefined ? target.captured - target.refunded : Math.round(amountPounds * 100);
    target.refunded += amount;
    refundCount += 1;
    const refund: FakeRefund = { id: `re_${refundCount}`, amount, currency: 'gbp', status: 'succeeded', payment_intent: pi, metadata: { reason, ...(metadata ?? {}) } };
    (state.stripeRefunds[pi] ??= []).push(refund);
    if (state.timeoutAfterAcceptFor.has(pi)) throw new Error('isolated: request timed out');
    return refund;
  });
  state.override.mockImplementation(async () => (state.casResult.length ? state.casResult.shift() : true));
  state.restoreStock.mockResolvedValue({ success: true, releasedCount: 0, restoredProducts: [] });
  state.recordRefund.mockResolvedValue({ amountPence: 0 });
  state.adminNotification.mockResolvedValue({ id: 'n1' });
  state.customerPush.mockResolvedValue(true);
  state.driverRemoved.mockResolvedValue(undefined);
});

describe('refund request parsing', () => {
  it('treats a missing amount as "everything left"', () => {
    for (const value of [undefined, null, '']) expect(parseRefundAmountPence(value)).toEqual({ ok: true, pence: null });
  });
  it('converts pounds to pence', () => {
    expect(parseRefundAmountPence(25)).toEqual({ ok: true, pence: 2500 });
    expect(parseRefundAmountPence('19.99')).toEqual({ ok: true, pence: 1999 });
  });
  it('rejects zero, negatives, text and fractions of a penny', () => {
    for (const value of [0, -5, 'ten', '1.999']) expect(parseRefundAmountPence(value).ok).toBe(false);
  });
  it('accepts only a plain id for the button press', () => {
    expect(parseRefundRequestId(press)).toBe(press);
    for (const value of [undefined, 12, 'short', 'has spaces in it', 'x'.repeat(65), "a'; drop--"]) {
      expect(parseRefundRequestId(value)).toBeNull();
    }
  });
});

describe('refundBookingCardPayments: everything left', () => {
  it('refunds a paid booking in full, cancels it and returns its tyres to stock', async () => {
    const result = await refundBookingCardPayments({ booking: baseBooking, reason: ' Customer cancelled ', actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 9000, totalRefundedPence: 9000, remainingRefundablePence: 0, finalStatus: 'refunded', jobCancelled: true, last4: '4242' });
    expect(state.createRefund).toHaveBeenCalledWith('pi_balance', undefined, 'Customer cancelled', `tyrerescue:refund:${bookingId}:pi_balance:full`);
    expect(statusMoves()).toEqual(['paid>cancelled_refund_pending', 'cancelled_refund_pending>refunded']);
    expect(state.restoreStock).toHaveBeenCalledWith(expect.objectContaining({ bookingId, reason: 'refund' }));
  });

  it('refunds a card deposit that is the only card payment (previously impossible)', async () => {
    state.intents = { pi_deposit: intent(2000) };
    const result = await refundBookingCardPayments({
      booking: { ...baseBooking, status: 'deposit_paid', stripePiId: null, stripeDepositPiId: 'pi_deposit' },
      reason: 'Cancelled', actorUserId: admin,
    });
    expect(result).toMatchObject({ ok: true, refundedPence: 2000, finalStatus: 'refunded' });
    expect(statusMoves()[0]).toBe('deposit_paid>cancelled_refund_pending');
  });

  it('returns both the balance and the deposit, not only the last payment', async () => {
    state.intents = { pi_balance: intent(7000, 0, 300), pi_deposit: intent(2000, 0, 100) };
    const result = await refundBookingCardPayments({
      booking: { ...baseBooking, stripeDepositPiId: 'pi_deposit' }, reason: 'Cancelled', actorUserId: admin,
    });
    expect(result).toMatchObject({ ok: true, refundedPence: 9000, finalStatus: 'refunded' });
    expect(sentTo()).toEqual([['pi_balance', undefined], ['pi_deposit', undefined]]);
  });

  it('finds payments recorded only in the ledger (an extra payment link)', async () => {
    state.intents = { pi_balance: intent(5000, 0, 300), pi_link: intent(1500, 0, 400) };
    state.eventRows = [{ paymentIntentId: 'pi_link' }];
    expect(await refundBookingCardPayments({ booking: baseBooking, reason: 'Cancelled', actorUserId: admin }))
      .toMatchObject({ ok: true, refundedPence: 6500 });
  });

  it('skips a payment id Stripe no longer knows instead of blocking the refund', async () => {
    state.missingIntents.add('pi_gone');
    const result = await refundBookingCardPayments({ booking: { ...baseBooking, stripeDepositPiId: 'pi_gone' }, reason: 'Cancelled', actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 9000 });
  });

  it('lets a job be refunded while the driver is travelling or working', async () => {
    for (const status of ['driver_assigned', 'en_route', 'arrived', 'in_progress']) {
      state.intents = { pi_balance: intent(9000, 0, 200) };
      state.stripeRefunds = {};
      const result = await refundBookingCardPayments({ booking: { ...baseBooking, status }, reason: 'Van broke down', actorUserId: admin });
      expect(result, status).toMatchObject({ ok: true, finalStatus: 'refunded', jobCancelled: true });
    }
  });

  it('is safe to repeat: a second "refund everything" sends nothing', async () => {
    await refundBookingCardPayments({ booking: baseBooking, reason: 'Once', actorUserId: admin });
    const again = await refundBookingCardPayments({ booking: { ...baseBooking, status: 'refunded' }, reason: 'Twice', actorUserId: admin });
    expect(again).toMatchObject({ ok: true, refundedPence: 0, totalRefundedPence: 9000, finalStatus: 'refunded' });
    expect(state.createRefund).toHaveBeenCalledTimes(1);
  });

  it('returns money still held on a booking that was marked refunded by hand', async () => {
    const result = await refundBookingCardPayments({ booking: { ...baseBooking, status: 'refunded' }, reason: 'Never sent', actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 9000, finalStatus: 'refunded', jobCancelled: false });
    expect(state.override).not.toHaveBeenCalled();
  });

  it('finishes a booking stuck in "refund pending" by refunding what is left', async () => {
    state.intents = { pi_balance: intent(7000, 7000, 300), pi_deposit: intent(2000, 0, 100) };
    const result = await refundBookingCardPayments({
      booking: { ...baseBooking, status: 'cancelled_refund_pending', stripeDepositPiId: 'pi_deposit' }, reason: 'Finish', actorUserId: admin,
    });
    expect(result).toMatchObject({ ok: true, refundedPence: 2000, totalRefundedPence: 9000, finalStatus: 'refunded', jobCancelled: true });
    expect(statusMoves()).toEqual(['cancelled_refund_pending>refunded']);
  });

  it('closes a booking whose money was already returned in Stripe, without a second refund', async () => {
    state.intents = { pi_balance: intent(9000, 9000, 200) };
    state.stripeRefunds = { pi_balance: [{ id: 're_dash', amount: 9000, currency: 'gbp', status: 'succeeded', payment_intent: 'pi_balance', metadata: {} }] };
    const result = await refundBookingCardPayments({ booking: baseBooking, reason: 'Sync', actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 0, totalRefundedPence: 9000, finalStatus: 'refunded' });
    expect(state.createRefund).not.toHaveBeenCalled();
    expect(state.recordRefund).toHaveBeenCalledWith(expect.objectContaining({ refund: expect.objectContaining({ id: 're_dash' }) }));
  });
});

describe('refundBookingCardPayments: an amount', () => {
  it('refunds part of a payment and marks the cancelled booking partially refunded', async () => {
    const result = await refundBookingCardPayments({ booking: baseBooking, reason: 'Keep callout fee', amountPence: 6000, requestId: press, actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 6000, remainingRefundablePence: 3000, finalStatus: 'refunded_partial' });
    expect(state.createRefund).toHaveBeenCalledWith('pi_balance', 60, 'Keep callout fee',
      `tyrerescue:refund:${bookingId}:pi_balance:req:${press}`, { requestId: press });
  });

  it('does not send the amount again when the same press is repeated (lost reply, double tap)', async () => {
    const done = { ...baseBooking, status: 'completed' };
    await refundBookingCardPayments({ booking: done, reason: 'Goodwill', amountPence: 2000, requestId: press, actorUserId: admin });
    const again = await refundBookingCardPayments({ booking: { ...done, status: 'refunded_partial', completedAt: new Date() }, reason: 'Goodwill', amountPence: 2000, requestId: press, actorUserId: admin });
    expect(again).toMatchObject({ ok: true, refundedPence: 0, totalRefundedPence: 2000 });
    expect(state.createRefund).toHaveBeenCalledTimes(1);
    expect(state.intents.pi_balance.refunded).toBe(2000);
  });

  it('sends a new amount for a new press', async () => {
    const done = { ...baseBooking, status: 'completed' };
    await refundBookingCardPayments({ booking: done, reason: 'Goodwill', amountPence: 2000, requestId: press, actorUserId: admin });
    await refundBookingCardPayments({ booking: { ...done, status: 'refunded_partial', completedAt: new Date() }, reason: 'More', amountPence: 2000, requestId: 'bbbbbbbb-2222-4222-8222-222222222222', actorUserId: admin });
    expect(state.intents.pi_balance.refunded).toBe(4000);
  });

  it('after a part failure, pressing again sends only the rest, never the whole amount twice', async () => {
    state.intents = { pi_small: intent(2000, 0, 300), pi_large: intent(10000, 0, 100) };
    state.eventRows = [{ paymentIntentId: 'pi_small' }, { paymentIntentId: 'pi_large' }];
    const booking = { ...baseBooking, stripePiId: null };
    state.failRefundFor.add('pi_large');
    const first = await refundBookingCardPayments({ booking, reason: 'Half', amountPence: 5000, requestId: press, actorUserId: admin });
    expect(first).toMatchObject({ ok: false, status: 502 });
    expect(first.ok === false && first.error).toContain('£20.00 was refunded but £30.00 was not');
    expect(statusMoves()).toEqual(['paid>cancelled_refund_pending']);
    // The job is off already, so the driver is told now, not after the retry.
    expect(state.driverRemoved).toHaveBeenCalledWith(expect.objectContaining({ driverId: 'driver-1', kind: 'refunded' }));

    state.failRefundFor.clear();
    const second = await refundBookingCardPayments({ booking: { ...booking, status: 'cancelled_refund_pending' }, reason: 'Half', amountPence: 5000, requestId: press, actorUserId: admin });
    expect(second).toMatchObject({ ok: true, refundedPence: 3000, totalRefundedPence: 5000, finalStatus: 'refunded_partial' });
    // First press: £20 sent, £30 refused. Second press: only the refused £30.
    expect(sentTo()).toEqual([['pi_small', 20], ['pi_large', 30], ['pi_large', 30]]);
    expect(state.intents.pi_small.refunded).toBe(2000);
    expect(state.intents.pi_large.refunded).toBe(3000);
  });

  it('treats a refund that timed out but went through as done, not as "nothing refunded"', async () => {
    state.timeoutAfterAcceptFor.add('pi_balance');
    const result = await refundBookingCardPayments({ booking: baseBooking, reason: 'Timeout', amountPence: 4000, requestId: press, actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 4000, finalStatus: 'refunded_partial' });
    expect(statusMoves()).toEqual(['paid>cancelled_refund_pending', 'cancelled_refund_pending>refunded_partial']);
  });

  it('refuses more than is left, before touching the booking or Stripe', async () => {
    state.intents = { pi_balance: intent(9000, 4000, 200) };
    const result = await refundBookingCardPayments({ booking: baseBooking, reason: 'Too much', amountPence: 6000, requestId: press, actorUserId: admin });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(result.ok === false && result.error).toContain('£50.00');
    expect(state.override).not.toHaveBeenCalled();
    expect(state.createRefund).not.toHaveBeenCalled();
  });
});

describe('refundBookingCardPayments: status and stock', () => {
  it('keeps a completed job on record and never returns its fitted tyres to stock', async () => {
    const result = await refundBookingCardPayments({ booking: { ...baseBooking, status: 'completed' }, reason: 'Goodwill', amountPence: 2000, requestId: press, actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 2000, finalStatus: 'refunded_partial', jobCancelled: false });
    expect(statusMoves()).toEqual(['completed>refunded_partial']);
    expect(state.restoreStock).not.toHaveBeenCalled();
  });

  it('recognises a completed job from its history when no completion time was saved', async () => {
    state.intents = { pi_balance: intent(9000, 2000, 200) };
    state.historyRows = [{ id: 'h1' }];
    const result = await refundBookingCardPayments({ booking: { ...baseBooking, status: 'refunded_partial' }, reason: 'Rest', actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 7000, finalStatus: 'refunded_partial', jobCancelled: false });
    expect(state.restoreStock).not.toHaveBeenCalled();
    expect(state.override).not.toHaveBeenCalled();
  });

  it('closes a cancelled, part-refunded booking as refunded once the rest goes back', async () => {
    state.intents = { pi_balance: intent(9000, 2000, 200) };
    const result = await refundBookingCardPayments({ booking: { ...baseBooking, status: 'refunded_partial' }, reason: 'Rest', actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 7000, finalStatus: 'refunded', jobCancelled: false });
    expect(statusMoves()).toEqual(['refunded_partial>refunded']);
  });

  it('reports the status the booking really has when something else moved it first', async () => {
    state.casResult = [true, false];
    state.bookingRows = [{ status: 'refunded' }];
    const result = await refundBookingCardPayments({ booking: baseBooking, reason: 'Race', amountPence: 1000, requestId: press, actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 1000, finalStatus: 'refunded' });
  });

  it('says so when no card payment was taken', async () => {
    state.intents = {};
    const result = await refundBookingCardPayments({ booking: { ...baseBooking, stripePiId: null }, reason: 'Cash job', actorUserId: admin });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(state.override).not.toHaveBeenCalled();
  });

  it('ignores an unpaid payment intent on the booking', async () => {
    state.intents = { pi_balance: { ...intent(9000), status: 'requires_payment_method' } };
    expect(await refundBookingCardPayments({ booking: baseBooking, reason: 'x', actorUserId: admin })).toMatchObject({ ok: false, status: 400 });
  });

  it('rejects statuses that hold no payment', async () => {
    for (const status of ['awaiting_payment', 'cancelled', 'draft']) {
      expect(await refundBookingCardPayments({ booking: { ...baseBooking, status }, reason: 'x', actorUserId: admin }))
        .toMatchObject({ ok: false, status: 400 });
    }
    expect(state.createRefund).not.toHaveBeenCalled();
  });

  it('does not call Stripe when the booking changed underneath the request', async () => {
    state.casResult = [false];
    const result = await refundBookingCardPayments({ booking: baseBooking, reason: 'Race', actorUserId: admin });
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(state.createRefund).not.toHaveBeenCalled();
  });

  it('puts the booking back when Stripe refuses and nothing was refunded', async () => {
    state.failRefundFor.add('pi_balance');
    const result = await refundBookingCardPayments({ booking: { ...baseBooking, status: 'driver_assigned' }, reason: 'Fail', actorUserId: admin });
    expect(result).toMatchObject({ ok: false, status: 502 });
    expect(statusMoves()).toEqual(['driver_assigned>cancelled_refund_pending', 'cancelled_refund_pending>driver_assigned']);
    expect(state.restoreStock).not.toHaveBeenCalled();
    expect(state.driverRemoved).not.toHaveBeenCalled();
  });

  it('leaves the booking pending when only part of "everything" went through', async () => {
    state.intents = { pi_balance: intent(7000, 0, 300), pi_deposit: intent(2000, 0, 100) };
    state.failRefundFor.add('pi_deposit');
    const result = await refundBookingCardPayments({ booking: { ...baseBooking, stripeDepositPiId: 'pi_deposit' }, reason: 'Half', actorUserId: admin });
    expect(result).toMatchObject({ ok: false, status: 502 });
    expect(result.ok === false && result.error).toContain('£70.00 was refunded but £20.00 was not');
    expect(statusMoves()).toEqual(['paid>cancelled_refund_pending']);
  });

  it('still reports success when the refund is issued but saving its record fails', async () => {
    state.recordRefund.mockRejectedValueOnce(new Error('isolated: database write failed'));
    const result = await refundBookingCardPayments({ booking: baseBooking, reason: 'Record fails', actorUserId: admin });
    expect(result).toMatchObject({ ok: true, refundedPence: 9000, finalStatus: 'refunded' });
    // The sync that follows writes the record that failed to save.
    expect(state.recordRefund.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('applyRefundMadeInStripe (charge.refunded)', () => {
  const charge = (pi: string | null, refunded: number) => ({ payment_intent: pi, amount_refunded: refunded }) as never;
  const liveBooking = { ...baseBooking, status: 'driver_assigned', updatedAt: new Date() };
  const dashboardRefund = (amount: number): FakeRefund[] => [{ id: 're_dash', amount, currency: 'gbp', status: 'succeeded', payment_intent: 'pi_balance', metadata: {} }];
  const appRefund = (amount: number): FakeRefund[] => [{ ...dashboardRefund(amount)[0], id: 're_app', metadata: { reason: 'Customer cancelled' } }];

  it('ignores a refund for a payment that belongs to no booking', async () => {
    expect(await applyRefundMadeInStripe(charge('pi_unknown', 500))).toBe('no_booking');
    expect(await applyRefundMadeInStripe(charge(null, 500))).toBe('no_booking');
    expect(state.recordRefund).not.toHaveBeenCalled();
  });

  it('closes a booking fully refunded in the Stripe dashboard and tells staff and driver', async () => {
    state.bookingRows = [liveBooking];
    state.intents = { pi_balance: intent(9000, 9000, 200) };
    state.stripeRefunds = { pi_balance: dashboardRefund(9000) };
    expect(await applyRefundMadeInStripe(charge('pi_balance', 9000))).toBe('booking_refunded');
    expect(state.recordRefund).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: null, source: 'stripe_webhook' }));
    expect(statusMoves()).toEqual(['driver_assigned>refunded']);
    expect(state.override.mock.calls[0][0].actorUserId).toBeNull();
    expect(state.restoreStock).toHaveBeenCalled();
    expect(state.adminNotification).toHaveBeenCalledWith(expect.objectContaining({ severity: 'critical' }));
    expect(state.driverRemoved).toHaveBeenCalledWith(expect.objectContaining({ driverId: 'driver-1', kind: 'refunded' }));
  });

  it('alerts staff instead of closing a job when the driver is already on site', async () => {
    for (const status of ['arrived', 'in_progress']) {
      vi.clearAllMocks();
      state.bookingRows = [{ ...liveBooking, status }];
      state.intents = { pi_balance: intent(9000, 9000, 200) };
      state.stripeRefunds = { pi_balance: dashboardRefund(9000) };
      expect(await applyRefundMadeInStripe(charge('pi_balance', 9000)), status).toBe('staff_alerted');
      expect(state.override).not.toHaveBeenCalled();
      expect(state.restoreStock).not.toHaveBeenCalled();
      expect(state.driverRemoved).not.toHaveBeenCalled();
      expect(state.adminNotification).toHaveBeenCalledWith(expect.objectContaining({ severity: 'critical' }));
    }
  });

  it('records a part refund, alerts staff and keeps the job on', async () => {
    state.bookingRows = [liveBooking];
    state.intents = { pi_balance: intent(9000, 2000, 200) };
    state.stripeRefunds = { pi_balance: dashboardRefund(2000) };
    expect(await applyRefundMadeInStripe(charge('pi_balance', 2000))).toBe('staff_alerted');
    expect(state.override).not.toHaveBeenCalled();
    expect(state.adminNotification).toHaveBeenCalledTimes(1);
    expect(state.driverRemoved).not.toHaveBeenCalled();
  });

  it('leaves a refund this app issued to the request that issued it, without writing a second record', async () => {
    for (const status of ['cancelled_refund_pending', 'completed', 'refunded_partial']) {
      vi.clearAllMocks();
      state.bookingRows = [{ ...liveBooking, status, updatedAt: new Date(0) }];
      state.intents = { pi_balance: intent(9000, 9000, 200) };
      state.stripeRefunds = { pi_balance: appRefund(9000) };
      expect(await applyRefundMadeInStripe(charge('pi_balance', 9000)), status).toBe('recorded');
      expect(state.recordRefund).not.toHaveBeenCalled();
      expect(state.override).not.toHaveBeenCalled();
      expect(state.adminNotification).not.toHaveBeenCalled();
      expect(state.driverRemoved).not.toHaveBeenCalled();
    }
  });

  it('judges by the newest refund, so an old dashboard refund does not taint a later in-app one', async () => {
    state.bookingRows = [{ ...liveBooking, status: 'completed' }];
    state.stripeRefunds = { pi_balance: [...dashboardRefund(1000), ...appRefund(500)] };
    expect(await applyRefundMadeInStripe(charge('pi_balance', 1500))).toBe('recorded');
    expect(state.override).not.toHaveBeenCalled();
  });

  it('flags a completed job refunded in the dashboard and leaves its stock alone', async () => {
    state.bookingRows = [{ ...liveBooking, status: 'completed' }];
    state.stripeRefunds = { pi_balance: dashboardRefund(1000) };
    expect(await applyRefundMadeInStripe(charge('pi_balance', 1000))).toBe('job_marked_refunded');
    expect(statusMoves()).toEqual(['completed>refunded_partial']);
    expect(state.restoreStock).not.toHaveBeenCalled();
  });
});
