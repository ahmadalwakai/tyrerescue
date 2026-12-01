import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  context: null as null | { bookingId: string | null; bookingRef: string | null; channel: string },
}));
vi.mock('@/lib/db', async () => ({
  ...await import('../db/schema'),
  db: { select: () => ({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => state.context ? [state.context] : [] }) }) }) }) },
}));
vi.mock('@/lib/chat/customer-access', () => ({ resolveChatActor: vi.fn(), canChatActorSend: vi.fn() }));
vi.mock('@/lib/chat/permissions', () => ({ ensureParticipant: vi.fn(), getConversationDriver: vi.fn() }));
vi.mock('@/lib/chat/queries', () => ({ getMessages: vi.fn(), getMessageById: vi.fn(), sendMessage: vi.fn() }));
vi.mock('@/lib/notifications', () => ({ createAdminNotification: vi.fn() }));
vi.mock('@/lib/notifications/driver-push', () => ({ notifyDriverNewMessage: vi.fn() }));
vi.mock('@/lib/notifications/expo-admin-push', () => ({ sendAdminExpoPush: vi.fn() }));
vi.mock('@/lib/notifications/customer-push', () => ({ notifyCustomerChatMessage: vi.fn() }));

import { POST } from '../../app/api/chat/conversations/[conversationId]/messages/route';
import { canChatActorSend, resolveChatActor } from '../chat/customer-access';
import { getConversationDriver } from '../chat/permissions';
import { getMessageById, sendMessage } from '../chat/queries';
import { ChatSendAccessError } from '../chat/booking-message';
import { createAdminNotification } from '../notifications';
import { sendAdminExpoPush } from '../notifications/expo-admin-push';
import { notifyCustomerChatMessage } from '../notifications/customer-push';
import { notifyDriverNewMessage } from '../notifications/driver-push';
import type { ChatChannel, ChatRole, MessageView } from '../chat/types';

const conversationId = '10000000-0000-4000-8000-000000000001';
const bookingId = '20000000-0000-4000-8000-000000000001';
const actorId = '30000000-0000-4000-8000-000000000001';
const messageId = '40000000-0000-4000-8000-000000000001';
const currentDriver = { id: 'current-driver', userId: 'current-driver-user', name: 'Current driver' };

function configure(role: ChatRole, channel: ChatChannel, direct = false) {
  state.context = { bookingId: direct ? null : bookingId, bookingRef: direct ? null : 'TEST-BOOKING', channel };
  vi.mocked(resolveChatActor).mockResolvedValue({ id: actorId, role, name: role });
  vi.mocked(sendMessage).mockResolvedValue({ id: messageId, senderId: actorId, senderRole: role, body: 'Hello',
    messageType: 'text', attachments: [], senderName: role, createdAt: new Date().toISOString(), deleted: false, deliveryStatus: 'sent' });
}

