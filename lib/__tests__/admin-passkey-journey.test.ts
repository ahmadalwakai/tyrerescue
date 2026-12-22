// The whole passkey journey through the six real route handlers, the real
// passkey module, the real password sign-in route, the real rate limiter (its
// in-memory store) and real bcrypt, on a disposable PostgreSQL (PGlite) built
// with migration 0049, with a software passkey standing in for the iPhone.
// Synthetic admins only; never reads DATABASE_URL and makes no network call.
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import * as schema from '../db/schema';

const state = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = 'isolated-passkey-journey-key-never-a-production-key';
  // Without these the limiter keeps its counts in memory and never opens a connection.
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  return { db: null as unknown, web: null as null | { user: { id: string; role: string; email: string; name: string } } };
});
vi.mock('@/lib/db', async () => ({ ...await import('../db/schema'), db: new Proxy({}, { get: (_, key) => {
  // The production driver (neon-http) has no transactions: nothing under test may ask for one.
  if (key === 'transaction') throw new Error('The production database driver has no transactions');
  return Reflect.get(state.db as object, key);
} }) }));
// The web (cookie) session; a mobile Bearer token never reaches it.
vi.mock('next-auth', () => ({ default: () => ({ handlers: {}, auth: async () => state.web, signIn: vi.fn(), signOut: vi.fn() }) }));
vi.mock('next-auth/providers/credentials', () => ({ default: () => ({}) }));
vi.mock('next-auth/providers/google', () => ({ default: () => ({}) }));
vi.mock('@/lib/notifications/fcm', () => ({ isFcmConfigured: () => false,
  unsubscribeTokensFromFcmTopic: async () => ({ successCount: 0, failureCount: 0 }),
  subscribeTokensToFcmTopic: async () => ({ successCount: 0, failureCount: 0 }) }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: vi.fn(async () => ({ success: true })) }));

import { signMobileToken, verifyMobileToken } from '@/lib/auth';
import { replaceStaffPassword } from '../auth/staff-access';
import { RATE_LIMITS, _resetRateLimitForTests } from '../security/rate-limit';
import { createSoftwarePasskey, newP256Key, userHandleFor, type SoftwarePasskey, type SoftwarePasskeyGetOptions } from './helpers/software-passkey';
import { POST as passwordLogin } from '@/app/api/mobile/admin/auth/login/route';
import * as loginOptionsRoute from '@/app/api/mobile/admin/auth/passkeys/login/options/route';
import * as loginVerifyRoute from '@/app/api/mobile/admin/auth/passkeys/login/verify/route';
import * as listRoute from '@/app/api/mobile/admin/auth/passkeys/route';
import * as registerOptionsRoute from '@/app/api/mobile/admin/auth/passkeys/register/options/route';
import * as registerVerifyRoute from '@/app/api/mobile/admin/auth/passkeys/register/verify/route';
import * as removeRoute from '@/app/api/mobile/admin/auth/passkeys/[id]/route';

