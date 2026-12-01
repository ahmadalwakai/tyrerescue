import type Stripe from 'stripe';
import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { db, bookings, bookingStatusHistory } from '@/lib/db';
import { paymentEvents, payments } from '@/lib/db/schema';
import { createRefund, stripe } from '@/lib/stripe';
import { overrideBookingStatus } from '@/lib/bookings/admin-status-guards';
import { restoreBookingStock } from '@/lib/inventory/stock-service';
import { notifyDriverJobRemoved } from '@/lib/bookings/job-change-notifications';
import { createAdminNotification } from '@/lib/notifications';
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';
import { fullRefundIdempotencyKey, recordStripeRefund } from './refund-record';

/**
 * Refunds for a booking's card payments.
 *
 * A booking can hold more than one card payment (a deposit and a balance, or
 * an extra payment link), and money may already have gone back through the
 * Stripe dashboard. So the amount that can still be refunded is read from
 * Stripe for every card payment the booking has, not from one column on the
 * booking. The previous code refunded only `bookings.stripe_pi_id`, which left
 * card deposits unrefundable and "fully refunded" bookings holding a deposit.
 */

/** A job that has not been carried out yet. Refunding it cancels it. */
const LIVE_STATUSES = ['paid', 'deposit_paid', 'driver_assigned', 'en_route', 'arrived', 'in_progress'] as const;
/**
 * `refunded` is included for bookings marked refunded by hand before refunds
 * were tied to Stripe: if Stripe still holds their money it can be returned.
 */
const REFUNDABLE_STATUSES = [
  ...LIVE_STATUSES, 'completed', 'cancelled_refund_pending', 'refunded_partial', 'refunded',
] as const;
/**
 * Stages at which a refund made in the Stripe dashboard closes the booking by
 * itself. Once the driver is on site staff decide: the tyre may be fitted.
 */
const AUTO_CLOSE_STATUSES = ['paid', 'deposit_paid', 'driver_assigned', 'en_route'] as const;

function isOneOf(list: readonly string[], status: string): boolean {
  return list.includes(status);
}

/**
 * The optional refund amount a staff screen sends, in pounds. Absent, null or
 * blank means "everything that is left".
 */
export function parseRefundAmountPence(
  value: unknown,
): { ok: true; pence: number | null } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') return { ok: true, pence: null };
  const pounds = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(pounds) || pounds <= 0) {
    return { ok: false, error: 'Refund amount must be a number greater than zero.' };
  }
  const pence = Math.round(pounds * 100);
  if (Math.abs(pounds * 100 - pence) > 1e-6) {
    return { ok: false, error: 'Refund amount cannot have more than two decimal places.' };
  }
  return { ok: true, pence };
}

/** The id a staff screen sends with one press of Refund, or null if unusable. */
export function parseRefundRequestId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : null;
}

export function isRefundableBookingStatus(status: string): boolean {
  return isOneOf(REFUNDABLE_STATUSES, status);
}

export interface RefundableBooking {
  id: string;
  refNumber: string;
  status: string;
  stripePiId: string | null;
  stripeDepositPiId: string | null;
  completedAt?: Date | null;
  driverId?: string | null;
  addressLine?: string | null;
}

export interface CardPayment {
  paymentIntentId: string;
  capturedPence: number;
  refundedPence: number;
  refundablePence: number;
  last4: string | null;
  createdAt: number;
}

export type RefundResult =
  | {
      ok: true;
      /** Returned by this request. Zero when the money had already gone back. */
      refundedPence: number;
      /** Everything refunded on this booking's card payments, including earlier refunds. */
      totalRefundedPence: number;
      remainingRefundablePence: number;
      previousStatus: string;
      finalStatus: string;
      refundIds: string[];
      last4: string | null;
      /** True when this request cancelled a job that had not been carried out. */
      jobCancelled: boolean;
    }
  | { ok: false; status: number; error: string };

function failure(status: number, error: string): RefundResult {
  return { ok: false, status, error };
}

