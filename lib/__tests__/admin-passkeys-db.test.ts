// Real, disposable PostgreSQL (PGlite) and a software passkey. Synthetic admins only; never reads DATABASE_URL.
import { readFileSync } from 'node:fs';
import { randomBytes, sign } from 'node:crypto';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { eq, type SQL } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({ db: null as unknown, statements: [] as Array<{ query: string; params: unknown[] }> }));
vi.mock('@/lib/db', async () => ({ ...await import('../db/schema'), db: new Proxy({}, { get: (_, key) => {
  // The production driver (neon-http) has no transactions: nothing under test may ask for one.
  if (key === 'transaction') throw new Error('The production database driver has no transactions');
  return Reflect.get(state.db as object, key);
} }) }));
vi.mock('@/lib/notifications/fcm', () => ({ isFcmConfigured: () => false,
  unsubscribeTokensFromFcmTopic: async () => ({ successCount: 0, failureCount: 0 }),
  subscribeTokensToFcmTopic: async () => ({ successCount: 0, failureCount: 0 }) }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: vi.fn(async () => ({ success: true })) }));

import { AdminPasskeyError, beginAdminPasskeyLogin, beginAdminPasskeyRegistration, finishAdminPasskeyLogin,
  finishAdminPasskeyRegistration, listAdminPasskeys, removeAdminPasskey, type AdminPasskeyRefusal } from '../auth/admin-passkeys';
import { ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS, ADMIN_PASSKEY_MAX_LIVE_LOGIN_CHALLENGES, ADMIN_PASSKEY_MAX_PER_USER,
  ADMIN_PASSKEY_ORIGIN, ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS, ADMIN_PASSKEY_PASSWORD_MAX_FAILURES, ADMIN_PASSKEY_RP_ID } from '../auth/admin-passkey-config';
import { adminDeviceSessionIdFromToken, createAdminDeviceSession, revokeAdminDeviceSession, verifyAdminDeviceSession } from '../auth/admin-device-sessions';
import { executeStaffAccessAction, replaceStaffPassword } from '../auth/staff-access';
import { consumePasswordReset, hashAccountToken, issueAccountRecoveryToken } from '../auth/account-recovery';
import { APPLE_PASSKEY_AAGUID, COSE_RS256, IOS_ASSERTION_FLAGS, IOS_REGISTRATION_FLAGS, PASSKEY_FLAG, createSoftwarePasskey, newP256Key,
  userHandleFor, type CborValue, type SoftwarePasskey, type SoftwarePasskeyAssertion, type SoftwarePasskeyCreateOptions,
  type SoftwarePasskeyGetOptions } from './helpers/software-passkey';

const pg = new PGlite();
const db = () => state.db as PgliteDatabase<typeof schema>;
const owner = '10000000-0000-4000-8000-000000000001';
// Letters in the id, so that another spelling of the same id is a different text.
const admin = '1000000a-0000-4000-8000-00000000000b';
const otherAdmin = '10000000-0000-4000-8000-000000000003';
const driverUser = '10000000-0000-4000-8000-000000000004';
const PASSWORD = 'synthetic-correct-password-0001';
const WRONG_PASSWORD = 'synthetic-wrong-password-0002';
const NEXT_PASSWORD = 'synthetic-next-password-0003';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** What may follow a fixed log line: the class of an error, never its message. */
const ERROR_CLASS = /^([A-Z][A-Za-z]*)?Error$/;
const MIGRATION = readFileSync('drizzle/migrations/0049_admin_passkeys.sql', 'utf8');
// Cost 4 keeps the real bcrypt fast; the code under test never chooses the cost.
const passwordHash = bcrypt.hashSync(PASSWORD, 4);
const nextPasswordHash = bcrypt.hashSync(NEXT_PASSWORD, 4);

/** Tables that exist before migration 0049, built from the real schema. The two passkey tables come from the migration file itself. */
const EXISTING_TABLES: PgTable[] = [
  schema.users, schema.drivers, schema.bookings, schema.adminDeviceSessions, schema.driverDeviceSessions, schema.adminPushTokens,
  schema.passwordResetTokens, schema.emailVerificationTokens, schema.pushSubscriptions, schema.auditLogs,
  schema.customerEmailChanges, schema.customerPushTokens, schema.customerLiveActivities,
];

/** Columns, defaults and foreign keys (with their delete rules) from the real schema. */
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

/** Everything a test handed to, or got from, the code under test that must never reach a log line or an audit row. */
const secrets = new Set<string>();
/** Every console.warn and console.error call of the test in progress. */
let printed: unknown[][] = [];

function request(headers: Record<string, string> = {}) {
  return new Request('https://isolated.invalid/api/mobile/admin/auth/passkeys', { method: 'POST',
    headers: { 'User-Agent': 'isolated-test', 'X-Forwarded-For': '203.0.113.7', ...headers } });
}
async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query<T>(query, params)).rows;
}
const passkeyRows = () => db().select().from(schema.adminPasskeys);
const challengeRows = () => db().select().from(schema.adminPasskeyChallenges);
const auditRows = (action: string) => db().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, action));
const user = async (id: string) => (await db().select().from(schema.users).where(eq(schema.users.id, id)))[0];
const bcryptRuns = () => vi.mocked(bcrypt.compare).mock.calls.length;
const warnings = () => printed.filter(([level]) => level === 'warn').map(([, ...text]) => text);

async function deviceSession(userId: string, details: { modelName?: string; deviceName?: string } = { modelName: 'iPhone 17 Pro', deviceName: 'Office iPhone' }) {
  const token = await createAdminDeviceSession(userId, { platform: 'ios', ...details });
  return { token, id: adminDeviceSessionIdFromToken(token)! };
}
function newPasskey(): SoftwarePasskey {
  const passkey = createSoftwarePasskey();
  secrets.add(passkey.credentialId);
  secrets.add(passkey.cosePublicKey().toString('base64url'));
  return passkey;
}
/** The response parts are secrets too; the user handle is only the user id. */
function tracked<T extends { credentialId: string; clientDataJSON: string }>(response: T): T {
  for (const [field, value] of Object.entries(response)) if (field !== 'userHandle' && typeof value === 'string') secrets.add(value);
  return response;
}
async function registrationOptions(userId: string, deviceSessionId: string, currentPassword = PASSWORD) {
  const options = await beginAdminPasskeyRegistration({ userId, deviceSessionId, currentPassword, request: request() });
  secrets.add(options.challenge);
  return options;
}
async function loginOptions() {
  const options = await beginAdminPasskeyLogin();
  secrets.add(options.challenge);
  return options;
}
async function register(userId: string, deviceSessionId: string, passkey = newPasskey(),
  overrides: Partial<SoftwarePasskeyCreateOptions> = {}, currentPassword = PASSWORD) {
  const options = await registrationOptions(userId, deviceSessionId, currentPassword);
  const response = tracked(passkey.create({ challenge: options.challenge, userId: options.userId, ...overrides }));
  const item = await finishAdminPasskeyRegistration({ userId, deviceSessionId, challengeId: options.challengeId, ...response, request: request() });
  return { passkey, item, options, response };
}
async function signIn(passkey: SoftwarePasskey, overrides: Partial<SoftwarePasskeyGetOptions> = {}, body: Partial<SoftwarePasskeyAssertion> = {}) {
  const options = await loginOptions();
  const assertion = { ...tracked(passkey.get({ challenge: options.challenge, ...overrides })), ...body };
  return finishAdminPasskeyLogin({ challengeId: options.challengeId, ...assertion });
}
async function refused(attempt: Promise<unknown>, reason: AdminPasskeyRefusal): Promise<AdminPasskeyError> {
  const thrown = await attempt.then(() => null, (error: unknown) => error);
  expect(thrown).toBeInstanceOf(AdminPasskeyError);
  expect((thrown as AdminPasskeyError).reason).toBe(reason);
  return thrown as AdminPasskeyError;
}
async function failed(attempt: Promise<unknown>): Promise<Error> {
  const thrown = await attempt.then(() => null, (error: unknown) => error);
  expect(thrown).toBeInstanceOf(Error);
  expect(thrown).not.toBeInstanceOf(AdminPasskeyError);
  return thrown as Error;
}
/** A passkey row written straight into the table, for states the public functions never produce on their own. */
async function seededPasskey(userId: string, values: Partial<typeof schema.adminPasskeys.$inferInsert> = {}) {
  const [row] = await db().insert(schema.adminPasskeys).values({ userId, credentialId: randomBytes(20).toString('base64url'),
    publicKey: 'c3ludGhldGlj', name: 'Seeded', staffSessionVersion: 0, ...values }).returning();
  return row;
}
/** How many statements the code under test sent to the database. */
async function statementsOf(run: () => Promise<unknown>): Promise<number> {
  state.statements.length = 0;
  await run().catch(() => undefined);
  return state.statements.length;
}

beforeAll(async () => {
  await buildDatabase();
  state.db = drizzle(pg, { schema, logger: { logQuery: (query, params) => { state.statements.push({ query, params }); } } });
}, 60_000);

beforeEach(async () => {
  await pg.exec(`TRUNCATE admin_passkeys, admin_passkey_challenges, ${EXISTING_TABLES.map((table) => `"${getTableConfig(table).name}"`).join(',')} CASCADE`);
  const base = { passwordHash, emailVerified: true };
  await db().insert(schema.users).values([
    // The oldest verified admin is the owner: the only one who may suspend another admin.
    { id: owner, email: 'owner@isolated.invalid', name: 'Owner', role: 'admin', createdAt: new Date('2024-01-01'), ...base },
    { id: admin, email: 'admin@isolated.invalid', name: 'Synthetic Admin', role: 'admin', createdAt: new Date('2025-01-01'), ...base },
    { id: otherAdmin, email: 'other@isolated.invalid', name: 'Other Admin', role: 'admin', createdAt: new Date('2025-06-01'), ...base },
    { id: driverUser, email: 'driver@isolated.invalid', name: 'Synthetic Driver', role: 'driver', ...base },
  ]);
  secrets.clear();
  for (const secret of [PASSWORD, WRONG_PASSWORD, NEXT_PASSWORD, passwordHash, nextPasswordHash]) secrets.add(secret);
  printed = [];
  vi.spyOn(console, 'warn').mockImplementation((...text: unknown[]) => { printed.push(['warn', ...text]); });
  vi.spyOn(console, 'error').mockImplementation((...text: unknown[]) => { printed.push(['error', ...text]); });
  vi.spyOn(bcrypt, 'compare');
  state.statements.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Holds for every test in this file: nothing sensitive is printed or audited, and no password reaches the database.
  const output = inspect(printed, { depth: 8, maxStringLength: null, maxArrayLength: null, breakLength: Infinity });
  const audited = JSON.stringify(await sql('SELECT * FROM audit_logs'));
  for (const secret of secrets) {
    expect(output.includes(secret), 'a sensitive value was printed').toBe(false);
    expect(audited.includes(secret), 'a sensitive value was written to an audit row').toBe(false);
  }
  const sent = JSON.stringify(state.statements.map((statement) => statement.params));
  for (const password of [PASSWORD, WRONG_PASSWORD, NEXT_PASSWORD]) expect(sent.includes(password), 'a password was sent to the database').toBe(false);
});