const pg = new PGlite();
const db = () => state.db as PgliteDatabase<typeof schema>;
const adminId = '10000000-0000-4000-8000-00000000000a';
const otherId = '10000000-0000-4000-8000-00000000000b';
const admin = { id: adminId, name: 'Synthetic Admin', email: 'admin@isolated.invalid' };
const other = { id: otherId, name: 'Other Admin', email: 'other@isolated.invalid' };
const PASSWORD = 'synthetic-correct-password-0001';
const WRONG_PASSWORD = 'synthetic-wrong-password-0002';
// Cost 4 keeps the real bcrypt fast; the code under test never chooses the cost.
const passwordHash = bcrypt.hashSync(PASSWORD, 4);
const nextPasswordHash = bcrypt.hashSync('synthetic-next-password-0003', 4);
const device = { deviceName: 'Office iPhone', modelName: 'iPhone 17 Pro', platform: 'ios', osVersion: '26.1', appVersion: '1.0.44' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_TOKEN = /^acs_v1\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
const REJECTED = { status: 401, body: { error: 'Invalid credentials', code: 'PASSKEY_REJECTED' } };
const DISABLED = { status: 404, body: { error: 'Passkey sign-in is not available.', code: 'PASSKEYS_DISABLED' } };
const DEVICE_SESSION_REQUIRED = { status: 409, body: { error: 'Sign out and sign in again to manage passkeys.', code: 'DEVICE_SESSION_REQUIRED' } };
const UNAUTHORIZED = { status: 401, body: { error: 'Unauthorized' } };
const RATE_LIMITED = { ok: false, error: 'Too many attempts. Please try again shortly.', code: 'RATE_LIMITED' };
const MIGRATION = readFileSync('drizzle/migrations/0049_admin_passkeys.sql', 'utf8');

/** Tables that exist before migration 0049, built from the real schema. The two passkey tables come from the migration file itself. */
const EXISTING_TABLES: PgTable[] = [
  schema.users, schema.drivers, schema.bookings, schema.accounts, schema.adminDeviceSessions, schema.driverDeviceSessions, schema.adminPushTokens,
  schema.passwordResetTokens, schema.emailVerificationTokens, schema.pushSubscriptions, schema.auditLogs,
  schema.customerEmailChanges, schema.customerPushTokens, schema.customerLiveActivities,
];

/** Columns, defaults and foreign keys (with their delete rules) from the real schema, as lib/__tests__/staff-access-db.test.ts builds them. */
async function buildDatabase() {
  const dialect = new PgDialect();
  for (const value of Object.values(schema)) {
    const candidate = value as { enumName?: unknown; enumValues?: unknown };
    if (typeof value === 'function' && typeof candidate.enumName === 'string' && Array.isArray(candidate.enumValues)) {
      await pg.exec(`CREATE TYPE "${candidate.enumName}" AS ENUM (${candidate.enumValues.map((v: string) => `'${v}'`).join(',')})`);
    }
  }
  const created = new Set(EXISTING_TABLES.map((table) => getTableConfig(table).name));
  for (const table of EXISTING_TABLES) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map((column) => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${column.isUnique ? ' UNIQUE' : ''}${defaultSql}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  for (const table of EXISTING_TABLES) {
    const { name, foreignKeys } = getTableConfig(table);
    for (const fk of foreignKeys) {
      const reference = fk.reference();
      const target = getTableConfig(reference.foreignTable).name;
      if (!created.has(target)) continue;
      await pg.exec(`ALTER TABLE "${name}" ADD FOREIGN KEY (${reference.columns.map((c) => `"${c.name}"`).join(',')})
        REFERENCES "${target}" (${reference.foreignColumns.map((c) => `"${c.name}"`).join(',')})${fk.onDelete ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : ''}`);
    }
  }
  // Applied by hand in production, so it has to survive being run again.
  await pg.exec(MIGRATION);
  await pg.exec(MIGRATION);
}

/** Everything that must never reach a log line or an audit row. */
const secrets = new Set<string>();
let printed: unknown[][] = [];

type Sent = { body?: unknown; token?: string; ip?: string };
function req(method: string, path: string, sent: Sent = {}) {
  return new Request(`https://isolated.invalid/api/mobile/admin/auth${path}`, { method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'isolated-journey', 'X-Forwarded-For': sent.ip ?? '203.0.113.7',
      ...(sent.token ? { Authorization: `Bearer ${sent.token}` } : {}) },
    ...(sent.body === undefined ? {} : { body: JSON.stringify(sent.body) }) });
}
/** Every answer of every passkey route is JSON that must not be cached. */
async function answer(pending: Promise<Response>) {
  const response = await pending;
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.get('Content-Type')).toContain('application/json');
  return { status: response.status, body: await response.json() as Record<string, unknown>, retryAfter: response.headers.get('Retry-After') };
}
const call = {
  loginOptions: (ip?: string) => answer(loginOptionsRoute.POST(req('POST', '/passkeys/login/options', { body: {}, ip }))),
  loginVerify: (body: unknown, ip?: string) => answer(loginVerifyRoute.POST(req('POST', '/passkeys/login/verify', { body, ip }))),
  list: (token?: string) => answer(listRoute.GET(req('GET', '/passkeys', { token }))),
  registerOptions: (token: string | undefined, body: unknown) => answer(registerOptionsRoute.POST(req('POST', '/passkeys/register/options', { token, body }))),
  registerVerify: (token: string | undefined, body: unknown) => answer(registerVerifyRoute.POST(req('POST', '/passkeys/register/verify', { token, body }))),
  remove: (token: string | undefined, id: string) => answer(removeRoute.DELETE(req('DELETE', `/passkeys/${id}`, { token }), { params: Promise.resolve({ id }) })),
};

