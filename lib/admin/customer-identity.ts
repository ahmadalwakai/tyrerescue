import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { customerJson, isoTimestamp, CustomerManagementError, type ManagedCustomer } from './customer-management';
import { deliverPasswordReset, escapeAccountEmailText, newAccountToken } from '@/lib/auth/account-recovery';
import { createNotificationAndSend } from '@/lib/email/resend';
import { baseEmailTemplate } from '@/lib/email/templates/base';
import { getOutboundUrl } from '@/lib/config/site';

type IdentityResult = { authorized: boolean; exists: boolean; current: boolean; active: boolean; duplicate: boolean; customer: ManagedCustomer | null };
function check(result?: IdentityResult) {
  if (!result) throw new Error('Identity request unavailable');
  if (!result.authorized) throw new CustomerManagementError(401, 'Unauthorized');
  if (!result.exists) throw new CustomerManagementError(404, 'Customer not found.');
  if (!result.current) throw new CustomerManagementError(409, 'This customer was updated elsewhere. Reload their details before continuing.');
  if (!result.active) throw new CustomerManagementError(409, 'Reactivate this customer before changing their sign-in details.');
  if (result.duplicate) throw new CustomerManagementError(409, 'This email address is already in use or is unchanged.');
  if (!result.customer) throw new Error('Identity request unavailable');
  return result.customer;
}

export async function requestCustomerEmailChange(id: string, email: string, expectedUpdatedAt: string | null, actorId: string, request: Request) {
  const { token, tokenHash } = newAccountToken();
  const result = await db.execute<IdentityResult & { pendingEmailExpiresAt: string | null }>(sql`
    WITH actor AS MATERIALIZED (
      SELECT id FROM users WHERE id = ${actorId}::uuid AND role = 'admin' AND email_verified IS TRUE FOR SHARE
    ), previous AS MATERIALIZED (
      SELECT * FROM users WHERE id = ${id}::uuid AND role = 'customer' AND EXISTS (SELECT 1 FROM actor) FOR UPDATE
    ), duplicate AS (
      SELECT id FROM users WHERE lower(email) = ${email}
    ), changed AS (
      UPDATE users u SET updated_at = clock_timestamp() FROM previous p
      WHERE u.id = p.id AND p.updated_at IS NOT DISTINCT FROM ${expectedUpdatedAt}::timestamptz
        AND p.customer_suspended_at IS NULL AND NOT EXISTS (SELECT 1 FROM duplicate) RETURNING u.*
    ), removed AS (
      DELETE FROM customer_email_changes WHERE user_id IN (SELECT id FROM changed)
    ), inserted AS (
      INSERT INTO customer_email_changes (user_id, token_hash, previous_email, new_email, session_version, expires_at)
      SELECT id, ${tokenHash}, email, ${email}, customer_session_version, NOW() + INTERVAL '1 hour' FROM changed RETURNING user_id, expires_at
    ), audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, after_json, user_agent)
      SELECT ${actorId}::uuid, 'admin', 'customer', id, 'customer_email_change_requested', jsonb_build_object('newEmail', ${email}::text),
        ${request.headers.get('user-agent')?.slice(0, 500) ?? null} FROM changed
    ) SELECT EXISTS (SELECT 1 FROM actor) AS authorized, EXISTS (SELECT 1 FROM previous) AS exists,
      EXISTS (SELECT 1 FROM previous WHERE updated_at IS NOT DISTINCT FROM ${expectedUpdatedAt}::timestamptz) AS current,
      EXISTS (SELECT 1 FROM previous WHERE customer_suspended_at IS NULL) AS active,
      EXISTS (SELECT 1 FROM duplicate) AS duplicate,
      (SELECT ${isoTimestamp(sql`expires_at`)} FROM inserted) AS "pendingEmailExpiresAt",
      (SELECT ${customerJson('c')} FROM changed c JOIN inserted i ON i.user_id = c.id) AS customer
  `);
  const customer = check(result.rows[0]);
  let sent = false;
  try {
    const url = `${getOutboundUrl()}/confirm-email-change/${token}`;
    const content = `<h1>Confirm your new email address</h1><p>A Tyre Rescue administrator requested this address for your customer account.</p><p>Only confirm if you requested this change. Confirmation signs out all devices and removes the old password and linked sign-in methods. You can then set a new password using this email address.</p><p><a class="button" href="${escapeAccountEmailText(url)}">Confirm new email</a></p><p>This link expires in one hour and works once. If you did not request this change, ignore it; your current account email will stay unchanged.</p>`;
    const delivery = await createNotificationAndSend({ to: email, subject: 'Confirm your new Tyre Rescue email', html: baseEmailTemplate({ preheader: 'Confirm your requested account email change', content }), type: 'customer-email-change', userId: id });
    sent = delivery.success;
  } finally {
    if (!sent) await db.execute(sql`DELETE FROM customer_email_changes WHERE token_hash = ${tokenHash} AND user_id = ${id}::uuid`);
  }
  if (!sent) throw new CustomerManagementError(503, 'The verification email could not be sent. Reload the customer before retrying.');
  return { success: true, message: 'Verification sent to the new email. The current email stays active until the customer confirms.', customer: { ...customer, pendingEmail: email, pendingEmailExpiresAt: result.rows[0].pendingEmailExpiresAt } };
}