afterAll(async () => { await pg.close(); });

describe('migration 0049 with actual PostgreSQL', () => {
  it('creates both tables exactly as the Drizzle schema describes them, and can be run again over live rows', async () => {
    const session = await deviceSession(admin);
    await register(admin, session.id);
    await loginOptions();
    await pg.exec(MIGRATION);
    expect(await passkeyRows()).toHaveLength(1);
    expect(await challengeRows()).toHaveLength(1);

    for (const table of [schema.adminPasskeys, schema.adminPasskeyChallenges]) {
      const config = getTableConfig(table);
      const live = await sql<{ name: string; type: string; notNull: boolean; hasDefault: boolean }>(`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull", a.atthasdef AS "hasDefault"
        FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [config.name]);
      expect(live.map((column) => ({ ...column, type: column.type.replace('character varying', 'varchar') })))
        .toEqual(config.columns.map((column) => ({ name: column.name, type: column.getSQLType(), notNull: column.notNull, hasDefault: column.hasDefault })));

      const foreign = await sql<{ column: string; target: string; rule: string }>(`
        SELECT a.attname AS column, c.confrelid::regclass::text AS target, c.confdeltype::text AS rule
        FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.conrelid = $1::regclass AND c.contype = 'f' ORDER BY a.attname`, [config.name]);
      expect(foreign).toEqual(config.foreignKeys.map((fk) => {
        const reference = fk.reference();
        return { column: reference.columns[0].name, target: getTableConfig(reference.foreignTable).name, rule: fk.onDelete === 'cascade' ? 'c' : 'n' };
      }).sort((a, b) => a.column.localeCompare(b.column)));

      const indexes = (await sql<{ indexname: string }>('SELECT indexname FROM pg_indexes WHERE tablename = $1', [config.name])).map((row) => row.indexname);
      for (const index of config.indexes) expect(indexes).toContain(index.config.name);
      const unique = await sql<{ name: string }>(`
        SELECT a.attname AS name FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.conrelid = $1::regclass AND c.contype = 'u' ORDER BY a.attname`, [config.name]);
      expect(unique.map((row) => row.name)).toEqual(config.columns.filter((column) => column.isUnique).map((column) => column.name));
      const checks = await sql<{ name: string }>(`SELECT conname AS name FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'`, [config.name]);
      expect(checks.map((row) => row.name)).toEqual(config.checks.map((check) => check.name));
    }
  });

  it('is the entry after 0048 in the migration journal', () => {
    const journal = JSON.parse(readFileSync('drizzle/migrations/meta/_journal.json', 'utf8')) as {
      entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> };
    const position = journal.entries.findIndex((entry) => entry.tag === '0049_admin_passkeys');
    expect(journal.entries[position]).toEqual({ idx: 49, version: '7', when: 1796558400000, tag: '0049_admin_passkeys', breakpoints: true });
    expect(journal.entries[position - 1]).toMatchObject({ idx: 48, tag: '0048_staff_access_controls' });
    expect(journal.entries[position].when).toBeGreaterThan(journal.entries[position - 1].when);
    expect(journal.entries.filter((entry) => entry.idx === 49)).toHaveLength(1);
  });

  it('touches no existing table: every statement creates one of the two new tables or an index on it', () => {
    const statements = MIGRATION.split('--> statement-breakpoint').map((statement) => statement.replace(/^\s*--.*$/gm, '').trim());
    expect(statements).toHaveLength(4);
    for (const statement of statements) {
      expect(statement).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS admin_passkey(s|_challenges)\w*( ON admin_passkey(s|_challenges)\(\w+\))?/);
      expect(statement.replace(/ON DELETE (CASCADE|SET NULL)/g, '')).not.toMatch(/\b(ALTER|DROP|UPDATE|DELETE|INSERT|TRUNCATE)\b/i);
      expect(statement.match(/;/g)).toHaveLength(1);
    }
  });

  it('accepts only the two purposes, and keeps challenges and credential ids unique', async () => {
    await expect(pg.query(`INSERT INTO admin_passkey_challenges (purpose, challenge, expires_at) VALUES ('other', 'synthetic-1', NOW())`))
      .rejects.toThrow(/admin_passkey_challenges_purpose_check/);
    await pg.query(`INSERT INTO admin_passkey_challenges (purpose, challenge, expires_at) VALUES ('login', 'synthetic-1', NOW())`);
    await expect(pg.query(`INSERT INTO admin_passkey_challenges (purpose, challenge, expires_at) VALUES ('register', 'synthetic-1', NOW())`))
      .rejects.toThrow(/duplicate key/);
    const first = await seededPasskey(admin);
    await expect(pg.query(`INSERT INTO admin_passkeys (user_id, credential_id, public_key, name, staff_session_version)
      VALUES ($1, $2, 'c3ludGhldGlj', 'Copy', 0)`, [otherAdmin, first.credentialId])).rejects.toThrow(/duplicate key/);
    // The counter is 64-bit in the table and a plain number in the application.
    await pg.query('UPDATE admin_passkeys SET sign_count = 4294967295 WHERE id = $1', [first.id]);
    expect((await passkeyRows())[0].signCount).toBe(4294967295);
    // The production driver hands a bigint over as text; the column turns it into a number.
    expect(schema.adminPasskeys.signCount.mapFromDriverValue('4294967295')).toBe(4294967295);
  });

  it('removes passkeys and challenges with their account, and unlinks or removes them with the device session', async () => {
    const session = await deviceSession(admin);
    const second = await deviceSession(admin);
    await seededPasskey(admin, { createdSessionId: session.id });
    await seededPasskey(otherAdmin);
    await registrationOptions(admin, session.id);
    await registrationOptions(admin, second.id);
    await pg.query('DELETE FROM admin_device_sessions WHERE id = $1', [session.id]);
    expect((await passkeyRows()).map((row) => [row.userId, row.createdSessionId]).sort()).toEqual([[admin, null], [otherAdmin, null]].sort());
    expect((await challengeRows()).map((row) => row.deviceSessionId)).toEqual([second.id]);

    await pg.query('DELETE FROM audit_logs');
    await pg.query('DELETE FROM users WHERE id = $1', [admin]);
    expect((await passkeyRows()).map((row) => row.userId)).toEqual([otherAdmin]);
    expect(await challengeRows()).toEqual([]);
  });
});

