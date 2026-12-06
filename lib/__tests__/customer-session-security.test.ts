// Real PostgreSQL queries against synthetic accounts in disposable PGlite only.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import { SignJWT, errors } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../db/schema';

interface AuthUser { id: string; name: string; email: string; role?: string; sessionVersion?: number }
interface AuthInput { token: Record<string, unknown>; user?: AuthUser; account?: { provider: string; providerAccountId?: string } }
interface AuthOptions {
  providers: { authorize?: (credentials: { email: string; password: string }) => Promise<AuthUser | null> }[];
  callbacks: {
    jwt: (input: AuthInput) => Promise<Record<string, unknown> | null>;
    signIn: (input: { user: AuthUser; account: { provider: string; providerAccountId: string; type: string }; profile: { email_verified: boolean } }) => Promise<boolean>;
    session: (input: { session: { user: Partial<AuthUser> }; token: Record<string, unknown> }) => Promise<{ user: Partial<AuthUser> }>;
  };
}
const state = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = 'isolated-customer-session-security-key-not-production';
  return { db: null as unknown as PgliteDatabase<typeof schema>, config: null as unknown as AuthOptions,
    compare: vi.fn(), failDb: false, web: null as null | { user: AuthUser } };
});
vi.mock('@/lib/db', async () => ({ ...await import('../db/schema'), db: new Proxy({}, { get: (_, key) => {
  if (state.failDb) throw new Error('Synthetic database unavailable');
  return Reflect.get(state.db, key);
} }) }));
vi.mock('next-auth', () => ({ default: (config: AuthOptions) => {
  state.config = config;
  return { auth: async () => state.web, handlers: {}, signIn: vi.fn(), signOut: vi.fn() };
} }));
vi.mock('next-auth/providers/credentials', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/google', () => ({ default: () => ({}) }));
vi.mock('bcryptjs', () => ({ default: { compare: (...args: unknown[]) => state.compare(...args), hash: async () => 'synthetic-new-hash' } }));
vi.mock('@/lib/password-hashing', () => ({ verifyPassword: (...args: unknown[]) => state.compare(...args), hashPassword: async () => 'synthetic-new-hash' }));
vi.mock('@/lib/security', () => ({ checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'synthetic',
  RATE_LIMITS: { login: {}, register: {} }, logSecurityRejection: vi.fn(), rateLimitedResponse: () => new Response(null, { status: 429 }) }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: async () => ({ success: true }) }));
vi.mock('@/lib/email/templates', () => ({ verifyEmail: () => ({ subject: 'test', html: 'test' }), welcome: () => ({ subject: 'test', html: 'test' }) }));
vi.mock('@/lib/payments/payment-summary', () => ({ getBookingPaymentSummary: async () => ({}), isPaymentFullySettledForInvoice: () => false }));

import { authMobile, signMobileToken, verifyMobileToken } from '../auth';
import { verifySignedMobileToken, serverSigningSecret } from '../auth/mobile-token';
import { POST as login } from '@/app/api/mobile/customer/auth/login/route';
import { POST as register } from '@/app/api/mobile/customer/auth/register/route';
import { STAFF_ACCOUNT_MESSAGE } from '@/lib/auth/staff-in-customer-apps';