export async function requestCustomerPasswordReset(id: string, expectedUpdatedAt: string | null, actorId: string, request: Request) {
  const { token, tokenHash } = newAccountToken();
  const result = await db.execute<IdentityResult>(sql`
    WITH actor AS MATERIALIZED (
      SELECT id FROM users WHERE id = ${actorId}::uuid AND role = 'admin' AND email_verified IS TRUE FOR SHARE
    ), owner AS MATERIALIZED (
      SELECT * FROM users WHERE id = ${id}::uuid AND role = 'customer' AND EXISTS (SELECT 1 FROM actor) FOR UPDATE
    ), inserted AS (
      INSERT INTO password_reset_tokens (user_id, token_hash, email, session_version, expires_at, used)
      SELECT id, ${tokenHash}, email, customer_session_version, NOW() + INTERVAL '1 hour', false FROM owner
      WHERE updated_at IS NOT DISTINCT FROM ${expectedUpdatedAt}::timestamptz AND customer_suspended_at IS NULL RETURNING user_id
    ), audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, user_agent)
      SELECT ${actorId}::uuid, 'admin', 'customer', user_id, 'customer_password_reset_requested',
        ${request.headers.get('user-agent')?.slice(0, 500) ?? null} FROM inserted
    ) SELECT EXISTS (SELECT 1 FROM actor) AS authorized, EXISTS (SELECT 1 FROM owner) AS exists,
      EXISTS (SELECT 1 FROM owner WHERE updated_at IS NOT DISTINCT FROM ${expectedUpdatedAt}::timestamptz) AS current,
      EXISTS (SELECT 1 FROM owner WHERE customer_suspended_at IS NULL) AS active, false AS duplicate,
      (SELECT ${customerJson('c')} FROM owner c JOIN inserted i ON i.user_id = c.id) AS customer
  `);
  const customer = check(result.rows[0]);
  if (!await deliverPasswordReset(customer, token, tokenHash)) throw new CustomerManagementError(503, 'The password reset email could not be sent. Please retry.');
  return { success: true, message: `Password reset sent to ${customer.email}. Existing sessions will end when the password is reset.` };
}

export async function completeCustomerEmailChange(tokenHash: string): Promise<boolean> {
  const result = await db.execute(sql`
    WITH owner AS MATERIALIZED (
      SELECT u.id, u.email, u.customer_session_version FROM users u
      WHERE u.id IN (SELECT user_id FROM customer_email_changes WHERE token_hash = ${tokenHash})
        AND u.role = 'customer' AND u.customer_suspended_at IS NULL FOR UPDATE
    ), consumed AS (
      UPDATE customer_email_changes t SET used_at = clock_timestamp() FROM owner u
      WHERE t.user_id = u.id AND t.token_hash = ${tokenHash} AND t.used_at IS NULL AND t.expires_at > NOW()
        AND t.previous_email = u.email AND t.session_version = u.customer_session_version
        AND NOT EXISTS (SELECT 1 FROM users other WHERE lower(other.email) = lower(t.new_email))
      RETURNING t.user_id, t.new_email, t.previous_email
    ), changed AS (
      UPDATE users u SET email = c.new_email, email_verified = true, password_hash = NULL,
        customer_session_version = u.customer_session_version + 1, updated_at = clock_timestamp()
      FROM consumed c WHERE u.id = c.user_id RETURNING u.id
    ), oauth_removed AS (DELETE FROM accounts WHERE user_id IN (SELECT id FROM changed)),
    reset_removed AS (DELETE FROM password_reset_tokens WHERE user_id IN (SELECT id FROM changed)),
    verification_removed AS (DELETE FROM email_verification_tokens WHERE user_id IN (SELECT id FROM changed)),
    push_removed AS (DELETE FROM customer_push_tokens WHERE user_id IN (SELECT id FROM changed)),
    live_removed AS (DELETE FROM customer_live_activities WHERE owner_user_id IN (SELECT id FROM changed)
      OR booking_id IN (SELECT id FROM bookings WHERE user_id IN (SELECT id FROM changed))),
    audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, before_json, after_json)
      SELECT c.user_id, 'customer', 'customer', c.user_id, 'customer_email_changed',
        jsonb_build_object('email', c.previous_email), jsonb_build_object('email', c.new_email)
      FROM consumed c JOIN changed ON changed.id = c.user_id
    ) SELECT id FROM changed
  `);
  return result.rows.length > 0;
}