describe('passkey challenges', () => {
  it('hands out a random sign-in challenge that belongs to nobody and lives five minutes', async () => {
    const first = await loginOptions();
    const second = await loginOptions();
    expect(first.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first.challenge, 'base64url')).toHaveLength(32);
    expect(first.challengeId).toMatch(UUID);
    expect(second.challenge).not.toBe(first.challenge);
    expect(second.challengeId).not.toBe(first.challengeId);
    expect(await sql(`SELECT purpose, challenge, user_id, device_session_id, EXTRACT(EPOCH FROM (expires_at - created_at))::int AS ttl
      FROM admin_passkey_challenges WHERE id = $1`, [first.challengeId]))
      .toEqual([{ purpose: 'login', challenge: first.challenge, user_id: null, device_session_id: null, ttl: ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS }]);
  });

  it('accepts a challenge once: a replayed response finds nothing', async () => {
    const session = await deviceSession(admin);
    const { passkey, options: created, response } = await register(admin, session.id);
    // Registration: the very same response a second time.
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: created.challengeId,
      ...response, request: request() }), 'challenge_expired');

    const options = await loginOptions();
    const assertion = tracked(passkey.get({ challenge: options.challenge }));
    expect((await finishAdminPasskeyLogin({ challengeId: options.challengeId, ...assertion })).user.id).toBe(admin);
    await refused(finishAdminPasskeyLogin({ challengeId: options.challengeId, ...assertion }), 'challenge_expired');
    expect(await challengeRows()).toEqual([]);
    expect(await passkeyRows()).toHaveLength(1);
  });

  it('refuses a challenge after five minutes and removes it, and accepts one that is about to expire', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);

    const late = await loginOptions();
    await pg.query(`UPDATE admin_passkey_challenges SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [late.challengeId]);
    await refused(finishAdminPasskeyLogin({ challengeId: late.challengeId, ...tracked(passkey.get({ challenge: late.challenge })) }), 'challenge_expired');
    expect(await challengeRows()).toEqual([]);

    const inTime = await loginOptions();
    await pg.query(`UPDATE admin_passkey_challenges SET expires_at = NOW() + INTERVAL '20 seconds' WHERE id = $1`, [inTime.challengeId]);
    expect((await finishAdminPasskeyLogin({ challengeId: inTime.challengeId, ...tracked(passkey.get({ challenge: inTime.challenge })) })).user.id).toBe(admin);

    const lateRegistration = await registrationOptions(admin, session.id);
    await pg.query(`UPDATE admin_passkey_challenges SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [lateRegistration.challengeId]);
    const second = newPasskey();
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: lateRegistration.challengeId,
      ...tracked(second.create({ challenge: lateRegistration.challenge, userId: lateRegistration.userId })), request: request() }), 'challenge_expired');
    expect(await challengeRows()).toEqual([]);
    expect(await passkeyRows()).toHaveLength(1);
  });

  it('keeps sign-in and registration challenges apart', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);

    // A registration challenge is no sign-in challenge. It is not used up by the attempt either.
    const forRegistration = await registrationOptions(admin, session.id);
    await refused(finishAdminPasskeyLogin({ challengeId: forRegistration.challengeId,
      ...tracked(passkey.get({ challenge: forRegistration.challenge })) }), 'challenge_expired');
    expect((await challengeRows()).map((row) => row.id)).toEqual([forRegistration.challengeId]);

    // A sign-in challenge registers nothing.
    const forLogin = await loginOptions();
    const second = newPasskey();
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: forLogin.challengeId,
      ...tracked(second.create({ challenge: forLogin.challenge, userId: forRegistration.userId })), request: request() }), 'challenge_expired');
    expect(await passkeyRows()).toHaveLength(1);
    expect((await challengeRows()).map((row) => row.id).sort()).toEqual([forRegistration.challengeId, forLogin.challengeId].sort());
  });

  it('binds a registration challenge to the administrator and the device session that asked for it', async () => {
    const session = await deviceSession(admin);
    const secondSession = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const options = await registrationOptions(admin, session.id);
    expect(await sql('SELECT purpose, user_id, device_session_id FROM admin_passkey_challenges'))
      .toEqual([{ purpose: 'register', user_id: admin, device_session_id: session.id }]);
    const passkey = newPasskey();
    const response = tracked(passkey.create({ challenge: options.challenge, userId: options.userId }));

    // Another administrator, even one who learned the id and the challenge.
    await refused(finishAdminPasskeyRegistration({ userId: otherAdmin, deviceSessionId: otherSession.id, challengeId: options.challengeId,
      ...response, request: request() }), 'challenge_expired');
    await refused(finishAdminPasskeyRegistration({ userId: otherAdmin, deviceSessionId: session.id, challengeId: options.challengeId,
      ...response, request: request() }), 'challenge_expired');
    // Another device of the same administrator.
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: secondSession.id, challengeId: options.challengeId,
      ...response, request: request() }), 'challenge_expired');
    expect(await passkeyRows()).toEqual([]);

    // None of that used the challenge up for its owner.
    const item = await finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: options.challengeId,
      ...response, request: request() });
    expect((await passkeyRows()).map((row) => [row.id, row.userId, row.createdSessionId])).toEqual([[item.id, admin, session.id]]);
  });

  it('treats an id that is no challenge id as an expired challenge, without asking the database', async () => {
    const passkey = newPasskey();
    for (const challengeId of ['', 'not-a-uuid', `${owner}'; DROP TABLE admin_passkeys; --`, `${owner} `]) {
      expect(await statementsOf(() => refused(finishAdminPasskeyLogin({ challengeId,
        ...passkey.get({ challenge: 'c3ludGhldGlj', userHandle: userHandleFor(admin) }) }), 'challenge_expired'))).toBe(0);
      expect(await statementsOf(() => refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: owner, challengeId,
        ...passkey.create({ challenge: 'c3ludGhldGlj', userId: userHandleFor(admin) }), request: request() }), 'challenge_expired'))).toBe(0);
    }
    // A well-formed id that was never issued.
    await refused(finishAdminPasskeyLogin({ challengeId: '90000000-0000-4000-8000-000000000009',
      ...passkey.get({ challenge: 'c3ludGhldGlj', userHandle: userHandleFor(admin) }) }), 'challenge_expired');
  });

  it('stops handing out sign-in challenges at the cap, and makes room as they expire', async () => {
    await pg.query(`INSERT INTO admin_passkey_challenges (purpose, challenge, expires_at)
      SELECT 'login', 'synthetic-' || n, NOW() + INTERVAL '5 minutes' FROM generate_series(1, $1::int) AS n`, [ADMIN_PASSKEY_MAX_LIVE_LOGIN_CHALLENGES - 1]);
    const last = await loginOptions();
    expect(last.challengeId).toMatch(UUID);
    await refused(beginAdminPasskeyLogin(), 'busy');
    await refused(beginAdminPasskeyLogin(), 'busy');
    expect(await sql(`SELECT count(*)::int AS total FROM admin_passkey_challenges`)).toEqual([{ total: ADMIN_PASSKEY_MAX_LIVE_LOGIN_CHALLENGES }]);

    // The cap is for challenges anyone can ask for: a signed-in administrator still gets one to create a passkey.
    const session = await deviceSession(admin);
    expect((await registrationOptions(admin, session.id)).challengeId).toMatch(UUID);
    await refused(beginAdminPasskeyLogin(), 'busy');

    await pg.query(`UPDATE admin_passkey_challenges SET expires_at = NOW() - INTERVAL '1 second' WHERE challenge = 'synthetic-1'`);
    expect((await loginOptions()).challengeId).toMatch(UUID);
    await refused(beginAdminPasskeyLogin(), 'busy');
    expect(await sql(`SELECT count(*)::int AS total FROM admin_passkey_challenges WHERE challenge = 'synthetic-1'`)).toEqual([{ total: 0 }]);
  });

  it('sweeps expired challenges away whenever a new one is stored', async () => {
    const session = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const expired = `INSERT INTO admin_passkey_challenges (purpose, challenge, user_id, device_session_id, expires_at) VALUES
      ('login', 'synthetic-old-login', NULL, NULL, NOW() - INTERVAL '1 second'),
      ('register', 'synthetic-old-register', $1, $2, NOW() - INTERVAL '1 hour')`;
    await pg.query(expired, [otherAdmin, otherSession.id]);
    const login = await loginOptions();
    expect((await challengeRows()).map((row) => row.id)).toEqual([login.challengeId]);

    await pg.query(expired, [otherAdmin, otherSession.id]);
    const registration = await registrationOptions(admin, session.id);
    expect((await challengeRows()).map((row) => row.id).sort()).toEqual([login.challengeId, registration.challengeId].sort());
  });

  it('leaves one registration challenge per device session: asking again replaces the earlier one', async () => {
    const session = await deviceSession(admin);
    const secondSession = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const first = await registrationOptions(admin, session.id);
    const onSecondDevice = await registrationOptions(admin, secondSession.id);
    const ofOtherAdmin = await registrationOptions(otherAdmin, otherSession.id);
    const login = await loginOptions();
    const replacement = await registrationOptions(admin, session.id);
    expect((await challengeRows()).map((row) => row.id).sort())
      .toEqual([onSecondDevice.challengeId, ofOtherAdmin.challengeId, login.challengeId, replacement.challengeId].sort());

    const passkey = newPasskey();
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: first.challengeId,
      ...tracked(passkey.create({ challenge: first.challenge, userId: first.userId })), request: request() }), 'challenge_expired');
    await finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: replacement.challengeId,
      ...tracked(passkey.create({ challenge: replacement.challenge, userId: replacement.userId })), request: request() });
    expect(await passkeyRows()).toHaveLength(1);
  });
});