const pounds = (pence: number) => `£${(pence / 100).toFixed(2)}`;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** Every PaymentIntent this booking is known to have been charged through. */
async function cardPaymentIntentIds(booking: RefundableBooking): Promise<string[]> {
  const ids = new Set<string>();
  const add = (value: string | null | undefined) => {
    if (value?.startsWith('pi_')) ids.add(value);
  };
  add(booking.stripePiId);
  add(booking.stripeDepositPiId);

  const paymentRows = await db
    .select({ stripePiId: payments.stripePiId })
    .from(payments)
    .where(and(eq(payments.bookingId, booking.id), inArray(payments.status, ['succeeded', 'paid'])));
  for (const row of paymentRows) add(row.stripePiId);

  const eventRows = await db
    .select({ paymentIntentId: paymentEvents.stripePaymentIntentId })
    .from(paymentEvents)
    .where(and(
      eq(paymentEvents.bookingId, booking.id),
      inArray(paymentEvents.eventType, ['payment_succeeded', 'deposit_succeeded']),
      isNotNull(paymentEvents.stripePaymentIntentId),
    ));
  for (const row of eventRows) add(row.paymentIntentId);

  // A booking paid through a Checkout link may still carry the session id.
  if (booking.stripePiId?.startsWith('cs_')) {
    try {
      const session = await stripe.checkout.sessions.retrieve(booking.stripePiId);
      add(typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id);
    } catch {
      // An expired or unknown session has no payment to refund.
    }
  }
  return [...ids];
}

/** The booking's succeeded card payments with what Stripe says is left to refund. */
export async function loadCardPayments(booking: RefundableBooking): Promise<CardPayment[]> {
  const result: CardPayment[] = [];
  for (const id of await cardPaymentIntentIds(booking)) {
    let intent: Stripe.PaymentIntent;
    try {
      intent = await stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] });
    } catch (error) {
      // One id Stripe no longer knows must not block every refund on the booking.
      if ((error as { code?: string } | null)?.code === 'resource_missing') continue;
      throw error;
    }
    if (intent.status !== 'succeeded') continue;
    const charge = intent.latest_charge && typeof intent.latest_charge === 'object'
      ? (intent.latest_charge as Stripe.Charge)
      : null;
    const capturedPence = charge?.amount_captured ?? intent.amount_received ?? 0;
    const refundedPence = charge?.amount_refunded ?? 0;
    if (capturedPence <= 0) continue;
    result.push({
      paymentIntentId: intent.id,
      capturedPence,
      refundedPence,
      refundablePence: Math.max(0, capturedPence - refundedPence),
      last4: charge?.payment_method_details?.card?.last4 ?? null,
      createdAt: intent.created,
    });
  }
  // Newest first: a balance payment is returned before the deposit under it.
  return result.sort((a, b) => b.createdAt - a.createdAt);
}

function isLiveRefund(refund: Stripe.Refund): boolean {
  return refund.status !== 'failed' && refund.status !== 'canceled';
}

/**
 * Copy refunds Stripe already holds (made here earlier, or in the Stripe
 * dashboard) into the booking's records. Safe to repeat: each refund is keyed
 * by its Stripe id.
 *
 * `madeOutsideApp` is true when the newest refund on any of the payments was
 * not issued by this app (app refunds always carry the staff reason).
 */
export async function recordRefundsFromStripe(params: {
  booking: Pick<RefundableBooking, 'id' | 'refNumber'>;
  cardPayments: Pick<CardPayment, 'paymentIntentId' | 'refundedPence'>[];
  actorUserId: string | null;
  /** Record only refunds this app did not issue; the app records its own. */
  onlyOutsideApp?: boolean;
}): Promise<{ madeOutsideApp: boolean }> {
  let madeOutsideApp = false;
  for (const payment of params.cardPayments) {
    if (payment.refundedPence <= 0) continue;
    const list = await stripe.refunds.list({ payment_intent: payment.paymentIntentId, limit: 100 });
    const refunds = list.data.filter(isLiveRefund);
    // Stripe lists newest first.
    if (refunds[0] && !refunds[0].metadata?.reason) madeOutsideApp = true;
    for (const refund of refunds) {
      const fromApp = Boolean(refund.metadata?.reason);
      if (params.onlyOutsideApp && fromApp) continue;
      await recordStripeRefund({
        booking: params.booking,
        refund,
        reason: refund.metadata?.reason || 'Refund recorded from Stripe',
        actorUserId: params.actorUserId,
        source: params.actorUserId ? 'admin' : 'stripe_webhook',
      });
    }
  }
  return { madeOutsideApp };
}

