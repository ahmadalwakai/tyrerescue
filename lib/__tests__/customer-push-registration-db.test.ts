import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: null as { id: string; customerSessionVersion?: number } | null, booking: null as unknown,
  execute: null as ((statement: unknown) => Promise<unknown>) | null }));
vi.mock('@/app/api/mobile/customer/_lib', () => ({ getCustomerMobileUser: async () => mocks.user,
  unauthorizedResponse: () => new Response('{}', { status: 401 }) }));
vi.mock('@/lib/customer-booking-access', () => ({ authorizeCustomerBooking: async () => true }));
vi.mock('@/lib/db', () => ({ db: {
  execute: (statement: unknown) => mocks.execute!(statement),
  select: () => ({ from() { return this; }, where() { return this; }, limit: async () => mocks.booking ? [mocks.booking] : [] }),
} }));
import { POST } from '@/app/api/mobile/customer/push-token/route';

const pg = new PGlite();
const owner = '10000000-0000-4000-8000-000000000001';
const otherOwner = '10000000-0000-4000-8000-000000000002';
const bookingA = '20000000-0000-4000-8000-000000000001';
const bookingB = '20000000-0000-4000-8000-000000000002';
const oldToken = 'ExponentPushToken[previous]';
const newToken = 'ExponentPushToken[current]';
const dialect = new PgDialect();
const request = (body: object) => new NextRequest('https://example.test/api/mobile/customer/push-token', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: newToken, ...body }),
});
beforeAll(async () => {
  await pg.waitReady;
  mocks.execute = async statement => {
    const query = dialect.sqlToQuery(statement as Parameters<PgDialect['sqlToQuery']>[0]);
    return pg.query(query.sql, query.params);
  };
}, 30_000);
beforeEach(async () => {
  mocks.user = null; mocks.booking = null;
  vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'true');
  await pg.exec(`DROP TABLE IF EXISTS customer_push_subscriptions, customer_push_tokens, bookings, users;
    CREATE TABLE users(id uuid PRIMARY KEY, role text DEFAULT 'customer', customer_suspended_at timestamptz, customer_session_version integer DEFAULT 0);
    INSERT INTO users(id) VALUES ('${owner}'),('${otherOwner}');
    CREATE TABLE bookings(id uuid PRIMARY KEY, user_id uuid);
    INSERT INTO bookings VALUES('${bookingA}',NULL),('${bookingB}',NULL);
    CREATE TABLE customer_push_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid,
      token text NOT NULL UNIQUE, platform text, is_active boolean DEFAULT true,
      booking_id uuid, last_ref_number text, updated_at timestamptz DEFAULT NOW(), notification_version integer DEFAULT 0,
      customer_session_version integer);
    CREATE TABLE customer_push_subscriptions (push_token_id uuid REFERENCES customer_push_tokens(id),
      booking_id uuid NOT NULL, owner_user_id uuid, UNIQUE(push_token_id, booking_id));`);
});
afterAll(async () => { vi.unstubAllEnvs(); await pg.close(); });
async function oldDevice(userId: string | null) {
  const result = await pg.query<{ id: string }>('INSERT INTO customer_push_tokens (user_id, token) VALUES ($1, $2) RETURNING id', [userId, oldToken]);
  const id = result.rows[0].id;
  await pg.query('INSERT INTO customer_push_subscriptions VALUES ($1, $2, $4), ($1, $3, $4)', [id, bookingA, bookingB, userId]);
  return id;
}
async function previous() {
  return (await pg.query<{ is_active: boolean }>('SELECT is_active FROM customer_push_tokens WHERE token = $1', [oldToken])).rows[0];
}
async function previousBookings() {
  return (await pg.query<{ booking_id: string }>(`SELECT s.booking_id FROM customer_push_subscriptions s
    JOIN customer_push_tokens t ON t.id = s.push_token_id WHERE t.token = $1 ORDER BY s.booking_id`, [oldToken])).rows.map(row => row.booking_id);
}

