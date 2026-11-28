import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db';
import { customerJson, CustomerManagementError, type ManagedCustomer } from './customer-management';

const expectedUpdatedAt = z.iso.datetime().nullable();
export const customerSecurityActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('suspend'), reason: z.string().trim().min(3, 'Enter a suspension reason.').max(500), expectedUpdatedAt }).strict(),
  z.object({ action: z.literal('reactivate'), expectedUpdatedAt }).strict(),
  z.object({ action: z.literal('revoke_sessions'), expectedUpdatedAt }).strict(),
  z.object({ action: z.literal('delete'), confirmation: z.literal('DELETE'), expectedUpdatedAt }).strict(),
]);
export type CustomerSecurityAction = z.infer<typeof customerSecurityActionSchema>;

export async function executeCustomerSecurityAction(
  id: string, input: CustomerSecurityAction, actorId: string, request: Request,
) {
  const deleting = input.action === 'delete';
  const stateAllowed = input.action === 'suspend' ? sql`p.customer_suspended_at IS NULL`
    : input.action === 'reactivate' ? sql`p.customer_suspended_at IS NOT NULL` : sql`TRUE`;
  const changedFields = deleting
    ? sql`name = 'Deleted customer', email = ${`deleted-${randomUUID()}@account.invalid`},
        phone = NULL, password_hash = NULL, email_verified = FALSE, role = 'deleted_customer',
        customer_suspended_at = NULL, customer_suspension_reason = NULL,`
    : input.action === 'suspend'
      ? sql`customer_suspended_at = clock_timestamp(), customer_suspension_reason = ${input.reason},`
      : input.action === 'reactivate' ? sql`customer_suspended_at = NULL, customer_suspension_reason = NULL,` : sql``;
  // All actions invalidate sessions and pending identity/recovery links. Identity
  // and service records remain intact except for an explicitly confirmed delete.
  // A single statement makes audit/cleanup failure roll back the entire action.
  const result = await db.execute<{
    authorized: boolean; exists: boolean; currentVersion: boolean; stateAllowed: boolean;
    changed: boolean; customer: ManagedCustomer | null;
  }>(sql`
    WITH actor AS MATERIALIZED (
      SELECT id FROM users WHERE id = ${actorId}::uuid AND role = 'admin' AND email_verified IS TRUE FOR SHARE
    ), previous AS MATERIALIZED (
      SELECT u.id, u.role, u.customer_session_version, u.customer_suspended_at,
        u.customer_suspension_reason, u.updated_at
      FROM users u WHERE u.id = ${id}::uuid AND u.role = 'customer' AND EXISTS (SELECT 1 FROM actor)
      FOR UPDATE
    ), changed AS (
      UPDATE users u SET ${changedFields}
        customer_session_version = u.customer_session_version + 1, updated_at = clock_timestamp()
      FROM previous p WHERE u.id = p.id AND u.role = 'customer'
        AND p.updated_at IS NOT DISTINCT FROM ${input.expectedUpdatedAt}::timestamptz AND ${stateAllowed}
      RETURNING u.*
    ), reset_removed AS (
      DELETE FROM password_reset_tokens WHERE user_id IN (SELECT id FROM changed)
    ), verification_removed AS (
      DELETE FROM email_verification_tokens WHERE user_id IN (SELECT id FROM changed)
    ), email_changes_removed AS (
      DELETE FROM customer_email_changes WHERE user_id IN (SELECT id FROM changed)
    ), subscriptions_removed AS (
      DELETE FROM customer_push_subscriptions WHERE owner_user_id IN (SELECT id FROM changed)
        OR push_token_id IN (SELECT id FROM customer_push_tokens WHERE user_id IN (SELECT id FROM changed))
    ), outbox_removed AS (
      DELETE FROM customer_push_outbox WHERE recipient_user_id IN (SELECT id FROM changed)
        OR booking_owner_id IN (SELECT id FROM changed)
        OR push_token_id IN (SELECT id FROM customer_push_tokens WHERE user_id IN (SELECT id FROM changed))
    ), push_removed AS (
      DELETE FROM customer_push_tokens WHERE user_id IN (SELECT id FROM changed)
    ), live_activities_removed AS (
      DELETE FROM customer_live_activities WHERE owner_user_id IN (SELECT id FROM changed) OR booking_id IN (
        SELECT id FROM bookings WHERE user_id IN (SELECT id FROM changed)
      )
    )${deleting ? sql`, oauth_removed AS (
      DELETE FROM accounts WHERE user_id IN (SELECT id FROM changed)
    ), addresses_removed AS (
      DELETE FROM customer_saved_addresses WHERE user_id IN (SELECT id FROM changed)
    ), participants_removed AS (
      DELETE FROM conversation_participants WHERE user_id IN (SELECT id FROM changed)
    ), reads_removed AS (
      DELETE FROM message_read_state WHERE user_id IN (SELECT id FROM changed)
    ), memory_removed AS (
      DELETE FROM agent_memory WHERE user_id IN (SELECT id FROM changed)
    ), sessions_removed AS (
      DELETE FROM chat_sessions WHERE user_id IN (SELECT id FROM changed)
    )` : sql``}, audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, before_json, after_json, user_agent)
      SELECT ${actorId}::uuid, 'admin', 'customer', c.id, ${`customer_${input.action}`},
        jsonb_build_object('role', p.role, 'sessionVersion', p.customer_session_version,
          'suspendedAt', p.customer_suspended_at, 'suspensionReason', p.customer_suspension_reason),
        jsonb_build_object('role', c.role, 'sessionVersion', c.customer_session_version,
          'suspendedAt', c.customer_suspended_at, 'suspensionReason', c.customer_suspension_reason),
        ${request.headers.get('user-agent')?.slice(0, 500) ?? null}
      FROM changed c JOIN previous p ON p.id = c.id
    )
    SELECT EXISTS (SELECT 1 FROM actor) AS authorized,
      EXISTS (SELECT 1 FROM previous) AS exists,
      EXISTS (SELECT 1 FROM previous p WHERE p.updated_at IS NOT DISTINCT FROM ${input.expectedUpdatedAt}::timestamptz) AS "currentVersion",
      EXISTS (SELECT 1 FROM previous p WHERE ${stateAllowed}) AS "stateAllowed",
      EXISTS (SELECT 1 FROM changed) AS changed,
      ${deleting ? sql`NULL::jsonb` : sql`(SELECT ${customerJson('c')} FROM changed c)`} AS customer
  `);
  const row = result.rows[0];
  if (!row) throw new Error('Customer action unavailable');
  if (!row.authorized) throw new CustomerManagementError(401, 'Unauthorized');
  if (!row.exists) throw new CustomerManagementError(404, 'Customer not found.');
  if (!row.currentVersion) throw new CustomerManagementError(409, 'This customer was updated elsewhere. Reload their details before continuing.');
  if (!row.stateAllowed) throw new CustomerManagementError(409, input.action === 'suspend' ? 'This customer is already suspended.' : 'This customer is already active.');
  if (!row.changed) throw new Error('Customer action unavailable');
  const messages = {
    suspend: 'Customer suspended. Existing sessions and pending account links have been revoked.',
    reactivate: 'Customer reactivated. They must sign in again.',
    revoke_sessions: 'All customer sessions and pending account links have been revoked.',
    delete: 'Customer account deleted. Required service and financial records are retained.',
  };
  return { success: true, action: input.action, customer: row.customer, deleted: deleting, message: messages[input.action] };
}
