// Disposable PostgreSQL and synthetic identities; no live services or pushes.
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ pg: null as unknown as PGlite }));
vi.mock('@/lib/db', () => ({ db: { execute: async (statement: Parameters<PgDialect['sqlToQuery']>[0]) => {
  const query = new PgDialect().sqlToQuery(statement);
  return state.pg.query(query.sql, query.params);
} } }));
import { getCustomerAccountBadge, getCustomerBookingBadge, getCustomerPushBadge } from '@/lib/notifications/customer-notification-badge';

const pg = new PGlite();
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const customerA = id(1), customerB = id(2), staff = id(3);
const bookingA = id(11), bookingB = id(12), guestBooking = id(13);
const adminChat = id(21), driverChat = id(22), staffChat = id(23), otherChat = id(24), guestChat = id(25), directChat = id(26);
const deviceA = id(31), guestDevice = id(32);
const message = (n: number) => id(100 + n);

beforeAll(async () => {
  state.pg = pg;
  await pg.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, role text NOT NULL);
    CREATE TABLE bookings (id uuid PRIMARY KEY, user_id uuid);
    CREATE TABLE booking_conversations (id uuid PRIMARY KEY, booking_id uuid, channel text, direct_driver_id uuid, status text NOT NULL DEFAULT 'open');
    CREATE TABLE booking_messages (id uuid PRIMARY KEY, conversation_id uuid, sender_id uuid, sender_role text, message_type text, created_at timestamptz);
    CREATE TABLE message_read_state (conversation_id uuid, user_id uuid, last_read_message_id uuid, unread_count integer);
    CREATE TABLE guest_chat_read_state (conversation_id uuid PRIMARY KEY, last_read_message_id uuid, last_read_at timestamptz);
    CREATE TABLE customer_push_tokens (id uuid PRIMARY KEY, user_id uuid, is_active boolean);
    CREATE TABLE customer_push_subscriptions (push_token_id uuid, booking_id uuid, owner_user_id uuid);
  `);
}, 30_000);
beforeEach(async () => {
  await pg.exec('TRUNCATE users, bookings, booking_conversations, booking_messages, message_read_state, guest_chat_read_state, customer_push_tokens, customer_push_subscriptions');
  for (const [userId, role] of [[customerA, 'customer'], [customerB, 'customer'], [staff, 'admin']]) {
    await pg.query('INSERT INTO users VALUES ($1,$2)', [userId, role]);
  }
  for (const [bookingId, userId] of [[bookingA, customerA], [bookingB, customerB], [guestBooking, null]]) {
    await pg.query('INSERT INTO bookings VALUES ($1,$2)', [bookingId, userId]);
  }
  for (const [conversationId, bookingId, channel, driverId] of [
    [adminChat, bookingA, 'customer_admin', null], [driverChat, bookingA, 'customer_driver', null],
    [staffChat, bookingA, 'admin_driver', null], [otherChat, bookingB, 'customer_admin', null],
    [guestChat, guestBooking, 'customer_admin', null], [directChat, null, 'admin_driver', id(50)],
  ]) await pg.query('INSERT INTO booking_conversations (id,booking_id,channel,direct_driver_id) VALUES ($1,$2,$3,$4)', [conversationId, bookingId, channel, driverId]);
  for (let n = 1; n <= 10; n += 1) {
    const conversation = n <= 5 ? adminChat : ({ 6: driverChat, 7: otherChat, 8: guestChat, 9: staffChat, 10: directChat } as Record<number, string>)[n];
    await pg.query('INSERT INTO booking_messages VALUES ($1,$2,$3,$4,$5,$6)', [message(n), conversation, n === 4 ? customerA : staff,
      n === 4 ? 'customer' : n === 6 ? 'driver' : 'admin', n === 5 ? 'admin_note' : 'text',
      `2026-10-31T12:00:${String(n === 3 ? 2 : n).padStart(2, '0')}Z`]);
  }
  await pg.query('INSERT INTO customer_push_tokens VALUES ($1,$2,true),($3,NULL,true)', [deviceA, customerA, guestDevice]);
});
afterAll(async () => { await pg.close(); });

describe('authorised absolute customer unread badges', () => {
  it('counts incoming messages only across the account-owned customer channels', async () => {
    expect(await getCustomerAccountBadge(customerA)).toBe(4);
    expect(await getCustomerAccountBadge(customerB)).toBe(1);
    expect(await getCustomerAccountBadge(staff)).toBe(0);
    expect(await getCustomerPushBadge(deviceA)).toBe(4);
  });
  it('uses exact message ID tie-breaking and the furthest historic duplicate marker', async () => {
    await pg.query('INSERT INTO message_read_state VALUES ($1,$2,$3,999)', [adminChat, customerA, message(2)]);
    expect(await getCustomerAccountBadge(customerA)).toBe(2);
    await pg.query('INSERT INTO message_read_state VALUES ($1,$2,$3,999),($1,$2,$4,999)', [adminChat, customerA, message(1), message(3)]);
    expect(await getCustomerAccountBadge(customerA)).toBe(1);
  });
  it('does not treat another conversation or another customer marker as read authority', async () => {
    await pg.query('INSERT INTO message_read_state VALUES ($1,$2,$3,0),($1,$4,$5,0)', [adminChat, customerA, message(7), customerB, message(3)]);
    expect(await getCustomerAccountBadge(customerA)).toBe(4);
  });
  it('ignores timestamp-less legacy markers and hides archived threads from the badge', async () => {
    await pg.query('UPDATE booking_messages SET created_at=NULL WHERE id=$1', [message(5)]);
    await pg.query('INSERT INTO message_read_state VALUES ($1,$2,$3,0),($1,$2,$4,0)', [adminChat, customerA, message(2), message(5)]);
    expect(await getCustomerAccountBadge(customerA)).toBe(2);
    await pg.query("UPDATE booking_conversations SET status='archived' WHERE id=$1", [driverChat]);
    expect(await getCustomerAccountBadge(customerA)).toBe(1);
  });
  it('keeps guest markers separate from account markers and scopes an explicit proof to one booking', async () => {
    await pg.query('INSERT INTO guest_chat_read_state VALUES ($1,$2,$3)', [adminChat, message(2), '2099-01-01T00:00:00Z']);
    expect(await getCustomerBookingBadge(bookingA, null)).toBe(2);
    expect(await getCustomerBookingBadge(bookingA, customerA)).toBe(4);
    expect(await getCustomerBookingBadge(bookingA, customerB)).toBe(0);
  });
  it('sums active guest subscriptions once and rejects stale subscriptions after account rebinding', async () => {
    await pg.query('INSERT INTO customer_push_subscriptions VALUES ($1,$2,NULL),($1,$3,NULL),($1,$2,NULL)', [guestDevice, bookingA, guestBooking]);
    expect(await getCustomerPushBadge(guestDevice)).toBe(5);
    await pg.query('UPDATE customer_push_tokens SET user_id=$2 WHERE id=$1', [guestDevice, customerB]);
    expect(await getCustomerPushBadge(guestDevice)).toBe(1);
    await pg.query('UPDATE customer_push_tokens SET is_active=false WHERE id=$1', [guestDevice]);
    expect(await getCustomerPushBadge(guestDevice)).toBe(0);
  });
  it('uses guest read scope for an explicit capability attached to a different signed-in account', async () => {
    await pg.query('INSERT INTO customer_push_subscriptions VALUES ($1,$2,$3)', [deviceA, guestBooking, customerA]);
    expect(await getCustomerPushBadge(deviceA)).toBe(5);
    await pg.query('INSERT INTO guest_chat_read_state VALUES ($1,$2,$3)', [guestChat, message(8), '2026-10-31T12:00:08Z']);
    expect(await getCustomerPushBadge(deviceA)).toBe(4);
  });
  it('does not leak a count through a removed account or a token bound to staff', async () => {
    await pg.query('DELETE FROM users WHERE id=$1', [customerA]);
    expect(await getCustomerPushBadge(deviceA)).toBe(0);
    await pg.query('UPDATE customer_push_tokens SET user_id=$2 WHERE id=$1', [deviceA, staff]);
    expect(await getCustomerPushBadge(deviceA)).toBe(0);
  });
});