describe('creating a passkey', () => {
  it('stores what an iPhone sends and returns the entry for the list', async () => {
    const session = await deviceSession(admin);
    const options = await registrationOptions(admin, session.id);
    // What the app passes to iOS: the user id as a handle, the email as the account name.
    expect(Buffer.from(options.userId, 'base64url').toString('utf8')).toBe(admin);
    expect(options.userId).toBe(userHandleFor(admin));
    expect(options.userName).toBe('admin@isolated.invalid');
    expect(options.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const passkey = newPasskey();
    const response = tracked(passkey.create({ challenge: options.challenge, userId: options.userId }));
    const item = await finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: options.challengeId,
      ...response, request: request() });
    expect(item).toEqual({ id: expect.stringMatching(UUID), name: 'iPhone 17 Pro', createdAt: expect.stringMatching(ISO_TIME), lastUsedAt: null, synced: true });

    const [row] = await passkeyRows();
    expect(row).toMatchObject({ id: item.id, userId: admin, credentialId: passkey.credentialId,
      publicKey: passkey.cosePublicKey().toString('base64url'), signCount: 0, aaguid: APPLE_PASSKEY_AAGUID,
      backupEligible: true, backedUp: true, name: 'iPhone 17 Pro', staffSessionVersion: 0, createdSessionId: session.id, lastUsedAt: null });
    expect(row.createdAt.toISOString()).toBe(item.createdAt);
    expect(await challengeRows()).toEqual([]);
    expect(await listAdminPasskeys(admin)).toEqual([item]);

    expect(await auditRows('admin_passkey_created')).toEqual([expect.objectContaining({ actorUserId: admin, actorRole: 'admin',
      entityType: 'admin_passkey', entityId: item.id, beforeJson: null, ipAddress: '203.0.113.7', userAgent: 'isolated-test',
      afterJson: { name: 'iPhone 17 Pro', synced: true, backupEligible: true, aaguid: APPLE_PASSKEY_AAGUID, deviceSessionId: session.id } })]);
    expect(printed).toEqual([]);
  });

  it('names the passkey after the device: the model, else the device name, else iPhone, at most 80 characters', async () => {
    const named = async (details: { modelName?: string; deviceName?: string }, edit?: string) => {
      const session = await deviceSession(admin, details);
      if (edit) await pg.query(`UPDATE admin_device_sessions SET ${edit} WHERE id = $1`, [session.id]);
      return (await register(admin, session.id)).item.name;
    };
    expect(await named({ modelName: 'iPhone 17 Pro', deviceName: 'Office iPhone' })).toBe('iPhone 17 Pro');
    expect(await named({ deviceName: 'Office iPhone' })).toBe('Office iPhone');
    expect(await named({ modelName: 'iPhone 17 Pro', deviceName: 'Office iPhone' }, `model_name = '   '`)).toBe('Office iPhone');
    expect(await named({})).toBe('iPhone');
    expect(await named({ modelName: 'M'.repeat(120) })).toBe('M'.repeat(80));
    expect((await passkeyRows()).map((row) => row.name).sort()).toEqual(['M'.repeat(80), 'Office iPhone', 'Office iPhone', 'iPhone', 'iPhone 17 Pro']);
  });

  it('records whether the passkey is synced from the flags the authenticator signed', async () => {
    const session = await deviceSession(admin);
    const notYetBackedUp = await register(admin, session.id, newPasskey(), { flags: IOS_REGISTRATION_FLAGS & ~PASSKEY_FLAG.backedUp });
    expect(notYetBackedUp.item.synced).toBe(false);
    const deviceBound = await register(admin, session.id, newPasskey(),
      { flags: IOS_REGISTRATION_FLAGS & ~PASSKEY_FLAG.backedUp & ~PASSKEY_FLAG.backupEligible });
    expect(deviceBound.item.synced).toBe(false);
    const rows = await passkeyRows();
    expect(rows.find((row) => row.id === notYetBackedUp.item.id)).toMatchObject({ backupEligible: true, backedUp: false });
    expect(rows.find((row) => row.id === deviceBound.item.id)).toMatchObject({ backupEligible: false, backedUp: false });
    expect((await auditRows('admin_passkey_created')).map((row) => row.afterJson)).toEqual(expect.arrayContaining([
      expect.objectContaining({ synced: false, backupEligible: true }), expect.objectContaining({ synced: false, backupEligible: false })]));
  });

  it('accepts a self-attested response too, when its signature is the passkey\'s own', async () => {
    const session = await deviceSession(admin);
    const passkey = newPasskey();
    const { item } = await register(admin, session.id, passkey, { packedSelfAttestationKey: passkey.privateKey });
    expect((await passkeyRows()).map((row) => row.id)).toEqual([item.id]);
  });

  const unverified = 'registration refused: the attestation did not verify';
  const threw = 'registration refused: the response did not verify';
  const brokenRegistrations: Array<[string, () => Partial<SoftwarePasskeyCreateOptions>, string]> = [
    ['the site without www as origin', () => ({ origin: 'https://tyrerescue.uk' }), threw],
    ['a plain http origin', () => ({ origin: ADMIN_PASSKEY_ORIGIN.replace('https:', 'http:') }), threw],
    ['another relying party id', () => ({ rpId: 'tyrerescue.uk' }), threw],
    ['no user verification (no Face ID, no passcode)', () => ({ flags: IOS_REGISTRATION_FLAGS & ~PASSKEY_FLAG.userVerified }), threw],
    ['no user presence', () => ({ flags: IOS_REGISTRATION_FLAGS & ~PASSKEY_FLAG.userPresent }), threw],
    ['a challenge the server never issued', () => ({ challenge: randomBytes(32).toString('base64url') }), threw],
    ['a sign-in response where a registration belongs', () => ({ type: 'webauthn.get' }), threw],
    ['a key that is not ES256', () => ({ algorithm: COSE_RS256 }), threw],
    ['a statement where an iPhone sends none', () => ({ attStmt: new Map<number | string, CborValue>([['sig', new Uint8Array(8)]]) }), threw],
    ['an attestation object that is not CBOR', () => ({ attestationObject: randomBytes(64) }), threw],
    ['an attestation signed with another key (the verifier answers verified: false)', () => ({ packedSelfAttestationKey: newP256Key() }), unverified],
    ['a credential id other than the attested one', () => ({ responseCredentialId: randomBytes(20).toString('base64url') }),
      'registration refused: the credential id is not the attested one'],
  ];
  it.each(brokenRegistrations)('refuses %s, and the attempt uses the challenge up', async (_label, broken, logged) => {
    const session = await deviceSession(admin);
    const options = await registrationOptions(admin, session.id);
    const passkey = newPasskey();
    const overrides = broken();
    if (overrides.challenge) secrets.add(overrides.challenge);
    const response = tracked(passkey.create({ challenge: options.challenge, userId: options.userId, ...overrides }));
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: options.challengeId,
      ...response, request: request() }), 'verification_failed');
    expect(await passkeyRows()).toEqual([]);
    expect(await challengeRows()).toEqual([]);
    expect(await auditRows('admin_passkey_created')).toEqual([]);
    // A fixed line, and for a thrown refusal the error's class: never its message.
    expect(printed).toEqual([logged === threw ? ['warn', `[admin-passkeys] ${logged}`, expect.stringMatching(ERROR_CLASS)]
      : ['warn', `[admin-passkeys] ${logged}`]]);

    // The honest response for the same challenge comes too late.
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: options.challengeId,
      ...tracked(passkey.create({ challenge: options.challenge, userId: options.userId })), request: request() }), 'challenge_expired');
    // A fresh start works: nothing about the account or the device was spoilt.
    await register(admin, session.id, passkey);
    expect(await passkeyRows()).toHaveLength(1);
  });

  it('stops at five passkeys per administrator', async () => {
    const session = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const items = [];
    for (let n = 0; n < ADMIN_PASSKEY_MAX_PER_USER; n += 1) items.push((await register(admin, session.id)).item);
    expect(await passkeyRows()).toHaveLength(ADMIN_PASSKEY_MAX_PER_USER);

    // The password is right; the limit is what refuses, and no challenge is stored.
    await refused(beginAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, currentPassword: PASSWORD, request: request() }), 'limit_reached');
    expect(await challengeRows()).toEqual([]);
    expect(await auditRows('admin_passkey_password_failed')).toEqual([]);
    // The limit is each administrator's own.
    await register(otherAdmin, otherSession.id);
    // Removing one makes room for one.
    expect(await removeAdminPasskey({ userId: admin, passkeyId: items[0].id, request: request() })).toBe(true);
    await register(admin, session.id);
    await refused(beginAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, currentPassword: PASSWORD, request: request() }), 'limit_reached');
    expect((await passkeyRows()).filter((row) => row.userId === admin)).toHaveLength(ADMIN_PASSKEY_MAX_PER_USER);
  });

  it('holds the limit at the moment of storing as well', async () => {
    const session = await deviceSession(admin);
    for (let n = 0; n < ADMIN_PASSKEY_MAX_PER_USER - 1; n += 1) await seededPasskey(admin);
    // A challenge in hand while a fifth passkey arrives from another device.
    const options = await registrationOptions(admin, session.id);
    await seededPasskey(admin);
    const passkey = newPasskey();
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: options.challengeId,
      ...tracked(passkey.create({ challenge: options.challenge, userId: options.userId })), request: request() }), 'limit_reached');
    expect(await passkeyRows()).toHaveLength(ADMIN_PASSKEY_MAX_PER_USER);
    expect(await auditRows('admin_passkey_created')).toEqual([]);
  });

  it('refuses a credential id that is already registered, for the same administrator or another', async () => {
    const session = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const { passkey, item } = await register(admin, session.id);
    await refused(register(admin, session.id, passkey), 'already_registered');
    await refused(register(otherAdmin, otherSession.id, passkey), 'already_registered');
    expect((await passkeyRows()).map((row) => [row.id, row.userId])).toEqual([[item.id, admin]]);
    expect(await auditRows('admin_passkey_created')).toHaveLength(1);
    // The first registration is untouched and still signs in.
    expect((await signIn(passkey, { userHandle: userHandleFor(admin) })).user.id).toBe(admin);
  });

  it('clears passkeys of an older generation when a new one is stored, and lets the same authenticator back in', async () => {
    const session = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const first = await register(admin, session.id);
    await register(admin, session.id);
    const foreign = await register(otherAdmin, otherSession.id);

    expect(await replaceStaffPassword({ userId: admin, role: 'admin', previousHash: passwordHash, newHash: nextPasswordHash })).toBe(true);
    // The other administrator's generation moves on its own; nobody else's registration may clear those rows.
    await pg.query('UPDATE users SET staff_session_version = 7 WHERE id = $1', [otherAdmin]);
    // The change itself deletes nothing: the rows are simply of an older generation now.
    expect(await passkeyRows()).toHaveLength(3);
    expect(await listAdminPasskeys(admin)).toEqual([]);

    const signedInAgain = await deviceSession(admin);
    // The very authenticator that was registered before: its ended row must not count as a conflict.
    const again = await register(admin, signedInAgain.id, first.passkey, {}, NEXT_PASSWORD);
    const rows = await passkeyRows();
    expect(rows.filter((row) => row.userId === admin).map((row) => [row.id, row.credentialId, row.staffSessionVersion]))
      .toEqual([[again.item.id, first.passkey.credentialId, 1]]);
    expect(again.item.id).not.toBe(first.item.id);
    expect(rows.filter((row) => row.userId === otherAdmin).map((row) => [row.id, row.staffSessionVersion])).toEqual([[foreign.item.id, 0]]);
    expect((await signIn(first.passkey)).user).toMatchObject({ id: admin, staffSessionVersion: 1 });
  });

  it('is only for an active administrator signed in on the device that asks', async () => {
    const session = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const unavailable = 'Passkey registration is not available for this account';
    // Not an administrator; no such account.
    for (const userId of [driverUser, '90000000-0000-4000-8000-000000000009']) {
      expect((await failed(beginAdminPasskeyRegistration({ userId, deviceSessionId: session.id, currentPassword: PASSWORD, request: request() }))).message).toBe(unavailable);
    }
    // Suspended, or not verified, by the time the request arrives.
    await pg.query('UPDATE users SET staff_suspended_at = NOW() WHERE id = $1', [admin]);
    expect((await failed(registrationOptions(admin, session.id))).message).toBe(unavailable);
    await pg.query('UPDATE users SET staff_suspended_at = NULL, email_verified = FALSE WHERE id = $1', [admin]);
    expect((await failed(registrationOptions(admin, session.id))).message).toBe(unavailable);
    await pg.query('UPDATE users SET email_verified = TRUE WHERE id = $1', [admin]);
    // None of those reached the password check or left a trace.
    expect(bcryptRuns()).toBe(0);
    expect(await auditRows('admin_passkey_password_failed')).toEqual([]);

    // The device session must be this administrator's own, signed in, and of the current generation.
    const notStarted = 'Passkey registration could not be started';
    expect((await failed(registrationOptions(admin, otherSession.id))).message).toBe(notStarted);
    expect(await revokeAdminDeviceSession(session.token)).toBe(true);
    expect((await failed(registrationOptions(admin, session.id))).message).toBe(notStarted);
    const stale = await deviceSession(admin);
    await pg.query('UPDATE users SET staff_session_version = staff_session_version + 1 WHERE id = $1', [admin]);
    expect((await failed(registrationOptions(admin, stale.id))).message).toBe(notStarted);
    expect(await challengeRows()).toEqual([]);
    expect(await registrationOptions(admin, (await deviceSession(admin)).id)).toMatchObject({ userName: 'admin@isolated.invalid' });
  });

  it('stores nothing when the account or the device session ended between asking and answering', async () => {
    const answer = async (change: (session: { id: string; token: string }) => Promise<unknown>) => {
      const session = await deviceSession(admin);
      const options = await registrationOptions(admin, session.id);
      const passkey = newPasskey();
      await change(session);
      await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: options.challengeId,
        ...tracked(passkey.create({ challenge: options.challenge, userId: options.userId })), request: request() }), 'challenge_expired');
      expect(await passkeyRows()).toEqual([]);
      expect(await auditRows('admin_passkey_created')).toEqual([]);
    };
    await answer((session) => revokeAdminDeviceSession(session.token));
    await answer(() => pg.query('UPDATE users SET staff_suspended_at = NOW() WHERE id = $1', [admin]));
    await pg.query('UPDATE users SET staff_suspended_at = NULL WHERE id = $1', [admin]);
    await answer(() => pg.query('UPDATE users SET email_verified = FALSE WHERE id = $1', [admin]));
    await pg.query('UPDATE users SET email_verified = TRUE WHERE id = $1', [admin]);
    await answer(() => pg.query(`UPDATE users SET role = 'driver' WHERE id = $1`, [admin]));
    await pg.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [admin]);
    // The generation moved under a session that was not carried along.
    await answer(() => pg.query('UPDATE users SET staff_session_version = staff_session_version + 1 WHERE id = $1', [admin]));
  });

  it('stores nothing on a device session that is somebody else\'s or of an earlier generation, whatever the challenge row says', async () => {
    const passkey = newPasskey();
    // Never issued by the code under test: a challenge row that ties the administrator to a given device session.
    const answerForged = async (deviceSessionId: string, generation: number) => {
      const challenge = randomBytes(32).toString('base64url');
      secrets.add(challenge);
      const [row] = await sql<{ id: string }>(`INSERT INTO admin_passkey_challenges (purpose, challenge, user_id, device_session_id, expires_at)
        VALUES ('register', $1, $2, $3, NOW() + INTERVAL '5 minutes') RETURNING id`, [`${challenge}.${generation}`, admin, deviceSessionId]);
      return finishAdminPasskeyRegistration({ userId: admin, deviceSessionId, challengeId: row.id,
        ...tracked(passkey.create({ challenge, userId: userHandleFor(admin) })), request: request() });
    };
    // Another administrator's device.
    await refused(answerForged((await deviceSession(otherAdmin)).id, 0), 'challenge_expired');
    // The administrator's own device, signed in under an earlier password and not carried along.
    const stale = await deviceSession(admin);
    await pg.query('UPDATE users SET staff_session_version = 1 WHERE id = $1', [admin]);
    await refused(answerForged(stale.id, 1), 'challenge_expired');
    expect(await passkeyRows()).toEqual([]);
    expect(await auditRows('admin_passkey_created')).toEqual([]);
    // The same kind of row for a device signed in on the current generation is honoured: only the device made the difference.
    const current = await deviceSession(admin);
    const item = await answerForged(current.id, 1);
    expect((await passkeyRows()).map((row) => [row.id, row.createdSessionId, row.staffSessionVersion])).toEqual([[item.id, current.id, 1]]);
  });

  it('refuses to finish a registration begun under an earlier password, even on a device the change kept signed in', async () => {
    const session = await deviceSession(admin);
    const pending = await registrationOptions(admin, session.id);
    // The stored challenge carries the generation it was issued under; the caller only ever sees the challenge.
    expect(await sql('SELECT challenge FROM admin_passkey_challenges WHERE id = $1', [pending.challengeId]))
      .toEqual([{ challenge: `${pending.challenge}.0` }]);

    // No admin route keeps a device signed in through a password change today, but the real function can.
    expect(await replaceStaffPassword({ userId: admin, role: 'admin', previousHash: passwordHash, newHash: nextPasswordHash,
      keepAdminSessionId: session.id })).toBe(true);
    expect((await verifyAdminDeviceSession(session.token)).id).toBe(admin);
    const passkey = newPasskey();
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: pending.challengeId,
      ...tracked(passkey.create({ challenge: pending.challenge, userId: pending.userId })), request: request() }), 'challenge_expired');
    expect(await passkeyRows()).toEqual([]);
    expect(await auditRows('admin_passkey_created')).toEqual([]);

    // The same device gets its passkey once the new password has been given.
    await refused(registrationOptions(admin, session.id, PASSWORD), 'password_incorrect');
    const fresh = await register(admin, session.id, passkey, {}, NEXT_PASSWORD);
    expect((await passkeyRows()).map((row) => [row.id, row.staffSessionVersion])).toEqual([[fresh.item.id, 1]]);
    expect((await signIn(passkey)).user).toMatchObject({ id: admin, staffSessionVersion: 1 });
  });

  it('issues no challenge when the password is replaced while the old one is being checked', async () => {
    const session = await deviceSession(admin);
    vi.mocked(bcrypt.compare).mockImplementationOnce(async (password: string, hash: string) => {
      // Lands after the account was read and before the challenge is stored, and keeps this device signed in.
      expect(await replaceStaffPassword({ userId: admin, role: 'admin', previousHash: passwordHash, newHash: nextPasswordHash,
        keepAdminSessionId: session.id })).toBe(true);
      return bcrypt.compareSync(password, hash);
    });
    expect((await failed(registrationOptions(admin, session.id))).message).toBe('Passkey registration could not be started');
    expect(bcryptRuns()).toBe(1);
    expect(await challengeRows()).toEqual([]);
    expect(await auditRows('admin_passkey_password_failed')).toEqual([]);
    // The old password proved nothing about the new generation; the new one does.
    expect((await verifyAdminDeviceSession(session.token)).id).toBe(admin);
    expect((await registrationOptions(admin, session.id, NEXT_PASSWORD)).challengeId).toMatch(UUID);
  });

  it('treats a stored registration challenge that names no generation as expired', async () => {
    const session = await deviceSession(admin);
    const passkey = newPasskey();
    for (const stored of ['c3ludGhldGljLWNoYWxsZW5nZQ', 'c3ludGhldGljLWNoYWxsZW5nZQ.', 'c3ludGhldGljLWNoYWxsZW5nZQ.x', '.0']) {
      const [row] = await sql<{ id: string }>(`INSERT INTO admin_passkey_challenges (purpose, challenge, user_id, device_session_id, expires_at)
        VALUES ('register', $1, $2, $3, NOW() + INTERVAL '5 minutes') RETURNING id`, [stored, admin, session.id]);
      await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: row.id,
        ...passkey.create({ challenge: 'c3ludGhldGljLWNoYWxsZW5nZQ', userId: userHandleFor(admin) }), request: request() }), 'challenge_expired');
    }
    expect(await challengeRows()).toEqual([]);
    expect(await passkeyRows()).toEqual([]);
    expect(printed).toEqual([]);
  });
});

