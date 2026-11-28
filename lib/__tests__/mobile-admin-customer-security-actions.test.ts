// Security mutations run against disposable PostgreSQL and synthetic users only.
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ execute: vi.fn(), getMobileAdminUser: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { execute: state.execute } }));
vi.mock('@/app/api/mobile/admin/_lib', () => ({ getMobileAdminUser: state.getMobileAdminUser }));
import { POST } from '../../app/api/mobile/admin/customers/[id]/actions/route';
import { customerListQuerySchema, listManagedCustomers } from '../admin/customer-management';

const pg = new PGlite();
const dialect = new PgDialect();
const admin = '10000000-0000-4000-8000-000000000001';
const customer = '10000000-0000-4000-8000-000000000002';
const other = '10000000-0000-4000-8000-000000000003';
const version = '2026-10-01T12:00:00.123456Z';
const identityTables = ['accounts', 'customer_saved_addresses', 'conversation_participants', 'message_read_state', 'agent_memory', 'chat_sessions'];
const linkTables = ['password_reset_tokens', 'email_verification_tokens', 'customer_email_changes'];
const context = (id = customer) => ({ params: Promise.resolve({ id }) });
const request = (input: unknown) => new Request('https://synthetic.invalid/api/mobile/admin/customers/actions', {
  method: 'POST', headers: { Authorization: 'Bearer synthetic-admin', 'Content-Type': 'application/json' }, body: JSON.stringify(input),
});
const action = (name: string, fields: Record<string, unknown> = {}) => ({ action: name, expectedUpdatedAt: version, ...fields });

beforeAll(async () => {
  await pg.exec(`CREATE TABLE users (
    id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, phone text, role text NOT NULL,
    email_verified boolean, created_at timestamptz, updated_at timestamptz, password_hash text,
    customer_session_version integer NOT NULL DEFAULT 0, customer_suspended_at timestamptz, customer_suspension_reason text
  );
  CREATE TABLE bookings (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id), created_at timestamptz);
  CREATE TABLE audit_logs (id uuid DEFAULT gen_random_uuid(), actor_user_id uuid REFERENCES users(id), actor_role text,
    entity_type text, entity_id uuid, action text, before_json jsonb, after_json jsonb, user_agent text);
  CREATE TABLE customer_email_changes (id uuid DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id), previous_email text,
    new_email text, session_version integer, used_at timestamptz, expires_at timestamptz, created_at timestamptz DEFAULT now());
  CREATE TABLE customer_push_tokens (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id));
  CREATE TABLE customer_push_subscriptions (id uuid DEFAULT gen_random_uuid(), push_token_id uuid REFERENCES customer_push_tokens(id) ON DELETE CASCADE,
    booking_id uuid REFERENCES bookings(id), owner_user_id uuid REFERENCES users(id));
  CREATE TABLE customer_push_outbox (id uuid DEFAULT gen_random_uuid(), push_token_id uuid REFERENCES customer_push_tokens(id) ON DELETE CASCADE,
    recipient_user_id uuid, booking_owner_id uuid);
  CREATE TABLE customer_live_activities (activity_id text PRIMARY KEY, booking_id uuid REFERENCES bookings(id), owner_user_id uuid REFERENCES users(id));
  CREATE TABLE retained_invoices (user_id uuid REFERENCES users(id), amount numeric);
  CREATE TABLE retained_messages (sender_id uuid REFERENCES users(id), body text);`);
  for (const table of [...identityTables, 'password_reset_tokens', 'email_verification_tokens']) {
    await pg.exec(`CREATE TABLE ${table} (id uuid DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id));`);
  }
}, 30_000);
beforeEach(async () => {
  await pg.exec('TRUNCATE users, audit_logs CASCADE');
  state.getMobileAdminUser.mockReset().mockResolvedValue({ id: admin, role: 'admin' });
  state.execute.mockReset().mockImplementation(async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    return pg.query(compiled.sql, compiled.params);
  });
  for (const [id, role] of [[admin, 'admin'], [customer, 'customer'], [other, 'customer']]) {
    await pg.query(`INSERT INTO users (id,name,email,phone,role,email_verified,created_at,updated_at,password_hash)
      VALUES ($1,'Synthetic identity',$2,'07000000000',$3,true,$4,$4,'private-hash')`, [id, `${id}@synthetic.invalid`, role, version]);
  }
  for (const table of [...identityTables, 'password_reset_tokens', 'email_verification_tokens']) {
    await pg.query(`INSERT INTO ${table}(user_id) VALUES ($1),($2)`, [customer, other]);
  }
  for (const id of [customer, other]) {
    await pg.query('INSERT INTO customer_email_changes(user_id,previous_email,new_email,session_version,expires_at) VALUES ($1,$2,$3,0,now()+interval \'1 hour\')', [id, `${id}@synthetic.invalid`, `new-${id}@synthetic.invalid`]);
    await pg.query('INSERT INTO bookings(id,user_id,created_at) VALUES($1,$1,$2)', [id, version]);
    await pg.query('INSERT INTO customer_push_tokens(id,user_id) VALUES($1,$1)', [id]);
    await pg.query('INSERT INTO customer_push_subscriptions(push_token_id,booking_id,owner_user_id) VALUES($1,$1,$1)', [id]);
    await pg.query('INSERT INTO customer_push_outbox(push_token_id,recipient_user_id,booking_owner_id) VALUES($1,$1,$1)', [id]);
    await pg.query('INSERT INTO customer_live_activities(activity_id,booking_id) VALUES($1,$2::uuid)', [id, id]);
    await pg.query('INSERT INTO retained_invoices(user_id,amount) VALUES($1,100)', [id]);
    await pg.query('INSERT INTO retained_messages(sender_id,body) VALUES($1,\'retained service message\')', [id]);
  }
});
afterAll(async () => { await pg.close(); });

