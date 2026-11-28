import { withBookingChatTransaction } from './booking-conversation';
import type { ChatRole } from './types';

/** Acknowledge only a fetched, visible message; serialize with chat sends. */
export function markChatReadThrough(conversationId: string, userId: string | null, role: ChatRole, messageId: string) {
  return withBookingChatTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`chat-send:${conversationId}`]);
    const target = await client.query(`SELECT id, created_at FROM booking_messages
      WHERE conversation_id = $1 AND id = $2 AND created_at IS NOT NULL
      AND ($3::boolean OR message_type != 'admin_note')`, [conversationId, messageId, role === 'admin']);
    if (!target.rows[0]) return false;
    if (!userId) {
      await client.query(`INSERT INTO guest_chat_read_state (conversation_id, last_read_message_id, last_read_at)
        SELECT $1, id, created_at FROM booking_messages WHERE id = $2
        ON CONFLICT (conversation_id) DO UPDATE SET last_read_message_id = EXCLUDED.last_read_message_id, last_read_at = EXCLUDED.last_read_at
        WHERE guest_chat_read_state.last_read_at IS NULL OR
          (guest_chat_read_state.last_read_at, guest_chat_read_state.last_read_message_id) < (EXCLUDED.last_read_at, EXCLUDED.last_read_message_id)`,
      [conversationId, messageId]);
      return true;
    }
    // Historic duplicate read rows are updated together, retaining their furthest marker.
    const newest = await client.query(`SELECT id FROM booking_messages WHERE conversation_id = $1 AND created_at IS NOT NULL
      AND (id = $3 OR id IN
        (SELECT last_read_message_id FROM message_read_state WHERE conversation_id = $1 AND user_id = $2))
      ORDER BY created_at DESC, id DESC LIMIT 1`, [conversationId, userId, messageId]);
    const effectiveId = newest.rows[0]?.id;
    if (typeof effectiveId !== 'string') return false;
    const unread = await client.query(`SELECT COUNT(*)::integer AS count FROM booking_messages m
      JOIN booking_messages marker ON marker.id = $3 WHERE m.conversation_id = $1
      AND (m.created_at, m.id) > (marker.created_at, marker.id) AND m.sender_id IS DISTINCT FROM $2::uuid
      AND ($4::boolean OR m.message_type != 'admin_note')
      AND ($5::boolean = false OR m.sender_role != 'customer')`,
    [conversationId, userId, effectiveId, role === 'admin', role === 'customer']);
    const count = Number(unread.rows[0]?.count ?? 0);
    const updated = await client.query(`UPDATE message_read_state SET last_read_message_id = $3, unread_count = $4, updated_at = NOW()
      WHERE conversation_id = $1 AND user_id = $2 RETURNING id`, [conversationId, userId, effectiveId, count]);
    if (!updated.rows.length) await client.query(`INSERT INTO message_read_state (conversation_id, user_id, last_read_message_id, unread_count)
      VALUES ($1, $2, $3, $4)`, [conversationId, userId, effectiveId, count]);
    return true;
  });
}
