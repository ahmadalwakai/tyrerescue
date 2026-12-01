import { NextRequest, NextResponse } from 'next/server';
import type Stripe from 'stripe';
import { constructWebhookEvent, stripe } from '@/lib/stripe';
import {
  checkoutAndIntentAgree,
  stripePaymentIdentity,
  stripeObjectId,
  STRIPE_WEBHOOK_EVENTS,
} from '@/lib/payments/stripe-webhook';
import { persistStripeWebhook, type VerifiedStripePayment } from '@/lib/payments/stripe-webhook-store';
import { applyRefundMadeInStripe } from '@/lib/payments/booking-refund';
import {
  alertPaymentNeedsReview,
  notifySuccessfulPayment,
  settleStockAfterPayment,
} from '@/lib/payments/payment-success-notifications';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/** Verify raw bytes before parsing or accessing any booking/payment state. */
export async function POST(request: NextRequest) {
  if (!process.env.STRIPE_WEBHOOK_SECRET || !process.env.STRIPE_SECRET_KEY) {
    console.error('[stripe-webhook] server Stripe configuration is incomplete');
    return NextResponse.json({ error: 'Webhook unavailable' }, { status: 503 });
  }
  const signature = request.headers.get('stripe-signature');
  if (!signature) return NextResponse.json({ error: 'Missing stripe-signature header' }, { status: 400 });
  let event: Stripe.Event;
  try {
    event = constructWebhookEvent(await request.text(), signature);
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }
  if (!(STRIPE_WEBHOOK_EVENTS as readonly string[]).includes(event.type)) {
    return NextResponse.json({ received: true, ignored: true });
  }
  // A live destination must never apply sandbox payment evidence, or vice versa.
  const configuredLiveMode = process.env.STRIPE_SECRET_KEY?.trim().replace(/^["']|["']$/g, '').startsWith('sk_live_');
  if (configuredLiveMode !== event.livemode) {
    return NextResponse.json({ received: true, ignored: true });
  }
  try {
    if (event.type === 'charge.refunded') {
      const outcome = await applyRefundMadeInStripe(event.data.object as Stripe.Charge);
      return NextResponse.json({ received: true, refund: outcome });
    }
    const verified = await verifiedPaymentEvent(event);
    if (!verified) return NextResponse.json({ received: true, ignored: true });
    const saved = await persistStripeWebhook(verified);
    if (saved.state === 'ignored' || saved.state === 'needs_checking') {
      console.warn('[stripe-webhook] event requires no fulfillment', { eventId: event.id, reason: saved.reason });
      if (saved.state === 'needs_checking' && verified.outcome === 'succeeded') {
        await alertPaymentNeedsReview({
          bookingId: saved.bookingId,
          refNumber: verified.payment.refNumber,
          amountPence: verified.payment.amountPence,
          reason: saved.reason,
        });
      }
      return NextResponse.json({ received: true, ignored: saved.state === 'ignored' });
    }
    if (verified.outcome === 'succeeded') {
      // Notify before touching stock. The payment is already saved, so a
      // redelivered event reads as `duplicate`; if notifications waited for
      // the stock step, a failed first attempt would never alert anyone.
      await notifySuccessfulPayment(verified.payment, saved.state === 'applied').catch(() => {
        console.error('[stripe-webhook] payment saved; notification delivery failed');
      });
      // Idempotent: a redelivery after a transient failure completes inventory.
      // A real shortfall alerts staff instead of failing the event forever.
      const stock = await settleStockAfterPayment({
        bookingId: verified.payment.bookingId,
        refNumber: verified.payment.refNumber,
        actor: 'webhook',
        note: `Stripe webhook: ${verified.payment.paymentIntentId}`,
      });
      if (stock.retry) throw new Error('Inventory commitment requires retry');
    }
    return NextResponse.json({ received: true });
  } catch (error) {
    // Returning 5xx is essential: Stripe must retry transient database/API errors.
    // Never log an SDK error object: request/response details may contain secrets.
    console.error('[stripe-webhook] processing failed', {
      eventId: event.id,
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
}

async function verifiedPaymentEvent(event: Stripe.Event): Promise<VerifiedStripePayment | null> {
  const base = { eventId: event.id, eventType: event.type, createdAt: new Date(event.created * 1000) };
  if (event.type.startsWith('checkout.session.')) {
    const session = event.data.object as Stripe.Checkout.Session;
    const payment = stripePaymentIdentity(session);
    if (!payment || session.mode !== 'payment') return null;
    if (event.type === 'checkout.session.expired') {
      if (session.status !== 'expired' || session.payment_status === 'paid') return null;
      return { ...base, payment, outcome: 'expired', expiresAt: session.expires_at ? new Date(session.expires_at * 1000) : null };
    }
    if (event.type === 'checkout.session.async_payment_failed') {
      if (!payment.paymentIntentId || session.payment_status === 'paid') return null;
      const latest = await stripe.paymentIntents.retrieve(payment.paymentIntentId);
      const intentIdentity = stripePaymentIdentity(latest, session.id);
      if (!intentIdentity || !checkoutAndIntentAgree(payment, intentIdentity) || latest.status === 'succeeded') return null;
      return { ...base, payment, outcome: 'failed', errorCode: latest.last_payment_error?.code };
    }
    // Checkout completion can precede settlement for delayed payment methods.
    if (session.payment_status !== 'paid' || session.status !== 'complete' || !payment.paymentIntentId) return null;
    const intent = await stripe.paymentIntents.retrieve(payment.paymentIntentId);
    const intentIdentity = stripePaymentIdentity(intent, session.id);
    if (!intentIdentity || !checkoutAndIntentAgree(payment, intentIdentity)
      || intent.status !== 'succeeded' || intent.amount_received !== payment.amountPence) return null;
    return { ...base, payment, outcome: 'succeeded' };
  }
  const intent = event.data.object as Stripe.PaymentIntent;
  const payment = stripePaymentIdentity(intent);
  if (!payment) return null;
  const succeeded = event.type === 'payment_intent.succeeded';
  if (succeeded && (intent.status !== 'succeeded' || intent.amount_received !== payment.amountPence)) return null;
  if (!succeeded && intent.status === 'succeeded') return null;
  // Checkout creates its intent after the server saves the session ID. Resolve
  // the Stripe-owned relation so either event order can match that saved ID.
  const sessions = await stripe.checkout.sessions.list({ payment_intent: intent.id, limit: 2 });
  if (sessions.data.length > 1) return null;
  const session = sessions.data[0];
  if (session) {
    const sessionIdentity = stripePaymentIdentity(session);
    if (!sessionIdentity || stripeObjectId(session.payment_intent) !== intent.id
      || !checkoutAndIntentAgree(sessionIdentity, payment)) return null;
    payment.sessionId = session.id;
  }
  return { ...base, payment, outcome: succeeded ? 'succeeded' : 'failed', errorCode: intent.last_payment_error?.code };
}
