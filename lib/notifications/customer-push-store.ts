import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import {
  CUSTOMER_PUSH_LEASE_SECONDS, CUSTOMER_PUSH_RECEIPT_DELAY_SECONDS, CUSTOMER_PUSH_RECEIPT_LIMIT, CUSTOMER_PUSH_SEND_LIMIT,
  customerPushData, customerPushLifetimeSeconds, customerPushRetryDelaySeconds,
  type CustomerPushInput,
} from './customer-push-policy';
import type { CustomerPushOutcome } from './customer-push-transport';

export interface CustomerPushJob {
  id: string; event_key: string; booking_id: string; push_token_id: string;
  recipient_user_id: string | null; booking_owner_id: string | null; subscription_id: string | null;
  expected_driver_id: string | null; status_revision: string | null;
  notification_status: string; payload: CustomerPushInput; state: 'pending' | 'receipt_pending';
  attempts: number; receipt_attempts: number; expires_at: string | Date;
  lease_token: string; lease_until: string | Date; ticket_id: string | null; ticket_at: string | Date | null;
}

export interface AuthorizedCustomerPushJob extends CustomerPushJob {
  token: string; platform: string; notification_version: number;
  ref_number: string; current_status: string; current_driver_id: string | null;
  current_status_revision: string | null; same_revision: boolean;
  customer_lat: string | number | null; customer_lng: string | number | null;
  driver_lat: string | number | null; driver_lng: string | number | null; driver_location_at: string | Date | null;
}

/** One atomic insert freezes the recipients at the time of this event. */
export async function enqueueCustomerPush(input: CustomerPushInput, eventKey: string) {
  const payload = JSON.stringify({ bookingId: input.bookingId, status: input.status,
    ...(input.title ? { title: input.title.slice(0, 150) } : {}), ...(input.body ? { body: input.body.slice(0, 700) } : {}), data: customerPushData(input) });
  const ttl = customerPushLifetimeSeconds(input.status);
  const result = await db.execute(sql`
    INSERT INTO customer_push_outbox (event_key, booking_id, push_token_id, recipient_user_id, booking_owner_id,
      subscription_id, expected_driver_id, status_revision, booking_updated_at, notification_status, payload, expires_at)
    SELECT DISTINCT ON (t.id) ${eventKey}, b.id, t.id, t.user_id, b.user_id,
      CASE WHEN t.user_id = b.user_id THEN NULL ELSE s.id END, b.driver_id,
      (SELECT h.id FROM booking_status_history h WHERE h.booking_id = b.id ORDER BY h.created_at DESC, h.id DESC LIMIT 1),
      b.updated_at, ${input.status}, ${payload}::jsonb, NOW() + ${ttl} * INTERVAL '1 second'
    FROM bookings b JOIN customer_push_tokens t ON t.is_active = true
    LEFT JOIN customer_push_subscriptions s ON s.push_token_id = t.id AND s.booking_id = b.id
      AND s.owner_user_id IS NOT DISTINCT FROM t.user_id
    WHERE b.id = ${input.bookingId}::uuid AND (t.user_id = b.user_id OR s.id IS NOT NULL)
      AND (t.user_id IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.id = t.user_id AND u.role = 'customer'
        AND u.customer_suspended_at IS NULL AND u.customer_session_version = COALESCE(t.customer_session_version, 0)))
      AND (b.user_id IS NULL OR EXISTS (SELECT 1 FROM users owner WHERE owner.id = b.user_id
        AND owner.role = 'customer' AND owner.customer_suspended_at IS NULL))
      AND t.token ~ '^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$'
    ORDER BY t.id, s.id
    ON CONFLICT (event_key, push_token_id) DO UPDATE SET event_key = customer_push_outbox.event_key
    RETURNING id, state`);
  return result.rows.some(row => ['pending', 'receipt_pending', 'provider_accepted'].includes(String(row.state)));
}