describe('listing and removing passkeys', () => {
  it('lists only the administrator\'s own passkeys of the current generation, newest first', async () => {
    expect(await listAdminPasskeys(admin)).toEqual([]);
    const oldest = await seededPasskey(admin, { name: 'Oldest', createdAt: new Date('2026-11-01T08:00:00.000Z') });
    const newest = await seededPasskey(admin, { name: 'Newest', createdAt: new Date('2026-12-20T08:00:00.000Z'), backedUp: true });
    const middle = await seededPasskey(admin, { name: 'Middle', createdAt: new Date('2026-12-01T08:00:00.000Z'),
      lastUsedAt: new Date('2026-12-21T09:30:00.000Z') });
    await seededPasskey(admin, { name: 'Ended by a password change', staffSessionVersion: 3 });
    await seededPasskey(otherAdmin, { name: 'Somebody else' });
    expect(await listAdminPasskeys(admin)).toEqual([
      { id: newest.id, name: 'Newest', createdAt: '2026-12-20T08:00:00.000Z', lastUsedAt: null, synced: true },
      { id: middle.id, name: 'Middle', createdAt: '2026-12-01T08:00:00.000Z', lastUsedAt: '2026-12-21T09:30:00.000Z', synced: false },
      { id: oldest.id, name: 'Oldest', createdAt: '2026-11-01T08:00:00.000Z', lastUsedAt: null, synced: false },
    ]);
    expect((await listAdminPasskeys(otherAdmin)).map((item) => item.name)).toEqual(['Somebody else']);
    expect(await listAdminPasskeys(owner)).toEqual([]);

    // After the generation moves, nothing of the old one is listed.
    await pg.query('UPDATE users SET staff_session_version = 3 WHERE id = $1', [admin]);
    expect((await listAdminPasskeys(admin)).map((item) => item.name)).toEqual(['Ended by a password change']);
  });

  it('writes times the way JavaScript does, whatever precision the database kept', async () => {
    const row = await seededPasskey(admin);
    await pg.query(`UPDATE admin_passkeys SET created_at = '2026-12-21 10:20:30.123999+00', last_used_at = '2026-06-30 23:59:59.999999-05' WHERE id = $1`, [row.id]);
    const [stored] = await passkeyRows();
    expect(await listAdminPasskeys(admin)).toEqual([{ id: row.id, name: 'Seeded', synced: false,
      createdAt: '2026-12-21T10:20:30.123Z', lastUsedAt: '2026-07-01T04:59:59.999Z' }]);
    expect(stored.createdAt.toISOString()).toBe('2026-12-21T10:20:30.123Z');
    expect(stored.lastUsedAt?.toISOString()).toBe('2026-07-01T04:59:59.999Z');
  });

  it('removes an administrator\'s own passkey and nothing else', async () => {
    const session = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const mine = await register(admin, session.id);
    const kept = await register(admin, session.id);
    const theirs = await register(otherAdmin, otherSession.id);
    await signIn(mine.passkey);
    await pg.query('DELETE FROM audit_logs');

    // Somebody else's, an id that does not exist, and things that are no id at all.
    expect(await removeAdminPasskey({ userId: admin, passkeyId: theirs.item.id, request: request() })).toBe(false);
    expect(await removeAdminPasskey({ userId: admin, passkeyId: '90000000-0000-4000-8000-000000000009', request: request() })).toBe(false);
    for (const passkeyId of ['', 'not-a-uuid', `${mine.item.id}' OR '1'='1`]) {
      expect(await statementsOf(async () => { expect(await removeAdminPasskey({ userId: admin, passkeyId, request: request() })).toBe(false); })).toBe(0);
    }
    expect(await passkeyRows()).toHaveLength(3);
    expect(await sql('SELECT 1 FROM audit_logs')).toEqual([]);

    const [before] = (await passkeyRows()).filter((row) => row.id === mine.item.id);
    expect(await removeAdminPasskey({ userId: admin, passkeyId: mine.item.id, request: request() })).toBe(true);
    expect((await passkeyRows()).map((row) => row.id).sort()).toEqual([kept.item.id, theirs.item.id].sort());
    expect(await removeAdminPasskey({ userId: admin, passkeyId: mine.item.id, request: request() })).toBe(false);
    const audit = await auditRows('admin_passkey_removed');
    expect(audit).toEqual([expect.objectContaining({ actorUserId: admin, actorRole: 'admin', entityType: 'admin_passkey', entityId: mine.item.id,
      afterJson: null, ipAddress: '203.0.113.7', userAgent: 'isolated-test' })]);
    const recorded = audit[0].beforeJson as { name: string; synced: boolean; createdAt: string; lastUsedAt: string };
    expect(Object.keys(recorded).sort()).toEqual(['createdAt', 'lastUsedAt', 'name', 'synced']);
    expect(recorded).toMatchObject({ name: 'iPhone 17 Pro', synced: true });
    expect(new Date(recorded.createdAt).getTime()).toBe(before.createdAt.getTime());
    expect(new Date(recorded.lastUsedAt).getTime()).toBe(before.lastUsedAt?.getTime());

    // A removed passkey no longer signs in; the others do.
    await refused(signIn(mine.passkey), 'rejected');
    expect((await signIn(kept.passkey)).user.id).toBe(admin);
    expect((await signIn(theirs.passkey)).user.id).toBe(otherAdmin);
  });

  it('can remove a passkey of an older generation that is no longer listed', async () => {
    const stale = await seededPasskey(admin, { staffSessionVersion: 4 });
    expect(await listAdminPasskeys(admin)).toEqual([]);
    expect(await removeAdminPasskey({ userId: admin, passkeyId: stale.id, request: request() })).toBe(true);
    expect(await passkeyRows()).toEqual([]);
  });
});