/** What earlier attempts of the same button press already sent. */
async function refundedForRequest(cardPayments: CardPayment[], requestId: string): Promise<number> {
  let total = 0;
  for (const payment of cardPayments) {
    if (payment.refundedPence <= 0) continue;
    const list = await stripe.refunds.list({ payment_intent: payment.paymentIntentId, limit: 100 });
    for (const refund of list.data) {
      if (isLiveRefund(refund) && refund.metadata?.requestId === requestId) total += refund.amount;
    }
  }
  return total;
}

/** Was the job actually done? A refund must then leave it and its tyres alone. */
async function jobWasCarriedOut(booking: RefundableBooking): Promise<boolean> {
  if (booking.status === 'completed') return true;
  if (booking.status !== 'refunded_partial' && booking.status !== 'refunded') return false;
  if (booking.completedAt) return true;
  // Jobs completed from the admin screens did not always get a completion time.
  const [completed] = await db
    .select({ id: bookingStatusHistory.id })
    .from(bookingStatusHistory)
    .where(and(eq(bookingStatusHistory.bookingId, booking.id), eq(bookingStatusHistory.toStatus, 'completed')))
    .limit(1);
  return Boolean(completed);
}

/**
 * Refund a booking's card payments, fully or by an amount.
 *
 * - A job that has not been done (paid, deposit paid, driver assigned or on
 *   the way, arrived, in progress) is cancelled: it moves to "refund pending"
 *   first so the slot is freed and dispatch stops, then to refunded.
 * - A completed job stays a completed job in the records ("partially
 *   refunded", the existing convention) and its tyres are not returned to
 *   stock.
 * - Every status change is made only if the booking is still in the status
 *   this request read, so a driver or webhook update in between is kept.
 *
 * Repeating a request never sends money twice. "Everything left" is computed
 * from Stripe each time. A request for an amount carries the `requestId` of
 * the button press: what that press has already sent is read back from Stripe
 * and only the rest is sent, so a retry after a lost response or a part
 * failure finishes the same refund instead of starting a second one.
 *
 * The caller sends the notifications (see notifyRefundIssued).
 */
