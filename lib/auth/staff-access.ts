import 'server-only';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db, users } from '@/lib/db';
import { releaseRemovedAdminPushTokens } from '@/lib/notifications/urgent-topic-membership';

/**
 * Staff (admin and driver) access controls.
 *
 * Every staff credential is ended in one of two ways:
 *   - opaque device sessions (acs_v1 / dcs_v1) get revoked_at, so the apps see
 *     an explicit revocation and sign out cleanly;
 *   - web sessions and signed 7-day app tokens carry staff_session_version and
 *     stop working as soon as the stored version moves on.
 * Suspension changes no booking, invoice, message or history row.
 */

import { staffSessionGeneration, type StaffRole } from './staff-session';

export { isStaffRole, staffSessionGeneration, type StaffRole } from './staff-session';

/** The live account behind a staff web session or signed app token. Null means
 * it was suspended, lost its role, or was signed out everywhere since. */
export async function currentStaffAccount(id: string, role: StaffRole, version: unknown) {
  const expected = staffSessionGeneration(version);
  if (expected === null) return null;
  const [staff] = await db.select({ id: users.id, name: users.name, email: users.email,
    emailVerified: users.emailVerified, sessionVersion: users.staffSessionVersion }).from(users)
    .where(and(eq(users.id, id), eq(users.role, role), isNull(users.staffSuspendedAt),
      eq(users.staffSessionVersion, expected))).limit(1);
  return staff ?? null;
}

const TERMINAL_BOOKING_STATUSES = ['completed', 'cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending', 'draft'];

/**
 * CTEs that end every staff credential of the user ids produced by `source`.
 * Admin push registrations go with the sessions; their tokens are returned so
 * the caller can also drop them from the FCM topic after the commit.
 */
function endStaffCredentials(source: SQL, options: {
  revokedBy: string | null; keepAdminSessionId?: string | null; keepDriverSessionId?: string | null;
  /** Keep admin push registrations that belong to no device session. Older
   * Android builds register that way once and never again, so removing them
   * on a password change or reset would silence that phone for good. Only a
   * suspension (which also stops every push to the account) removes them. */
  keepUnlinkedAdminPush?: boolean;
  /** The reset link being consumed by this same statement (it is marked used, not deleted). */
  consumedResetTokenHash?: string | null;
}) {
  const keepAdmin = options.keepAdminSessionId ?? null;
  const keepDriver = options.keepDriverSessionId ?? null;
  return sql`admin_sessions_revoked AS (
      UPDATE admin_device_sessions SET revoked_at = NOW(), revoked_by = ${options.revokedBy}::uuid
      WHERE user_id IN (SELECT id FROM ${source}) AND revoked_at IS NULL AND id IS DISTINCT FROM ${keepAdmin}::uuid
      RETURNING id
    ), driver_sessions_revoked AS (
      UPDATE driver_device_sessions SET revoked_at = NOW()
      WHERE user_id IN (SELECT id FROM ${source}) AND revoked_at IS NULL AND id IS DISTINCT FROM ${keepDriver}::uuid
      RETURNING id
    ), admin_push_removed AS (
      DELETE FROM admin_push_tokens WHERE user_id IN (SELECT id FROM ${source})
        AND ${options.keepUnlinkedAdminPush
          ? sql`device_session_id IS NOT NULL AND device_session_id IS DISTINCT FROM ${keepAdmin}::uuid`
          : sql`(device_session_id IS NULL OR device_session_id IS DISTINCT FROM ${keepAdmin}::uuid)`}
      RETURNING token
    ), reset_links_removed AS (
      DELETE FROM password_reset_tokens WHERE user_id IN (SELECT id FROM ${source})
        AND token_hash IS DISTINCT FROM ${options.consumedResetTokenHash ?? null}
    ), web_push_removed AS (
      -- Browser push is not tied to a session: a forgotten browser would keep
      -- receiving admin alerts. The browser in use re-registers on next load.
      DELETE FROM push_subscriptions WHERE user_id IN (SELECT id::text FROM ${source})
    )`;
}

/** The removed admin push tokens, which also leave the urgent topic. */
const removedPushTokensSql = sql`COALESCE((SELECT array_agg(token) FROM admin_push_removed), ARRAY[]::text[])`;

export { releaseRemovedAdminPushTokens } from '@/lib/notifications/urgent-topic-membership';

export class StaffAccessError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'StaffAccessError';
  }
}

export const staffAccessActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('suspend'), reason: z.string().trim().min(3, 'Enter a suspension reason.').max(500) }).strict(),
  z.object({ action: z.literal('reactivate') }).strict(),
]);
export type StaffAccessAction = z.infer<typeof staffAccessActionSchema>;

