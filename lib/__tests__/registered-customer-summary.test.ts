// Disposable PostgreSQL only: no environment files, network or live records.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({ execute: vi.fn(), getMobileAdminUser: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { execute: state.execute } }));
vi.mock('@/app/api/mobile/admin/_lib', () => ({ getMobileAdminUser: state.getMobileAdminUser }));

import { readRegisteredCustomerSummary } from '../admin/customer-summary';
import { GET } from '../../app/api/mobile/admin/customers/summary/route';

const pg = new PGlite();
const dialect = new PgDialect();
const checkedAt = '2026-07-20T12:00:00.000Z';
const request = () => new Request('https://example.test/api/mobile/admin/customers/summary', {
  headers: { Authorization: 'Bearer synthetic-admin-session' },
});

async function seed(role: string, verified: boolean | null, createdAt: string | null = checkedAt) {
  await pg.query('INSERT INTO users (role, email_verified, created_at) VALUES ($1,$2,$3)', [role, verified, createdAt]);
}

beforeAll(async () => {
  // Only columns required by the production aggregate; deliberately no PII.
  await pg.exec('CREATE TABLE users (role text NOT NULL, email_verified boolean, created_at timestamptz)');
}, 30_000);
beforeEach(async () => {
  await pg.exec('TRUNCATE users');
  state.getMobileAdminUser.mockReset().mockResolvedValue({ id: 'admin-fixture', role: 'admin' });
  state.execute.mockReset().mockImplementation(async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    return pg.query(compiled.sql, compiled.params);
  });
});
afterAll(async () => { await pg.close(); });

describe('registered customer summary', () => {
  it('counts customer accounts once and excludes staff, deleted accounts and other roles', async () => {
    await seed('customer', true);
    await seed('customer', false);
    await seed('customer', null, null);
    for (const role of ['admin', 'driver', 'deleted_customer', 'other', 'Customer']) await seed(role, true);
    const summary = await readRegisteredCustomerSummary(new Date(checkedAt));
    expect(summary).toEqual({ checkedAt, stats: {
      customers: 3, verifiedCustomers: 1, unverifiedCustomers: 2,
      customersToday: 2, customersLast7Days: 2, customersLast30Days: 2,
    } });
    expect(state.execute).toHaveBeenCalledTimes(1);
  });

  it('returns genuine zeroes for an empty database', async () => {
    expect((await readRegisteredCustomerSummary(new Date(checkedAt))).stats).toEqual({
      customers: 0, verifiedCustomers: 0, unverifiedCustomers: 0,
      customersToday: 0, customersLast7Days: 0, customersLast30Days: 0,
    });
  });

  it('uses London midnight during BST and rolling 7/30-day bounds', async () => {
    for (const time of [
      '2026-07-19T22:59:59.999Z', // Yesterday in London, same UTC date as next entry.
      '2026-07-19T23:00:00.000Z', // Midnight London.
      '2026-07-20T12:00:00.000Z', // Inclusive snapshot time.
      '2026-07-20T12:00:00.001Z', // Future metadata must not count as recent.
      '2026-07-13T12:00:00.000Z', // Inclusive 7-day boundary.
      '2026-07-13T11:59:59.999Z',
      '2026-06-20T12:00:00.000Z', // Inclusive 30-day boundary.
      '2026-06-20T11:59:59.999Z',
    ]) await seed('customer', false, time);
    const { stats } = await readRegisteredCustomerSummary(new Date(checkedAt));
    expect(stats).toMatchObject({ customers: 8, customersToday: 2, customersLast7Days: 4, customersLast30Days: 6 });
  });

  it('uses GMT midnight in winter', async () => {
    await seed('customer', true, '2026-12-19T23:59:59.999Z');
    await seed('customer', true, '2026-12-20T00:00:00.000Z');
    const { stats } = await readRegisteredCustomerSummary(new Date('2026-12-20T12:00:00.000Z'));
    expect(stats.customersToday).toBe(1);
  });

  it.each([null, { id: 'customer-fixture', role: 'customer' }, { id: 'driver-fixture', role: 'driver' }])(
    'denies unauthenticated/non-admin callers before reading aggregate data (%j)', async (user) => {
      state.getMobileAdminUser.mockResolvedValueOnce(user);
      const response = await GET(request());
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(state.execute).not.toHaveBeenCalled();
    },
  );

  it('returns only counts and a timestamp to an admin, without caching', async () => {
    await seed('customer', true, '2026-01-01T00:00:00.000Z');
    const response = await GET(request());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('vary')).toBe('Authorization, Cookie');
    expect(Object.keys(body).sort()).toEqual(['checkedAt', 'stats']);
    expect(body.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(body.stats.customers).toBe(1);
    expect(Object.keys(body.stats).sort()).toEqual([
      'customers', 'customersLast30Days', 'customersLast7Days', 'customersToday', 'unverifiedCustomers', 'verifiedCustomers',
    ]);
    expect(state.execute).toHaveBeenCalledTimes(1);
  });

  it('returns a non-cacheable generic failure instead of zero or database details', async () => {
    state.execute.mockRejectedValueOnce(new Error('secret database connection detail'));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const body = await response.json();
    expect(body).toEqual({ error: 'Unable to load registered customer counts. Please retry.' });
  });

  it.each([{ rows: [] }, { rows: [{ customers: -1 }] }, { rows: [{ customers: 'invalid' }] }])(
    'does not turn an incomplete or invalid aggregate into a zero count (%j)', async (result) => {
      state.execute.mockResolvedValueOnce(result);
      expect((await GET(request())).status).toBe(503);
    },
  );
});