/** SKIP LOCKED + a recoverable lease lets cron and immediate dispatch overlap. */
export async function claimCustomerPushJobs(state: 'pending' | 'receipt_pending', eventKey?: string, limit = 100) {
  const lease = randomUUID();
  const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
  const result = await db.execute(sql`
    WITH due AS (
      SELECT id FROM customer_push_outbox
      WHERE state = ${state} AND available_at <= NOW() AND (lease_until IS NULL OR lease_until <= NOW())
        AND (${eventKey ?? null}::text IS NULL OR event_key = ${eventKey ?? null})
        AND CASE WHEN ${state} = 'pending' THEN expires_at > NOW() AND attempts < ${CUSTOMER_PUSH_SEND_LIMIT}
          ELSE ticket_at > NOW() - INTERVAL '24 hours' AND receipt_attempts < ${CUSTOMER_PUSH_RECEIPT_LIMIT} END
      ORDER BY available_at, created_at LIMIT ${boundedLimit} FOR UPDATE SKIP LOCKED
    ) UPDATE customer_push_outbox o SET lease_token = ${lease}::uuid,
      lease_until = NOW() + ${CUSTOMER_PUSH_LEASE_SECONDS} * INTERVAL '1 second', updated_at = NOW(),
      attempts = attempts + CASE WHEN ${state} = 'pending' THEN 1 ELSE 0 END,
      receipt_attempts = receipt_attempts + CASE WHEN ${state} = 'receipt_pending' THEN 1 ELSE 0 END
    FROM due WHERE o.id = due.id RETURNING o.*`);
  return result.rows as unknown as CustomerPushJob[];
}

/** Reauthorize the exact frozen recipient immediately before EVERY delayed send.
 * A device rebind, deleted subscription, new owner, deleted account, or private
 * conversation can never be treated as the original recipient's permission.
 */
export async function authorizeCustomerPushJobs(jobs: CustomerPushJob[]) {
  if (!jobs.length) return [];
  const claims = JSON.stringify(jobs.map(job => ({ id: job.id, lease: job.lease_token })));
  const result = await db.execute(sql`
    SELECT o.*, t.token, t.platform, t.notification_version, b.ref_number, b.status AS current_status,
      b.driver_id AS current_driver_id, h.id AS current_status_revision,
      CASE WHEN o.status_revision IS NOT NULL THEN h.id = o.status_revision
        ELSE b.updated_at IS NOT DISTINCT FROM o.booking_updated_at END AS same_revision,
      b.lat AS customer_lat, b.lng AS customer_lng, d.current_lat AS driver_lat,
      d.current_lng AS driver_lng, d.location_at AS driver_location_at
    FROM jsonb_to_recordset(${claims}::jsonb) AS claim(id uuid, lease uuid)
    JOIN customer_push_outbox o ON o.id = claim.id AND o.lease_token = claim.lease AND o.lease_until > NOW()
    JOIN bookings b ON b.id = o.booking_id
    JOIN customer_push_tokens t ON t.id = o.push_token_id AND t.is_active = true
    LEFT JOIN drivers d ON d.id = b.driver_id
    LEFT JOIN LATERAL (SELECT id FROM booking_status_history WHERE booking_id = b.id ORDER BY created_at DESC, id DESC LIMIT 1) h ON true
    WHERE o.state = 'pending' AND o.expires_at > NOW()
      AND t.user_id IS NOT DISTINCT FROM o.recipient_user_id
      AND b.user_id IS NOT DISTINCT FROM o.booking_owner_id
      AND (t.user_id IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.id = t.user_id AND u.role = 'customer'
        AND u.customer_suspended_at IS NULL AND u.customer_session_version = COALESCE(t.customer_session_version, 0)))
      AND (b.user_id IS NULL OR EXISTS (SELECT 1 FROM users owner WHERE owner.id = b.user_id
        AND owner.role = 'customer' AND owner.customer_suspended_at IS NULL))
      AND ((t.user_id IS NOT NULL AND t.user_id = b.user_id AND o.subscription_id IS NULL) OR EXISTS (
        SELECT 1 FROM customer_push_subscriptions s WHERE s.id = o.subscription_id
          AND s.push_token_id = t.id AND s.booking_id = b.id AND s.owner_user_id IS NOT DISTINCT FROM t.user_id))
      AND (o.notification_status <> 'message' OR EXISTS (
        SELECT 1 FROM booking_conversations c WHERE c.id::text = o.payload->'data'->>'conversationId'
          AND c.booking_id = b.id AND c.channel IN ('customer_admin', 'customer_driver') AND c.status <> 'archived'))`);
  return result.rows as unknown as AuthorizedCustomerPushJob[];
}

