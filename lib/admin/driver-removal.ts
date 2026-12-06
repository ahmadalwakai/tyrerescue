import 'server-only';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';

export type DriverRemovalOutcome = 'deleted' | 'not_found' | 'has_history';

export const DRIVER_HAS_HISTORY_MESSAGE =
  'This driver has job history, so their account cannot be deleted. Suspend them instead: they lose access and every record stays intact.';

function isForeignKeyViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    if ((current as { code?: unknown }).code === '23503') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Delete a driver account only when nothing in the business history points at
 * it, and do it in one statement: either the whole account goes or nothing
 * changes. Drivers with jobs, messages (including the direct admin chat),
 * consents, routes, shifts, journey records, fitments, call records, a
 * payroll link or audit entries are kept, so no history is lost or unlinked.
 */
export async function deleteDriverWithoutHistory(driverId: string): Promise<DriverRemovalOutcome> {
  let row: { exists: boolean; removed: boolean } | undefined;
  try {
    const result = await db.execute<{ exists: boolean; removed: boolean }>(sql`
      WITH target AS MATERIALIZED (
        SELECT d.id AS driver_id, d.user_id FROM drivers d JOIN users u ON u.id = d.user_id
        WHERE d.id = ${driverId}::uuid AND u.role = 'driver'
        FOR UPDATE OF d, u
      ), clean AS MATERIALIZED (
        SELECT t.driver_id, t.user_id FROM target t
        WHERE NOT EXISTS (SELECT 1 FROM bookings b
            WHERE b.driver_id = t.driver_id OR b.wheel_nut_consent_required_by_driver_id = t.driver_id)
          AND NOT EXISTS (SELECT 1 FROM booking_status_history h WHERE h.actor_user_id = t.user_id)
          AND NOT EXISTS (SELECT 1 FROM booking_messages m WHERE m.sender_id = t.user_id)
          AND NOT EXISTS (SELECT 1 FROM wheel_nut_consents w WHERE w.driver_id = t.driver_id OR w.driver_user_id = t.user_id)
          AND NOT EXISTS (SELECT 1 FROM driver_routes r WHERE r.driver_id = t.driver_id)
          AND NOT EXISTS (SELECT 1 FROM stock_shifts s WHERE s.user_id = t.user_id)
          -- These would otherwise cascade away or lose their link silently.
          AND NOT EXISTS (SELECT 1 FROM booking_conversations c JOIN booking_messages m ON m.conversation_id = c.id
            WHERE c.direct_driver_id = t.driver_id)
          AND NOT EXISTS (SELECT 1 FROM driver_journey_observations o WHERE o.driver_id = t.driver_id)
          AND NOT EXISTS (SELECT 1 FROM payroll_employees p WHERE p.linked_user_id = t.user_id)
          AND NOT EXISTS (SELECT 1 FROM vehicle_tyre_fitments f WHERE f.confirmed_by = t.user_id)
          AND NOT EXISTS (SELECT 1 FROM virtual_landline_interactions v WHERE v.matched_user_id = t.user_id)
      ), notifications_removed AS (
        DELETE FROM notifications WHERE user_id IN (SELECT user_id FROM clean)
      ), driver_notifications_removed AS (
        DELETE FROM driver_notifications WHERE driver_id IN (SELECT driver_id FROM clean)
      ), chat_sessions_removed AS (
        DELETE FROM chat_sessions WHERE user_id IN (SELECT user_id FROM clean)
      ), locations_removed AS (
        DELETE FROM driver_location_history WHERE driver_id IN (SELECT driver_id FROM clean)
      ), removed AS (
        DELETE FROM users WHERE id IN (SELECT user_id FROM clean) RETURNING id
      )
      SELECT EXISTS (SELECT 1 FROM target) AS exists, EXISTS (SELECT 1 FROM removed) AS removed
    `);
    row = result.rows[0];
  } catch (error) {
    // Any other record still pointing at the account rolls the whole delete back.
    if (isForeignKeyViolation(error)) return 'has_history';
    throw error;
  }
  if (!row?.exists) return 'not_found';
  return row.removed ? 'deleted' : 'has_history';
}