async function expectAccessCleanup() {
  for (const table of [...linkTables, 'customer_push_tokens']) {
    expect((await pg.query(`SELECT user_id FROM ${table}`)).rows).toEqual([{ user_id: other }]);
  }
  expect((await pg.query('SELECT owner_user_id FROM customer_push_subscriptions')).rows).toEqual([{ owner_user_id: other }]);
  expect((await pg.query('SELECT recipient_user_id FROM customer_push_outbox')).rows).toEqual([{ recipient_user_id: other }]);
  expect((await pg.query('SELECT booking_id FROM customer_live_activities')).rows).toEqual([{ booking_id: other }]);
}

describe('admin customer security actions', () => {
  it('suspends and audits atomically, increments session version, clears account delivery/recovery access, preserves identity', async () => {
    const response = await POST(request(action('suspend', { reason: ' Account review ' })), context());
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ success: true, action: 'suspend', deleted: false, customer: {
      status: 'suspended', suspensionReason: 'Account review', sessionVersion: 1, pendingEmail: null, pendingEmailExpiresAt: null,
    } });
    expect(result.customer.suspendedAt).toMatch(/Z$/);
    await expectAccessCleanup();
    for (const table of identityTables) expect((await pg.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]).toEqual({ n: 2 });
    const audit = (await pg.query('SELECT * FROM audit_logs')).rows[0];
    expect(audit).toMatchObject({ actor_user_id: admin, entity_id: customer, action: 'customer_suspend', after_json: { sessionVersion: 1, suspensionReason: 'Account review' } });
    expect((await listManagedCustomers(customerListQuerySchema.parse({ status: 'suspended' }))).customers.map((c) => c.id)).toEqual([customer]);
    expect((await listManagedCustomers(customerListQuerySchema.parse({ status: 'active' }))).customers.map((c) => c.id)).toEqual([other]);
  });

  it('reactivates with a fresh version so old sessions never become valid again', async () => {
    const suspended = await (await POST(request(action('suspend', { reason: 'Pending review' })), context())).json();
    const response = await POST(request(action('reactivate', { expectedUpdatedAt: suspended.customer.updatedAt })), context());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ customer: { status: 'active', suspendedAt: null, suspensionReason: null, sessionVersion: 2 } });
    await expectAccessCleanup();
    expect((await pg.query('SELECT count(*)::int AS n FROM audit_logs')).rows[0]).toEqual({ n: 2 });
  });

  it('revokes all sessions without suspending the account or removing retained profile links', async () => {
    const response = await POST(request(action('revoke_sessions')), context());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ customer: { status: 'active', sessionVersion: 1, emailVerified: true, pendingEmail: null } });
    await expectAccessCleanup();
    expect((await pg.query('SELECT role,password_hash FROM users WHERE id=$1', [customer])).rows[0]).toEqual({ role: 'customer', password_hash: 'private-hash' });
    expect((await pg.query('SELECT count(*)::int AS n FROM accounts')).rows[0]).toEqual({ n: 2 });
  });

  it('deletes only the confirmed customer identity while preserving financial/service foreign keys', async () => {
    const response = await POST(request(action('delete', { confirmation: 'DELETE' })), context());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, deleted: true, customer: null, action: 'delete' });
    const row = (await pg.query<Record<string, unknown>>('SELECT * FROM users WHERE id=$1', [customer])).rows[0];
    expect(row).toMatchObject({ id: customer, name: 'Deleted customer', phone: null, password_hash: null, role: 'deleted_customer', email_verified: false, customer_session_version: 1 });
    expect(row.email).toMatch(/^deleted-.*@account\.invalid$/);
    await expectAccessCleanup();
    for (const table of identityTables) expect((await pg.query(`SELECT user_id FROM ${table}`)).rows).toEqual([{ user_id: other }]);
    for (const table of ['bookings', 'retained_invoices']) expect((await pg.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id=$1`, [customer])).rows[0]).toEqual({ n: 1 });
    expect((await pg.query('SELECT body FROM retained_messages WHERE sender_id=$1', [customer])).rows).toEqual([{ body: 'retained service message' }]);
    expect((await listManagedCustomers(customerListQuerySchema.parse({}))).total).toBe(1);
  });

  it('does not delete another user’s token when only its stale subscription belongs to the target customer', async () => {
    await pg.query('INSERT INTO customer_push_subscriptions(push_token_id,booking_id,owner_user_id) VALUES($1,$2,$2)', [other, customer]);
    await pg.query('INSERT INTO customer_push_outbox(push_token_id,recipient_user_id,booking_owner_id) VALUES($1,NULL,$2)', [other, customer]);
    await pg.query("INSERT INTO customer_live_activities(activity_id,booking_id,owner_user_id) VALUES('shared-booking-activity',$1,$2)", [other, customer]);
    expect((await POST(request(action('revoke_sessions')), context())).status).toBe(200);
    await expectAccessCleanup();
  });

  it('rejects stale versions before any cleanup and disallows redundant suspend/reactivate transitions', async () => {
    expect((await POST(request(action('suspend', { reason: 'Review', expectedUpdatedAt: '2026-10-01T12:00:00.123Z' })), context())).status).toBe(409);
    expect((await POST(request(action('reactivate')), context())).status).toBe(409);
    expect((await pg.query('SELECT count(*)::int AS n FROM password_reset_tokens')).rows[0]).toEqual({ n: 2 });
    expect((await pg.query('SELECT * FROM audit_logs')).rows).toEqual([]);
    const suspended = await (await POST(request(action('suspend', { reason: 'Review' })), context())).json();
    expect((await POST(request(action('suspend', { reason: 'Again', expectedUpdatedAt: suspended.customer.updatedAt })), context())).status).toBe(409);
    expect((await POST(request(action('delete', { confirmation: 'DELETE' })), context())).status).toBe(409);
  });

  it('rolls back every account and cleanup change if audit writing fails', async () => {
    await pg.exec("ALTER TABLE audit_logs ADD CONSTRAINT synthetic_audit_rejection CHECK (action <> 'customer_delete')");
    try {
      expect((await POST(request(action('delete', { confirmation: 'DELETE' })), context())).status).toBe(503);
      expect((await pg.query('SELECT role,customer_session_version FROM users WHERE id=$1', [customer])).rows[0]).toEqual({ role: 'customer', customer_session_version: 0 });
      expect((await pg.query('SELECT count(*)::int AS n FROM customer_email_changes')).rows[0]).toEqual({ n: 2 });
      expect((await pg.query('SELECT count(*)::int AS n FROM customer_push_tokens')).rows[0]).toEqual({ n: 2 });
      expect((await pg.query('SELECT count(*)::int AS n FROM customer_saved_addresses')).rows[0]).toEqual({ n: 2 });
    } finally { await pg.exec('ALTER TABLE audit_logs DROP CONSTRAINT synthetic_audit_rejection'); }
  });

  it('rechecks role and verified admin in the statement and never acts on staff or tombstones', async () => {
    expect((await POST(request(action('delete', { confirmation: 'DELETE' })), context(admin))).status).toBe(404);
    await pg.query("UPDATE users SET role='deleted_customer' WHERE id=$1", [other]);
    expect((await POST(request(action('revoke_sessions')), context(other))).status).toBe(404);
    await pg.query('UPDATE users SET email_verified=false WHERE id=$1', [admin]);
    expect((await POST(request(action('revoke_sessions')), context())).status).toBe(401);
    expect((await pg.query('SELECT * FROM audit_logs')).rows).toEqual([]);
  });

  it.each([null, { id: customer, role: 'customer' }, { id: other, role: 'driver' }])('denies unauthenticated/non-admin callers before database access (%j)', async (user) => {
    state.getMobileAdminUser.mockResolvedValue(user);
    expect((await POST(request(action('delete', { confirmation: 'DELETE' })), context())).status).toBe(401);
    expect(state.execute).not.toHaveBeenCalled();
  });

  it.each([
    action('delete'), action('delete', { confirmation: 'delete' }), action('delete', { confirmation: 'DELETE', email: 'override' }),
    action('suspend'), action('suspend', { reason: 'x' }), action('suspend', { reason: 'x'.repeat(501) }),
    action('revoke_sessions', { expectedUpdatedAt: undefined }), action('admin'),
  ])('rejects unconfirmed or malformed security actions (%j)', async (body) => {
    expect((await POST(request(body), context())).status).toBe(400);
    expect(state.execute).not.toHaveBeenCalled();
  });

  it('keeps success/conflict responses private and supports null timestamps', async () => {
    await pg.query('UPDATE users SET updated_at=NULL WHERE id=$1', [customer]);
    const response = await POST(request(action('revoke_sessions', { expectedUpdatedAt: null })), context());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('vary')).toBe('Authorization, Cookie');
    const conflict = await POST(request(action('delete', { confirmation: 'DELETE' })), context());
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get('cache-control')).toContain('no-store');
  });
});