export async function settleCustomerPushJob(job: CustomerPushJob, outcome: CustomerPushOutcome | { state: 'suppressed' | 'expired'; code: string }, now = Date.now()) {
  let state: string = job.state;
  let delay = 0;
  let code: string | null = 'code' in outcome ? outcome.code : null;
  let ticketId = job.ticket_id;
  const sending = job.state === 'pending';
  if (outcome.state === 'accepted') {
    state = 'receipt_pending'; ticketId = outcome.ticketId; delay = CUSTOMER_PUSH_RECEIPT_DELAY_SECONDS;
  } else if (outcome.state === 'provider_accepted') state = 'provider_accepted';
  else if (outcome.state === 'suppressed' || outcome.state === 'expired') state = outcome.state;
  else if (outcome.state === 'rejected') state = 'failed';
  else if (!sending) {
    // Missing/unknown receipts never resend an already accepted notification.
    // An explicit per-message throttling error confirms provider rejection and
    // can safely return to the send queue while the original event is fresh.
    if (outcome.state === 'retry' && outcome.code === 'MessageRateExceeded') {
      if (new Date(job.expires_at).getTime() <= now) state = 'expired';
      else if (job.attempts >= CUSTOMER_PUSH_SEND_LIMIT) state = 'failed';
      else { state = 'pending'; ticketId = null; delay = customerPushRetryDelaySeconds(job.attempts); }
    } else if (job.receipt_attempts >= CUSTOMER_PUSH_RECEIPT_LIMIT || !job.ticket_at || new Date(job.ticket_at).getTime() <= now - 86_400_000) {
      state = 'receipt_unknown'; code ??= 'ReceiptUnavailable';
    } else { state = 'receipt_pending'; delay = Math.min(3600, 60 * 2 ** job.receipt_attempts); }
  } else if (new Date(job.expires_at).getTime() <= now) state = 'expired';
  else if (job.attempts >= CUSTOMER_PUSH_SEND_LIMIT) state = 'failed';
  else { state = 'pending'; delay = customerPushRetryDelaySeconds(job.attempts); }

  // Fencing applies to the result AND token deactivation: a late worker cannot
  // overwrite a new claim or deactivate a device rebound to another account.
  const result = await db.execute(sql`
    WITH settled AS (
      UPDATE customer_push_outbox SET state = ${state}, available_at = NOW() + ${delay} * INTERVAL '1 second',
        ticket_id = ${ticketId}, ticket_at = CASE WHEN ${outcome.state} = 'accepted' THEN NOW() ELSE ticket_at END,
        last_error_code = ${code}, lease_token = NULL, lease_until = NULL, updated_at = NOW()
      WHERE id = ${job.id}::uuid AND lease_token = ${job.lease_token}::uuid AND lease_until > NOW()
      RETURNING push_token_id, recipient_user_id
    ), deactivated AS (
      UPDATE customer_push_tokens t SET is_active = false, updated_at = NOW() FROM settled s
      WHERE ${code}::text = 'DeviceNotRegistered' AND t.id = s.push_token_id
        AND t.user_id IS NOT DISTINCT FROM s.recipient_user_id RETURNING t.id
    ) SELECT push_token_id FROM settled`);
  return result.rows.length > 0 ? state : 'lease_lost';
}

export async function maintainCustomerPushOutbox() {
  await db.execute(sql`
    UPDATE customer_push_outbox SET state = CASE WHEN state = 'receipt_pending' THEN 'receipt_unknown'
      WHEN expires_at <= NOW() THEN 'expired' ELSE 'failed' END,
      last_error_code = CASE WHEN state = 'receipt_pending' THEN 'ReceiptUnavailable' WHEN expires_at <= NOW() THEN 'Expired' ELSE 'AttemptLimit' END,
      lease_token = NULL, lease_until = NULL, updated_at = NOW()
    WHERE (lease_until IS NULL OR lease_until <= NOW()) AND (
      (state = 'pending' AND (expires_at <= NOW() OR attempts >= ${CUSTOMER_PUSH_SEND_LIMIT})) OR
      (state = 'receipt_pending' AND (ticket_at <= NOW() - INTERVAL '24 hours' OR receipt_attempts >= ${CUSTOMER_PUSH_RECEIPT_LIMIT})))`);
  // Keep enough event history for retry deduplication and incident triage without
  // retaining routing metadata indefinitely. No pending work is pruned.
  await db.execute(sql`DELETE FROM customer_push_outbox WHERE state NOT IN ('pending', 'receipt_pending') AND updated_at < NOW() - INTERVAL '30 days'`);
}
