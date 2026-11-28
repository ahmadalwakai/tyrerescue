// Synthetic identities and disposable PostgreSQL only; no external services.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ pg: null as unknown as PGlite, failWrite: false }));
vi.mock('@neondatabase/serverless', () => ({ neonConfig: { webSocketConstructor: class {} }, Pool: class {
  async connect() { return { query: async (sql: string, values?: unknown[]) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (state.failWrite && sql.startsWith('INSERT INTO message_read_state')) throw new Error('Injected read-state failure');
    return state.pg.query(sql, values);
  }, release() {} }; }
  async end() {}
} }));
vi.mock('@/lib/chat/queries', () => ({ markConversationRead: vi.fn() }));
vi.mock('@/lib/chat/customer-access', () => ({ resolveChatActor: vi.fn() }));
vi.mock('@/lib/chat/permissions', () => ({ ensureParticipant: vi.fn() }));

import { markChatReadThrough } from '../chat/read-state';
import { markConversationRead } from '../chat/queries';
import { resolveChatActor } from '../chat/customer-access';
import { ensureParticipant } from '../chat/permissions';
import { POST } from '../../app/api/chat/conversations/[conversationId]/read/route';

const pg = new PGlite();
const conversationId = '10000000-0000-4000-8000-000000000001';
const otherConversation = '10000000-0000-4000-8000-000000000002';
const customer = '20000000-0000-4000-8000-000000000001';
const admin = '20000000-0000-4000-8000-000000000002';
const id = (number: number) => `30000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const request = (body?: unknown) => POST(new NextRequest(`https://isolated.invalid/api/chat/conversations/${conversationId}/read`, {
  method: 'POST', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
}), { params: Promise.resolve({ conversationId }) });
const readRows = () => pg.query<{ last_read_message_id: string; unread_count: number }>(
  'SELECT last_read_message_id, unread_count FROM message_read_state WHERE conversation_id = $1 AND user_id = $2', [conversationId, customer]);

beforeAll(async () => {
  state.pg = pg;
  await pg.exec(`CREATE TABLE booking_messages (id uuid PRIMARY KEY, conversation_id uuid NOT NULL, sender_id uuid,
    sender_role text NOT NULL, message_type text NOT NULL DEFAULT 'text', created_at timestamptz NOT NULL);
    CREATE TABLE message_read_state (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid NOT NULL, user_id uuid NOT NULL,
      last_read_message_id uuid REFERENCES booking_messages(id), unread_count integer DEFAULT 0, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE guest_chat_read_state (conversation_id uuid PRIMARY KEY, last_read_message_id uuid REFERENCES booking_messages(id), last_read_at timestamptz);`);
}, 30_000);
beforeEach(async () => {
  vi.clearAllMocks(); state.failWrite = false;
  vi.mocked(resolveChatActor).mockResolvedValue({ id: customer, role: 'customer', name: 'Synthetic customer' });
  await pg.exec('TRUNCATE message_read_state, guest_chat_read_state, booking_messages');
  for (let number = 1; number <= 6; number += 1) {
    await pg.query(`INSERT INTO booking_messages (id, conversation_id, sender_id, sender_role, message_type, created_at)
      VALUES ($1,$2,$3,$4,$5,$6)`, [id(number), number === 6 ? otherConversation : conversationId,
      number === 4 ? customer : admin, number === 4 ? 'customer' : 'admin', number === 5 ? 'admin_note' : 'text',
      `2026-10-31T12:00:0${number === 3 ? 2 : number}Z`]);
  }
});
afterAll(async () => { await pg.close(); });

