import { withBookingChatTransaction } from './booking-conversation';
import type { ChatRole, MessageType, MessageView } from './types';

export class ChatSendAccessError extends Error {
  constructor() { super('Access denied'); }
}

export function sendBookingChatMessage(input: {
  conversationId: string; senderId: string | null; senderRole: ChatRole; body: string | null; messageType: MessageType;
  attachment?: { url: string; mimeType: string; fileSize: number; fileName?: string }; messageId?: string;
}): Promise<MessageView> {
  return withBookingChatTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`chat-send:${input.conversationId}`]);
    const context = await client.query('SELECT booking_id, channel FROM booking_conversations WHERE id = $1 FOR UPDATE', [input.conversationId]);
    const conversation = context.rows[0];
    let driverUserId: string | null = null;
    if (conversation?.channel === 'customer_driver' && conversation.booking_id) {
      // Assignment updates lock this booking row too. Recheck inside the write
      // transaction so an already-authorized request cannot send after handoff.
      const recipient = await client.query(`SELECT d.user_id FROM bookings b JOIN drivers d ON d.id = b.driver_id
        JOIN users u ON u.id = d.user_id AND u.role = 'driver' WHERE b.id = $1 FOR SHARE OF b`, [conversation.booking_id]);
      driverUserId = typeof recipient.rows[0]?.user_id === 'string' ? recipient.rows[0].user_id : null;
    } else if (conversation?.channel === 'admin_driver') {
      const recipient = conversation.booking_id
        ? await client.query('SELECT private_driver_user_id AS user_id FROM booking_conversations WHERE id = $1', [input.conversationId])
        : await client.query(`SELECT d.user_id FROM booking_conversations c JOIN drivers d ON d.id = c.direct_driver_id
            WHERE c.id = $1`, [input.conversationId]);
      driverUserId = typeof recipient.rows[0]?.user_id === 'string' ? recipient.rows[0].user_id : null;
    }
    if (input.senderRole === 'driver' && (!input.senderId || driverUserId !== input.senderId)) throw new ChatSendAccessError();
    const inserted = await client.query(`INSERT INTO booking_messages
      (id, conversation_id, sender_id, sender_role, body, message_type, delivery_status)
      VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, 'sent') RETURNING id, created_at`,
    [input.messageId ?? null, input.conversationId, input.senderId, input.senderRole, input.body, input.messageType]);
    const message = inserted.rows[0];
    if (typeof message?.id !== 'string') throw new Error('Could not save message');
    const attachments: MessageView['attachments'] = [];
    if (input.attachment) {
      const { url, mimeType, fileSize, fileName } = input.attachment;
      const insertedAttachment = await client.query(`INSERT INTO message_attachments (message_id, url, mime_type, file_size, file_name)
        VALUES ($1, $2, $3, $4, $5) RETURNING id`, [message.id, url, mimeType, fileSize, fileName ?? null]);
      const attachmentId = insertedAttachment.rows[0]?.id;
      if (typeof attachmentId !== 'string') throw new Error('Could not save message attachment');
      attachments.push({ id: attachmentId, url, mimeType, fileSize, fileName: fileName ?? null, deleted: false });
    }
    await client.query('UPDATE booking_conversations SET updated_at = NOW() WHERE id = $1', [input.conversationId]);
    // Initialize missing rows before the atomic increment. DISTINCT handles
    // historic duplicate participant rows without counting a message twice.
    const recipientCondition = `p.conversation_id = $1 AND p.user_id IS DISTINCT FROM $2::uuid AND ($3::boolean = false OR u.role = 'admin')
      AND (u.role != 'driver' OR p.user_id = $4::uuid)`;
    await client.query(`INSERT INTO message_read_state (conversation_id, user_id, unread_count)
      SELECT DISTINCT $1::uuid, p.user_id, 0 FROM conversation_participants p JOIN users u ON u.id = p.user_id
      WHERE ${recipientCondition} AND NOT EXISTS (SELECT 1 FROM message_read_state r WHERE r.conversation_id = $1 AND r.user_id = p.user_id)`,
    [input.conversationId, input.senderId, input.messageType === 'admin_note', driverUserId]);
    await client.query(`UPDATE message_read_state SET unread_count = COALESCE(unread_count, 0) + 1, updated_at = NOW()
      WHERE conversation_id = $1 AND user_id IN (SELECT p.user_id FROM conversation_participants p JOIN users u ON u.id = p.user_id WHERE ${recipientCondition})`,
    [input.conversationId, input.senderId, input.messageType === 'admin_note', driverUserId]);
    const sender = input.senderId ? await client.query('SELECT name FROM users WHERE id = $1', [input.senderId]) : null;
    return { id: message.id, senderId: input.senderId,
      senderName: typeof sender?.rows[0]?.name === 'string' ? sender.rows[0].name : input.senderId === null && input.senderRole === 'customer' ? 'Guest customer' : 'Unknown',
      senderRole: input.senderRole, body: input.body, messageType: input.messageType, deliveryStatus: 'sent', attachments, deleted: false,
      createdAt: new Date(message.created_at as string | Date).toISOString() };
  });
}
