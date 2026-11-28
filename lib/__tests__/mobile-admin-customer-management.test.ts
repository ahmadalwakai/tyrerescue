// Disposable local PostgreSQL with synthetic records only. No environment or network.
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ execute: vi.fn(), getMobileAdminUser: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { execute: state.execute } }));
vi.mock('@/app/api/mobile/admin/_lib', () => ({ getMobileAdminUser: state.getMobileAdminUser }));

import { customerListQuerySchema, listManagedCustomers, readManagedCustomer } from '../admin/customer-management';
import { GET as list } from '../../app/api/mobile/admin/customers/route';
import { GET as detail, PATCH as update } from '../../app/api/mobile/admin/customers/[id]/route';

const pg = new PGlite();
const dialect = new PgDialect();
const actorId = '10000000-0000-4000-8000-000000000001';
const customerId = '10000000-0000-4000-8000-000000000002';
const otherId = '10000000-0000-4000-8000-000000000003';
const createdAt = '2026-10-01T12:00:00.123456Z';
const context = (id = customerId) => ({ params: Promise.resolve({ id }) });
const request = (method = 'GET', body?: unknown, query = '') => new Request(`https://synthetic.invalid/api/mobile/admin/customers${query}`, {
  method, headers: { Authorization: 'Bearer synthetic-admin', 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const patch = (fields: Record<string, unknown> = {}) => ({ name: ' Updated Customer ', phone: '+44 7000 000000', expectedUpdatedAt: createdAt, ...fields });

async function seed(id: string, role: string, name: string, verified: boolean | null) {
  await pg.query(`INSERT INTO users (id,name,email,phone,role,email_verified,created_at,updated_at,password_hash)
    VALUES ($1,$2,$3,'07000000000',$4,$5,$6,$6,'private-password-hash')`,
  [id, name, `${id}@synthetic.invalid`, role, verified, createdAt]);
}

beforeAll(async () => {
  await pg.exec(`CREATE TABLE users (
    id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, phone text,
    role text NOT NULL, email_verified boolean, created_at timestamptz, updated_at timestamptz, password_hash text,
    customer_session_version integer NOT NULL DEFAULT 0, customer_suspended_at timestamptz, customer_suspension_reason text
  );
  CREATE TABLE bookings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id),
    ref_number text, status text, service_type text, booking_type text, total_amount numeric,
    scheduled_at timestamptz, created_at timestamptz
  );
  CREATE TABLE audit_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_user_id uuid REFERENCES users(id), actor_role text,
    entity_type text, entity_id uuid, action text, before_json jsonb, after_json jsonb, user_agent text
  );
  CREATE TABLE customer_email_changes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id),
    previous_email text, new_email text, session_version integer, used_at timestamptz,
    expires_at timestamptz NOT NULL, created_at timestamptz DEFAULT now()
  );`);
}, 30_000);
beforeEach(async () => {
  await pg.exec('TRUNCATE users, bookings, audit_logs, customer_email_changes CASCADE');
  state.getMobileAdminUser.mockReset().mockResolvedValue({ id: actorId, role: 'admin' });
  state.execute.mockReset().mockImplementation(async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    return pg.query(compiled.sql, compiled.params);
  });
  await seed(actorId, 'admin', 'Synthetic Admin', true);
  await seed(customerId, 'customer', 'Synthetic Customer', true);
  await seed(otherId, 'customer', 'Other Customer', null);
});
afterAll(async () => { await pg.close(); });

describe('mobile admin customer management', () => {
  it('lists customer accounts only, uses stable pagination, and retains totals for empty pages', async () => {
    const first = await list(request('GET', undefined, '?perPage=1'));
    const body = await first.json();
    expect(body).toMatchObject({ page: 1, perPage: 1, total: 2, totalPages: 2 });
    expect(body.customers.map((item: { id: string }) => item.id)).toEqual([otherId]);
    expect(JSON.stringify(body)).not.toContain('password');
    const second = await (await list(request('GET', undefined, '?page=2&perPage=1'))).json();
    expect(second.customers.map((item: { id: string }) => item.id)).toEqual([customerId]);
    expect(await (await list(request('GET', undefined, '?page=3&perPage=1'))).json()).toMatchObject({ customers: [], total: 2, totalPages: 2 });
    await pg.query("UPDATE users SET role = 'deleted_customer' WHERE id = $1", [otherId]);
    expect((await listManagedCustomers(customerListQuerySchema.parse({}))).total).toBe(1);
  });

  it('filters verified/unverified including null, and searches literal special characters case-insensitively', async () => {
    expect((await listManagedCustomers(customerListQuerySchema.parse({ verification: 'verified' }))).customers.map((c) => c.id)).toEqual([customerId]);
    expect((await listManagedCustomers(customerListQuerySchema.parse({ verification: 'unverified' }))).customers.map((c) => c.id)).toEqual([otherId]);
    await pg.query('UPDATE users SET name=$1 WHERE id=$2', ['Percent 10%_\\ Customer', customerId]);
    const matches = await listManagedCustomers(customerListQuerySchema.parse({ search: '10%_\\' }));
    expect(matches.customers.map((c) => c.id)).toEqual([customerId]);
    expect((await listManagedCustomers(customerListQuerySchema.parse({ search: 'percent' }))).total).toBe(1);
    expect((await listManagedCustomers(customerListQuerySchema.parse({ search: "' OR TRUE --" }))).total).toBe(0);
    expect((await listManagedCustomers(customerListQuerySchema.parse({ search: '0700000' }))).total).toBe(2);
  });

  it('returns only owned bookings, bounded newest-first history and exact microsecond profile timestamps', async () => {
    await pg.query(`INSERT INTO bookings (user_id,ref_number,status,service_type,booking_type,total_amount,created_at)
      SELECT $1::uuid, 'SYNTHETIC-' || i, 'completed', 'fit', 'emergency', 100, $2::timestamptz + i * interval '1 minute'
      FROM generate_series(1,22) i`, [customerId, createdAt]);
    await pg.query(`INSERT INTO bookings(user_id,ref_number,status,total_amount,created_at) VALUES ($1,'OTHER-PRIVATE','completed',500,$2)`, [otherId, createdAt]);
    const response = await detail(request(), context());
    const body = await response.json();
    expect(body.customer.updatedAt).toBe(createdAt);
    expect(body.stats).toEqual({ totalBookings: 22 });
    expect(body.bookings).toHaveLength(20);
    expect(body.bookings[0]).toMatchObject({ refNumber: 'SYNTHETIC-22', totalAmount: '100' });
    expect(body.bookings[19].refNumber).toBe('SYNTHETIC-3');
    expect(JSON.stringify(body)).not.toContain('OTHER-PRIVATE');
    expect(JSON.stringify(body)).not.toContain('password');
    const listed = await listManagedCustomers(customerListQuerySchema.parse({ search: customerId }));
    expect(listed.customers[0]).toMatchObject({ bookingCount: 22, lastBookingAt: '2026-10-01T12:22:00.123456Z' });
  });

  it('edits name/phone atomically with audit, preserving identity, role and financial records', async () => {
    const response = await update(request('PATCH', patch()), context());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.customer).toMatchObject({ id: customerId, name: 'Updated Customer', phone: '+44 7000 000000', emailVerified: true, email: `${customerId}@synthetic.invalid` });
    expect(body.customer.updatedAt).not.toBe(createdAt);
    const audit = await pg.query('SELECT actor_user_id, actor_role, entity_type, entity_id, action, before_json, after_json FROM audit_logs');
    expect(audit.rows).toEqual([{
      actor_user_id: actorId, actor_role: 'admin', entity_type: 'customer', entity_id: customerId, action: 'customer_profile_updated',
      before_json: { name: 'Synthetic Customer', phone: '07000000000' }, after_json: { name: 'Updated Customer', phone: '+44 7000 000000' },
    }]);
    expect((await pg.query('SELECT role,password_hash FROM users WHERE id=$1', [customerId])).rows[0]).toEqual({ role: 'customer', password_hash: 'private-password-hash' });
    expect((await readManagedCustomer(otherId)).customer.name).toBe('Other Customer');
    const cleared = await update(request('PATCH', patch({ phone: ' ', expectedUpdatedAt: body.customer.updatedAt })), context());
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).customer.phone).toBeNull();
  });

  it('rejects stale edits without touching profile or audit and supports null legacy timestamps', async () => {
    expect((await update(request('PATCH', patch({ expectedUpdatedAt: '2026-10-01T12:00:00.123Z' })), context())).status).toBe(409);
    expect((await readManagedCustomer(customerId)).customer.name).toBe('Synthetic Customer');
    expect((await pg.query('SELECT * FROM audit_logs')).rows).toEqual([]);
    expect((await update(request('PATCH', patch()), context())).status).toBe(200);
    expect((await update(request('PATCH', patch({ name: 'Lost update' })), context())).status).toBe(409);
    expect((await readManagedCustomer(customerId)).customer.name).toBe('Updated Customer');
    await pg.query('UPDATE users SET updated_at=NULL WHERE id=$1', [otherId]);
    expect((await update(request('PATCH', patch({ expectedUpdatedAt: null })), context(otherId))).status).toBe(200);
  });

  it('rolls back profile changes if auditing fails', async () => {
    await pg.exec("ALTER TABLE audit_logs ADD CONSTRAINT reject_synthetic_audit CHECK (action <> 'customer_profile_updated')");
    try {
      expect((await update(request('PATCH', patch()), context())).status).toBe(503);
      expect((await readManagedCustomer(customerId)).customer.name).toBe('Synthetic Customer');
    } finally { await pg.exec('ALTER TABLE audit_logs DROP CONSTRAINT reject_synthetic_audit'); }
  });

  it.each([null, { id: customerId, role: 'customer' }, { id: otherId, role: 'driver' }])('denies non-admins before accessing account data (%j)', async (user) => {
    state.getMobileAdminUser.mockResolvedValue(user);
    for (const response of [await list(request()), await detail(request(), context()), await update(request('PATCH', patch()), context())]) {
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
    expect(state.execute).not.toHaveBeenCalled();
  });

  it('rechecks the administrator in the mutation statement and hides staff/deleted customer identities', async () => {
    expect((await detail(request(), context(actorId))).status).toBe(404);
    expect((await update(request('PATCH', patch()), context(actorId))).status).toBe(404);
    await pg.query("UPDATE users SET role='deleted_customer' WHERE id=$1", [otherId]);
    expect((await detail(request(), context(otherId))).status).toBe(404);
    expect((await update(request('PATCH', patch()), context(otherId))).status).toBe(404);
    await pg.query("UPDATE users SET role='customer' WHERE id=$1", [actorId]);
    expect((await update(request('PATCH', patch()), context())).status).toBe(401);
    expect((await pg.query('SELECT * FROM audit_logs')).rows).toEqual([]);
  });

  it('rejects an unverified administrator even if an earlier auth check accepted their session', async () => {
    await pg.query('UPDATE users SET email_verified=false WHERE id=$1', [actorId]);
    expect((await update(request('PATCH', patch()), context())).status).toBe(401);
    expect((await readManagedCustomer(customerId)).customer.name).toBe('Synthetic Customer');
    expect((await pg.query('SELECT * FROM audit_logs')).rows).toEqual([]);
  });

  it.each(['?page=0', '?page=NaN', '?perPage=101', '?verification=staff', `?search=${'a'.repeat(201)}`])('rejects invalid query parameters (%s)', async (query) => {
    expect((await list(request('GET', undefined, query))).status).toBe(400);
    expect(state.execute).not.toHaveBeenCalled();
  });

  it.each([
    { role: 'admin' }, { email: 'changed@synthetic.invalid' }, { emailVerified: true },
    { passwordHash: 'injected' }, { name: 'x' }, { phone: 'invalid' }, { phone: '1234' },
    { expectedUpdatedAt: undefined }, { expectedUpdatedAt: 'invalid' },
  ])('rejects protected fields or invalid profile edits (%j)', async (fields) => {
    expect((await update(request('PATCH', patch(fields)), context())).status).toBe(400);
    expect(state.execute).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON and invalid ids, and makes success/error responses non-cacheable', async () => {
    expect((await update(new Request('https://synthetic.invalid', { method: 'PATCH', body: '{' }), context())).status).toBe(400);
    expect((await detail(request(), context('invalid'))).status).toBe(400);
    expect((await update(request('PATCH', patch()), context('invalid'))).status).toBe(400);
    const success = await detail(request(), context());
    expect(success.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    expect(success.headers.get('vary')).toBe('Authorization, Cookie');
    state.execute.mockRejectedValueOnce(new Error('sensitive connection information'));
    const failure = await detail(request(), context());
    expect(failure.status).toBe(503);
    expect(await failure.json()).toEqual({ error: 'Unable to load this customer. Please retry.' });
    expect(failure.headers.get('cache-control')).toContain('no-store');
  });
});
