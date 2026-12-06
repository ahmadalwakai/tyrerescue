import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { getOutboundUrl } from '@/lib/config/site';
import { createNotificationAndSend } from '@/lib/email/resend';
import { resetPassword } from '@/lib/email/templates/reset-password';
import { endStaffCredentials, releaseRemovedAdminPushTokens, removedPushTokensSql } from '@/lib/auth/staff-access';

export function hashAccountToken(token: string) { return createHash('sha256').update(token).digest('hex'); }
export function newAccountToken() { const token = randomBytes(32).toString('hex'); return { token, tokenHash: hashAccountToken(token) }; }
export function escapeAccountEmailText(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

/** Capture identity and generation while locking the same row as admin actions.
 * A token issued to an old email can never be used against a new identity. */
export async function issueAccountRecoveryToken(kind: 'password' | 'verification', userId: string, email: string, tokenHash: string) {
  const table = sql.identifier(kind === 'password' ? 'password_reset_tokens' : 'email_verification_tokens');
  const hours = kind === 'password' ? 1 : 24;
  const result = await db.execute<{ id: string; email: string; name: string }>(sql`
    WITH owner AS MATERIALIZED (
      SELECT id, email, name, customer_session_version FROM users
      WHERE id = ${userId}::uuid AND lower(email) = ${email.toLowerCase()}
        AND role IN ('customer', 'admin', 'driver')
        AND (role <> 'customer' OR customer_suspended_at IS NULL)
        AND (role = 'customer' OR staff_suspended_at IS NULL)
      FOR UPDATE
    ), inserted AS (
      INSERT INTO ${table} (user_id, token_hash, email, session_version, expires_at, used)
      SELECT id, ${tokenHash}, email, customer_session_version, NOW() + ${hours} * INTERVAL '1 hour', false FROM owner
      RETURNING user_id
    ) SELECT owner.id, owner.email, owner.name FROM owner JOIN inserted ON inserted.user_id = owner.id
  `);
  return result.rows[0] ?? null;
}

export async function sendAccountPasswordReset(user: { id: string; email: string; name: string }) {
  const { token, tokenHash } = newAccountToken();
  const owner = await issueAccountRecoveryToken('password', user.id, user.email, tokenHash);
  if (!owner) return false;
  return deliverPasswordReset(owner, token, tokenHash);
}

export async function deliverPasswordReset(user: { id: string; email: string; name: string }, token: string, tokenHash: string) {
  let sent = false;
  // After a timeout the email may still arrive, and its link has to work.
  let keepToken = false;
  try {
    const email = resetPassword({ name: user.name || 'Customer', resetUrl: `${getOutboundUrl()}/reset-password/${token}` });
    const result = await createNotificationAndSend({ to: user.email, ...email, type: 'reset-password', userId: user.id });
    sent = result.success;
    keepToken = sent || result.mayHaveSent === true;
  } finally {
    if (!keepToken) await db.execute(sql`DELETE FROM password_reset_tokens WHERE token_hash = ${tokenHash} AND user_id = ${user.id}::uuid`);
  }
  return sent;
}

/** Consume only once, atomically with the credential update. Lock user before
 * token, matching admin action lock order; no pre-read token can win a race.
 * A staff reset also signs that account out of every device and browser. */
export async function consumePasswordReset(tokenHash: string, passwordHash: string): Promise<boolean> {
  const result = await db.execute<{ id: string; removedPushTokens: string[] | null }>(sql`
    WITH owner AS MATERIALIZED (
      SELECT u.id, u.email, u.role, u.customer_session_version FROM users u
      WHERE u.id IN (SELECT user_id FROM password_reset_tokens WHERE token_hash = ${tokenHash})
        AND u.role IN ('customer', 'admin', 'driver')
        AND (u.role <> 'customer' OR u.customer_suspended_at IS NULL)
        AND (u.role = 'customer' OR u.staff_suspended_at IS NULL)
      FOR UPDATE
    ), consumed AS (
      UPDATE password_reset_tokens t SET used = true FROM owner u
      WHERE t.user_id = u.id AND t.token_hash = ${tokenHash} AND t.used = false AND t.expires_at > NOW()
        AND (t.email = u.email OR (t.email IS NULL AND u.customer_session_version = 0))
        AND COALESCE(t.session_version, 0) = u.customer_session_version
      RETURNING t.user_id
    ), changed AS (
      UPDATE users u SET password_hash = ${passwordHash}, updated_at = clock_timestamp(),
        customer_session_version = u.customer_session_version + CASE WHEN u.role = 'customer' THEN 1 ELSE 0 END,
        staff_session_version = u.staff_session_version + CASE WHEN u.role IN ('admin', 'driver') THEN 1 ELSE 0 END
      FROM consumed WHERE u.id = consumed.user_id RETURNING u.id, u.role
    ), staff_changed AS (
      SELECT id FROM changed WHERE role IN ('admin', 'driver')
    ), ${endStaffCredentials(sql`staff_changed`, { revokedBy: null, consumedResetTokenHash: tokenHash, keepUnlinkedAdminPush: true })}, driver_push_cleared AS (
      UPDATE drivers SET push_token = NULL, push_token_platform = NULL WHERE user_id IN (SELECT id FROM staff_changed)
    ), pending_removed AS (
      DELETE FROM customer_email_changes WHERE user_id IN (SELECT id FROM changed)
    ), push_removed AS (
      DELETE FROM customer_push_tokens WHERE user_id IN (SELECT id FROM changed WHERE role = 'customer')
    ), live_removed AS (
      DELETE FROM customer_live_activities WHERE owner_user_id IN (SELECT id FROM changed WHERE role = 'customer')
        OR booking_id IN (SELECT id FROM bookings WHERE user_id IN (SELECT id FROM changed WHERE role = 'customer'))
    ), audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action)
      SELECT id, role, 'customer', id, 'customer_password_reset' FROM changed WHERE role = 'customer'
    ) SELECT id, ${removedPushTokensSql} AS "removedPushTokens" FROM changed
  `);
  const row = result.rows[0];
  if (!row) return false;
  await releaseRemovedAdminPushTokens(row.removedPushTokens);
  return true;
}

export async function consumeEmailVerification(tokenHash: string): Promise<boolean> {
  const result = await db.execute(sql`
    WITH owner AS MATERIALIZED (
      SELECT u.id, u.email, u.customer_session_version FROM users u
      WHERE u.id IN (SELECT user_id FROM email_verification_tokens WHERE token_hash = ${tokenHash})
        AND u.role IN ('customer', 'admin', 'driver') AND (u.role <> 'customer' OR u.customer_suspended_at IS NULL)
        AND (u.role = 'customer' OR u.staff_suspended_at IS NULL)
      FOR UPDATE
    ), consumed AS (
      UPDATE email_verification_tokens t SET used = true FROM owner u
      WHERE t.user_id = u.id AND t.token_hash = ${tokenHash} AND t.used = false AND t.expires_at > NOW()
        AND (t.email = u.email OR (t.email IS NULL AND u.customer_session_version = 0))
        AND COALESCE(t.session_version, 0) = u.customer_session_version
      RETURNING t.user_id
    ) UPDATE users u SET email_verified = true, updated_at = clock_timestamp()
      FROM consumed WHERE u.id = consumed.user_id RETURNING u.id
  `);
  return result.rows.length > 0;
}