describe('customer push registration token rotation in PostgreSQL', () => {
  it('persists the new binary notification capability and accepts an older client later', async () => {
    mocks.user = { id: owner };
    expect((await POST(request({ notificationVersion: 1 }))).status).toBe(200);
    expect((await pg.query('SELECT notification_version FROM customer_push_tokens')).rows).toEqual([{ notification_version: 1 }]);
    expect((await POST(request({}))).status).toBe(200);
    expect((await pg.query('SELECT notification_version FROM customer_push_tokens')).rows).toEqual([{ notification_version: 0 }]);
  });
  it('keeps registration working before the new migration when the feature is disabled', async () => {
    vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'false');
    await pg.exec('ALTER TABLE customer_push_tokens DROP COLUMN notification_version');
    mocks.user = { id: owner };
    expect((await POST(request({ notificationVersion: 1 }))).status).toBe(200);
  });
  it('atomically retires only a previous token belonging to the authenticated account', async () => {
    await oldDevice(owner); mocks.user = { id: owner };
    expect((await POST(request({ previousToken: oldToken, notificationVersion: 1 }))).status).toBe(200);
    expect(await previous()).toEqual({ is_active: false });
    expect(await previousBookings()).toEqual([]);
    expect((await pg.query('SELECT user_id, is_active FROM customer_push_tokens WHERE token = $1', [newToken])).rows)
      .toEqual([{ user_id: owner, is_active: true }]);
  });
  it('cannot retire another account token by supplying its value', async () => {
    await oldDevice(otherOwner); mocks.user = { id: owner };
    expect((await POST(request({ previousToken: oldToken }))).status).toBe(200);
    expect(await previous()).toEqual({ is_active: true });
    expect(await previousBookings()).toEqual([bookingA, bookingB]);
  });
  it('transfers only the proven guest booking while preserving other guest subscriptions', async () => {
    await oldDevice(null); mocks.booking = { id: bookingA, refNumber: 'TR-A', userId: null };
    expect((await POST(request({ previousToken: oldToken, refNumber: 'TR-A', notificationVersion: 1 }))).status).toBe(200);
    expect(await previous()).toEqual({ is_active: true });
    expect(await previousBookings()).toEqual([bookingB]);
    expect((await pg.query(`SELECT s.booking_id, s.owner_user_id FROM customer_push_subscriptions s
      JOIN customer_push_tokens t ON t.id = s.push_token_id WHERE t.token = $1`, [newToken])).rows)
      .toEqual([{ booking_id: bookingA, owner_user_id: null }]);
  });
  it('does not retire account-bound devices through guest booking access', async () => {
    await oldDevice(otherOwner); mocks.booking = { id: bookingA, refNumber: 'TR-A', userId: otherOwner };
    await pg.query('UPDATE bookings SET user_id=$1 WHERE id=$2', [otherOwner, bookingA]);
    expect((await POST(request({ previousToken: oldToken, refNumber: 'TR-A' }))).status).toBe(200);
    expect(await previous()).toEqual({ is_active: true });
    expect(await previousBookings()).toEqual([bookingA, bookingB]);
  });
  it('ignores self-rotation and rejects malformed capability versions', async () => {
    mocks.user = { id: owner };
    expect((await POST(request({ previousToken: newToken, notificationVersion: 1 }))).status).toBe(200);
    expect((await pg.query('SELECT is_active FROM customer_push_tokens')).rows).toEqual([{ is_active: true }]);
    for (const notificationVersion of [-1, 2, 1.5, '1']) {
      expect((await POST(request({ notificationVersion }))).status).toBe(400);
    }
  });
  it.each(['suspended', 'revoked', 'deleted'])('blocks a stale authenticated registration after %s and leaves prior bindings intact', async (scenario) => {
    await oldDevice(owner); mocks.user = { id: owner, customerSessionVersion: 0 };
    if (scenario === 'suspended') await pg.query('UPDATE users SET customer_suspended_at=now() WHERE id=$1', [owner]);
    if (scenario === 'revoked') await pg.query('UPDATE users SET customer_session_version=1 WHERE id=$1', [owner]);
    if (scenario === 'deleted') await pg.query("UPDATE users SET role='deleted_customer' WHERE id=$1", [owner]);
    expect((await POST(request({ previousToken: oldToken }))).status).toBe(401);
    expect(await previous()).toEqual({ is_active: true });
    expect(await previousBookings()).toEqual([bookingA, bookingB]);
    expect((await pg.query('SELECT token FROM customer_push_tokens WHERE token=$1', [newToken])).rows).toEqual([]);
  });
  it('binds a fresh login generation and rejects guest registrations for suspended registered booking owners', async () => {
    await pg.query('UPDATE users SET customer_session_version=2 WHERE id=$1', [owner]);
    mocks.user = { id: owner, customerSessionVersion: 2 };
    expect((await POST(request({}))).status).toBe(200);
    expect((await pg.query('SELECT customer_session_version FROM customer_push_tokens')).rows).toEqual([{ customer_session_version: 2 }]);
    mocks.user = null; mocks.booking = { id: bookingA, refNumber: 'TR-A', userId: owner };
    await pg.query('UPDATE bookings SET user_id=$1 WHERE id=$2', [owner, bookingA]);
    await pg.query('UPDATE users SET customer_suspended_at=now() WHERE id=$1', [owner]);
    expect((await POST(request({ refNumber: 'TR-A' }))).status).toBe(403);
  });
});
