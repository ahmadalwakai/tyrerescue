import 'server-only';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db';

/** Count from exact message markers, never the historic cached unread_count. */
async function countCustomerUnread(allowedBookings: SQL): Promise<number> {
  const result = await db.execute(sql`
    WITH allowed_bookings AS (${allowedBookings})
    SELECT COUNT(*)::bigint AS unread_count
    FROM allowed_bookings scope
    JOIN booking_conversations conversation ON conversation.booking_id = scope.booking_id
      AND conversation.channel IN ('customer_admin', 'customer_driver')
      AND conversation.direct_driver_id IS NULL
      AND conversation.status != 'archived'
    LEFT JOIN LATERAL (
      SELECT marker.created_at, marker.id
      FROM message_read_state state
      JOIN booking_messages marker ON marker.id = state.last_read_message_id
        AND marker.conversation_id = conversation.id
        AND marker.created_at IS NOT NULL
      WHERE scope.read_user_id IS NOT NULL AND state.user_id = scope.read_user_id
        AND state.conversation_id = conversation.id
      UNION ALL
      SELECT marker.created_at, marker.id
      FROM guest_chat_read_state state
      JOIN booking_messages marker ON marker.id = state.last_read_message_id
        AND marker.conversation_id = conversation.id
        AND marker.created_at IS NOT NULL
      WHERE scope.read_user_id IS NULL AND state.conversation_id = conversation.id
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) last_read ON true
    JOIN booking_messages message ON message.conversation_id = conversation.id
      AND message.sender_role IN ('admin', 'driver') AND message.message_type != 'admin_note'
      AND message.created_at IS NOT NULL
    WHERE last_read.id IS NULL OR (message.created_at, message.id) > (last_read.created_at, last_read.id)
  `);
  const count = Number(result.rows[0]?.unread_count ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid unread count');
  return Math.min(count, 2_147_483_647);
}

/** Internal delivery-only API. Never accept a device token ID from a client. */
export function getCustomerPushBadge(tokenId: string): Promise<number> {
  return countCustomerUnread(sql`
    SELECT DISTINCT booking.id AS booking_id,
      CASE WHEN booking.user_id = device.user_id THEN device.user_id ELSE NULL::uuid END AS read_user_id
    FROM customer_push_tokens device
    JOIN bookings booking ON (booking.user_id = device.user_id OR EXISTS (
      SELECT 1 FROM customer_push_subscriptions subscription
      WHERE subscription.push_token_id = device.id AND subscription.booking_id = booking.id
        AND subscription.owner_user_id IS NOT DISTINCT FROM device.user_id
    ))
    WHERE device.id = ${tokenId}::uuid AND device.is_active = true
      AND (device.user_id IS NULL OR EXISTS (
        SELECT 1 FROM users account WHERE account.id = device.user_id AND account.role = 'customer'
      ))
  `);
}

export function getCustomerAccountBadge(userId: string): Promise<number> {
  return countCustomerUnread(sql`
    SELECT booking.id AS booking_id, booking.user_id AS read_user_id FROM bookings booking
    JOIN users account ON account.id = booking.user_id AND account.role = 'customer'
    WHERE booking.user_id = ${userId}::uuid
  `);
}

/** Caller has already verified the exact booking capability or owning account. */
export function getCustomerBookingBadge(bookingId: string, readUserId: string | null): Promise<number> {
  return countCustomerUnread(sql`
    SELECT booking.id AS booking_id, ${readUserId}::uuid AS read_user_id FROM bookings booking
    WHERE booking.id = ${bookingId}::uuid AND (${readUserId}::uuid IS NULL OR booking.user_id = ${readUserId}::uuid)
  `);
}
