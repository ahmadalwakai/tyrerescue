import { describe, expect, it } from 'vitest';
import type { PaymentEvent } from '@/lib/db';
import { buildPaymentSummary, collectedInWindow, type LegacyPaymentRow, type PaymentBookingInput } from '@/lib/payments/payment-summary';

const booking: PaymentBookingInput = {
  id: '55555555-5555-4555-8555-555555555555',
  refNumber: 'TR-DAY-TEST',
  status: 'completed',
  paymentType: 'card',
  totalAmount: '150.00',
  depositAmountPence: null,
  remainingBalancePence: null,
  depositPaidAt: null,
  stripePiId: null,
};

// 16 December 2026 in London is 00:00Z to 24:00Z (GMT).
const from = new Date('2026-12-16T00:00:00Z');
const to = new Date('2026-12-17T00:00:00Z');

let sequence = 0;
function event(overrides: Partial<PaymentEvent>, at: string): PaymentEvent {
  sequence += 1;
  const time = new Date(at);
  return {
    id: `event-${sequence}`, bookingId: booking.id, bookingRef: booking.refNumber, eventType: 'link_sent',
    paymentMethod: null, paidVia: null, linkStatus: null, amountPence: null, currency: 'gbp',
    stripeSessionId: null, stripePaymentIntentId: null, stripeCheckoutUrl: null, source: 'admin', status: null,
    metadata: null, occurredAt: time, expiresAt: null, createdAt: time, updatedAt: time, ...overrides,
  };
}

const card = (amountPence: number, at: string, pi = `pi_${at}`) => event({
  eventType: 'payment_succeeded', paymentMethod: 'card_link', paidVia: 'payment_link', amountPence,
  stripePaymentIntentId: pi, source: 'stripe_webhook', status: 'succeeded',
}, at);
const cash = (amountPence: number, at: string) =>
  event({ eventType: 'cash_confirmed', paymentMethod: 'cash', paidVia: 'cash', amountPence, status: 'succeeded' }, at);
const refund = (amountPence: number, at: string) =>
  event({ eventType: 'refund_succeeded', amountPence, status: 'succeeded', metadata: { stripeRefundId: `re_${at}` } }, at);

describe('the money a booking brought in on one day', () => {
  it('counts only the payments timed inside the day', () => {
    const events = [card(5000, '2026-12-15T23:59:00Z'), cash(10000, '2026-12-16T10:00:00Z')];
    expect(collectedInWindow(booking, events, [], from, to)).toEqual({ collectedPence: 10000, refundedPence: 0, payments: 1 });
  });

  it('keeps a refund paid out that day apart, and ignores links that were only sent', () => {
    const events = [event({ eventType: 'link_sent', amountPence: 15000 }, '2026-12-16T09:00:00Z'),
      card(15000, '2026-12-16T09:30:00Z'), refund(2000, '2026-12-16T11:00:00Z')];
    expect(collectedInWindow(booking, events, [], from, to)).toEqual({ collectedPence: 15000, refundedPence: 2000, payments: 1 });
  });

  it('agrees with the booking\'s own paid figure on a single-day booking', () => {
    const events = [card(9000, '2026-12-16T09:30:00Z'), cash(6000, '2026-12-16T15:00:00Z')];
    const day = collectedInWindow(booking, events, [], from, to);
    expect(day.collectedPence).toBe(buildPaymentSummary(booking, events).paidPence);
  });

  it('counts an older Stripe row once, and not again when the ledger has the same payment', () => {
    const legacy: LegacyPaymentRow = {
      id: 'legacy-1', bookingId: booking.id, stripePiId: 'pi_legacy', amount: '150.00', currency: 'gbp',
      status: 'succeeded', stripePayload: null,
      createdAt: new Date('2026-12-16T12:00:00Z'), updatedAt: new Date('2026-12-16T12:00:00Z'),
    } as LegacyPaymentRow;
    expect(collectedInWindow(booking, [], [legacy], from, to)).toEqual({ collectedPence: 15000, refundedPence: 0, payments: 1 });
    const same = card(15000, '2026-12-16T12:00:00Z', 'pi_legacy');
    expect(collectedInWindow(booking, [same], [legacy], from, to)).toEqual({ collectedPence: 15000, refundedPence: 0, payments: 1 });
  });

  it('counts a balance paid by link once, even when the older payments row reads it as a deposit', () => {
    const deposited: PaymentBookingInput = { ...booking, depositAmountPence: 5000 };
    const legacy = {
      id: 'legacy-2', bookingId: booking.id, stripePiId: 'pi_balance', amount: '50.00', currency: 'gbp',
      status: 'succeeded', stripePayload: null,
      createdAt: new Date('2026-12-16T13:00:00Z'), updatedAt: new Date('2026-12-16T13:00:00Z'),
    } as LegacyPaymentRow;
    const balance = card(5000, '2026-12-16T13:00:00Z', 'pi_balance');
    expect(collectedInWindow(deposited, [balance], [legacy], from, to)).toEqual({ collectedPence: 5000, refundedPence: 0, payments: 1 });
  });
});