/** A device session exactly as the app gets one today: the password sign-in route with persistentSession. */
async function passwordToken(email = admin.email, password = PASSWORD) {
  const response = await passwordLogin(req('POST', '/login', { body: { email, password, persistentSession: true, device } }));
  expect(response.status).toBe(200);
  const { token } = await response.json() as { token: string };
  expect(token).toMatch(DEVICE_TOKEN);
  secrets.add(token);
  return token;
}
function newPasskey(): SoftwarePasskey {
  const passkey = createSoftwarePasskey();
  secrets.add(passkey.credentialId);
  secrets.add(passkey.cosePublicKey().toString('base64url'));
  return passkey;
}
function tracked<T extends object>(response: T): T {
  for (const [field, value] of Object.entries(response)) if (field !== 'userHandle' && typeof value === 'string') secrets.add(value);
  return response;
}
/** The whole creation ceremony. */
async function register(token: string, passkey: SoftwarePasskey = newPasskey()) {
  const options = await call.registerOptions(token, { currentPassword: PASSWORD });
  expect(options.status).toBe(200);
  const { challengeId, challenge, userId } = options.body as { challengeId: string; challenge: string; userId: string };
  secrets.add(challenge);
  const stored = await call.registerVerify(token, { challengeId, ...tracked(passkey.create({ challenge, userId })) });
  return { passkey, options, stored };
}
/** A sign-in attempt with a fresh challenge; `change` breaks exactly one thing. */
async function signIn(passkey: SoftwarePasskey, change: Partial<SoftwarePasskeyGetOptions> = {}, ip?: string) {
  const options = await call.loginOptions(ip);
  expect(options.status).toBe(200);
  const { challengeId, challenge } = options.body as { challengeId: string; challenge: string };
  secrets.add(challenge);
  const assertion = tracked(passkey.get({ challenge, ...change }));
  const result = await call.loginVerify({ challengeId, ...assertion, persistentSession: true, device }, ip);
  if (typeof result.body.token === 'string') secrets.add(result.body.token);
  return { options, challengeId, assertion, result, outcome: { status: result.status, body: result.body } };
}
const count = async (table: string) => (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${table}`)).rows[0].total;

beforeAll(async () => {
  await buildDatabase();
  state.db = drizzle(pg, { schema });
}, 120_000);

beforeEach(async () => {
  vi.stubEnv('ADMIN_PASSKEYS_ENABLED', 'true');
  _resetRateLimitForTests();
  state.web = null;
  await pg.exec(`TRUNCATE admin_passkeys, admin_passkey_challenges, ${EXISTING_TABLES.map((table) => `"${getTableConfig(table).name}"`).join(',')} CASCADE`);
  const base = { role: 'admin' as const, passwordHash, emailVerified: true };
  await db().insert(schema.users).values([{ ...admin, ...base, createdAt: new Date('2024-01-01') }, { ...other, ...base, createdAt: new Date('2025-01-01') }]);
  secrets.clear();
  for (const secret of [PASSWORD, WRONG_PASSWORD, passwordHash, nextPasswordHash]) secrets.add(secret);
  printed = [];
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...text: unknown[]) => { printed.push([level, ...text]); });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // Holds for every test here: nothing sensitive is printed or audited.
  const output = inspect(printed, { depth: 8, maxStringLength: null, maxArrayLength: null, breakLength: Infinity });
  const audited = JSON.stringify((await pg.query('SELECT * FROM audit_logs')).rows);
  for (const secret of secrets) {
    expect(output.includes(secret), 'a sensitive value was printed').toBe(false);
    expect(audited.includes(secret), 'a sensitive value was written to an audit row').toBe(false);
  }
});

afterAll(async () => { await pg.close(); });

describe('passkey journey through the real routes', () => {
  it('password sign-in, create, list, passkey sign-in, remove, and the removed passkey is refused', async () => {
    const token = await passwordToken();

    // Creating needs the password as well as the device session.
    expect(await call.registerOptions(token, { currentPassword: WRONG_PASSWORD })).toStrictEqual(
      { status: 403, body: { error: 'Password is incorrect.', code: 'PASSKEY_PASSWORD_INCORRECT' }, retryAfter: null });
    expect(await count('admin_passkey_challenges')).toBe(0);

    const { passkey, options, stored } = await register(token);
    expect(options.body).toStrictEqual({ ok: true, challengeId: expect.stringMatching(UUID), challenge: expect.stringMatching(CHALLENGE),
      rpId: 'www.tyrerescue.uk', userId: userHandleFor(adminId), userName: admin.email, timeoutSeconds: 300 });
    // The name comes from the device session the password sign-in created.
    expect(stored).toStrictEqual({ status: 200, retryAfter: null, body: { ok: true, passkey: { id: expect.stringMatching(UUID),
      name: 'iPhone 17 Pro', createdAt: expect.stringMatching(ISO_TIME), lastUsedAt: null, synced: true } } });
    const item = stored.body.passkey as { id: string };
    // The challenge is gone once used.
    expect(await count('admin_passkey_challenges')).toBe(0);
    expect(await call.registerVerify(token, { challengeId: options.body.challengeId,
      ...passkey.create({ challenge: String(options.body.challenge), userId: String(options.body.userId) }) })).toMatchObject(
      { status: 409, body: { error: 'That took too long. Please try again.', code: 'PASSKEY_CHALLENGE_EXPIRED' } });

    expect((await call.list(token)).body).toStrictEqual({ ok: true, enabled: true, max: 5, items: [stored.body.passkey] });
    // Another admin sees none of it.
    const otherToken = await passwordToken(other.email);
    expect((await call.list(otherToken)).body).toStrictEqual({ ok: true, enabled: true, max: 5, items: [] });

    const first = await signIn(passkey);
    expect(first.options.body).toStrictEqual({ ok: true, challengeId: expect.stringMatching(UUID),
      challenge: expect.stringMatching(CHALLENGE), rpId: 'www.tyrerescue.uk', timeoutSeconds: 300 });
    // The same body the password route answers with.
    expect(first.outcome).toStrictEqual({ status: 200, body: { token: expect.stringMatching(DEVICE_TOKEN), user: { ...admin, role: 'admin' } } });
    const passkeyToken = String(first.result.body.token);
    expect(passkeyToken).not.toBe(token);
    expect(await verifyMobileToken(passkeyToken)).toMatchObject({ id: adminId, email: admin.email, role: 'admin' });
    const [session] = await db().select().from(schema.adminDeviceSessions).where(eq(schema.adminDeviceSessions.id, passkeyToken.split('.')[1]));
    expect(session.lastLoginAt).toBeInstanceOf(Date);
    expect(session).toMatchObject({ userId: adminId, deviceName: 'Office iPhone', modelName: 'iPhone 17 Pro', platform: 'ios', osVersion: '26.1',
      appVersion: '1.0.44', userAgent: 'isolated-journey', revokedAt: null, staffSessionVersion: 0 });

    // The session a passkey gave is a full device session, and the list shows the use.
    expect((await call.list(passkeyToken)).body.items).toStrictEqual([{ ...(stored.body.passkey as object), lastUsedAt: expect.stringMatching(ISO_TIME) }]);
    // A signed response cannot be sent twice.
    expect(await call.loginVerify({ challengeId: first.challengeId, ...first.assertion, persistentSession: true })).toMatchObject(
      { status: 401, body: { error: 'Invalid credentials', code: 'PASSKEY_CHALLENGE_EXPIRED' } });

    // Another admin cannot remove it, and learns nothing about it.
    expect(await call.remove(otherToken, item.id)).toMatchObject({ status: 404, body: { error: 'Passkey not found' } });
    expect(await call.remove(token, 'not-a-uuid')).toMatchObject({ status: 400, body: { error: 'Invalid passkey' } });
    expect(await call.remove(token, item.id)).toStrictEqual({ status: 200, body: { ok: true }, retryAfter: null });
    expect(await call.remove(token, item.id)).toMatchObject({ status: 404, body: { error: 'Passkey not found' } });
    expect((await call.list(token)).body.items).toStrictEqual([]);

    // The same passkey is refused from now on.
    expect((await signIn(passkey)).outcome).toStrictEqual(REJECTED);
    // Removing a passkey does not sign out the device it signed in.
    expect((await call.list(passkeyToken)).status).toBe(200);

    const audit = await pg.query<{ action: string; entity_id: string | null; actor_user_id: string; ip_address: string; user_agent: string }>(
      `SELECT action, entity_id, actor_user_id, host(ip_address) AS ip_address, user_agent FROM audit_logs WHERE entity_type = 'admin_passkey'`);
    expect(audit.rows.map((row) => row.action).sort()).toEqual(['admin_passkey_created', 'admin_passkey_password_failed', 'admin_passkey_removed']);
    for (const row of audit.rows) {
      expect(row).toMatchObject({ actor_user_id: adminId, ip_address: '203.0.113.7', user_agent: 'isolated-journey' });
      expect(row.entity_id).toBe(row.action === 'admin_passkey_password_failed' ? null : item.id);
    }
  });

  it('gives every refused sign-in the same answer, and none of them costs the passkey anything', async () => {
    const token = await passwordToken();
    const { passkey } = await register(token);
    const refusals = [
      await signIn(passkey, { signingKey: newP256Key() }),
      await signIn(passkey, { origin: 'https://attacker.invalid' }),
      await signIn(passkey, { origin: 'https://isolated.invalid' }), // the host the request itself came to
      await signIn(passkey, { rpId: 'attacker.invalid' }),
      await signIn(passkey, { flags: 0x19 }), // no user verification
      await signIn(passkey, { type: 'webauthn.create' }),
      await signIn(passkey, { userHandle: userHandleFor(otherId) }),
      await signIn(newPasskey(), { userHandle: userHandleFor(adminId) }), // a passkey the server never stored
    ];
    for (const refusal of refusals) expect(refusal.outcome).toStrictEqual(REJECTED);
    expect(await count('admin_passkey_challenges')).toBe(0);
    // Those eight used up this address's allowance (tested below); the passkey itself is untouched.
    expect((await signIn(passkey, {}, '198.51.100.20')).result.status).toBe(200);
    // One device session from the password, one from the good sign-in, none from a refusal.
    expect(await count('admin_device_sessions')).toBe(2);
  });

  it('answers 404 on the four ceremonies while the switch is off, and still lists and removes', async () => {
    const token = await passwordToken();
    const { passkey, stored } = await register(token);
    const pending = await call.loginOptions();
    for (const value of ['false', 'TRUE', '1', '']) {
      vi.stubEnv('ADMIN_PASSKEYS_ENABLED', value);
      expect(await call.loginOptions()).toStrictEqual({ ...DISABLED, retryAfter: null });
      expect(await call.loginVerify({ challengeId: pending.body.challengeId, ...passkey.get({ challenge: String(pending.body.challenge) }),
        persistentSession: true })).toStrictEqual({ ...DISABLED, retryAfter: null });
      expect(await call.registerOptions(token, { currentPassword: PASSWORD })).toStrictEqual({ ...DISABLED, retryAfter: null });
      expect(await call.registerVerify(token, {})).toStrictEqual({ ...DISABLED, retryAfter: null });
      // The switch is checked before the sign-in, so it answers the same with no token at all.
      expect(await call.registerOptions(undefined, {})).toStrictEqual({ ...DISABLED, retryAfter: null });
    }
    // Nothing was stored, used up or counted while it was off.
    expect(await count('admin_passkey_challenges')).toBe(1);
    expect(await count('admin_device_sessions')).toBe(1);
    expect((await call.list(token)).body).toStrictEqual({ ok: true, enabled: false, max: 5, items: [stored.body.passkey] });
    expect(await call.remove(token, String((stored.body.passkey as { id: string }).id))).toMatchObject({ status: 200, body: { ok: true } });
    expect(await count('admin_passkeys')).toBe(0);
  });

  it('answers 409 to an old signed token and to a web cookie on the four device routes, and 401 with nothing', async () => {
    const legacy = await signMobileToken({ ...admin, role: 'admin', sessionVersion: 0 });
    secrets.add(legacy);
    expect(await verifyMobileToken(legacy)).toMatchObject({ id: adminId, role: 'admin' });
    for (const token of [legacy, undefined]) {
      state.web = token ? null : { user: { ...admin, role: 'admin' } };
      expect(await call.list(token)).toMatchObject(DEVICE_SESSION_REQUIRED);
      expect(await call.registerOptions(token, { currentPassword: PASSWORD })).toMatchObject(DEVICE_SESSION_REQUIRED);
      expect(await call.registerVerify(token, {})).toMatchObject(DEVICE_SESSION_REQUIRED);
      expect(await call.remove(token, adminId)).toMatchObject(DEVICE_SESSION_REQUIRED);
    }
    state.web = null;
    for (const token of [undefined, 'acs_v1.10000000-0000-4000-8000-00000000000c.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA']) {
      expect(await call.list(token)).toMatchObject(UNAUTHORIZED);
      expect(await call.registerOptions(token, { currentPassword: PASSWORD })).toMatchObject(UNAUTHORIZED);
      expect(await call.registerVerify(token, {})).toMatchObject(UNAUTHORIZED);
      expect(await call.remove(token, adminId)).toMatchObject(UNAUTHORIZED);
    }
    // Not one of those reached the password check or stored anything.
    expect(await count('audit_logs')).toBe(0);
    expect(await count('admin_passkey_challenges')).toBe(0);
  });

  it('locks creation after five wrong passwords with the real bcrypt, and only for that admin', async () => {
    const token = await passwordToken();
    const compare = vi.spyOn(bcrypt, 'compare');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await call.registerOptions(token, { currentPassword: WRONG_PASSWORD })).status).toBe(403);
    }
    expect(compare).toHaveBeenCalledTimes(5);
    // The right password does not help now, and it is not even looked at.
    const locked = await call.registerOptions(token, { currentPassword: PASSWORD });
    expect({ status: locked.status, body: locked.body }).toStrictEqual(
      { status: 429, body: { error: 'Too many wrong passwords. Try again in 15 minutes.', code: 'PASSKEY_PASSWORD_LOCKED' } });
    expect(locked.retryAfter).toMatch(/^\d+$/);
    expect(Number(locked.retryAfter)).toBeGreaterThanOrEqual(890);
    expect(Number(locked.retryAfter)).toBeLessThanOrEqual(900);
    expect(compare).toHaveBeenCalledTimes(5);
    expect(await count('admin_passkey_challenges')).toBe(0);
    // Password sign-in is a separate matter and still works; the other admin is not locked.
    await passwordToken();
    expect((await call.registerOptions(await passwordToken(other.email), { currentPassword: PASSWORD })).status).toBe(200);
    // Once the failures are older than the window, the same admin can create a passkey again.
    await pg.exec(`UPDATE audit_logs SET created_at = NOW() - INTERVAL '15 minutes 1 second' WHERE action = 'admin_passkey_password_failed'`);
    expect((await register(token)).stored.status).toBe(200);
  });

  it('stops at five passkeys, refuses a passkey twice, a forged response and a challenge used on another device', async () => {
    const token = await passwordToken();
    const first = await register(token);
    expect(first.stored.status).toBe(200);

    const twin = createSoftwarePasskey({ credentialId: first.passkey.rawCredentialId, privateKey: first.passkey.privateKey, publicKey: first.passkey.publicKey });
    expect((await register(token, twin)).stored).toMatchObject({ status: 409, body: { error: 'This passkey is already saved.', code: 'PASSKEY_ALREADY_REGISTERED' } });

    // A response made for another site, even with the right challenge.
    const options = await call.registerOptions(token, { currentPassword: PASSWORD });
    const forged = newPasskey().create({ challenge: String(options.body.challenge), userId: String(options.body.userId), origin: 'https://attacker.invalid' });
    expect(await call.registerVerify(token, { challengeId: options.body.challengeId, ...forged })).toMatchObject(
      { status: 400, body: { error: 'The passkey could not be verified.', code: 'PASSKEY_VERIFICATION_FAILED' } });

    // A challenge belongs to the device session that proved the password: another session of the same admin cannot finish it.
    const secondDevice = await passwordToken();
    const bound = await call.registerOptions(token, { currentPassword: PASSWORD });
    const good = newPasskey().create({ challenge: String(bound.body.challenge), userId: String(bound.body.userId) });
    expect(await call.registerVerify(secondDevice, { challengeId: bound.body.challengeId, ...good })).toMatchObject(
      { status: 409, body: { code: 'PASSKEY_CHALLENGE_EXPIRED' } });
    // A sign-in challenge is not a registration challenge.
    const loginChallenge = await call.loginOptions();
    expect(await call.registerVerify(token, { challengeId: loginChallenge.body.challengeId,
      ...newPasskey().create({ challenge: String(loginChallenge.body.challenge), userId: userHandleFor(adminId) }) })).toMatchObject(
      { status: 409, body: { code: 'PASSKEY_CHALLENGE_EXPIRED' } });
    expect(await count('admin_passkeys')).toBe(1);

    for (let total = 1; total < 5; total += 1) expect((await register(token)).stored.status).toBe(200);
    expect(((await call.list(token)).body.items as unknown[]).length).toBe(5);
    expect(await call.registerOptions(token, { currentPassword: PASSWORD })).toMatchObject(
      { status: 409, body: { error: 'You already have 5 passkeys. Remove one first.', code: 'PASSKEY_LIMIT_REACHED' } });
    // Every one of the five signs in.
    expect((await signIn(first.passkey)).result.status).toBe(200);
  });

  it('ends every passkey when the password is really changed, and a new one can be created after signing in again', async () => {
    const token = await passwordToken();
    const { passkey } = await register(token);
    const before = await signIn(passkey);
    expect(before.result.status).toBe(200);

    expect(await replaceStaffPassword({ userId: adminId, role: 'admin', previousHash: passwordHash, newHash: nextPasswordHash })).toBe(true);
    expect((await signIn(passkey)).outcome).toStrictEqual(REJECTED);
    // Both device sessions were ended by the change too.
    expect(await call.list(token)).toMatchObject(UNAUTHORIZED);
    expect(await call.list(String(before.result.body.token))).toMatchObject(UNAUTHORIZED);

    const fresh = await passwordToken(admin.email, 'synthetic-next-password-0003');
    expect((await call.list(fresh)).body.items).toStrictEqual([]);
    // The old password no longer creates a passkey; the new one does, with the very same authenticator.
    expect((await call.registerOptions(fresh, { currentPassword: PASSWORD })).status).toBe(403);
    const again = await call.registerOptions(fresh, { currentPassword: 'synthetic-next-password-0003' });
    expect(again.status).toBe(200);
    secrets.add(String(again.body.challenge));
    expect((await call.registerVerify(fresh, { challengeId: again.body.challengeId,
      ...tracked(passkey.create({ challenge: String(again.body.challenge), userId: String(again.body.userId) })) })).status).toBe(200);
    const after = await signIn(passkey);
    expect(after.result.status).toBe(200);
    const [session] = await db().select().from(schema.adminDeviceSessions).where(eq(schema.adminDeviceSessions.id, String(after.result.body.token).split('.')[1]));
    expect(session.staffSessionVersion).toBe(1);
    // The ended passkey row was cleared when the new one was stored.
    expect(await count('admin_passkeys')).toBe(1);
  });

  it('refuses a suspended admin like a wrong passkey, and asks an unverified one to verify', async () => {
    const token = await passwordToken();
    const { passkey } = await register(token);

    await db().update(schema.users).set({ emailVerified: false }).where(eq(schema.users.id, adminId));
    expect((await signIn(passkey)).outcome).toStrictEqual({ status: 403, body: { error: 'Please verify your email before signing in' } });
    await db().update(schema.users).set({ emailVerified: true }).where(eq(schema.users.id, adminId));

    await db().update(schema.users).set({ staffSuspendedAt: new Date() }).where(eq(schema.users.id, adminId));
    expect((await signIn(passkey)).outcome).toStrictEqual(REJECTED);
    await db().update(schema.users).set({ staffSuspendedAt: null }).where(eq(schema.users.id, adminId));

    await db().update(schema.users).set({ role: 'customer' }).where(eq(schema.users.id, adminId));
    expect((await signIn(passkey)).outcome).toStrictEqual(REJECTED);
    await db().update(schema.users).set({ role: 'admin' }).where(eq(schema.users.id, adminId));

    expect((await signIn(passkey)).result.status).toBe(200);
    expect(await count('admin_device_sessions')).toBe(2);
  });

  it('refuses bodies that do not fit, before anything is looked up', async () => {
    const token = await passwordToken();
    const { passkey } = await register(token);
    const options = await call.loginOptions();
    const good = { challengeId: options.body.challengeId, ...passkey.get({ challenge: String(options.body.challenge) }), persistentSession: true };
    const invalid = { status: 400, body: { error: 'Invalid request' }, retryAfter: null };
    expect(await call.loginVerify({ ...good, persistentSession: false })).toStrictEqual(invalid);
    expect(await call.loginVerify({ ...good, persistentSession: undefined })).toStrictEqual(invalid);
    expect(await call.loginVerify({ ...good, email: admin.email })).toStrictEqual(invalid);
    expect(await call.loginVerify({ ...good, signature: `${good.signature}=` })).toStrictEqual(invalid);
    expect(await call.loginVerify({ ...good, userHandle: 'A'.repeat(129) })).toStrictEqual(invalid);
    expect(await call.registerOptions(token, {})).toStrictEqual(invalid);
    expect(await call.registerOptions(token, { currentPassword: 'x'.repeat(201) })).toStrictEqual(invalid);
    expect(await call.registerVerify(token, { challengeId: 'nope' })).toStrictEqual(invalid);
    // The challenge was not used up by any of them.
    expect((await call.loginVerify(good)).status).toBe(200);
  });

  it('counts sign-in attempts per address with the real limiter, apart from password sign-in', async () => {
    expect(RATE_LIMITS.adminPasskeyLogin).toEqual({ limit: 8, windowMs: 900_000 });
    const token = await passwordToken();
    const { passkey } = await register(token);
    for (let attempt = 0; attempt < RATE_LIMITS.adminPasskeyLogin.limit; attempt += 1) {
      expect((await signIn(passkey, { signingKey: newP256Key() }, '198.51.100.9')).outcome).toStrictEqual(REJECTED);
    }
    const options = await call.loginOptions('198.51.100.9');
    const limited = await call.loginVerify({ challengeId: options.body.challengeId,
      ...passkey.get({ challenge: String(options.body.challenge) }), persistentSession: true }, '198.51.100.9');
    expect({ status: limited.status, body: limited.body }).toStrictEqual({ status: 429, body: RATE_LIMITED });
    expect(Number(limited.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(limited.retryAfter)).toBeLessThanOrEqual(900);
    // Another address is not affected, and neither is the password sign-in of the limited one.
    expect((await signIn(passkey)).result.status).toBe(200);
    const response = await passwordLogin(req('POST', '/login', { ip: '198.51.100.9', body: { email: admin.email, password: PASSWORD, persistentSession: true, device } }));
    expect(response.status).toBe(200);
    secrets.add(String((await response.json() as { token: string }).token));
  });

  it('answers the fixed 503 when the store fails, PASSKEYS_BUSY at the cap, and never the cause', async () => {
    await pg.exec(`INSERT INTO admin_passkey_challenges (purpose, challenge, expires_at)
      SELECT 'login', 'filler-' || n, NOW() + INTERVAL '5 minutes' FROM generate_series(1, 500) AS n`);
    expect(await call.loginOptions()).toStrictEqual(
      { status: 503, body: { error: 'Passkeys are unavailable. Please try again.', code: 'PASSKEYS_BUSY' }, retryAfter: null });
    await pg.exec('TRUNCATE admin_passkey_challenges');

    const token = await passwordToken();
    const { passkey, stored } = await register(token);
    const real = state.db;
    // The passkey tables are missing, as on a server deployed before migration 0049 was applied.
    await pg.exec('ALTER TABLE admin_passkeys RENAME TO admin_passkeys_away; ALTER TABLE admin_passkey_challenges RENAME TO admin_passkey_challenges_away');
    try {
      const unavailable = { status: 503, body: { error: 'Passkeys are unavailable. Please try again.' }, retryAfter: null };
      expect(await call.loginOptions()).toStrictEqual(unavailable);
      expect(await call.loginVerify({ challengeId: adminId, ...passkey.get({ challenge: 'x' }), persistentSession: true })).toStrictEqual(unavailable);
      expect(await call.list(token)).toStrictEqual(unavailable);
      expect(await call.registerOptions(token, { currentPassword: PASSWORD })).toStrictEqual(unavailable);
      expect(await call.registerVerify(token, { challengeId: adminId, ...passkey.create({ challenge: 'x', userId: userHandleFor(adminId) }) })).toStrictEqual(unavailable);
      expect(await call.remove(token, String((stored.body.passkey as { id: string }).id))).toStrictEqual(unavailable);
      // Password sign-in does not depend on those tables.
      await passwordToken();
    } finally {
      await pg.exec('ALTER TABLE admin_passkeys_away RENAME TO admin_passkeys; ALTER TABLE admin_passkey_challenges_away RENAME TO admin_passkey_challenges');
      state.db = real;
    }
    expect((await signIn(passkey)).result.status).toBe(200);
    const output = inspect(printed, { depth: 8, maxStringLength: null });
    expect(output).toContain('[admin-passkeys]');
    expect(output).not.toMatch(/relation|does not exist|admin_passkeys_away|select |insert /i);
  });
});