export interface StaffAccessResult {
  success: true;
  action: StaffAccessAction['action'];
  staff: { id: string; role: StaffRole; name: string; suspendedAt: string | null; suspensionReason: string | null };
  activeAssignments: number;
  message: string;
}

/**
 * Suspend or reactivate an admin or driver in one statement, so a failed
 * audit or cleanup rolls back the whole action. Any active admin may manage
 * drivers; only the owner-level admin may manage other admins, and nobody can
 * suspend themself, so the owner always keeps access.
 */
export async function executeStaffAccessAction(
  targetUserId: string, input: StaffAccessAction, actorId: string, request: Request,
): Promise<StaffAccessResult> {
  const suspending = input.action === 'suspend';
  const stateAllowed = suspending ? sql`p.staff_suspended_at IS NULL` : sql`p.staff_suspended_at IS NOT NULL`;
  const changedFields = suspending
    ? sql`staff_suspended_at = clock_timestamp(), staff_suspension_reason = ${input.reason},
        staff_suspended_by = ${actorId}::uuid, staff_session_version = u.staff_session_version + 1,`
    : sql`staff_suspended_at = NULL, staff_suspension_reason = NULL, staff_suspended_by = NULL,`;
  const result = await db.execute<{
    authorized: boolean; exists: boolean; permitted: boolean; self: boolean; stateAllowed: boolean; changed: boolean;
    staff: { id: string; role: StaffRole; name: string; suspendedAt: string | null; suspensionReason: string | null } | null;
    activeAssignments: number | string | null; removedPushTokens: string[] | null;
  }>(sql`
    WITH actor AS MATERIALIZED (
      SELECT id FROM users WHERE id = ${actorId}::uuid AND role = 'admin' AND email_verified IS TRUE
        AND staff_suspended_at IS NULL
      FOR SHARE
    ), owner AS MATERIALIZED (
      SELECT id FROM users WHERE role = 'admin' AND email_verified IS TRUE ORDER BY created_at ASC, id ASC LIMIT 1
    ), previous AS MATERIALIZED (
      SELECT u.id, u.role, u.name, u.staff_session_version, u.staff_suspended_at, u.staff_suspension_reason, u.staff_suspended_by
      FROM users u WHERE u.id = ${targetUserId}::uuid AND u.role IN ('admin', 'driver') AND EXISTS (SELECT 1 FROM actor)
      FOR UPDATE
    ), permitted AS MATERIALIZED (
      SELECT p.* FROM previous p
      WHERE p.id <> ${actorId}::uuid AND (p.role = 'driver' OR ${actorId}::uuid IN (SELECT id FROM owner))
    ), changed AS (
      UPDATE users u SET ${changedFields} updated_at = clock_timestamp()
      FROM permitted p WHERE u.id = p.id AND ${stateAllowed}
      RETURNING u.id, u.role, u.name, u.staff_session_version, u.staff_suspended_at, u.staff_suspension_reason, u.staff_suspended_by
    ), ${suspending ? sql`${endStaffCredentials(sql`changed`, { revokedBy: actorId })}, verification_links_removed AS (
      DELETE FROM email_verification_tokens WHERE user_id IN (SELECT id FROM changed)
    ), driver_offline AS (
      UPDATE drivers SET is_online = FALSE, status = 'offline', push_token = NULL, push_token_platform = NULL
      WHERE user_id IN (SELECT id FROM changed) RETURNING id
    ), ` : sql``}audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, before_json, after_json, user_agent)
      SELECT ${actorId}::uuid, 'admin', 'staff', c.id, ${`staff_${input.action}`},
        jsonb_build_object('role', p.role, 'sessionVersion', p.staff_session_version,
          'suspendedAt', p.staff_suspended_at, 'suspensionReason', p.staff_suspension_reason),
        jsonb_build_object('role', c.role, 'sessionVersion', c.staff_session_version,
          'suspendedAt', c.staff_suspended_at, 'suspensionReason', c.staff_suspension_reason),
        ${request.headers.get('user-agent')?.slice(0, 500) ?? null}
      FROM changed c JOIN previous p ON p.id = c.id
    )
    SELECT EXISTS (SELECT 1 FROM actor) AS authorized,
      EXISTS (SELECT 1 FROM previous) AS exists,
      EXISTS (SELECT 1 FROM permitted) AS permitted,
      EXISTS (SELECT 1 FROM previous WHERE id = ${actorId}::uuid) AS self,
      EXISTS (SELECT 1 FROM previous p WHERE ${stateAllowed}) AS "stateAllowed",
      EXISTS (SELECT 1 FROM changed) AS changed,
      (SELECT jsonb_build_object('id', c.id, 'role', c.role, 'name', c.name,
        'suspendedAt', c.staff_suspended_at, 'suspensionReason', c.staff_suspension_reason) FROM changed c) AS staff,
      (SELECT count(*) FROM bookings b JOIN drivers d ON d.id = b.driver_id
        WHERE d.user_id IN (SELECT id FROM changed)
          AND b.status NOT IN (${sql.join(TERMINAL_BOOKING_STATUSES.map((status) => sql`${status}`), sql`, `)})) AS "activeAssignments",
      ${suspending ? removedPushTokensSql : sql`ARRAY[]::text[]`} AS "removedPushTokens"
  `);
  const row = result.rows[0];
  if (!row) throw new Error('Staff action unavailable');
  if (!row.authorized) throw new StaffAccessError(401, 'Unauthorized');
  if (!row.exists) throw new StaffAccessError(404, 'Staff member not found.');
  if (row.self) throw new StaffAccessError(409, 'You cannot suspend or reactivate your own account.');
  if (!row.permitted) throw new StaffAccessError(403, 'Only the owner can suspend or reactivate another admin.');
  if (!row.stateAllowed) throw new StaffAccessError(409, suspending ? 'This account is already suspended.' : 'This account is already active.');
  if (!row.changed || !row.staff) throw new Error('Staff action unavailable');
  if (suspending) await releaseRemovedAdminPushTokens(row.removedPushTokens);
  const activeAssignments = Number(row.activeAssignments ?? 0);
  const staff = row.staff;
  const message = suspending
    ? `${staff.role === 'driver' ? 'Driver' : 'Admin'} suspended. Every device and browser session has been signed out.${
      activeAssignments > 0 ? ` ${activeAssignments} active job${activeAssignments === 1 ? ' is' : 's are'} still assigned to them — reassign ${activeAssignments === 1 ? 'it' : 'them'}.` : ''}`
    : staff.role === 'driver'
      ? 'Driver reactivated. They must sign in again.'
      : 'Admin reactivated. They must sign in again. On an older Android version of the admin app, they should sign out there first, then sign in, to get urgent alerts again.';
  return { success: true, action: input.action, staff, activeAssignments, message };
}