export async function refundBookingCardPayments(params: {
  booking: RefundableBooking;
  reason: string;
  /** Omit to refund everything that is left. */
  amountPence?: number | null;
  /** Identifies one press of Refund on a staff screen. */
  requestId?: string | null;
  actorUserId: string;
}): Promise<RefundResult> {
  const { booking, actorUserId } = params;
  const reason = params.reason.trim();
  const requestId = params.requestId ?? null;
  const previousStatus = booking.status;
  const byAmount = params.amountPence != null;

  if (!isRefundableBookingStatus(previousStatus)) {
    return failure(400, `Cannot refund a booking that is ${previousStatus}.`);
  }

  let cardPayments: CardPayment[];
  let alreadySentForRequest = 0;
  try {
    cardPayments = await loadCardPayments(booking);
    if (byAmount && requestId) alreadySentForRequest = await refundedForRequest(cardPayments, requestId);
  } catch {
    return failure(502, 'Could not read this booking\'s payments from Stripe. Try again.');
  }
  if (cardPayments.length === 0) {
    return failure(400, 'No card payment was taken for this booking, so there is nothing to refund by card.');
  }

  const refundablePence = sum(cardPayments.map((payment) => payment.refundablePence));
  const alreadyRefundedPence = sum(cardPayments.map((payment) => payment.refundedPence));

  if (byAmount && (!Number.isInteger(params.amountPence) || (params.amountPence as number) <= 0)) {
    return failure(400, 'Refund amount must be more than zero.');
  }
  // What this request still has to send.
  const toSendPence = byAmount
    ? Math.max(0, (params.amountPence as number) - alreadySentForRequest)
    : refundablePence;
  if (toSendPence > refundablePence) {
    return failure(400, `Only ${pounds(refundablePence)} is left to refund on this booking.`);
  }
  if (toSendPence === 0 && alreadyRefundedPence === 0) {
    return failure(400, 'There is nothing to refund on this booking.');
  }

  const jobWasDone = await jobWasCarriedOut(booking);
  const isLive = isOneOf(LIVE_STATUSES, previousStatus);

  // Free the slot and stop dispatch before any money moves.
  if (isLive) {
    const moved = await overrideBookingStatus({
      bookingId: booking.id,
      fromStatus: previousStatus,
      toStatus: 'cancelled_refund_pending',
      actorUserId,
      note: `Refund initiated: ${reason}`,
    });
    if (!moved) {
      return failure(409, 'This booking changed while the refund was being started. Refresh and try again.');
    }
  }

  const refundIds: string[] = [];
  let sentPence = 0;
  let remainingToSend = toSendPence;
  let stripeFailed = false;

  for (const payment of cardPayments) {
    if (remainingToSend <= 0) break;
    const amountPence = Math.min(remainingToSend, payment.refundablePence);
    if (amountPence <= 0) continue;
    try {
      let refund: Stripe.Refund;
      if (byAmount) {
        refund = await createRefund(
          payment.paymentIntentId,
          amountPence / 100,
          reason,
          requestId
            ? `tyrerescue:refund:${booking.id}:${payment.paymentIntentId}:req:${requestId}`
            // No press id (older client): at least make an immediate retry safe.
            : `tyrerescue:refund:${booking.id}:${payment.paymentIntentId}:after${payment.refundedPence}:${amountPence}`,
          requestId ? { requestId } : undefined,
        );
      } else {
        const wholePayment = payment.refundedPence === 0;
        refund = await createRefund(
          payment.paymentIntentId,
          wholePayment ? undefined : amountPence / 100,
          reason,
          wholePayment
            ? fullRefundIdempotencyKey(booking.id, payment.paymentIntentId)
            : `tyrerescue:refund:${booking.id}:${payment.paymentIntentId}:rest-after${payment.refundedPence}`,
        );
      }
      refundIds.push(refund.id);
      sentPence += amountPence;
      remainingToSend -= amountPence;
      try {
        await recordStripeRefund({ booking, refund, reason, actorUserId, source: 'admin' });
      } catch {
        // The money has gone back. The record is written by the sync below or
        // the next refund request; never report this as a failed refund.
        console.error('[refund] refund issued; recording it failed', { bookingId: booking.id });
      }
    } catch {
      stripeFailed = true;
      console.error('[refund] Stripe refused or failed a refund', { bookingId: booking.id });
      break;
    }
  }

  // Ask Stripe what actually happened. A request that timed out may have gone
  // through, and a replayed idempotent request sends nothing new.
  let afterPayments: CardPayment[] | null = null;
  try {
    afterPayments = await loadCardPayments(booking);
  } catch {
    console.error('[refund] could not re-read payments after refunding', { bookingId: booking.id });
  }
  const totalRefundedPence = afterPayments
    ? sum(afterPayments.map((payment) => payment.refundedPence))
    : alreadyRefundedPence + sentPence;
  const remainingRefundablePence = afterPayments
    ? sum(afterPayments.map((payment) => payment.refundablePence))
    : refundablePence - sentPence;
  const refundedPence = Math.max(0, totalRefundedPence - alreadyRefundedPence);

  if (stripeFailed) {
    const unsentPence = byAmount
      ? Math.max(0, toSendPence - refundedPence)
      : remainingRefundablePence;
    if (refundedPence === 0) {
      // Nothing went back: put the booking where it was.
      if (isLive) {
        await overrideBookingStatus({
          bookingId: booking.id,
          fromStatus: 'cancelled_refund_pending',
          toStatus: previousStatus,
          actorUserId,
          note: 'Refund failed - status reverted',
        });
      }
      return failure(502, 'The payment provider did not accept the refund. Nothing was refunded.');
    }
    if (unsentPence > 0) {
      // Part went back. The booking stays "refund pending" (the job is off),
      // so the driver is told now; the rest is sent by pressing Refund again.
      await recordRefundsFromStripe({ booking, cardPayments: afterPayments ?? cardPayments, actorUserId })
        .catch(() => null);
      if (isLive) {
        await notifyDriverJobRemoved({
          driverId: booking.driverId,
          bookingId: booking.id,
          refNumber: booking.refNumber,
          addressLine: booking.addressLine,
          kind: 'refunded',
          reason,
          email: true,
        });
      }
      return failure(
        502,
        `${pounds(refundedPence)} was refunded but ${pounds(unsentPence)} was not. Press Refund again to send the rest.`,
      );
    }
    // The failed call had in fact gone through: carry on as a success.
  }

  // Bring in anything Stripe holds that the records do not (dashboard refunds,
  // or a refund whose record failed to save above).
  try {
    await recordRefundsFromStripe({ booking, cardPayments: afterPayments ?? cardPayments, actorUserId });
  } catch {
    console.error('[refund] could not sync Stripe refunds into the records', { bookingId: booking.id });
  }

  const targetStatus = previousStatus === 'refunded'
    ? 'refunded'
    : jobWasDone
      ? 'refunded_partial'
      : remainingRefundablePence === 0 ? 'refunded' : 'refunded_partial';
  const fromStatus = isLive ? 'cancelled_refund_pending' : previousStatus;
  let finalStatus = targetStatus;

  if (fromStatus !== targetStatus) {
    const moved = await overrideBookingStatus({
      bookingId: booking.id,
      fromStatus,
      toStatus: targetStatus,
      actorUserId,
      note: refundIds.length
        ? `Refund completed: ${refundIds.join(', ')}`
        : 'Refund already made in Stripe; booking status updated',
    });
    if (!moved) {
      // Something else moved the booking first (the Stripe webhook closing the
      // same refund, for instance). Report what it really is.
      const [current] = await db.select({ status: bookings.status }).from(bookings)
        .where(eq(bookings.id, booking.id)).limit(1);
      finalStatus = current?.status ?? fromStatus;
      if (!['refunded', 'refunded_partial'].includes(finalStatus)) {
        console.error('[refund] refund issued but booking status could not be finalised', { bookingId: booking.id });
      }
    }
  }

  if (!jobWasDone) {
    // The tyres never left the shelf for good. Idempotent.
    const stock = await restoreBookingStock({
      bookingId: booking.id,
      reason: 'refund',
      actor: 'admin',
      actorUserId,
      note: `Refund for ${booking.refNumber}: stock restored`,
    });
    if (!stock.success) console.error('[refund] stock restore failed', { bookingId: booking.id });
  }

  return {
    ok: true,
    refundedPence,
    totalRefundedPence,
    remainingRefundablePence,
    previousStatus,
    finalStatus,
    refundIds,
    last4: cardPayments.find((payment) => payment.last4)?.last4 ?? null,
    jobCancelled: !jobWasDone && (isLive || previousStatus === 'cancelled_refund_pending'),
  };
}

