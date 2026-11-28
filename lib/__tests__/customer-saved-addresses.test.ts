// Every query runs against disposable local PostgreSQL; no production data.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ execute: vi.fn(), actor: null as null | { id: string; role: string }, blocked: false, failDb: false }));
vi.mock('@/lib/db', () => ({ db: { execute: state.execute } }));
vi.mock('@/app/api/mobile/customer/_lib', () => ({ getCustomerMobileUser: async () => state.actor }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: !state.blocked, retryAfterSeconds: 37 }), getClientIp: () => 'synthetic',
  rateLimitedResponse: () => new Response(null, { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '37' } }),
}));

import { GET, POST } from '@/app/api/mobile/customer/addresses/route';
import { PUT, DELETE } from '@/app/api/mobile/customer/addresses/[id]/route';
import { createCustomerAddress } from '@/lib/customer-addresses';

const pg = new PGlite(); const dialect = new PgDialect();
const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const owner = uuid(1), other = uuid(2), addressId = uuid(100);
const fields = { label: 'Home', addressLine: '12 Synthetic Street, Glasgow', lat: 55.8642, lng: -4.2518 };
const context = (id = addressId) => ({ params: Promise.resolve({ id }) });
function request(method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return new Request('https://isolated.invalid/api/mobile/customer/addresses', {
    method, headers: { Authorization: 'Bearer isolated-token', 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}
const migration = readFileSync('drizzle/migrations/0040_customer_saved_addresses.sql', 'utf8');
beforeAll(async () => {
  await pg.exec('CREATE TABLE users (id uuid PRIMARY KEY, role text NOT NULL)');
  await pg.exec(migration);
  state.execute.mockImplementation(async (statement: SQL) => {
    if (state.failDb) throw new Error('synthetic private DB failure');
    const query = dialect.sqlToQuery(statement);
    return pg.query(query.sql, query.params);
  });
}, 30_000);
beforeEach(async () => {
  await pg.exec('TRUNCATE users CASCADE');
  await pg.query('INSERT INTO users VALUES ($1, $3), ($2, $3)', [owner, other, 'customer']);
  state.actor = { id: owner, role: 'customer' }; state.blocked = false; state.failDb = false;
  state.execute.mockClear();
});
afterAll(async () => { await pg.close(); });

describe('customer saved addresses', () => {
  it('creates, lists and edits only public address fields for the authenticated owner', async () => {
    const saved = await POST(request('POST', { id: addressId, ...fields, label: ' Home ' }));
    expect(saved.status).toBe(200); expect(saved.headers.get('cache-control')).toContain('no-store');
    const first = (await saved.json()).address;
    expect(first).toMatchObject({ id: addressId, ...fields });
    expect(Object.keys(first).sort()).toEqual(['addressLine', 'createdAt', 'id', 'label', 'lat', 'lng', 'updatedAt']);
    expect(new Date(first.createdAt).getTime()).toBeGreaterThan(0);
    expect((await (await GET(request())).json()).addresses).toEqual([first]);
    const updated = await PUT(request('PUT', { ...fields, label: 'Work', lat: 55.9 }), context());
    expect(updated.status).toBe(200); expect((await updated.json()).address).toMatchObject({ id: addressId, label: 'Work', lat: 55.9 });
  });

  it('rejects cookies, guest booking proofs, missing users and every noncustomer role', async () => {
    const rejectedHeaders: Record<string, string>[] = [{ Authorization: '', Cookie: 'session=synthetic' }, { Authorization: '', 'X-Booking-Access': 'proof' }, { Authorization: 'Bearer ' }];
    for (const headers of rejectedHeaders) {
      expect((await GET(request('GET', undefined, headers))).status).toBe(401);
    }
    for (const role of ['admin', 'driver', 'deleted_customer']) {
      state.actor = { id: owner, role };
      expect((await POST(request('POST', { id: addressId, ...fields }))).status).toBe(401);
    }
    state.actor = null; expect((await GET(request())).status).toBe(401);
    expect((await pg.query('SELECT * FROM customer_saved_addresses')).rows).toHaveLength(0);
  });

  it('does not expose, replace, or delete another customer address, even with its ID', async () => {
    await createCustomerAddress(other, addressId, fields);
    expect((await (await GET(request())).json()).addresses).toEqual([]);
    expect((await PUT(request('PUT', { ...fields, label: 'Hijack' }), context())).status).toBe(404);
    expect((await POST(request('POST', { id: addressId, ...fields }))).status).toBe(409);
    expect((await DELETE(request('DELETE'), context())).status).toBe(200);
    expect((await pg.query('SELECT user_id, label FROM customer_saved_addresses')).rows).toEqual([{ user_id: other, label: 'Home' }]);
  });

  it('retries the same create idempotently and refuses a changed payload under that id', async () => {
    const input = { id: addressId, ...fields };
    const first = (await (await POST(request('POST', input))).json()).address;
    const retry = (await (await POST(request('POST', input))).json()).address;
    expect(retry).toEqual(first);
    expect((await POST(request('POST', { ...input, label: 'Other' }))).status).toBe(409);
    expect((await pg.query('SELECT * FROM customer_saved_addresses')).rows).toHaveLength(1);
  });

  it('enforces twenty owner slots during parallel creates and permits reuse after removal', async () => {
    for (let i = 0; i < 19; i++) await createCustomerAddress(owner, uuid(100 + i), fields);
    const responses = await Promise.all([POST(request('POST', { id: uuid(130), ...fields })), POST(request('POST', { id: uuid(131), ...fields }))]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await pg.query('SELECT * FROM customer_saved_addresses WHERE user_id=$1', [owner])).rows).toHaveLength(20);
    expect((await POST(request('POST', { id: uuid(100), ...fields }))).status).toBe(200);
    await DELETE(request('DELETE'), context(uuid(100)));
    expect((await POST(request('POST', { id: uuid(132), ...fields }))).status).toBe(200);
    expect((await DELETE(request('DELETE'), context(uuid(100)))).status).toBe(200);
    await createCustomerAddress(other, uuid(200), fields);
    expect((await pg.query('SELECT * FROM customer_saved_addresses WHERE user_id=$1', [other])).rows).toHaveLength(1);
  });

  it('bounds JSON bytes and validates coordinates, address text, ids and extra fields', async () => {
    const invalid = [
      { ...fields }, { id: 'bad', ...fields }, { id: addressId, ...fields, userId: other },
      { id: addressId, ...fields, label: '' }, { id: addressId, ...fields, label: 'x'.repeat(41) },
      { id: addressId, ...fields, addressLine: 'abc' }, { id: addressId, ...fields, addressLine: 'x'.repeat(501) },
      { id: addressId, ...fields, addressLine: 'bad\u0000address' }, { id: addressId, ...fields, lat: '55' },
      { id: addressId, ...fields, lat: null }, { id: addressId, ...fields, lat: 90.1 }, { id: addressId, ...fields, lng: -180.1 },
    ];
    for (const body of invalid) expect((await POST(request('POST', body))).status).toBe(400);
    expect((await POST(request('POST', '{broken'))).status).toBe(400);
    expect((await POST(request('POST', 'x'.repeat(8193)))).status).toBe(413);
    expect((await POST(request('POST', { id: addressId, ...fields }, { 'Content-Length': '99999' }))).status).toBe(413);
    expect((await POST(request('POST', {}, { 'Content-Type': 'text/plain' }))).status).toBe(415);
    expect((await PUT(request('PUT', fields), context('bad'))).status).toBe(404);
    expect((await DELETE(request('DELETE'), context('bad'))).status).toBe(404);
    expect((await pg.query('SELECT * FROM customer_saved_addresses')).rows).toHaveLength(0);
  });

  it('keeps errors private and applies rate limiting without mutations', async () => {
    state.blocked = true;
    const limited = await POST(request('POST', { id: addressId, ...fields }));
    expect(limited.status).toBe(429); expect(limited.headers.get('Retry-After')).toBe('37');
    expect(limited.headers.get('Cache-Control')).toContain('no-store');
    state.blocked = false; state.failDb = true;
    const failed = await GET(request());
    expect(failed.status).toBe(503); expect(failed.headers.get('Cache-Control')).toContain('no-store');
    expect(await failed.text()).not.toMatch(/private DB/);
  });

  it('database constraints reject impossible slots, invalid coordinates and duplicate owner slots', async () => {
    await createCustomerAddress(owner, addressId, fields);
    for (const [slot, lat, lng] of [[21, 55, -4], [0, 55, -4], [2, 91, -4], [2, 55, -181], [2, 'NaN', -4], [2, 'Infinity', -4]]) {
      await expect(pg.query('INSERT INTO customer_saved_addresses (id,user_id,slot,label,address_line,lat,lng) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [uuid(300), owner, slot, 'Home', fields.addressLine, lat, lng])).rejects.toMatchObject({ code: '23514' });
    }
    await expect(pg.query('INSERT INTO customer_saved_addresses (id,user_id,slot,label,address_line,lat,lng) VALUES ($1,$2,1,$3,$4,55,-4)',
      [uuid(300), owner, 'Home', fields.addressLine])).rejects.toMatchObject({ code: '23505' });
  });

  it('anonymization removes only that customer address book and stale identity cannot create again', async () => {
    await createCustomerAddress(owner, addressId, fields); await createCustomerAddress(other, uuid(101), fields);
    await pg.query("UPDATE users SET role = 'deleted_customer' WHERE id = $1", [owner]);
    expect((await pg.query('SELECT user_id FROM customer_saved_addresses')).rows).toEqual([{ user_id: other }]);
    expect((await GET(request())).status).toBe(200);
    expect((await (await GET(request())).json()).addresses).toEqual([]);
    expect((await POST(request('POST', { id: uuid(301), ...fields }))).status).toBe(409);
    expect((await PUT(request('PUT', fields), context())).status).toBe(404);
    await pg.query('DELETE FROM users WHERE id = $1', [other]);
    expect((await pg.query('SELECT * FROM customer_saved_addresses')).rows).toHaveLength(0);
  });

  it('migration can be applied again without erasing addresses or removing cleanup', async () => {
    await createCustomerAddress(owner, addressId, fields); await pg.exec(migration);
    expect((await (await GET(request())).json()).addresses).toHaveLength(1);
    await pg.query("UPDATE users SET role = 'deleted_customer' WHERE id = $1", [owner]);
    expect((await pg.query('SELECT * FROM customer_saved_addresses')).rows).toHaveLength(0);
  });
});
