import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { execute: holder.execute } }));
import { authorizeCustomerPushJobs, claimCustomerPushJobs, enqueueCustomerPush, maintainCustomerPushOutbox, settleCustomerPushJob } from '../notifications/customer-push-store';

const pg = new PGlite(), dialect = new PgDialect();
const userA = '10000000-0000-4000-8000-000000000001', userB = '10000000-0000-4000-8000-000000000002';
const booking = '20000000-0000-4000-8000-000000000001', device = '30000000-0000-4000-8000-000000000001';
const driver = '40000000-0000-4000-8000-000000000001', subscription = '50000000-0000-4000-8000-000000000001';
const conversation = '60000000-0000-4000-8000-000000000001', revision = '70000000-0000-4000-8000-000000000001';
const input = { bookingId: booking, status: 'en_route' };
const event = 'a'.repeat(64);

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, role text NOT NULL, customer_suspended_at timestamptz, customer_session_version integer DEFAULT 0);
    CREATE TABLE drivers (id uuid PRIMARY KEY, current_lat numeric, current_lng numeric, location_at timestamptz);
    CREATE TABLE bookings (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id), ref_number text, status text, driver_id uuid REFERENCES drivers(id), lat numeric, lng numeric, updated_at timestamptz);
    CREATE TABLE booking_status_history (id uuid PRIMARY KEY, booking_id uuid REFERENCES bookings(id) ON DELETE CASCADE, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_push_tokens (id uuid PRIMARY KEY, token text UNIQUE NOT NULL, user_id uuid REFERENCES users(id), is_active boolean NOT NULL DEFAULT true, platform text DEFAULT 'ios', updated_at timestamptz DEFAULT NOW(), customer_session_version integer);
    CREATE TABLE customer_push_subscriptions (id uuid PRIMARY KEY, booking_id uuid REFERENCES bookings(id) ON DELETE CASCADE, push_token_id uuid REFERENCES customer_push_tokens(id) ON DELETE CASCADE, owner_user_id uuid REFERENCES users(id));
    CREATE TABLE booking_conversations (id uuid PRIMARY KEY, booking_id uuid REFERENCES bookings(id) ON DELETE CASCADE, channel text, status text);
  `);
  const migration = readFileSync('drizzle/migrations/0041_customer_push_outbox.sql', 'utf8');
  await pg.exec(migration); await pg.exec(migration);
  holder.execute.mockImplementation((statement: SQL) => { const query = dialect.sqlToQuery(statement); return pg.query(query.sql, query.params); });
});
beforeEach(async () => {
  await pg.exec(`TRUNCATE customer_push_outbox, customer_push_subscriptions, booking_conversations, booking_status_history, customer_push_tokens, bookings, drivers, users CASCADE;
    INSERT INTO users(id,role) VALUES ('${userA}', 'customer'), ('${userB}', 'customer');
    INSERT INTO drivers VALUES ('${driver}', 55.8601, -4.25, NOW());
    INSERT INTO bookings VALUES ('${booking}', '${userA}', 'TR-A', 'en_route', '${driver}', 55.86, -4.25, NOW());
    INSERT INTO customer_push_tokens (id, token, user_id) VALUES ('${device}', 'ExpoPushToken[isolated]', '${userA}');
    INSERT INTO booking_status_history (id, booking_id) VALUES ('${revision}', '${booking}');`);
});
afterAll(async () => { await pg.close(); });

async function row() { return (await pg.query<Record<string, unknown>>('SELECT * FROM customer_push_outbox')).rows[0]; }
async function queued() { expect(await enqueueCustomerPush(input, event)).toBe(true); return (await claimCustomerPushJobs('pending'))[0]; }

describe('customer outbox with real isolated PostgreSQL semantics', () => {
  it('migrates older devices to version zero and deduplicates without extending expiry or resetting acceptance', async () => {
    expect((await pg.query('SELECT notification_version FROM customer_push_tokens')).rows).toEqual([{ notification_version: 0 }]);
    const job = await queued();
    const expiry = (await row()).expires_at;
    await settleCustomerPushJob(job, { state: 'accepted', ticketId: 'ticket-a' });
    expect(await enqueueCustomerPush(input, event)).toBe(true);
    expect((await row()).state).toBe('receipt_pending'); expect((await row()).expires_at).toEqual(expiry);
    expect((await pg.query('SELECT count(*)::int AS count FROM customer_push_outbox')).rows[0]).toEqual({ count: 1 });
  });
  it('claims an event once across overlapping workers and fences an expired worker', async () => {
    await enqueueCustomerPush(input, event);
    const [a, b] = await Promise.all([claimCustomerPushJobs('pending'), claimCustomerPushJobs('pending')]);
    expect(a.length + b.length).toBe(1);
    const old = [...a, ...b][0];
    await pg.exec("UPDATE customer_push_outbox SET lease_until = NOW() - INTERVAL '1 second'");
    const replacement = (await claimCustomerPushJobs('pending'))[0];
    expect(replacement.lease_token).not.toBe(old.lease_token);
    expect(await settleCustomerPushJob(old, { state: 'rejected', code: 'DeviceNotRegistered' })).toBe('lease_lost');
    expect((await pg.query('SELECT is_active FROM customer_push_tokens')).rows[0]).toEqual({ is_active: true });
    expect(await settleCustomerPushJob(replacement, { state: 'accepted', ticketId: 'new-ticket' })).toBe('receipt_pending');
  });
  it.each(['device_rebound', 'booking_reassigned', 'account_deleted', 'account_suspended', 'sessions_revoked', 'device_inactive'])('rechecks authorization after %s', async scenario => {
    const job = await queued(); expect(await authorizeCustomerPushJobs([job])).toHaveLength(1);
    if (scenario === 'device_rebound') await pg.query('UPDATE customer_push_tokens SET user_id = $1', [userB]);
    if (scenario === 'booking_reassigned') await pg.query('UPDATE bookings SET user_id = $1', [userB]);
    if (scenario === 'account_deleted') await pg.query("UPDATE users SET role = 'deleted' WHERE id = $1", [userA]);
    if (scenario === 'account_suspended') await pg.query('UPDATE users SET customer_suspended_at=now() WHERE id=$1', [userA]);
    if (scenario === 'sessions_revoked') await pg.query('UPDATE users SET customer_session_version=1 WHERE id=$1', [userA]);
    if (scenario === 'device_inactive') await pg.exec('UPDATE customer_push_tokens SET is_active = false');
    expect(await authorizeCustomerPushJobs([job])).toHaveLength(0);
    expect(await enqueueCustomerPush(input, 'b'.repeat(64))).toBe(false);
  });
  it('binds a guest event to the exact subscription even if a later subscription is recreated', async () => {
    await pg.exec(`UPDATE customer_push_tokens SET user_id = NULL;
      INSERT INTO customer_push_subscriptions VALUES ('${subscription}', '${booking}', '${device}', NULL);`);
    const job = await queued(); expect(job.recipient_user_id).toBeNull(); expect(job.subscription_id).toBe(subscription);
    expect(await authorizeCustomerPushJobs([job])).toHaveLength(1);
    await pg.exec(`DELETE FROM customer_push_subscriptions; INSERT INTO customer_push_subscriptions VALUES (gen_random_uuid(), '${booking}', '${device}', NULL);`);
    expect(await authorizeCustomerPushJobs([job])).toHaveLength(0);
  });
  it('does not enqueue another account from an old guest subscription', async () => {
    await pg.exec(`UPDATE customer_push_tokens SET user_id = '${userB}'; INSERT INTO customer_push_subscriptions VALUES ('${subscription}', '${booking}', '${device}', NULL);`);
    expect(await enqueueCustomerPush(input, event)).toBe(false);
  });
  it('rechecks chat visibility and never authorizes a private staff thread', async () => {
    await pg.exec(`INSERT INTO booking_conversations VALUES ('${conversation}', '${booking}', 'customer_admin', 'open');`);
    await enqueueCustomerPush({ ...input, status: 'message', data: { conversationId: conversation } }, event);
    const job = (await claimCustomerPushJobs('pending'))[0];
    expect(await authorizeCustomerPushJobs([job])).toHaveLength(1);
    await pg.exec("UPDATE booking_conversations SET channel = 'admin_driver'");
    expect(await authorizeCustomerPushJobs([job])).toHaveLength(0);
  });
  it('detects a backtracked status generation even if the current status has the same name', async () => {
    const job = await queued();
    expect((await authorizeCustomerPushJobs([job]))[0].same_revision).toBe(true);
    await pg.exec(`INSERT INTO booking_status_history VALUES (gen_random_uuid(), '${booking}', NOW() + INTERVAL '1 second');`);
    expect((await authorizeCustomerPushJobs([job]))[0].same_revision).toBe(false);
  });
  it('continues checking accepted receipts after send expiry, and never resends on a missing receipt/transport outage', async () => {
    const job = await queued();
    await settleCustomerPushJob(job, { state: 'accepted', ticketId: 'ticket-a' });
    await pg.exec("UPDATE customer_push_outbox SET expires_at = NOW() - INTERVAL '1 second', available_at = NOW()");
    await maintainCustomerPushOutbox();
    const check = (await claimCustomerPushJobs('receipt_pending'))[0]; expect(check.ticket_id).toBe('ticket-a');
    expect(await settleCustomerPushJob(check, { state: 'retry', code: 'TransportError' })).toBe('receipt_pending');
    expect(await claimCustomerPushJobs('pending')).toHaveLength(0);
    await pg.exec('UPDATE customer_push_outbox SET available_at = NOW()');
    const next = (await claimCustomerPushJobs('receipt_pending'))[0];
    expect(await settleCustomerPushJob(next, { state: 'provider_accepted' })).toBe('provider_accepted');
  });
  it('deactivates a rejected token only when it still belongs to the frozen account', async () => {
    let job = await queued();
    await settleCustomerPushJob(job, { state: 'accepted', ticketId: 'ticket-a' });
    await pg.exec('UPDATE customer_push_outbox SET available_at = NOW()');
    job = (await claimCustomerPushJobs('receipt_pending'))[0];
    await pg.query('UPDATE customer_push_tokens SET user_id = $1', [userB]);
    await settleCustomerPushJob(job, { state: 'rejected', code: 'DeviceNotRegistered' });
    expect((await pg.query('SELECT is_active FROM customer_push_tokens')).rows[0]).toEqual({ is_active: true });
  });
  it('backs off transient sends, limits attempts, and expires abandoned pending work', async () => {
    const job = await queued();
    expect(await settleCustomerPushJob(job, { state: 'retry', code: 'HTTP_503' })).toBe('pending');
    expect(new Date((await row()).available_at as string).getTime()).toBeGreaterThan(Date.now() + 25_000);
    expect(await claimCustomerPushJobs('pending')).toHaveLength(0);
    await pg.exec('UPDATE customer_push_outbox SET attempts = 6');
    await maintainCustomerPushOutbox(); expect((await row()).state).toBe('failed');
    await pg.exec("UPDATE customer_push_outbox SET state = 'pending', attempts = 1, expires_at = NOW() - INTERVAL '1 second'");
    await maintainCustomerPushOutbox(); expect((await row()).state).toBe('expired');
  });
  it('marks unresolved old receipts unknown rather than delivered or resending', async () => {
    const job = await queued(); await settleCustomerPushJob(job, { state: 'accepted', ticketId: 'ticket-a' });
    await pg.exec("UPDATE customer_push_outbox SET ticket_at = NOW() - INTERVAL '25 hours'");
    await maintainCustomerPushOutbox(); expect((await row()).state).toBe('receipt_unknown');
    expect(await claimCustomerPushJobs('pending')).toHaveLength(0);
  });
});