describe('customer exact-message read acknowledgments', () => {
  it('keeps incoming messages that arrived after the fetched marker unread, excluding own messages and staff notes', async () => {
    expect((await request({ lastReadMessageId: id(1) })).status).toBe(200);
    expect((await readRows()).rows).toEqual([{ last_read_message_id: id(1), unread_count: 2 }]);
    expect(markConversationRead).not.toHaveBeenCalled();
  });
  it('orders equal timestamps by ID and never regresses an existing newer marker on replay', async () => {
    expect(await markChatReadThrough(conversationId, customer, 'customer', id(2))).toBe(true);
    expect((await readRows()).rows).toEqual([{ last_read_message_id: id(2), unread_count: 1 }]);
    await markChatReadThrough(conversationId, customer, 'customer', id(3));
    await markChatReadThrough(conversationId, customer, 'customer', id(1));
    expect((await readRows()).rows).toEqual([{ last_read_message_id: id(3), unread_count: 0 }]);
  });
  it('rejects markers from another conversation, missing messages, and staff-only notes', async () => {
    for (const marker of [id(6), id(999), id(5)]) expect((await request({ lastReadMessageId: marker })).status).toBe(400);
    expect((await readRows()).rows).toEqual([]);
    expect(ensureParticipant).not.toHaveBeenCalled();
  });
  it('rejects invalid explicit markers and unauthorized actors before updating state', async () => {
    for (const body of [{ lastReadMessageId: null }, { lastReadMessageId: 'not-a-message-id' }]) expect((await request(body)).status).toBe(400);
    vi.mocked(resolveChatActor).mockResolvedValue(null);
    expect((await request({ lastReadMessageId: id(1) })).status).toBe(403);
    expect((await readRows()).rows).toEqual([]);
    expect(markConversationRead).not.toHaveBeenCalled();
  });
  it('keeps guest capability access monotonic and validates its conversation marker too', async () => {
    vi.mocked(resolveChatActor).mockResolvedValue({ id: null, role: 'customer', name: 'Synthetic guest' });
    expect((await request()).status).toBe(400);
    for (const number of [3, 1]) expect((await request({ lastReadMessageId: id(number) })).status).toBe(200);
    expect((await pg.query('SELECT last_read_message_id FROM guest_chat_read_state')).rows).toEqual([{ last_read_message_id: id(3) }]);
    expect((await request({ lastReadMessageId: id(6) })).status).toBe(400);
    expect(ensureParticipant).not.toHaveBeenCalled();
  });
  it.each(['admin', 'driver', 'customer'] as const)('preserves legacy %s clients that omit the marker', async (role) => {
    vi.mocked(resolveChatActor).mockResolvedValue({ id: admin, role, name: 'Synthetic staff' });
    expect((await request()).status).toBe(200);
    expect(markConversationRead).toHaveBeenCalledExactlyOnceWith(conversationId, admin);
    expect(ensureParticipant).toHaveBeenCalledExactlyOnceWith(conversationId, admin, role);
  });
  it('keeps the furthest marker across historic duplicate read-state rows', async () => {
    await pg.query('INSERT INTO message_read_state (conversation_id,user_id,last_read_message_id,unread_count) VALUES ($1,$2,$3,10),($1,$2,$4,10)',
      [conversationId, customer, id(1), id(3)]);
    await markChatReadThrough(conversationId, customer, 'customer', id(2));
    expect((await readRows()).rows).toEqual([
      { last_read_message_id: id(3), unread_count: 0 }, { last_read_message_id: id(3), unread_count: 0 },
    ]);
  });
  it('does not regress a legacy marker that had advanced past a staff note', async () => {
    await pg.query('INSERT INTO message_read_state (conversation_id,user_id,last_read_message_id,unread_count) VALUES ($1,$2,$3,0)',
      [conversationId, customer, id(5)]);
    await markChatReadThrough(conversationId, customer, 'customer', id(1));
    expect((await readRows()).rows).toEqual([{ last_read_message_id: id(5), unread_count: 0 }]);
  });
  it('rolls back a failed acknowledgment and safely retries without duplicate rows', async () => {
    state.failWrite = true;
    await expect(markChatReadThrough(conversationId, customer, 'customer', id(1))).rejects.toThrow('Injected read-state failure');
    expect((await readRows()).rows).toEqual([]);
    state.failWrite = false;
    await markChatReadThrough(conversationId, customer, 'customer', id(1));
    await markChatReadThrough(conversationId, customer, 'customer', id(1));
    expect((await readRows()).rows).toEqual([{ last_read_message_id: id(1), unread_count: 2 }]);
  });
});