describe('signing in with a passkey', () => {
  it('returns the account the session is for and records the use, without minting a session', async () => {
    const session = await deviceSession(admin);
    const { passkey, item } = await register(admin, session.id);
    const sessions = async () => (await sql<{ total: number }>('SELECT count(*)::int AS total FROM admin_device_sessions'))[0].total;
    const before = await sessions();

    const result = await signIn(passkey);
    expect(result).toEqual({ user: { id: admin, name: 'Synthetic Admin', email: 'admin@isolated.invalid', staffSessionVersion: 0 } });
    expect(await sessions()).toBe(before);
    expect(await challengeRows()).toEqual([]);
    const [row] = await passkeyRows();
    expect(row).toMatchObject({ id: item.id, signCount: 0, backedUp: true });
    expect(row.lastUsedAt).toBeInstanceOf(Date);
    expect(Math.abs(Date.now() - row.lastUsedAt!.getTime())).toBeLessThan(60_000);
    expect((await listAdminPasskeys(admin))[0].lastUsedAt).toBe(row.lastUsedAt!.toISOString());
    // An iPhone's counter is always zero: the passkey keeps working.
    expect((await signIn(passkey)).user.id).toBe(admin);
    expect(printed).toEqual([]);

    // What the route does next: mint the session against the generation this returned.
    const token = await createAdminDeviceSession(result.user.id, { platform: 'ios' }, { sessionVersion: result.user.staffSessionVersion });
    expect((await verifyAdminDeviceSession(token)).id).toBe(admin);
  });

  it('takes the account from the stored passkey, never from the client', async () => {
    const session = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const mine = await register(admin, session.id);
    const theirs = await register(otherAdmin, otherSession.id);
    expect((await signIn(mine.passkey)).user.id).toBe(admin);
    expect((await signIn(theirs.passkey)).user).toMatchObject({ id: otherAdmin, email: 'other@isolated.invalid' });
    // A valid signature under the other administrator's name gets nowhere.
    await refused(signIn(mine.passkey, { userHandle: userHandleFor(otherAdmin) }), 'rejected');
    await refused(signIn(mine.passkey, {}, { credentialId: theirs.passkey.credentialId }), 'rejected');
    expect(warnings()).toEqual([['[admin-passkeys] sign-in refused: the user handle is not this account'],
      ['[admin-passkeys] sign-in refused: the signature did not verify']]);
  });

  const unverified = 'sign-in refused: the signature did not verify';
  const threw = 'sign-in refused: the response did not verify';
  const brokenAssertions: Array<[string, (passkey: SoftwarePasskey) => Partial<SoftwarePasskeyGetOptions>, string]> = [
    ['the site without www as origin', () => ({ origin: 'https://tyrerescue.uk' }), threw],
    ['a plain http origin', () => ({ origin: ADMIN_PASSKEY_ORIGIN.replace('https:', 'http:') }), threw],
    ['another relying party id', () => ({ rpId: 'tyrerescue.uk' }), threw],
    ['no user verification (no Face ID, no passcode)', () => ({ flags: IOS_ASSERTION_FLAGS & ~PASSKEY_FLAG.userVerified }), threw],
    ['no user presence', () => ({ flags: IOS_ASSERTION_FLAGS & ~PASSKEY_FLAG.userPresent }), threw],
    ['a challenge the server never issued', () => ({ challenge: randomBytes(32).toString('base64url') }), threw],
    ['a registration response where a sign-in belongs', () => ({ type: 'webauthn.create' }), threw],
    ['authenticator data cut short', () => ({ authenticatorData: randomBytes(20) }), threw],
    ['a signature made with another key (the verifier answers verified: false)', () => ({ signingKey: newP256Key() }), unverified],
    ['its own signature, but over other data (verified: false again)', (passkey) => ({ signature: sign('sha256', randomBytes(69), passkey.privateKey) }), unverified],
    ['a signature that is no signature', () => ({ signature: randomBytes(70) }), threw],
  ];
  it.each(brokenAssertions)('rejects %s, and the attempt uses the challenge up', async (_label, broken, logged) => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);
    const options = await loginOptions();
    const overrides = broken(passkey);
    if (overrides.challenge) secrets.add(overrides.challenge);
    await refused(finishAdminPasskeyLogin({ challengeId: options.challengeId,
      ...tracked(passkey.get({ challenge: options.challenge, ...overrides })) }), 'rejected');
    expect(await challengeRows()).toEqual([]);
    expect((await passkeyRows())[0].lastUsedAt).toBeNull();
    expect(printed).toEqual([logged === threw ? ['warn', `[admin-passkeys] ${logged}`, expect.stringMatching(ERROR_CLASS)]
      : ['warn', `[admin-passkeys] ${logged}`]]);

    // The honest response for the same challenge comes too late; a fresh one works.
    await refused(finishAdminPasskeyLogin({ challengeId: options.challengeId, ...tracked(passkey.get({ challenge: options.challenge })) }), 'challenge_expired');
    expect((await signIn(passkey)).user.id).toBe(admin);
  });

  it('rejects a passkey it does not know', async () => {
    const session = await deviceSession(admin);
    await register(admin, session.id);
    const stranger = newPasskey();
    const options = await loginOptions();
    await refused(finishAdminPasskeyLogin({ challengeId: options.challengeId,
      ...tracked(stranger.get({ challenge: options.challenge, userHandle: userHandleFor(admin) })) }), 'rejected');
    expect(await challengeRows()).toEqual([]);
    expect(printed).toEqual([['warn', '[admin-passkeys] sign-in refused: unknown passkey']]);
  });

  it('rejects a user handle that is not exactly the account\'s id', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);
    const handle = userHandleFor(admin);
    const handles = [userHandleFor(otherAdmin), userHandleFor(admin.toUpperCase()), userHandleFor(`${admin} `), userHandleFor(admin.slice(0, 35)),
      `${handle}=`, `${handle}AA`, handle.slice(0, -1), 'AAAA', admin, ''];
    for (const userHandle of handles) await refused(signIn(passkey, {}, { userHandle }), 'rejected');
    expect(warnings()).toHaveLength(handles.length);
    // Each one failed at the handle or, for text the verifier itself will not take, one step earlier.
    for (const [line] of warnings()) expect(['[admin-passkeys] sign-in refused: the user handle is not this account',
      '[admin-passkeys] sign-in refused: the response did not verify']).toContain(line);
    expect(warnings().filter(([line]) => String(line).endsWith('the user handle is not this account')).length).toBeGreaterThanOrEqual(6);
    expect((await passkeyRows())[0].lastUsedAt).toBeNull();
    expect((await signIn(passkey)).user.id).toBe(admin);
  });

  it('rejects for each state of the account on its own, and works again once the state is put back', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);
    const gate = async (change: string, restore: string, reason: AdminPasskeyRefusal, logged: string | null) => {
      printed = [];
      await pg.query(`UPDATE users SET ${change} WHERE id = $1`, [admin]);
      await refused(signIn(passkey), reason);
      expect(printed).toEqual(logged ? [['warn', `[admin-passkeys] sign-in refused: ${logged}`]] : []);
      expect(await challengeRows()).toEqual([]);
      expect((await passkeyRows())[0].lastUsedAt).toBeNull();
      await pg.query(`UPDATE users SET ${restore} WHERE id = $1`, [admin]);
    };
    // The passkey is of an older generation: a password change, a reset or a suspension happened since.
    await gate('staff_session_version = 1', 'staff_session_version = 0', 'rejected', 'the passkey was ended by a password change, reset or suspension');
    // No longer an administrator.
    await gate(`role = 'driver'`, `role = 'admin'`, 'rejected', 'the account is not an administrator');
    await gate(`role = 'customer'`, `role = 'admin'`, 'rejected', 'the account is not an administrator');
    // The email address is not verified: the one case with its own answer, as on password sign-in.
    await gate('email_verified = FALSE', 'email_verified = TRUE', 'email_unverified', null);
    await gate('email_verified = NULL', 'email_verified = TRUE', 'email_unverified', null);
    // Suspended, even if the generation had somehow stayed put.
    await gate('staff_suspended_at = NOW()', 'staff_suspended_at = NULL', 'rejected', 'the account is suspended');
    // Order of the gates: the generation is checked before the role, the role before the email, the email before the suspension.
    await gate(`staff_session_version = 1, role = 'driver', email_verified = FALSE, staff_suspended_at = NOW()`,
      'staff_session_version = 0', 'rejected', 'the passkey was ended by a password change, reset or suspension');
    await gate('email_verified = FALSE', `email_verified = FALSE`, 'rejected', 'the account is not an administrator');
    await gate(`role = 'admin'`, `email_verified = TRUE, staff_suspended_at = NULL`, 'email_unverified', null);

    printed = [];
    expect((await signIn(passkey)).user.id).toBe(admin);
    expect((await passkeyRows())[0].lastUsedAt).toBeInstanceOf(Date);
  });

  it('rejects when the passkey disappears while the response is being checked', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);
    // The row is found and the signature verifies, but the final write touches no row.
    await pg.exec(`CREATE FUNCTION synthetic_skip_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER synthetic_skip_use BEFORE UPDATE ON admin_passkeys FOR EACH ROW EXECUTE FUNCTION synthetic_skip_write()`);
    try {
      await refused(signIn(passkey), 'rejected');
    } finally {
      await pg.exec('DROP TRIGGER synthetic_skip_use ON admin_passkeys; DROP FUNCTION synthetic_skip_write()');
    }
    expect(printed).toEqual([['warn', '[admin-passkeys] sign-in refused: the passkey was removed']]);
    expect((await signIn(passkey)).user.id).toBe(admin);
  });

  it('rejects a signature counter that does not move forward, and never lowers the stored one', async () => {
    const session = await deviceSession(admin);
    const { passkey, item } = await register(admin, session.id);
    const stored = async () => (await passkeyRows()).find((row) => row.id === item.id)!.signCount;

    expect((await signIn(passkey, { signCount: 5 })).user.id).toBe(admin);
    expect(await stored()).toBe(5);
    // Replayed, behind, or back at zero: a copy of the key would look like this.
    for (const signCount of [5, 3, 0]) await refused(signIn(passkey, { signCount }), 'rejected');
    expect(await stored()).toBe(5);
    expect(warnings()).toEqual(Array.from({ length: 3 }, () => ['[admin-passkeys] sign-in refused: the response did not verify', expect.stringMatching(ERROR_CLASS)]));
    expect((await signIn(passkey, { signCount: 6 })).user.id).toBe(admin);
    expect(await stored()).toBe(6);

    // Two sign-ins at once: the other one records 9 after this one read 6 and before it writes 7.
    const real = state.db as PgliteDatabase<typeof schema>;
    const dialect = new PgDialect();
    state.db = new Proxy(real, { get: (target, key) => key !== 'execute' ? Reflect.get(target, key) : async (query: SQL) => {
      if (dialect.sqlToQuery(query).sql.includes('UPDATE admin_passkeys SET sign_count')) {
        await pg.query('UPDATE admin_passkeys SET sign_count = 9 WHERE id = $1', [item.id]);
      }
      return target.execute(query);
    } });
    try {
      expect((await signIn(passkey, { signCount: 7 })).user.id).toBe(admin);
    } finally {
      state.db = real;
    }
    expect(await stored()).toBe(9);

    // A counter beyond 32-bit signed range travels as a number through the verifier and back as a bigint.
    await pg.query('UPDATE admin_passkeys SET sign_count = 4000000000 WHERE id = $1', [item.id]);
    await refused(signIn(passkey, { signCount: 4000000000 }), 'rejected');
    expect((await signIn(passkey, { signCount: 4000000001 })).user.id).toBe(admin);
    expect(await stored()).toBe(4000000001);
  });

  it('keeps the synced state in step with what the authenticator reports at sign-in', async () => {
    const session = await deviceSession(admin);
    const { passkey, item } = await register(admin, session.id, newPasskey(), { flags: IOS_REGISTRATION_FLAGS & ~PASSKEY_FLAG.backedUp });
    expect(item.synced).toBe(false);
    await signIn(passkey);
    expect((await listAdminPasskeys(admin))[0].synced).toBe(true);
    await signIn(passkey, { flags: IOS_ASSERTION_FLAGS & ~PASSKEY_FLAG.backedUp });
    expect((await listAdminPasskeys(admin))[0].synced).toBe(false);
  });

  it('shows why the verifier\'s own error text must never be logged: it quotes the challenge', async () => {
    const passkey = newPasskey();
    const expected = randomBytes(32).toString('base64url');
    const signed = randomBytes(32).toString('base64url');
    const assertion = passkey.get({ challenge: signed, userHandle: userHandleFor(admin) });
    const thrown = await verifyAuthenticationResponse({
      response: { id: assertion.credentialId, rawId: assertion.credentialId, type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: assertion.clientDataJSON, authenticatorData: assertion.authenticatorData, signature: assertion.signature } },
      expectedChallenge: expected, expectedOrigin: ADMIN_PASSKEY_ORIGIN, expectedRPID: ADMIN_PASSKEY_RP_ID,
      credential: { id: assertion.credentialId, publicKey: new Uint8Array(passkey.cosePublicKey()), counter: 0 },
    }).then(() => null, (error: unknown) => error);
    expect(String((thrown as Error).message)).toContain(expected);
  });
});