/**
 * Store a new staff password and sign out every other session in the same
 * statement. The change only applies if the stored hash is still the one the
 * caller verified the current password against. The device that made the
 * change can be kept signed in by passing its own session id.
 */
export async function replaceStaffPassword(input: {
  userId: string; role: StaffRole; previousHash: string; newHash: string;
  keepAdminSessionId?: string | null; keepDriverSessionId?: string | null;
}): Promise<boolean> {
  const keepAdmin = input.keepAdminSessionId ?? null;
  const keepDriver = input.keepDriverSessionId ?? null;
  const result = await db.execute<{ id: string; removedPushTokens: string[] | null }>(sql`
    WITH changed AS (
      UPDATE users SET password_hash = ${input.newHash}, updated_at = clock_timestamp(),
        staff_session_version = staff_session_version + 1
      WHERE id = ${input.userId}::uuid AND role = ${input.role} AND password_hash = ${input.previousHash}
        AND staff_suspended_at IS NULL
      RETURNING id, staff_session_version
    ), ${endStaffCredentials(sql`changed`, { revokedBy: input.userId,
      keepAdminSessionId: keepAdmin, keepDriverSessionId: keepDriver, keepUnlinkedAdminPush: true })}, kept_admin_session AS (
      UPDATE admin_device_sessions s SET staff_session_version = c.staff_session_version FROM changed c
      WHERE s.id = ${keepAdmin}::uuid AND s.user_id = c.id AND s.revoked_at IS NULL
    ), kept_driver_session AS (
      UPDATE driver_device_sessions s SET staff_session_version = c.staff_session_version FROM changed c
      WHERE s.id = ${keepDriver}::uuid AND s.user_id = c.id AND s.revoked_at IS NULL
    ), driver_push_cleared AS (
      -- With no device kept, every phone was signed out: stop job pushes to it.
      UPDATE drivers SET push_token = NULL, push_token_platform = NULL
      WHERE user_id IN (SELECT id FROM changed) AND ${keepDriver}::uuid IS NULL
    )
    SELECT c.id, ${removedPushTokensSql} AS "removedPushTokens" FROM changed c
  `);
  const row = result.rows[0];
  if (!row) return false;
  await releaseRemovedAdminPushTokens(row.removedPushTokens);
  return true;
}

export { endStaffCredentials, removedPushTokensSql };
