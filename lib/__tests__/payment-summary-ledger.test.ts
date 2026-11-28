import { describe, expect, it } from 'vitest';
import type { PaymentEvent } from '@/lib/db';
import { buildPaymentSummary, type PaymentBookingInput } from '@/lib/payments/payment-summary';

const booking: PaymentBookingInput = {
  id: '44444444-4444-4444-8444-444444444444',
  refNumber: 'TR-LEDGER-TEST',
  status: 'completed',
  paymentType: 'cash',
  totalAmount: '120.00',
  depositAmountPence: null,
  remainingBalancePence: null,
  depositPaidAt: null,
  stripePiId: null,
};

let sequence = 0;
function event(overrides: Partial<PaymentEvent>, minute: number): PaymentEvent {
  const at = new Date(Date.UTC(2026, 9, 25, 10, minute));
  sequence += 1;
  return {
    id: `event-${sequence}`,
    bookingId: booking.id,
    bookingRef: booking.refNumber,
    eventType: 'link_sent',
    paymentMethod: null,
    paidVia: null,
    linkStatus: null,
    amountPence: null,
    currency: 'gbp',
    stripeSessionId: null,
    stripePaymentIntentId: null,
    stripeCheckoutUrl: null,
    source: 'admin',
    status: null,
    metadata: null,
    occurredAt: at,
    expiresAt: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

const cash = (amountPence: number | null, minute: number) =>
  event({ eventType: 'cash_confirmed', paymentMethod: 'cash', paidVia: 'cash', amountPence, status: 'succeeded' }, minute);

const cardPaid = (minute: number) => event({
  eventType: 'payment_succeeded', paymentMethod: 'card_link', paidVia: 'payment_link',
  amountPence: 12000, stripePaymentIntentId: 'pi_paid', source: 'stripe_webhook', status: 'succeeded',
}, minute);

const refund = (amountPence: number, minute: number, status: 'succeeded' | 'pending' = 'succeeded') => event({
  eventType: status === 'succeeded' ? 'refund_succeeded' : 'refund_created', amountPence,
  stripePaymentIntentId: 'pi_paid', status, metadata: { stripeRefundId: `re_${minute}` },
}, minute);

describe('manual receipts', () => {
  it('adds up every cash receipt instead of keeping only the latest one', () => {
    const summary = buildPaymentSummary(booking, [cash(5000, 1), cash(7000, 2)]);
    expect(summary).toMatchObject({ state: 'paid', reason: 'cash_confirmed', paidPence: 12000, amountToCollectPence: 0 });
  });

  it('keeps a manual confirmation as settling the booking (amount-aware states come with the ledger)', () => {
    const summary = buildPaymentSummary(booking, [cash(5000, 1)]);
    expect(summary).toMatchObject({ state: 'paid', reason: 'cash_confirmed', paidPence: 5000, amountToCollectPence: 0 });
  });

  it('still treats a full manual confirmation as paid', () => {
    const manual = event({ eventType: 'manual_paid', paymentMethod: 'manual', paidVia: 'manual', amountPence: 12000, status: 'succeeded' }, 1);
    expect(buildPaymentSummary(booking, [manual])).toMatchObject({ state: 'paid', reason: 'manual_paid', paidVia: 'manual' });
  });
});

describe('refunds reduce what was paid', () => {
  const card = { ...booking, paymentType: 'full', stripePiId: 'pi_paid' };

  it('never shows a fully refunded booking as paid or asks to collect again', () => {
    const summary = buildPaymentSummary(card, [cardPaid(1), refund(12000, 2)]);
    expect(summary).toMatchObject({
      state: 'needs_checking',
      reason: 'refunded',
      label: 'Refunded',
      amountToCollectPence: 0,
      paidPence: null,
      refundedPence: 12000,
    });
  });

  it('reports a partial refund with the net amount paid', () => {
    const summary = buildPaymentSummary(card, [cardPaid(1), refund(2000, 2)]);
    expect(summary).toMatchObject({ state: 'needs_checking', reason: 'partially_refunded', paidPence: 10000, refundedPence: 2000 });
  });

  it('ignores a refund Stripe has not completed yet', () => {
    const summary = buildPaymentSummary(card, [cardPaid(1), refund(12000, 2, 'pending')]);
    expect(summary).toMatchObject({ state: 'paid', paidPence: 12000, refundedPence: null });
  });
});

describe('the newest link outcome wins', () => {
  const linkBooking = { ...booking, status: 'awaiting_payment', paymentType: 'full' };

  it('shows a new link sent after a failed attempt as pending, not failed', () => {
    const summary = buildPaymentSummary(linkBooking, [
      event({ eventType: 'payment_failed', status: 'failed', amountPence: 12000 }, 1),
      event({ eventType: 'link_sent', stripeSessionId: 'cs_new', amountPence: 12000 }, 2),
    ]);
    expect(summary).toMatchObject({ state: 'pending', reason: 'link_sent_waiting', linkStatus: 'sent' });
  });

  it('shows a new link created after an expired one as pending', () => {
    const summary = buildPaymentSummary(linkBooking, [
      event({ eventType: 'link_expired', stripeSessionId: 'cs_old', status: 'expired' }, 1),
      event({ eventType: 'link_created', stripeSessionId: 'cs_new', amountPence: 12000 }, 2),
    ]);
    expect(summary).toMatchObject({ state: 'pending', linkStatus: 'created' });
  });

  it('still reports the latest attempt when it is the failure', () => {
    const summary = buildPaymentSummary(linkBooking, [
      event({ eventType: 'link_sent', stripeSessionId: 'cs_one', amountPence: 12000 }, 1),
      event({ eventType: 'payment_failed', status: 'failed', amountPence: 12000 }, 2),
    ]);
    expect(summary).toMatchObject({ state: 'failed', reason: 'link_failed', linkStatus: 'failed' });
  });
});