describe('the password asked for before a passkey is created', () => {
  it('refuses a wrong password, records the failure and stores no challenge', async () => {
    const session = await deviceSession(admin);
    await refused(registrationOptions(admin, session.id, WRONG_PASSWORD), 'password_incorrect');
    expect(bcryptRuns()).toBe(1);
    expect(await challengeRows()).toEqual([]);
    expect(await auditRows('admin_passkey_password_failed')).toEqual([expect.objectContaining({ actorUserId: admin, actorRole: 'admin',
      entityType: 'admin_passkey', entityId: null, beforeJson: null, afterJson: { deviceSessionId: session.id },
      ipAddress: '203.0.113.7', userAgent: 'isolated-test' })]);
    // The right password still works after a slip.
    expect((await registrationOptions(admin, session.id)).challengeId).toMatch(UUID);
    expect(bcryptRuns()).toBe(2);
    expect(await auditRows('admin_passkey_password_failed')).toHaveLength(1);
  });

  it('counts an empty password or an account without one as a wrong password, without running bcrypt', async () => {
    const session = await deviceSession(admin);
    await refused(registrationOptions(admin, session.id, ''), 'password_incorrect');
    // An administrator who only ever signed in with Google has no password to confirm.
    await pg.query('UPDATE users SET password_hash = NULL WHERE id = $1', [admin]);
    await refused(registrationOptions(admin, session.id), 'password_incorrect');
    expect(bcryptRuns()).toBe(0);
    expect(await auditRows('admin_passkey_password_failed')).toHaveLength(2);
    expect(await challengeRows()).toEqual([]);
  });

  it('locks after five wrong passwords: the sixth attempt never reaches bcrypt, and the lock lifts when the window has passed', async () => {
    const session = await deviceSession(admin);
    const otherSession = await deviceSession(otherAdmin);
    const { passkey } = await register(admin, session.id);
    const runsBefore = bcryptRuns();
    for (let n = 0; n < ADMIN_PASSKEY_PASSWORD_MAX_FAILURES; n += 1) await refused(registrationOptions(admin, session.id, WRONG_PASSWORD), 'password_incorrect');
    expect(bcryptRuns()).toBe(runsBefore + ADMIN_PASSKEY_PASSWORD_MAX_FAILURES);
    expect(await auditRows('admin_passkey_password_failed')).toHaveLength(ADMIN_PASSKEY_PASSWORD_MAX_FAILURES);

    // Even the right password is refused now, and it is the database that says so.
    for (const password of [PASSWORD, WRONG_PASSWORD]) {
      const locked = await refused(registrationOptions(admin, session.id, password), 'password_locked');
      expect(locked.retryAfterSeconds).toBeGreaterThanOrEqual(ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS - 60);
      expect(locked.retryAfterSeconds).toBeLessThanOrEqual(ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS);
      expect(Number.isInteger(locked.retryAfterSeconds)).toBe(true);
    }
    expect(bcryptRuns()).toBe(runsBefore + ADMIN_PASSKEY_PASSWORD_MAX_FAILURES);
    expect(await statementsOf(() => registrationOptions(admin, session.id))).toBe(1);
    // A refusal while locked is not another failure and stores no challenge.
    expect(await auditRows('admin_passkey_password_failed')).toHaveLength(ADMIN_PASSKEY_PASSWORD_MAX_FAILURES);
    expect(await challengeRows()).toEqual([]);

    // The lock is this administrator's alone, and it does not stop a passkey that already exists.
    expect((await registrationOptions(otherAdmin, otherSession.id)).challengeId).toMatch(UUID);
    expect((await signIn(passkey)).user.id).toBe(admin);
    const runsWhileLocked = bcryptRuns();

    // The failures were 100, 200, ... 500 seconds ago: the oldest leaves the window in 400 seconds.
    await pg.query(`UPDATE audit_logs SET created_at = NOW() - ranked.position * INTERVAL '100 seconds'
      FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS position FROM audit_logs WHERE action = 'admin_passkey_password_failed') ranked
      WHERE audit_logs.id = ranked.id`);
    const waiting = await refused(registrationOptions(admin, session.id), 'password_locked');
    expect(waiting.retryAfterSeconds).toBeGreaterThanOrEqual(ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS - 500 - 60);
    expect(waiting.retryAfterSeconds).toBeLessThanOrEqual(ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS - 500);

    // Half a minute before the oldest failure leaves the window, still locked; once it has left, open.
    await pg.query(`UPDATE audit_logs SET created_at = created_at - INTERVAL '370 seconds' WHERE action = 'admin_passkey_password_failed'`);
    const nearlyOver = await refused(registrationOptions(admin, session.id), 'password_locked');
    expect(nearlyOver.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(nearlyOver.retryAfterSeconds).toBeLessThanOrEqual(30);
    await pg.query(`UPDATE audit_logs SET created_at = created_at - INTERVAL '31 seconds' WHERE action = 'admin_passkey_password_failed'`);
    expect(bcryptRuns()).toBe(runsWhileLocked);
    expect((await registrationOptions(admin, session.id)).challengeId).toMatch(UUID);
    expect(bcryptRuns()).toBe(runsWhileLocked + 1);

    // Four failures are still inside the window: one more wrong password locks again.
    await refused(registrationOptions(admin, session.id, WRONG_PASSWORD), 'password_incorrect');
    await refused(registrationOptions(admin, session.id), 'password_locked');
  });

  it('only counts wrong passwords given for a passkey, by this administrator', async () => {
    const session = await deviceSession(admin);
    await db().insert(schema.auditLogs).values([
      ...Array.from({ length: 6 }, () => ({ actorUserId: otherAdmin, actorRole: 'admin', entityType: 'admin_passkey', action: 'admin_passkey_password_failed' })),
      ...Array.from({ length: 6 }, () => ({ actorUserId: admin, actorRole: 'admin', entityType: 'staff', action: 'admin_passkey_password_failed' })),
      ...Array.from({ length: 6 }, () => ({ actorUserId: admin, actorRole: 'admin', entityType: 'admin_passkey', action: 'admin_passkey_created' })),
      ...Array.from({ length: 6 }, () => ({ actorUserId: admin, actorRole: 'admin', entityType: 'admin_passkey', action: 'admin_passkey_password_failed',
        createdAt: new Date(Date.now() - (ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS + 60) * 1000) })),
    ]);
    expect((await registrationOptions(admin, session.id)).challengeId).toMatch(UUID);
  });

  it('records where a wrong password came from, and survives a forged or missing address', async () => {
    const session = await deviceSession(admin);
    const attempt = (headers: Record<string, string>) => refused(beginAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id,
      currentPassword: WRONG_PASSWORD, request: new Request('https://isolated.invalid/', { method: 'POST', headers }) }), 'password_incorrect');
    await attempt({ 'X-Forwarded-For': '2001:db8::7, 10.0.0.1', 'User-Agent': 'A'.repeat(600) });
    await attempt({ 'X-Forwarded-For': `1.2.3.4'); DROP TABLE audit_logs; --`, 'User-Agent': 'tab\tseparated' });
    await attempt({ 'X-Forwarded-For': 'fe80::1%eth0' });
    await attempt({});
    const rows = await sql<{ ip: string | null; agent: string | null }>(`SELECT host(ip_address) AS ip, user_agent AS agent FROM audit_logs
      WHERE action = 'admin_passkey_password_failed' ORDER BY created_at, id`);
    expect(rows.map((row) => row.ip).sort()).toEqual(['2001:db8::7', null, null, null].sort());
    expect(rows.find((row) => row.ip === '2001:db8::7')?.agent).toBe('A'.repeat(500));
    expect(rows.map((row) => row.agent)).toContain('tab separated');
    expect(rows.filter((row) => row.agent === null)).toHaveLength(2);
  });
});