/** An in-app refund holds "refund pending" for seconds; leave it alone for this long. */
const IN_APP_REFUND_GRACE_MS = 5 * 60 * 1000;

export type StripeRefundEventOutcome =
  | 'no_booking'
  | 'recorded'
  | 'staff_alerted'
  | 'booking_refunded'
  | 'job_marked_refunded';

/**
 * A `charge.refunded` event from Stripe.
 *
 * Refunds made in the Stripe dashboard used to be invisible here: the booking
 * stayed paid, kept its slot and stayed dispatchable. Such a refund is now
 * copied into the booking's records. A booking that has had all of its card
 * money returned before the driver is on site is closed, its stock restored
 * and staff and driver told; later than that, staff are alerted and decide.
 *
 * Refunds started in this app raise the same event. They are recorded and
 * finished by the refund request itself, so they are left alone here.
 */
export async function applyRefundMadeInStripe(charge: Stripe.Charge): Promise<StripeRefundEventOutcome> {
  const paymentIntentId = typeof charge.payment_intent === 'string'
    ? charge.payment_intent
    : charge.payment_intent?.id ?? null;
  if (!paymentIntentId) return 'no_booking';

  // Ownership comes from our own records, never from Stripe metadata alone.
  let [booking] = await db.select().from(bookings)
    .where(or(eq(bookings.stripePiId, paymentIntentId), eq(bookings.stripeDepositPiId, paymentIntentId)))
    .limit(1);
  if (!booking) {
    const [paid] = await db.select({ bookingId: payments.bookingId }).from(payments)
      .where(eq(payments.stripePiId, paymentIntentId)).limit(1);
    const [event] = paid?.bookingId ? [] : await db
      .select({ bookingId: paymentEvents.bookingId })
      .from(paymentEvents)
      .where(and(
        eq(paymentEvents.stripePaymentIntentId, paymentIntentId),
        inArray(paymentEvents.eventType, ['payment_succeeded', 'deposit_succeeded']),
      ))
      .limit(1);
    const bookingId = paid?.bookingId ?? event?.bookingId ?? null;
    if (!bookingId) return 'no_booking';
    [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!booking) return 'no_booking';
  }

  const { madeOutsideApp } = await recordRefundsFromStripe({
    booking,
    cardPayments: [{ paymentIntentId, refundedPence: charge.amount_refunded }],
    actorUserId: null,
    onlyOutsideApp: true,
  });
  if (!madeOutsideApp) return 'recorded';

  const status = booking.status;
  const isLive = isOneOf(LIVE_STATUSES, status);
  const stalePending = status === 'cancelled_refund_pending'
    && Date.now() - new Date(booking.updatedAt ?? 0).getTime() > IN_APP_REFUND_GRACE_MS;
  if (!isLive && !stalePending && status !== 'completed') return 'recorded';

  const refundedLabel = pounds(charge.amount_refunded);
  const link = `/admin/bookings/${booking.refNumber}`;
  const alert = (title: string, body: string, severity: 'warning' | 'critical', type: 'booking.updated' | 'booking.cancelled' = 'booking.updated') =>
    createAdminNotification({
      type,
      title,
      body,
      entityType: 'booking',
      entityId: booking.id,
      link,
      severity,
      metadata: { refNumber: booking.refNumber, updateType: 'refund', important: true, statusFrom: status },
    }).catch(() => null);

  if (status === 'completed') {
    const moved = await overrideBookingStatus({
      bookingId: booking.id,
      fromStatus: 'completed',
      toStatus: 'refunded_partial',
      actorUserId: null,
      note: 'Refund made in Stripe',
    });
    if (!moved) return 'recorded';
    await alert('Refund made in Stripe', `${refundedLabel} was refunded in Stripe for completed job ${booking.refNumber}.`, 'warning');
    return 'job_marked_refunded';
  }

  const cardPayments = await loadCardPayments(booking);
  const remainingPence = sum(cardPayments.map((payment) => payment.refundablePence));

  if (remainingPence > 0) {
    // Part of the money went back but the job is still on.
    if (!isLive) return 'recorded';
    await alert(
      'Part refund made in Stripe',
      `${refundedLabel} was refunded in Stripe for ${booking.refNumber}. The booking is still active; cancel it with a refund if the job is off.`,
      'warning',
    );
    return 'staff_alerted';
  }

  if (isLive && !isOneOf(AUTO_CLOSE_STATUSES, status)) {
    // The driver is on site (arrived or working). Closing the job here could
    // cancel work that is being done and put a fitted tyre back in stock.
    await alert(
      'Refunded in Stripe while the driver is on site',
      `${booking.refNumber} was fully refunded in Stripe but the driver is ${status.replace('_', ' ')}. Decide whether the job goes ahead and update the booking.`,
      'critical',
    );
    return 'staff_alerted';
  }

  // All card money has been returned and nobody is on site: the job is off.
  const moved = await overrideBookingStatus({
    bookingId: booking.id,
    fromStatus: status,
    toStatus: 'refunded',
    actorUserId: null,
    note: 'Fully refunded in Stripe; booking closed',
  });
  if (!moved) return 'recorded';

  const stock = await restoreBookingStock({
    bookingId: booking.id,
    reason: 'refund',
    actor: 'webhook',
    note: `Refund in Stripe for ${booking.refNumber}: stock restored`,
  });
  if (!stock.success) console.error('[refund] stock restore failed', { bookingId: booking.id });

  await alert(
    'Booking refunded in Stripe',
    `${booking.refNumber} was fully refunded in Stripe and has been closed. No driver should attend.`,
    'critical',
    'booking.cancelled',
  );
  await notifyCustomerBookingStatus({ bookingId: booking.id, status: 'refunded' }).catch(() => false);
  await notifyDriverJobRemoved({
    driverId: booking.driverId,
    bookingId: booking.id,
    refNumber: booking.refNumber,
    addressLine: booking.addressLine,
    kind: 'refunded',
    email: true,
  });
  return 'booking_refunded';
}
