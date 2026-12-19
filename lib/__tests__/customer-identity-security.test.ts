// Disposable PostgreSQL, synthetic identities, and mocked mail. Never live data.
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ execute: vi.fn(), admin: vi.fn(), send: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { execute: state.execute } }));
vi.mock('@/app/api/mobile/admin/_lib', () => ({ getMobileAdminUser: state.admin }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: state.send }));
vi.mock('@/lib/config/site', () => ({ getOutboundUrl: () => 'https://example.invalid' }));
vi.mock('@/lib/security', () => ({ checkRateLimit: state.limit, getClientIp: () => 'fixture', RATE_LIMITS: { forgotPassword: {} }, logSecurityRejection: vi.fn(), rateLimitedResponse: () => Response.json({ error: 'Rate limited' }, { status: 429 }) }));
import { requestCustomerEmailChange, requestCustomerPasswordReset, completeCustomerEmailChange } from '../admin/customer-identity';
import { consumeEmailVerification, consumePasswordReset, hashAccountToken, issueAccountRecoveryToken, sendAccountPasswordReset } from '../auth/account-recovery';
import { POST as changeEmail } from '../../app/api/mobile/admin/customers/[id]/email-change/route';
import { POST as resetPassword } from '../../app/api/mobile/admin/customers/[id]/password-reset/route';
import { POST as confirmEmail } from '../../app/api/auth/change-email/route';
import { POST as redeemPasswordReset } from '../../app/api/auth/reset-password/route';