const pg = new PGlite();
const userId = '10000000-0000-4000-8000-000000000001';
const otherId = '10000000-0000-4000-8000-000000000002';
const email = 'customer@isolated.invalid';
const identity = { id: userId, name: 'Synthetic Customer', email, role: 'customer' };
const request = (token: string) => new Request('https://isolated.invalid/private', { headers: { Authorization: `Bearer ${token}` } });
const body = (value: unknown) => new Request('https://isolated.invalid/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
const authorize = (emailValue = email) => state.config.providers.find((provider) => provider.authorize)!.authorize!({ email: emailValue, password: 'Synthetic123' });
const update = (values: Partial<typeof schema.users.$inferInsert>) => state.db.update(schema.users).set(values).where(eq(schema.users.id, userId));
const oauth = (user: AuthUser = { id: 'google-profile-id', name: 'Google Customer', email }, providerAccountId = 'google-synthetic') => ({
  user, account: { provider: 'google', type: 'oauth', providerAccountId }, profile: { email_verified: true },
});

beforeAll(async () => {
  const dialect = new PgDialect();
  for (const table of [schema.users, schema.accounts, schema.bookings, schema.emailVerificationTokens, schema.passwordResetTokens]) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map((column) => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  await pg.exec('CREATE UNIQUE INDEX synthetic_customer_email ON users(email)');
  state.db = drizzle(pg, { schema });
}, 30_000);
beforeEach(async () => {
  state.failDb = false; state.web = null; state.compare.mockReset(); state.compare.mockResolvedValue(true);
  await pg.exec('TRUNCATE users, accounts, bookings, email_verification_tokens, password_reset_tokens');
  await state.db.insert(schema.users).values({ ...identity, passwordHash: 'synthetic-hash', emailVerified: true });
});
afterAll(async () => { await pg.close(); });

describe('customer session generations', () => {
  it('checks both direct and generic mobile verification against current identity and generation', async () => {
    const token = await signMobileToken({ ...identity, name: 'Old name', sessionVersion: 0 });
    expect(await verifyMobileToken(token)).toMatchObject({ name: 'Synthetic Customer', sessionVersion: 0 });
    expect(await authMobile(request(token))).toMatchObject({ user: { id: userId, sessionVersion: 0 } });
    await update({ customerSessionVersion: 1 });
    await expect(verifyMobileToken(token)).rejects.toBeInstanceOf(errors.JOSEError);
    expect(await authMobile(request(token))).toBeNull();
    const fresh = await signMobileToken({ ...identity, sessionVersion: 1 });
    expect(await authMobile(request(fresh))).toMatchObject({ user: { sessionVersion: 1 } });
  });

  it('accepts legacy versionless tokens only while the customer remains at generation zero', async () => {
    const token = await new SignJWT(identity).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h').sign(serverSigningSecret());
    expect(await verifyMobileToken(token)).toMatchObject({ sessionVersion: 0 });
    await update({ customerSessionVersion: 1 });
    await expect(verifyMobileToken(token)).rejects.toThrow();
  });

  it('suspension and deletion reject existing tokens, and reactivation cannot revive revoked tokens', async () => {
    const token = await signMobileToken(identity);
    await update({ customerSuspendedAt: new Date(), customerSessionVersion: 1 });
    expect(await authMobile(request(token))).toBeNull();
    await update({ customerSuspendedAt: null, customerSessionVersion: 2 });
    expect(await authMobile(request(token))).toBeNull();
    const fresh = await signMobileToken({ ...identity, sessionVersion: 2 });
    expect(await authMobile(request(fresh))).not.toBeNull();
    await update({ role: 'deleted_customer', customerSessionVersion: 3 });
    expect(await authMobile(request(fresh))).toBeNull();
  });

  it.each([null, -1, 1.5, '1'])('rejects malformed signed customer generations %s', async (version) => {
    const token = await new SignJWT({ ...identity, sessionVersion: version }).setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId).setExpirationTime('1h').sign(serverSigningSecret());
    await expect(verifyMobileToken(token)).rejects.toBeInstanceOf(errors.JOSEError);
  });

  it('never upgrades a rolling web JWT to a new generation after forced sign-out', async () => {
    expect(await state.config.callbacks.jwt({ token: { ...identity } })).toMatchObject({ sessionVersion: 0 });
    await update({ customerSessionVersion: 4 });
    expect(await state.config.callbacks.jwt({ token: { ...identity } })).toBeNull();
    expect(await state.config.callbacks.jwt({ token: { ...identity, sessionVersion: 0 } })).toBeNull();
    expect(await state.config.callbacks.jwt({ token: {}, user: { ...identity, sessionVersion: 4 }, account: { provider: 'credentials' } })).toMatchObject({ sessionVersion: 4 });
    state.web = { user: { ...identity, sessionVersion: 0 } };
    expect(await authMobile()).toBeNull();
    state.web.user.sessionVersion = 4;
    expect(await authMobile()).toMatchObject({ user: { sessionVersion: 4 } });
    const session = await state.config.callbacks.session({ session: { user: {} }, token: { ...identity, sessionVersion: 4 } });
    expect(session.user.sessionVersion).toBe(4);
  });

  it('database failures propagate instead of becoming a false sign-out or unauthorized response', async () => {
    const token = await signMobileToken(identity);
    state.failDb = true;
    await expect(verifyMobileToken(token)).rejects.toThrow('Synthetic database unavailable');
    await expect(authMobile(request(token))).rejects.toThrow('Synthetic database unavailable');
    await expect(state.config.callbacks.jwt({ token: { ...identity } })).rejects.toThrow('Synthetic database unavailable');
    expect((await login(body({ email, password: 'Synthetic123' }))).status).toBe(500);
  });
});

describe('customer password sign-in races', () => {
  it('mobile login signs the current captured generation and registration starts at zero', async () => {
    await update({ customerSessionVersion: 7 });
    const response = await login(body({ email, password: 'Synthetic123' }));
    expect(response.status).toBe(200);
    expect(await verifySignedMobileToken((await response.json()).token)).toMatchObject({ sessionVersion: 7 });
    const created = await register(body({ name: 'New Customer', email: 'new@isolated.invalid', password: 'Synthetic123' }));
    expect(created.status).toBe(200);
    expect(await verifySignedMobileToken((await created.json()).token)).toMatchObject({ sessionVersion: 0 });
  });

  it('both native and web reject suspended accounts before checking the password', async () => {
    await update({ customerSuspendedAt: new Date() });
    expect((await login(body({ email, password: 'Synthetic123' }))).status).toBe(401);
    expect(await authorize()).toBeNull();
    expect(state.compare).not.toHaveBeenCalled();
  });

  it.each([
    { customerSessionVersion: 1 }, { customerSuspendedAt: new Date() },
    { passwordHash: 'new-password-hash' }, { email: 'changed@isolated.invalid' }, { role: 'deleted_customer' },
  ])('native login rejects account changes that happen during password checking: %j', async (change) => {
    state.compare.mockImplementation(async () => { await update(change); return true; });
    const response = await login(body({ email, password: 'Synthetic123' }));
    expect(response.status).toBe(401); expect(await response.json()).not.toHaveProperty('token');
  });

  it.each(['admin', 'driver'])('tells a %s with the right password that staff cannot sign in here', async (role) => {
    await update({ role });
    const response = await login(body({ email, password: 'Synthetic123' }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: STAFF_ACCOUNT_MESSAGE });
    expect(state.compare).toHaveBeenCalledWith('Synthetic123', 'synthetic-hash');
    // The apps show this text as it is.
    expect(STAFF_ACCOUNT_MESSAGE).toMatch(/staff account/i);
  });

  it.each(['admin', 'driver'])('gives a %s with a wrong password the usual answer', async (role) => {
    await update({ role }); state.compare.mockResolvedValue(false);
    const response = await login(body({ email, password: 'Wrong123' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Invalid email or password' });
    expect(state.compare).toHaveBeenCalledWith('Wrong123', 'synthetic-hash');
  });

  it.each(['admin', 'driver'])('refuses a suspended %s before checking the password', async (role) => {
    await update({ role, customerSuspendedAt: new Date() });
    const response = await login(body({ email, password: 'Synthetic123' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Invalid email or password' });
    expect(state.compare).not.toHaveBeenCalled();
  });

  it('keeps refusing other accounts before checking the password', async () => {
    await update({ role: 'deleted_customer' });
    expect((await login(body({ email, password: 'Synthetic123' }))).status).toBe(401);
    expect(state.compare).not.toHaveBeenCalled();
  });

  it('web credentials retain the checked generation and reject concurrent changes', async () => {
    await update({ customerSessionVersion: 5 });
    expect(await authorize()).toMatchObject({ sessionVersion: 5 });
    state.compare.mockImplementation(async () => { await update({ customerSessionVersion: 6 }); return true; });
    expect(await authorize()).toBeNull();
  });
});

describe('Google sign-in identity binding', () => {
  it('pins the real account ID/version, and stale accepted OAuth cannot mint after revocation', async () => {
    await update({ customerSessionVersion: 3 });
    const input = oauth();
    expect(await state.config.callbacks.signIn(input)).toBe(true);
    expect(input.user).toMatchObject({ id: userId, role: 'customer', sessionVersion: 3 });
    expect(await state.config.callbacks.jwt({ token: {}, user: input.user, account: input.account })).toMatchObject({ id: userId, sessionVersion: 3 });
    await update({ customerSessionVersion: 4 });
    expect(await state.config.callbacks.jwt({ token: {}, user: input.user, account: input.account })).toBeNull();
  });

  it.each(['suspended', 'deleted'])('denies %s accounts even with an existing Google link', async (kind) => {
    await state.db.insert(schema.accounts).values({ userId, type: 'oauth', provider: 'google', providerAccountId: 'google-synthetic' });
    await update(kind === 'suspended' ? { customerSuspendedAt: new Date() } : { role: 'deleted_customer' });
    expect(await state.config.callbacks.signIn(oauth())).toBe(false);
  });

  it('does not reassign an already linked provider identity to a different email owner', async () => {
    await state.db.insert(schema.accounts).values({ userId, type: 'oauth', provider: 'google', providerAccountId: 'google-synthetic' });
    await update({ email: 'new-owner-address@isolated.invalid', customerSessionVersion: 1 });
    await state.db.insert(schema.users).values({ ...identity, id: otherId });
    expect(await state.config.callbacks.signIn(oauth())).toBe(false);
  });

  it('cannot re-resolve an old successful sign-in to an account created later with its email', async () => {
    const input = oauth(); expect(await state.config.callbacks.signIn(input)).toBe(true);
    await update({ email: 'new-owner-address@isolated.invalid', customerSessionVersion: 1 });
    await state.db.delete(schema.accounts).where(eq(schema.accounts.userId, userId));
    await state.db.insert(schema.users).values({ ...identity, id: otherId });
    expect(await state.config.callbacks.jwt({ token: { email }, user: input.user, account: input.account })).toBeNull();
  });
});

it('account security migration preserves users and binds legacy activity ownership', async () => {
  const migrationDb = new PGlite();
  try {
    await migrationDb.exec(`CREATE TABLE users (id uuid PRIMARY KEY, email text);
      CREATE TABLE password_reset_tokens (id uuid PRIMARY KEY);
      CREATE TABLE email_verification_tokens (id uuid PRIMARY KEY);
      CREATE TABLE customer_push_tokens (id uuid PRIMARY KEY);
      CREATE TABLE bookings (id uuid PRIMARY KEY, user_id uuid);
      CREATE TABLE customer_live_activities (activity_id text PRIMARY KEY, booking_id uuid);
      INSERT INTO users VALUES ('${userId}', '${email}');
      INSERT INTO bookings VALUES ('${otherId}', '${userId}');
      INSERT INTO customer_live_activities VALUES ('old-activity', '${otherId}');`);
    const migration = readFileSync('drizzle/migrations/0042_customer_account_security.sql', 'utf8');
    await migrationDb.exec(migration); await migrationDb.exec(migration);
    expect((await migrationDb.query('SELECT email, customer_session_version, customer_suspended_at FROM users')).rows)
      .toEqual([{ email, customer_session_version: 0, customer_suspended_at: null }]);
    expect((await migrationDb.query('SELECT owner_user_id, customer_session_version FROM customer_live_activities')).rows)
      .toEqual([{ owner_user_id: userId, customer_session_version: 0 }]);
  } finally { await migrationDb.close(); }
}, 30_000);
