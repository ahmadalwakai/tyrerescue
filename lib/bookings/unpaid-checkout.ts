/**
 * Lifetime of an unpaid website checkout.
 *
 * The public wizard creates the booking (status `awaiting_payment`) before the
 * customer pays. A customer who leaves at the payment step must not keep a
 * scheduled slot forever, or every abandoned checkout shrinks capacity for the
 * next paid visitor.
 *
 * Only bookings created by the public checkout are affected. They are the ones
 * with a `payment_events` row whose source is `public_booking`; admin
 * quick-books and payment links keep their existing behaviour.
 */

/** After this long without a payment, the expiry cron cancels the checkout. */
export const UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES = 40;

/**
 * A lapsed public checkout stops counting toward slot occupancy after this
 * long even if the cron has not run yet. Longer than the expiry above, so the
 * cron cancels the PaymentIntent before the slot is offered to someone else.
 */
export const UNPAID_CHECKOUT_SLOT_HOLD_MINUTES = 60;

/** Statuses an unpaid checkout can sit in while it may still be paid. */
export const UNPAID_CHECKOUT_STATUSES = ['pricing_ready', 'awaiting_payment'] as const;

/**
 * SQL predicate (raw text) that is TRUE for a public checkout that is unpaid
 * and older than `minutes`. `alias` is the bookings table alias in the query.
 */
export function lapsedPublicCheckoutSql(alias: string, minutes: number): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error('Invalid SQL alias');
  if (!Number.isInteger(minutes) || minutes <= 0) throw new Error('Invalid minutes');
  return `(${alias}.status IN ('pricing_ready', 'awaiting_payment')
    AND GREATEST(${alias}.created_at, ${alias}.updated_at) < NOW() - INTERVAL '${minutes} minutes'
    AND EXISTS (SELECT 1 FROM payment_events pe
                 WHERE pe.booking_id = ${alias}.id AND pe.source = 'public_booking'))`;
}
