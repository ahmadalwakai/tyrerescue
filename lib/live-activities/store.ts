import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';

export interface CustomerLiveActivitySubscription {
  activity_id: string; booking_id: string; push_token: string; environment: 'production' | 'sandbox'; expires_at: string | Date;
}

export async function registerCustomerLiveActivity(input: {
  bookingId: string; activityId: string; pushToken: string; environment: 'production' | 'sandbox';
  account?: { userId: string; sessionVersion: number } | null;
}) {
  const result = await db.execute(sql`
    WITH locked_users AS MATERIALIZED (
      SELECT id, role, customer_suspended_at, customer_session_version FROM users
      WHERE id = ${input.account?.userId ?? null}::uuid
        OR id = (SELECT user_id FROM bookings WHERE id = ${input.bookingId}::uuid)
      ORDER BY id FOR UPDATE
    ), allowed AS (
      SELECT b.id FROM bookings b WHERE b.id = ${input.bookingId}::uuid
        AND (b.user_id IS NULL OR EXISTS (SELECT 1 FROM locked_users u
          WHERE u.id = b.user_id AND u.role = 'customer' AND u.customer_suspended_at IS NULL))
        AND (${input.account?.userId ?? null}::uuid IS NULL OR EXISTS (SELECT 1 FROM locked_users u
          WHERE u.id = ${input.account?.userId ?? null}::uuid AND u.role = 'customer'
            AND u.customer_suspended_at IS NULL AND u.customer_session_version = ${input.account?.sessionVersion ?? 0}))
    )
    INSERT INTO customer_live_activities (activity_id, booking_id, push_token, environment, expires_at, owner_user_id, customer_session_version)
    SELECT ${input.activityId}, id, ${input.pushToken}, ${input.environment}, NOW() + INTERVAL '8 hours',
      ${input.account?.userId ?? null}::uuid, ${input.account?.sessionVersion ?? null}::integer FROM allowed
    ON CONFLICT (activity_id) DO UPDATE SET push_token = EXCLUDED.push_token, environment = EXCLUDED.environment,
      owner_user_id = EXCLUDED.owner_user_id, customer_session_version = EXCLUDED.customer_session_version, updated_at = NOW()
    WHERE customer_live_activities.booking_id = EXCLUDED.booking_id AND customer_live_activities.expires_at > NOW()
    RETURNING activity_id`);
  return result.rows.length > 0;
}

/** Possession can only revoke this exact activity; it never grants booking access. */
export async function revokeCustomerLiveActivity(activityId: string, pushToken: string) {
  await db.execute(sql`DELETE FROM customer_live_activities WHERE activity_id = ${activityId} AND push_token = ${pushToken}`);
}

export async function dueCustomerLiveActivityBookings() {
  await db.execute(sql`DELETE FROM customer_live_activities WHERE expires_at < NOW() - INTERVAL '1 day'`);
  const result = await db.execute(sql`
    SELECT booking_id FROM customer_live_activities
    GROUP BY booking_id ORDER BY MIN(last_sent_at) ASC NULLS FIRST LIMIT 40`);
  return result.rows.map(row => String(row.booking_id));
}

/** Atomic per-subscription claim prevents GPS/cron/status requests duplicating updates. */
export async function claimCustomerLiveActivities(bookingId: string, status: string) {
  const result = await db.execute(sql`
    UPDATE customer_live_activities SET last_sent_at = NOW(), last_status = ${status}
    WHERE booking_id = ${bookingId}::uuid
      AND (owner_user_id IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.id = owner_user_id AND u.role = 'customer'
        AND u.customer_suspended_at IS NULL AND u.customer_session_version = COALESCE(customer_live_activities.customer_session_version, 0)))
      AND EXISTS (SELECT 1 FROM bookings b WHERE b.id = customer_live_activities.booking_id
        AND (b.user_id IS NULL OR EXISTS (SELECT 1 FROM users owner WHERE owner.id = b.user_id
          AND owner.role = 'customer' AND owner.customer_suspended_at IS NULL))) AND
      (last_sent_at IS NULL OR last_sent_at < NOW() - INTERVAL '45 seconds' OR last_status IS DISTINCT FROM ${status})
    RETURNING activity_id, booking_id, push_token, environment, expires_at`);
  return result.rows as unknown as CustomerLiveActivitySubscription[];
}

/** Route calculations may be slow. Reauthorize delivery credentials immediately
 * before sending so a revocation while calculating the route cancels delivery. */
export async function authorizeCustomerLiveActivities(subscriptions: CustomerLiveActivitySubscription[]) {
  if (!subscriptions.length) return [];
  const claims = JSON.stringify(subscriptions.map((s) => ({ activity_id: s.activity_id, push_token: s.push_token })));
  const result = await db.execute(sql`
    SELECT a.activity_id, a.booking_id, a.push_token, a.environment, a.expires_at
    FROM jsonb_to_recordset(${claims}::jsonb) AS claim(activity_id text, push_token text)
    JOIN customer_live_activities a ON a.activity_id = claim.activity_id AND a.push_token = claim.push_token
    JOIN bookings b ON b.id = a.booking_id
    WHERE (a.owner_user_id IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.id = a.owner_user_id AND u.role = 'customer'
      AND u.customer_suspended_at IS NULL AND u.customer_session_version = COALESCE(a.customer_session_version, 0)))
      AND (b.user_id IS NULL OR EXISTS (SELECT 1 FROM users owner WHERE owner.id = b.user_id
        AND owner.role = 'customer' AND owner.customer_suspended_at IS NULL))
  `);
  return result.rows as unknown as CustomerLiveActivitySubscription[];
}