function send(body: Record<string, unknown> = {}) {
  return POST(new NextRequest(`https://isolated.invalid/api/chat/conversations/${conversationId}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'Hello', messageType: 'text', clientMessageId: messageId, ...body }),
  }), { params: Promise.resolve({ conversationId }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(canChatActorSend).mockResolvedValue({ allowed: true });
  vi.mocked(getMessageById).mockResolvedValue(null);
  vi.mocked(getConversationDriver).mockResolvedValue(currentDriver);
  vi.mocked(createAdminNotification).mockResolvedValue(null);
  vi.mocked(sendAdminExpoPush).mockResolvedValue(undefined);
  vi.mocked(notifyCustomerChatMessage).mockResolvedValue(true);
  vi.mocked(notifyDriverNewMessage).mockResolvedValue(true);
});

describe('chat message notification recipients', () => {
  it.each([false, true])('pushes a driver reply to iOS admins with an exact conversation link (direct: %s)', async (direct) => {
    configure('driver', 'admin_driver', direct);
    expect((await send()).status).toBe(201);
    expect(sendAdminExpoPush).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'Driver message', platforms: ['ios'], channelId: 'messages_v2',
      data: expect.objectContaining({ type: 'driver_chat_message', conversationId, channel: 'admin_driver', senderRole: 'driver' }),
    }));
    expect(notifyCustomerChatMessage).not.toHaveBeenCalled();
    expect(notifyDriverNewMessage).not.toHaveBeenCalled();
  });

  it('keeps chat_message for customer threads so Assisted Chat opens the customer inbox', async () => {
    configure('customer', 'customer_admin');
    expect((await send()).status).toBe(201);
    expect(sendAdminExpoPush).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'Customer message',
      data: expect.objectContaining({ type: 'chat_message', conversationId, channel: 'customer_admin' }),
    }));
  });

  it('pushes driver-to-customer replies to the customer app', async () => {
    configure('driver', 'customer_driver');
    expect((await send()).status).toBe(201);
    expect(notifyCustomerChatMessage).toHaveBeenCalledExactlyOnceWith({ bookingId, conversationId, eventKey: `chat:${messageId}` });
    expect(notifyDriverNewMessage).not.toHaveBeenCalled();
  });

  it.each(['customer', 'admin'] as const)('routes %s replies to the authorized current driver', async (role) => {
    configure(role, 'customer_driver');
    expect((await send()).status).toBe(201);
    expect(getConversationDriver).toHaveBeenCalledExactlyOnceWith(conversationId);
    expect(notifyDriverNewMessage).toHaveBeenCalledExactlyOnceWith(currentDriver.id, conversationId, role, 'Hello');
    expect(notifyCustomerChatMessage).toHaveBeenCalledTimes(role === 'admin' ? 1 : 0);
  });

  it('routes a private admin reply to the bound driver instead of inheriting the booking assignee', async () => {
    configure('admin', 'admin_driver');
    vi.mocked(getConversationDriver).mockResolvedValue({ ...currentDriver, id: 'original-private-driver' });
    expect((await send()).status).toBe(201);
    expect(notifyDriverNewMessage).toHaveBeenCalledExactlyOnceWith('original-private-driver', conversationId, 'admin', 'Hello');
    expect(notifyCustomerChatMessage).not.toHaveBeenCalled();
  });

  it('does not fall back to a historical participant when no driver is authorized', async () => {
    configure('customer', 'customer_driver');
    vi.mocked(getConversationDriver).mockResolvedValue(null);
    expect((await send()).status).toBe(201);
    expect(notifyDriverNewMessage).not.toHaveBeenCalled();
  });

  it.each(['customer', 'admin'] as const)('preserves customer/admin privacy for %s messages', async (role) => {
    configure(role, 'customer_admin');
    expect((await send()).status).toBe(201);
    expect(getConversationDriver).not.toHaveBeenCalled();
    expect(notifyDriverNewMessage).not.toHaveBeenCalled();
    expect(sendAdminExpoPush).toHaveBeenCalledTimes(role === 'customer' ? 1 : 0);
    expect(notifyCustomerChatMessage).toHaveBeenCalledTimes(role === 'admin' ? 1 : 0);
  });

  it.each(['customer_admin', 'customer_driver', 'admin_driver'] as const)('never pushes internal notes to %s recipients', async (channel) => {
    configure('admin', channel);
    expect((await send({ messageType: 'admin_note' })).status).toBe(201);
    expect(notifyCustomerChatMessage).not.toHaveBeenCalled();
    expect(notifyDriverNewMessage).not.toHaveBeenCalled();
    expect(sendAdminExpoPush).not.toHaveBeenCalled();
  });

  it('does not insert or dispatch again when a mobile send is retried', async () => {
    configure('driver', 'admin_driver');
    vi.mocked(getMessageById).mockResolvedValue({ id: messageId, senderId: actorId, senderRole: 'driver', body: 'Hello',
      messageType: 'text', attachments: [] } as unknown as MessageView);
    expect((await send()).status).toBe(201);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(createAdminNotification).not.toHaveBeenCalled();
    expect(sendAdminExpoPush).not.toHaveBeenCalled();
    expect(notifyDriverNewMessage).not.toHaveBeenCalled();
    expect(notifyCustomerChatMessage).not.toHaveBeenCalled();
  });

  it('rejects an unauthorized sender before storing or notifying', async () => {
    configure('driver', 'customer_driver');
    vi.mocked(resolveChatActor).mockResolvedValue(null);
    expect((await send()).status).toBe(403);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendAdminExpoPush).not.toHaveBeenCalled();
    expect(notifyCustomerChatMessage).not.toHaveBeenCalled();
    expect(notifyDriverNewMessage).not.toHaveBeenCalled();
  });

  it('returns access denied when assignment changes between authorization and saving', async () => {
    configure('driver', 'customer_driver');
    vi.mocked(sendMessage).mockRejectedValue(new ChatSendAccessError());
    expect((await send()).status).toBe(403);
    expect(sendAdminExpoPush).not.toHaveBeenCalled();
    expect(notifyCustomerChatMessage).not.toHaveBeenCalled();
    expect(notifyDriverNewMessage).not.toHaveBeenCalled();
  });

  it('waits for iOS dispatch before finishing the request', async () => {
    configure('driver', 'admin_driver');
    let finishPush!: () => void;
    vi.mocked(sendAdminExpoPush).mockReturnValue(new Promise<void>((resolve) => { finishPush = resolve; }));
    let finished = false;
    const response = send().then((result) => { finished = true; return result; });
    await vi.waitFor(() => expect(sendAdminExpoPush).toHaveBeenCalledTimes(1));
    expect(finished).toBe(false);
    finishPush();
    expect((await response).status).toBe(201);
  });
});
