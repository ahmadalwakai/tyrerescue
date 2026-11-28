import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { execute: holder.execute } }));
import { authorizeCustomerLiveActivities, claimCustomerLiveActivities, dueCustomerLiveActivityBookings, registerCustomerLiveActivity, revokeCustomerLiveActivity } from '@/lib/live-activities/store';

const client = new PGlite();
const dialect = new PgDialect();
const bookingA = '00000000-0000-0000-0000-000000000001';
const bookingB = '00000000-0000-0000-0000-000000000002';
const owner = '10000000-0000-4000-8000-000000000001';
const input = { bookingId: bookingA, activityId: 'activity-a', pushToken: 'a'.repeat(64), environment: 'production' as const };
beforeAll(async () => {
  await client.exec(`CREATE TABLE users (id uuid PRIMARY KEY, role text DEFAULT 'customer', customer_suspended_at timestamptz, customer_session_version integer DEFAULT 0);
    CREATE TABLE bookings (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id));
    INSERT INTO users(id) VALUES('${owner}');`);
  await client.exec(readFileSync('drizzle/migrations/0039_customer_live_activities.sql', 'utf8'));
  await client.exec(`ALTER TABLE customer_live_activities ADD COLUMN owner_user_id uuid REFERENCES users(id);
    ALTER TABLE customer_live_activities ADD COLUMN customer_session_version integer;
    INSERT INTO bookings(id) VALUES ('${bookingA}'), ('${bookingB}')`);
  holder.execute.mockImplementation(async (statement: SQL) => { const query = dialect.sqlToQuery(statement); return client.query(query.sql, query.params); });
});
beforeEach(async () => { await client.exec("DELETE FROM customer_live_activities; UPDATE bookings SET user_id=NULL; UPDATE users SET role='customer', customer_suspended_at=NULL, customer_session_version=0"); });
afterAll(async () => { await client.close(); });

describe('Live Activity storage with real PostgreSQL semantics', () => {
  it('rotates one token idempotently without extending its lifetime', async () => {
    expect(await registerCustomerLiveActivity(input)).toBe(true);
    const before = (await client.query<{ expires_at: Date }>('SELECT expires_at FROM customer_live_activities')).rows[0].expires_at;
    expect(await registerCustomerLiveActivity({ ...input, pushToken: 'b'.repeat(64) })).toBe(true);
    const rows = (await client.query<{ push_token: string; expires_at: Date }>('SELECT * FROM customer_live_activities')).rows;
    expect(rows).toHaveLength(1); expect(rows[0].push_token).toBe('b'.repeat(64)); expect(rows[0].expires_at).toEqual(before);
  });
  it('cannot move an activity to another booking or renew an expired activity', async () => {
    await registerCustomerLiveActivity(input);
    expect(await registerCustomerLiveActivity({ ...input, bookingId: bookingB })).toBe(false);
    await client.exec("UPDATE customer_live_activities SET expires_at = NOW() - INTERVAL '1 second'");
    expect(await registerCustomerLiveActivity(input)).toBe(false);
  });
  it('throttles repeated snapshots while allowing a status transition immediately', async () => {
    await registerCustomerLiveActivity(input);
    expect(await claimCustomerLiveActivities(bookingA, 'en_route')).toHaveLength(1);
    expect(await claimCustomerLiveActivities(bookingA, 'en_route')).toHaveLength(0);
    expect(await claimCustomerLiveActivities(bookingA, 'arrived')).toHaveLength(1);
    expect(await claimCustomerLiveActivities(bookingB, 'arrived')).toHaveLength(0);
  });
  it('revocation requires both delivery credentials, and old credentials cannot revoke a rotated token', async () => {
    await registerCustomerLiveActivity(input);
    await revokeCustomerLiveActivity(input.activityId, 'wrong');
    expect(await dueCustomerLiveActivityBookings()).toEqual([bookingA]);
    await revokeCustomerLiveActivity(input.activityId, input.pushToken);
    expect(await dueCustomerLiveActivityBookings()).toEqual([]);
  });
  it('prunes expired delivery credentials even when APNs never answers', async () => {
    await registerCustomerLiveActivity(input);
    await client.exec("UPDATE customer_live_activities SET expires_at = NOW() - INTERVAL '2 days'");
    expect(await dueCustomerLiveActivityBookings()).toEqual([]);
  });
  it('binds account generation and suppresses a registration left over after session revocation', async () => {
    await client.query('UPDATE bookings SET user_id=$1 WHERE id=$2', [owner, bookingA]);
    const account = { userId: owner, sessionVersion: 0 };
    expect(await registerCustomerLiveActivity({ ...input, account })).toBe(true);
    const claimed = await claimCustomerLiveActivities(bookingA, 'en_route');
    expect(claimed).toHaveLength(1);
    await client.query('UPDATE users SET customer_session_version=1 WHERE id=$1', [owner]);
    expect(await authorizeCustomerLiveActivities(claimed)).toEqual([]);
    expect(await claimCustomerLiveActivities(bookingA, 'arrived')).toEqual([]);
    expect(await registerCustomerLiveActivity({ ...input, account })).toBe(false);
    expect(await registerCustomerLiveActivity({ ...input, account: { userId: owner, sessionVersion: 1 } })).toBe(true);
    expect(await claimCustomerLiveActivities(bookingA, 'arrived')).toHaveLength(1);
  });
  it('preserves valid guest capabilities but refuses suspended/deleted registered owners', async () => {
    await client.query('UPDATE bookings SET user_id=$1 WHERE id=$2', [owner, bookingA]);
    await client.query('UPDATE users SET customer_session_version=3 WHERE id=$1', [owner]);
    expect(await registerCustomerLiveActivity(input)).toBe(true);
    const subscriptions = await claimCustomerLiveActivities(bookingA, 'en_route');
    expect(subscriptions).toHaveLength(1);
    await client.query('UPDATE users SET customer_suspended_at=now() WHERE id=$1', [owner]);
    expect(await registerCustomerLiveActivity({ ...input, activityId: 'activity-b' })).toBe(false);
    expect(await authorizeCustomerLiveActivities(subscriptions)).toEqual([]);
    await client.query("UPDATE users SET customer_suspended_at=NULL,role='deleted_customer' WHERE id=$1", [owner]);
    expect(await registerCustomerLiveActivity({ ...input, activityId: 'activity-b' })).toBe(false);
  });
});
