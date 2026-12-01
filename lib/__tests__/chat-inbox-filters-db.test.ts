// Disposable PostgreSQL only. No real credentials, payments, bookings or network.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { NextRequest } from 'next/server';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({ db: null as unknown as PgliteDatabase<typeof schema>, pg: null as unknown as PGlite }));
vi.mock('@/lib/db', async () => ({ ...await import('../db/schema'), db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }) }));
vi.mock('@/lib/auth', () => ({ authMobile: vi.fn() }));
vi.mock('@neondatabase/serverless', () => ({ neonConfig: { webSocketConstructor: class {} }, Pool: class {
  async connect() { return { query: (sql: string, values?: unknown[]) => sql.includes('pg_advisory_xact_lock') ? Promise.resolve({ rows: [] }) : state.pg.query(sql, values), release() {} }; }
  async end() {}
} }));
vi.mock('@/lib/notifications', () => ({ createAdminNotification: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/notifications/driver-push', () => ({ notifyDriverNewMessage: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/notifications/expo-admin-push', () => ({ sendAdminExpoPush: vi.fn().mockResolvedValue(undefined) }));

import { authMobile } from '../auth';
import { getOrCreateDirectDriverConversation } from '../chat/direct-driver';
import { decodeConversationCursor, listConversations } from '../chat/queries';
import { GET as listRoute } from '../../app/api/chat/conversations/route';

const pg = new PGlite();
const admin = '10000000-0000-4000-8000-000000000001';
const customer = '20000000-0000-4000-8000-000000000001';
const driverUser = '30000000-0000-4000-8000-000000000001';
const driverId = '40000000-0000-4000-8000-000000000001';
const authMock = vi.mocked(authMobile);
function login(id: string, role: 'admin' | 'customer' | 'driver') {
  authMock.mockResolvedValue({ user: { id, role, name: role, email: `${role}@isolated.invalid` } });
}
function list(query = '') {
  return listRoute(new NextRequest(`https://isolated.invalid/api/chat/conversations${query}`));
}
const bookingIds = Array.from({ length: 5 }, (_, i) => `50000000-0000-4000-8000-00000000000${i + 1}`);

beforeAll(async () => {
  state.pg = pg;
  const dialect = new PgDialect();
  for (const table of [schema.users, schema.drivers, schema.bookings, schema.bookingConversations, schema.auditLogs,
    schema.conversationParticipants, schema.bookingMessages, schema.messageAttachments, schema.messageReadState]) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.filter((column) => !['direct_driver_id', 'private_driver_user_id'].includes(column.name)).map((column) => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      const notNull = column.notNull || (name === 'booking_conversations' && column.name === 'booking_id');
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${notNull ? ' NOT NULL' : ''}${defaultSql}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  for (const file of ['0034_direct_driver_chat.sql', '0036_customer_guest_chat.sql', '0037_private_booking_chat_owner.sql']) {
    await pg.exec(readFileSync(`drizzle/migrations/${file}`, 'utf8'));
  }
  state.db = drizzle(pg, { schema });
}, 30_000);

beforeEach(async () => {
  vi.clearAllMocks();
  await pg.exec('TRUNCATE audit_logs,message_read_state,message_attachments,booking_messages,conversation_participants,booking_conversations,bookings,drivers,users CASCADE');
  await state.db.insert(schema.users).values([
    { id: admin, name: 'Admin', email: 'admin@isolated.invalid', role: 'admin' },
    { id: customer, name: 'Synthetic customer', email: 'customer@isolated.invalid', role: 'customer' },
    { id: driverUser, name: 'Sami Driver', email: 'driver@isolated.invalid', role: 'driver' },
  ]);
  await state.db.insert(schema.drivers).values([{ id: driverId, userId: driverUser }]);
  await state.db.insert(schema.bookings).values(bookingIds.map((id, i) => ({ id, refNumber: `ISO-${i + 1}`, userId: customer,
    driverId: i === 0 ? driverId : null, bookingType: 'emergency', serviceType: 'tyre_replacement', status: 'pending',
    addressLine: 'Synthetic address', lat: '55', lng: '-4', customerName: i === 1 ? 'Morag Findlay' : `Customer ${i + 1}`,
    customerEmail: 'customer@isolated.invalid', customerPhone: i === 2 ? '07700900555' : '000000000',
    priceSnapshot: {}, subtotal: '100', vatAmount: '20', totalAmount: '120' })));
  // Five customer threads with distinct activity times; ISO-4 is closed.
  await state.db.insert(schema.bookingConversations).values(bookingIds.map((bookingId, i) => ({ bookingId,
    channel: 'customer_admin', status: i === 3 ? 'closed' : 'open',
    updatedAt: new Date(Date.UTC(2026, 10, 1, 10, i)), createdAt: new Date(Date.UTC(2026, 10, 1, 9, i)) })));
  await getOrCreateDirectDriverConversation(admin, driverId);
  login(admin, 'admin');
});
afterAll(async () => { await pg.close(); });

describe('staff inbox filters used by Assisted Chat build 61', () => {
  it('keeps the original response for clients that send no new parameters', async () => {
    const body = await (await list()).json();
    expect(body.conversations).toHaveLength(6);
    expect(body.nextCursor).toBeNull();
    expect((await listConversations(admin, 'admin')).length).toBe(6);
  });

  it('splits customers, drivers and closed boxes', async () => {
    const refs = async (box: string) => (await (await list(`?box=${box}`)).json()).conversations.map((c: { bookingRef: string }) => c.bookingRef);
    expect(await refs('customers')).toEqual(['ISO-5', 'ISO-3', 'ISO-2', 'ISO-1']);
    expect(await refs('drivers')).toEqual(['Direct chat']);
    expect(await refs('closed')).toEqual(['ISO-4']);
  });

  it('searches booking ref, customer name, phone and driver name, treating wildcards literally', async () => {
    const refs = async (q: string) => (await (await list(`?q=${encodeURIComponent(q)}`)).json()).conversations.map((c: { bookingRef: string }) => c.bookingRef).sort();
    expect(await refs('iso-2')).toEqual(['ISO-2']);
    expect(await refs('morag')).toEqual(['ISO-2']);
    expect(await refs('900555')).toEqual(['ISO-3']);
    expect(await refs('sami')).toEqual(['Direct chat', 'ISO-1']);
    expect(await refs('%')).toEqual([]);
  });

  it('ignores search for non-staff roles', async () => {
    login(customer, 'customer');
    const body = await (await list('?q=morag')).json();
    expect(body.conversations.length).toBe(5);
  });

  it('pages with an opaque cursor without gaps or repeats', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const body = await (await list(`?box=customers&limit=2${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`)).json();
      seen.push(...body.conversations.map((c: { bookingRef: string }) => c.bookingRef));
      cursor = body.nextCursor;
      if (!cursor) break;
      expect(decodeConversationCursor(cursor)).not.toBeNull();
    }
    expect(seen).toEqual(['ISO-5', 'ISO-3', 'ISO-2', 'ISO-1']);
  });

  it('rejects malformed filters and cursors', async () => {
    expect((await list('?box=everything')).status).toBe(400);
    expect((await list('?before=not-a-cursor')).status).toBe(400);
    expect((await list('?limit=0')).status).toBe(400);
  });
});