describe('what ends a passkey', () => {
  it('a password change: the passkey no longer signs in, and a registration begun before it cannot be finished', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);
    const second = newPasskey();
    const pending = await registrationOptions(admin, session.id);
    expect((await signIn(passkey)).user.id).toBe(admin);

    expect(await replaceStaffPassword({ userId: admin, role: 'admin', previousHash: passwordHash, newHash: nextPasswordHash })).toBe(true);
    expect((await user(admin)).staffSessionVersion).toBe(1);
    await refused(signIn(passkey), 'rejected');
    expect(printed).toEqual([['warn', '[admin-passkeys] sign-in refused: the passkey was ended by a password change, reset or suspension']]);
    expect(await listAdminPasskeys(admin)).toEqual([]);
    // The device was signed out by the change, so the challenge it held is worth nothing.
    await refused(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: pending.challengeId,
      ...tracked(second.create({ challenge: pending.challenge, userId: pending.userId })), request: request() }), 'challenge_expired');
    expect(await passkeyRows()).toHaveLength(1);

    // Signed in again with the new password, a new passkey can be made; the old password is refused.
    const signedInAgain = await deviceSession(admin);
    await refused(registrationOptions(admin, signedInAgain.id, PASSWORD), 'password_incorrect');
    const fresh = await register(admin, signedInAgain.id, newPasskey(), {}, NEXT_PASSWORD);
    expect((await signIn(fresh.passkey)).user).toMatchObject({ id: admin, staffSessionVersion: 1 });
    await refused(signIn(passkey), 'rejected');
  });

  it('a password reset by email', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);
    expect(await issueAccountRecoveryToken('password', admin, 'admin@isolated.invalid', hashAccountToken('synthetic-reset-link'))).not.toBeNull();
    expect(await consumePasswordReset(hashAccountToken('synthetic-reset-link'), nextPasswordHash)).toBe(true);
    expect(await user(admin)).toMatchObject({ passwordHash: nextPasswordHash, staffSessionVersion: 1 });
    await refused(signIn(passkey), 'rejected');
    expect(printed).toEqual([['warn', '[admin-passkeys] sign-in refused: the passkey was ended by a password change, reset or suspension']]);
    expect(await listAdminPasskeys(admin)).toEqual([]);
    // Another administrator's passkey is untouched.
    const otherSession = await deviceSession(otherAdmin);
    expect((await signIn((await register(otherAdmin, otherSession.id)).passkey)).user.id).toBe(otherAdmin);
  });

  it('a suspension, and the passkey stays ended after the account is reactivated', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);
    await executeStaffAccessAction(admin, { action: 'suspend', reason: 'Left the company' }, owner, request());
    expect(await user(admin)).toMatchObject({ staffSessionVersion: 1 });
    expect((await user(admin)).staffSuspendedAt).toBeInstanceOf(Date);
    await refused(signIn(passkey), 'rejected');

    await executeStaffAccessAction(admin, { action: 'reactivate' }, owner, request());
    expect((await user(admin)).staffSuspendedAt).toBeNull();
    await refused(signIn(passkey), 'rejected');
    expect(await listAdminPasskeys(admin)).toEqual([]);
    expect((await passkeyRows())[0].lastUsedAt).toBeNull();
    // The administrator signs in with the password again and makes a new passkey.
    const signedInAgain = await deviceSession(admin);
    const fresh = await register(admin, signedInAgain.id);
    expect((await signIn(fresh.passkey)).user).toMatchObject({ id: admin, staffSessionVersion: 1 });
    expect((await passkeyRows()).map((row) => row.id)).toEqual([fresh.item.id]);
  });

  it('removing the account', async () => {
    const session = await deviceSession(admin);
    const { passkey } = await register(admin, session.id);
    await pg.query('DELETE FROM audit_logs');
    await pg.query('DELETE FROM users WHERE id = $1', [admin]);
    await refused(signIn(passkey), 'rejected');
    expect(printed).toEqual([['warn', '[admin-passkeys] sign-in refused: unknown passkey']]);
  });
});

describe('what the module writes and says', () => {
  it('does each step in a fixed, small number of statements and never opens a transaction', async () => {
    const session = await deviceSession(admin);
    const passkey = newPasskey();
    expect(await statementsOf(() => loginOptions())).toBe(1);
    expect(await statementsOf(() => refused(registrationOptions(admin, session.id, WRONG_PASSWORD), 'password_incorrect'))).toBe(2);
    state.statements.length = 0;
    let options = await registrationOptions(admin, session.id);
    // Read the account and its recent failures, then one statement for the limit, the sweep and the challenge.
    expect(state.statements).toHaveLength(2);
    const response = tracked(passkey.create({ challenge: options.challenge, userId: options.userId }));
    // Consume the challenge, then one statement for the passkey, the purge and the audit row together.
    expect(await statementsOf(() => finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id,
      challengeId: options.challengeId, ...response, request: request() }))).toBe(2);
    expect(await passkeyRows()).toHaveLength(1);
    // Consume the challenge, find the passkey, record the use.
    state.statements.length = 0;
    await signIn(passkey);
    expect(state.statements).toHaveLength(4);
    expect(await statementsOf(() => listAdminPasskeys(admin))).toBe(1);
    const [row] = await passkeyRows();
    expect(await statementsOf(() => removeAdminPasskey({ userId: admin, passkeyId: row.id, request: request() }))).toBe(1);
    expect(await passkeyRows()).toEqual([]);

    options = await registrationOptions(admin, session.id);
    state.statements.length = 0;
    await register(admin, session.id);
    await signIn((await register(admin, session.id)).passkey);
    await refused(beginAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, currentPassword: WRONG_PASSWORD, request: request() }), 'password_incorrect');
    expect(state.statements.length).toBeGreaterThan(8);
    for (const { query } of state.statements) expect(query).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i);
  });

  it('stores the passkey and its audit row together or not at all, and the same for a removal', async () => {
    const session = await deviceSession(admin);
    const kept = await register(admin, session.id);
    const options = await registrationOptions(admin, session.id);
    const passkey = newPasskey();
    await pg.exec(`CREATE FUNCTION synthetic_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic outage'; END $$;
      CREATE TRIGGER synthetic_audit_outage BEFORE INSERT ON audit_logs FOR EACH ROW
        WHEN (NEW.action IN ('admin_passkey_created', 'admin_passkey_removed')) EXECUTE FUNCTION synthetic_outage()`);
    try {
      const storing = await failed(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: options.challengeId,
        ...tracked(passkey.create({ challenge: options.challenge, userId: options.userId })), request: request() }));
      expect(storing.message).toBe('Passkey storage is unavailable');
      const removing = await failed(removeAdminPasskey({ userId: admin, passkeyId: kept.item.id, request: request() }));
      expect(removing.message).toBe('Passkey storage is unavailable');
    } finally {
      await pg.exec('DROP TRIGGER synthetic_audit_outage ON audit_logs; DROP FUNCTION synthetic_outage()');
    }
    expect((await passkeyRows()).map((row) => row.id)).toEqual([kept.item.id]);
    expect(await auditRows('admin_passkey_created')).toHaveLength(1);
    expect(await auditRows('admin_passkey_removed')).toEqual([]);
    expect((await signIn(kept.passkey)).user.id).toBe(admin);
  });

  it('never lets a database error carry a challenge, a credential id or a public key out of the module', async () => {
    const session = await deviceSession(admin);
    const options = await registrationOptions(admin, session.id);
    const passkey = newPasskey();
    const response = tracked(passkey.create({ challenge: options.challenge, userId: options.userId }));
    await pg.exec(`CREATE FUNCTION synthetic_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic outage'; END $$;
      CREATE TRIGGER synthetic_passkey_outage BEFORE INSERT ON admin_passkeys FOR EACH ROW EXECUTE FUNCTION synthetic_outage();
      CREATE TRIGGER synthetic_challenge_outage BEFORE INSERT ON admin_passkey_challenges FOR EACH ROW EXECUTE FUNCTION synthetic_outage()`);
    try {
      // What the database layer itself throws names every value of the statement.
      const raw = await db().insert(schema.adminPasskeys).values({ userId: admin, credentialId: 'synthetic-visible-credential',
        publicKey: 'c3ludGhldGlj', name: 'Seeded', staffSessionVersion: 0 }).then(() => null, (error: unknown) => error);
      expect(String((raw as Error).message)).toContain('synthetic-visible-credential');

      const failures = [
        await failed(finishAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, challengeId: options.challengeId, ...response, request: request() })),
        await failed(beginAdminPasskeyLogin()),
        await failed(beginAdminPasskeyRegistration({ userId: admin, deviceSessionId: session.id, currentPassword: PASSWORD, request: request() })),
      ];
      for (const failure of failures) {
        expect(failure.message).toBe('Passkey storage is unavailable');
        expect(failure.cause).toBeUndefined();
        const shown = inspect(failure, { depth: 8, maxStringLength: null });
        for (const secret of secrets) expect(shown.includes(secret)).toBe(false);
      }
      expect(printed).toEqual(failures.map(() => ['error', '[admin-passkeys] a database statement failed', expect.stringMatching(/^[A-Za-z][A-Za-z0-9_]*$/)]));
    } finally {
      await pg.exec(`DROP TRIGGER synthetic_passkey_outage ON admin_passkeys; DROP TRIGGER synthetic_challenge_outage ON admin_passkey_challenges;
        DROP FUNCTION synthetic_outage()`);
    }
    expect(await passkeyRows()).toEqual([]);
  });

  it('keeps credential ids, keys, challenges, signatures and passwords out of every audit row', async () => {
    const session = await deviceSession(admin);
    await refused(registrationOptions(admin, session.id, WRONG_PASSWORD), 'password_incorrect');
    const { passkey, item, options, response } = await register(admin, session.id);
    const login = await loginOptions();
    const assertion = tracked(passkey.get({ challenge: login.challenge }));
    await finishAdminPasskeyLogin({ challengeId: login.challengeId, ...assertion });
    await refused(signIn(passkey, { signingKey: newP256Key() }), 'rejected');
    expect(await removeAdminPasskey({ userId: admin, passkeyId: item.id, request: request() })).toBe(true);

    const rows = await sql<{ action: string; entity_type: string; before_json: unknown; after_json: unknown }>(
      'SELECT action, entity_type, before_json, after_json FROM audit_logs ORDER BY created_at, id');
    expect(rows.map((row) => row.action).sort()).toEqual(['admin_passkey_created', 'admin_passkey_password_failed', 'admin_passkey_removed']);
    expect(new Set(rows.map((row) => row.entity_type))).toEqual(new Set(['admin_passkey']));
    const everything = JSON.stringify(await sql('SELECT * FROM audit_logs'));
    for (const sensitive of [passkey.credentialId, passkey.cosePublicKey().toString('base64url'), options.challenge, login.challenge,
      response.clientDataJSON, response.attestationObject, assertion.clientDataJSON, assertion.authenticatorData, assertion.signature,
      PASSWORD, WRONG_PASSWORD, passwordHash]) {
      expect(everything.includes(sensitive)).toBe(false);
    }
    // Exactly these fields, so a new one has to be looked at before it ships.
    const fields = (value: unknown) => Object.keys((value ?? {}) as object).sort();
    expect(Object.fromEntries(rows.map((row) => [row.action, [fields(row.before_json), fields(row.after_json)]]))).toEqual({
      admin_passkey_password_failed: [[], ['deviceSessionId']],
      admin_passkey_created: [[], ['aaguid', 'backupEligible', 'deviceSessionId', 'name', 'synced']],
      admin_passkey_removed: [['createdAt', 'lastUsedAt', 'name', 'synced'], []],
    });
  });
});