const pg = new PGlite();
const dialect = new PgDialect();
const admin = '10000000-0000-4000-8000-000000000001';
const customer = '10000000-0000-4000-8000-000000000002';
const other = '10000000-0000-4000-8000-000000000003';
const revision = '2026-10-01T12:00:00.123456Z';
const context = { params: Promise.resolve({ id: customer }) };
const request = (body: unknown = {}) => new Request('https://example.invalid/api', { method: 'POST', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function readUser() { return (await pg.query<Record<string, unknown>>('SELECT * FROM users WHERE id=$1', [customer])).rows[0]; }
function rawToken(type: string) {
  const email = state.send.mock.calls.find(([value]) => value.type === type)?.[0];
  expect(email).toBeTruthy();
  return /\/(?:confirm-email-change|reset-password)\/([a-f0-9]{64})/.exec(email.html)![1];
}

beforeAll(async () => {
  await pg.exec(`CREATE TABLE users (id uuid PRIMARY KEY, name text NOT NULL, email text UNIQUE NOT NULL, phone text,
    role text NOT NULL, password_hash text, email_verified boolean, customer_session_version integer NOT NULL DEFAULT 0,
    customer_suspended_at timestamptz, customer_suspension_reason text, created_at timestamptz, updated_at timestamptz);
    CREATE TABLE customer_email_changes (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid REFERENCES users(id), token_hash text UNIQUE,
      previous_email text, new_email text, session_version integer, expires_at timestamptz, used_at timestamptz, created_at timestamptz DEFAULT now());
    CREATE TABLE audit_logs (actor_user_id uuid REFERENCES users(id), actor_role text, entity_type text, entity_id uuid, action text, before_json jsonb, after_json jsonb, user_agent text);
    CREATE TABLE bookings (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid REFERENCES users(id));
    CREATE TABLE accounts (user_id uuid REFERENCES users(id));
    CREATE TABLE customer_push_tokens (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid REFERENCES users(id));
    CREATE TABLE customer_live_activities (booking_id uuid REFERENCES bookings(id), owner_user_id uuid REFERENCES users(id));
    CREATE TABLE admin_device_sessions (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid REFERENCES users(id), revoked_at timestamptz, revoked_by uuid);
    CREATE TABLE admin_push_tokens (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid REFERENCES users(id), device_session_id uuid);`);
  for (const table of ['password_reset_tokens', 'email_verification_tokens']) await pg.exec(`CREATE TABLE ${table} (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid REFERENCES users(id), token_hash text, email text,
    session_version integer, expires_at timestamptz, used boolean DEFAULT false)`);
}, 30_000);
beforeEach(async () => {
  await pg.exec('TRUNCATE users, audit_logs CASCADE');
  state.execute.mockReset().mockImplementation(async (input: SQL) => { const query = dialect.sqlToQuery(input); return pg.query(query.sql, query.params); });
  state.admin.mockReset().mockResolvedValue({ id: admin, role: 'admin' });
  state.send.mockReset().mockResolvedValue({ success: true });
  state.limit.mockReset().mockResolvedValue({ ok: true });
  for (const [id, email, role] of [[admin, 'admin@example.invalid', 'admin'], [customer, 'old@example.invalid', 'customer'], [other, 'taken@example.invalid', 'customer']]) {
    await pg.query('INSERT INTO users (id,name,email,role,email_verified,password_hash,created_at,updated_at) VALUES ($1,\'Fixture Customer\',$2,$3,true,\'old-hash\',$4,$4)', [id, email, role, revision]);
  }
});
afterAll(async () => { await pg.close(); });

describe('customer identity and recovery', () => {
  it('sends a hashed pending email change, preserves old email until explicit confirmation, and audits both stages', async () => {
    const response = await changeEmail(request({ email: ' New@Example.invalid ', expectedUpdatedAt: revision }), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.customer).toMatchObject({ email: 'old@example.invalid', pendingEmail: 'new@example.invalid', sessionVersion: 0 });
    expect(response.headers.get('cache-control')).toContain('no-store');
    const token = rawToken('customer-email-change');
    const stored = (await pg.query('SELECT * FROM customer_email_changes')).rows[0];
    expect(stored).toMatchObject({ token_hash: hashAccountToken(token), previous_email: 'old@example.invalid', new_email: 'new@example.invalid', session_version: 0 });
    expect(JSON.stringify(stored)).not.toContain(token);
    expect((await readUser()).email).toBe('old@example.invalid');
    await pg.query('INSERT INTO accounts(user_id) VALUES ($1)', [customer]);
    await pg.query('INSERT INTO customer_push_tokens(user_id) VALUES ($1)', [customer]);
    const done = await confirmEmail(request({ token }));
    expect(done.status).toBe(200);
    expect(await readUser()).toMatchObject({ email: 'new@example.invalid', password_hash: null, email_verified: true, customer_session_version: 1 });
    expect((await pg.query('SELECT * FROM accounts')).rows).toHaveLength(0);
    expect((await pg.query('SELECT * FROM customer_push_tokens')).rows).toHaveLength(0);
    expect((await confirmEmail(request({ token }))).status).toBe(400);
    expect((await pg.query<{ action: string }>('SELECT action FROM audit_logs')).rows.map(row => row.action)).toEqual(['customer_email_change_requested', 'customer_email_changed']);
  });

  it('rejects stale form, existing/newly claimed address and suspended users without silently replacing identity', async () => {
    await expect(requestCustomerEmailChange(customer, 'taken@example.invalid', revision, admin, request())).rejects.toMatchObject({ status: 409 });
    await expect(requestCustomerEmailChange(customer, 'new@example.invalid', null, admin, request())).rejects.toMatchObject({ status: 409 });
    await requestCustomerEmailChange(customer, 'new@example.invalid', revision, admin, request());
    const token = rawToken('customer-email-change');
    await pg.query('UPDATE users SET email=\'new@example.invalid\' WHERE id=$1', [other]);
    expect(await completeCustomerEmailChange(hashAccountToken(token))).toBe(false);
    expect((await readUser()).email).toBe('old@example.invalid');
    await pg.query('UPDATE users SET customer_suspended_at=NOW() WHERE id=$1', [customer]);
    await expect(requestCustomerPasswordReset(customer, (await readUser()).updated_at as string, admin, request())).rejects.toMatchObject({ status: 409 });
  });

  it.each(['expired', 'suspended', 'revoked', 'changed-email', 'deleted'])('rejects %s email change tokens', async mode => {
    await requestCustomerEmailChange(customer, 'new@example.invalid', revision, admin, request());
    const tokenHash = hashAccountToken(rawToken('customer-email-change'));
    if (mode === 'expired') await pg.exec("UPDATE customer_email_changes SET expires_at=NOW()-INTERVAL '1 second'");
    if (mode === 'suspended') await pg.query('UPDATE users SET customer_suspended_at=NOW() WHERE id=$1', [customer]);
    if (mode === 'revoked') await pg.query('UPDATE users SET customer_session_version=1 WHERE id=$1', [customer]);
    if (mode === 'changed-email') await pg.query("UPDATE users SET email='different@example.invalid' WHERE id=$1", [customer]);
    if (mode === 'deleted') await pg.query("UPDATE users SET role='deleted_customer' WHERE id=$1", [customer]);
    expect(await completeCustomerEmailChange(tokenHash)).toBe(false);
    expect((await readUser()).password_hash).toBe('old-hash');
  });

  it('reports failed delivery and removes only its undelivered link', async () => {
    state.send.mockResolvedValueOnce({ success: false });
    const response = await changeEmail(request({ email: 'new@example.invalid', expectedUpdatedAt: revision }), context);
    expect(response.status).toBe(503);
    expect((await readUser()).email).toBe('old@example.invalid');
    expect((await pg.query('SELECT * FROM customer_email_changes')).rows).toHaveLength(0);
    state.send.mockResolvedValueOnce({ success: false });
    expect(await sendAccountPasswordReset({ id: customer, email: 'old@example.invalid', name: 'Fixture' })).toBe(false);
    expect((await pg.query('SELECT * FROM password_reset_tokens')).rows).toHaveLength(0);
  });

  it('requests a reset only to the stored email, keeps sessions until redemption and consumes once', async () => {
    const response = await resetPassword(request({ expectedUpdatedAt: revision }), context);
    expect(response.status).toBe(200);
    const token = rawToken('reset-password');
    expect(state.send.mock.calls[0][0].to).toBe('old@example.invalid');
    expect((await readUser()).customer_session_version).toBe(0);
    const outcomes = await Promise.all([consumePasswordReset(hashAccountToken(token), 'new-hash'), consumePasswordReset(hashAccountToken(token), 'competing-hash')]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await readUser()).toMatchObject({ customer_session_version: 1, password_hash: 'new-hash' });
    expect((await pg.query<{ action: string }>('SELECT action FROM audit_logs')).rows.map(row => row.action)).toEqual(['customer_password_reset_requested', 'customer_password_reset']);
  });

  it('rejects passwords above the bcrypt byte limit without consuming the link, and accepts the exact boundary', async () => {
    await requestCustomerPasswordReset(customer, revision, admin, request());
    const token = rawToken('reset-password');
    const submit = (password: string) => redeemPasswordReset(new NextRequest('https://example.invalid/api/auth/reset-password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, password }),
    }));
    const oversized = 'Aa1' + 'é'.repeat(35);
    expect(oversized.length).toBeLessThan(72);
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(72);
    expect((await submit(oversized)).status).toBe(400);
    expect((await readUser()).customer_session_version).toBe(0);
    const password = 'Aa1' + 'é'.repeat(34) + 'z';
    expect(Buffer.byteLength(password, 'utf8')).toBe(72);
    expect((await submit(password)).status).toBe(200);
    const updated = await readUser();
    expect(updated.customer_session_version).toBe(1);
    expect(await bcrypt.compare(password, updated.password_hash as string)).toBe(true);
    expect((await submit(password)).status).toBe(400);
  });

  it.each(['password', 'verification'] as const)('binds %s tokens to exact email/version, rejects old links after a generation change', async kind => {
    const tokenHash = hashAccountToken('fixture-token');
    expect(await issueAccountRecoveryToken(kind, customer, 'old@example.invalid', tokenHash)).toBeTruthy();
    const table = kind === 'password' ? 'password_reset_tokens' : 'email_verification_tokens';
    expect((await pg.query(`SELECT email,session_version FROM ${table}`)).rows[0]).toEqual({ email: 'old@example.invalid', session_version: 0 });
    await pg.query('UPDATE users SET customer_session_version=1 WHERE id=$1', [customer]);
    expect(await (kind === 'password' ? consumePasswordReset(tokenHash, 'new-hash') : consumeEmailVerification(tokenHash))).toBe(false);
    expect(await issueAccountRecoveryToken(kind, customer, 'wrong@example.invalid', tokenHash)).toBeNull();
    await pg.query('UPDATE users SET customer_suspended_at=NOW() WHERE id=$1', [customer]);
    expect(await issueAccountRecoveryToken(kind, customer, 'old@example.invalid', tokenHash)).toBeNull();
  });

  it('an admin password reset revokes every live admin device session and its push tokens', async () => {
    await pg.query('INSERT INTO admin_device_sessions(id,user_id) VALUES(gen_random_uuid(),$1),(gen_random_uuid(),$1)', [admin]);
    await pg.query('INSERT INTO admin_push_tokens(user_id,device_session_id) SELECT user_id,id FROM admin_device_sessions WHERE user_id=$1', [admin]);
    const tokenHash = hashAccountToken('admin-reset-token');
    expect(await issueAccountRecoveryToken('password', admin, 'admin@example.invalid', tokenHash)).toBeTruthy();
    expect(await consumePasswordReset(tokenHash, 'new-admin-hash')).toBe(true);
    const live = await pg.query('SELECT id FROM admin_device_sessions WHERE user_id=$1 AND revoked_at IS NULL', [admin]);
    expect(live.rows).toHaveLength(0);
    expect((await pg.query('SELECT id FROM admin_push_tokens')).rows).toHaveLength(0);
  });

  it('accepts legacy verification only at generation zero and never verifies a changed address', async () => {
    await pg.query('INSERT INTO email_verification_tokens(user_id,token_hash,expires_at) VALUES($1,\'legacy\',NOW()+interval \'1 hour\')', [customer]);
    await pg.query('UPDATE users SET customer_session_version=1, email_verified=false WHERE id=$1', [customer]);
    expect(await consumeEmailVerification('legacy')).toBe(false);
    expect((await readUser()).email_verified).toBe(false);
    await pg.query('UPDATE users SET customer_session_version=0 WHERE id=$1', [customer]);
    expect(await consumeEmailVerification('legacy')).toBe(true);
    expect(await consumeEmailVerification('legacy')).toBe(false);
  });

  it('rolls back token consumption and identity changes if security audit fails', async () => {
    await requestCustomerEmailChange(customer, 'new@example.invalid', revision, admin, request());
    const tokenHash = hashAccountToken(rawToken('customer-email-change'));
    await pg.exec("ALTER TABLE audit_logs ADD CONSTRAINT reject_confirm CHECK(action <> 'customer_email_changed')");
    try {
      await expect(completeCustomerEmailChange(tokenHash)).rejects.toThrow();
      expect((await readUser()).email).toBe('old@example.invalid');
      expect((await pg.query<{ used_at: Date | null }>('SELECT used_at FROM customer_email_changes')).rows[0].used_at).toBeNull();
    } finally { await pg.exec('ALTER TABLE audit_logs DROP CONSTRAINT reject_confirm'); }
  });

  it('rejects unauthorized requests, recipient overrides and limits before issuing links', async () => {
    state.admin.mockResolvedValueOnce(null);
    expect((await changeEmail(request({ email: 'new@example.invalid', expectedUpdatedAt: revision }), context)).status).toBe(401);
    expect((await resetPassword(request({ email: 'attacker@example.invalid', expectedUpdatedAt: revision }), context)).status).toBe(400);
    state.limit.mockResolvedValueOnce({ ok: false });
    expect((await resetPassword(request({ expectedUpdatedAt: revision }), context)).status).toBe(429);
    expect(state.execute).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });
});
