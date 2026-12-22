import 'server-only';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import bcrypt from 'bcryptjs';
import {
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type VerifiedAuthenticationResponse, type VerifiedRegistrationResponse,
} from '@simplewebauthn/server';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { adminPasskeys, db, users } from '@/lib/db';
import { getClientIp } from '@/lib/security/request-meta';
import {
  ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS, ADMIN_PASSKEY_MAX_LIVE_LOGIN_CHALLENGES, ADMIN_PASSKEY_MAX_PER_USER,
  ADMIN_PASSKEY_ORIGIN, ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS, ADMIN_PASSKEY_PASSWORD_MAX_FAILURES, ADMIN_PASSKEY_RP_ID,
} from './admin-passkey-config';

/**
 * Passkey (Face ID / Touch ID) sign-in for the Assisted Chat admin app.
 *
 * - The relying party id and origin are constants; nothing is read from the request.
 * - A challenge is 32 random bytes, lives five minutes and is deleted before any
 *   cryptography runs, so a failed attempt uses it up too.
 * - A passkey works only while its staff_session_version equals the user's. A
 *   password change, reset or suspension moves the user on and so ends every
 *   passkey without knowing this table exists.
 * - A passkey is created only under the generation whose password was just
 *   proven: the registration challenge carries that generation to the end.
 * - The database driver has no transactions: each atomic step is one statement.
 * - Nothing here logs a challenge, a credential id, a public key, a signature
 *   or a password, and none of them is written to an audit row. Errors of the
 *   verifier and of the database can quote those values, so they never leave
 *   this module: only a fixed text and an error class name are logged.
 */

export interface AdminPasskeyItem {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  synced: boolean;
}

export type AdminPasskeyRefusal =
  | 'challenge_expired' | 'rejected' | 'email_unverified'
  | 'password_incorrect' | 'password_locked' | 'limit_reached'
  | 'verification_failed' | 'already_registered' | 'busy';

export class AdminPasskeyError extends Error {
  constructor(public readonly reason: AdminPasskeyRefusal, public readonly retryAfterSeconds?: number) {
    super(reason);
    this.name = 'AdminPasskeyError';
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
/** ES256, the only algorithm an iPhone passkey uses. */
const SUPPORTED_ALGORITHMS = [-7];
const AUDIT_ENTITY = 'admin_passkey';
const PASSWORD_FAILED_ACTION = 'admin_passkey_password_failed';
/** A registration challenge is stored as "<challenge>.<generation>": the table has no column for the
 *  generation it was issued under, and the passkey may only be stored while the account is still on it. */
const REGISTRATION_CHALLENGE_PATTERN = /^([A-Za-z0-9_-]+)\.(\d{1,10})$/;

/** The same text `Date.toISOString()` gives, built by the database so that every driver agrees. */
function isoUtc(column: SQL): SQL<string> {
  return sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

function errorClassName(error: unknown): string {
  const name = error instanceof Error ? error.constructor?.name : undefined;
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error';
}

/** Fixed text, and at most a class name: never the error's message. */
function logRefusal(text: string, error?: unknown): void {
  if (error === undefined) console.warn(`[admin-passkeys] ${text}`);
  else console.warn(`[admin-passkeys] ${text}`, errorClassName(error));
}

/** A failed statement's error quotes the statement's values, among them a
 *  challenge, a credential id or a public key: it is replaced here. */
async function stored<T>(statement: () => PromiseLike<T>): Promise<T> {
  try {
    return await statement();
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    console.error('[admin-passkeys] a database statement failed', errorClassName(cause));
    throw new Error('Passkey storage is unavailable');
  }
}

/** Where an audited action came from. A forged forwarding header must never break the statement. */
function auditOrigin(request: Request): { ip: string | null; userAgent: string | null } {
  const ip = getClientIp(request);
  const userAgent = request.headers.get('user-agent')?.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 500);
  // Node accepts a zone ("fe80::1%eth0") that the inet column refuses.
  return { ip: isIP(ip) && !ip.includes('%') ? ip : null, userAgent: userAgent || null };
}

const expiredChallenges = sql`SELECT id FROM admin_passkey_challenges WHERE expires_at <= NOW() FOR UPDATE SKIP LOCKED`;
const challengeLifetime = sql`NOW() + ${ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS}::int * INTERVAL '1 second'`;

/** Single use: the row is deleted whether or not it was still in time. Returns the stored text. */
async function consumeChallenge(challengeId: string,
  binding: { purpose: 'login' } | { purpose: 'register'; userId: string; deviceSessionId: string }): Promise<string> {
  if (!UUID_PATTERN.test(challengeId)) throw new AdminPasskeyError('challenge_expired');
  const owner = binding.purpose === 'register'
    ? sql`AND user_id = ${binding.userId}::uuid AND device_session_id = ${binding.deviceSessionId}::uuid` : sql``;
  const result = await stored(() => db.execute<{ challenge: string; live: boolean }>(sql`
    DELETE FROM admin_passkey_challenges
    WHERE id = ${challengeId}::uuid AND purpose = ${binding.purpose} ${owner}
    RETURNING challenge, (expires_at > NOW()) AS live
  `));
  const row = result.rows[0];
  if (!row || row.live !== true) throw new AdminPasskeyError('challenge_expired');
  return row.challenge;
}

/** 1.1: stores a single-use login challenge; throws AdminPasskeyError('busy') at the cap. */
export async function beginAdminPasskeyLogin(): Promise<{ challengeId: string; challenge: string }> {
  const challenge = randomBytes(32).toString('base64url');
  // Anyone may ask for a sign-in challenge, so the number of live ones is capped.
  const result = await stored(() => db.execute<{ id: string | null }>(sql`
    WITH swept AS (
      DELETE FROM admin_passkey_challenges WHERE id IN (${expiredChallenges})
    ), live AS (
      SELECT count(*)::int AS total FROM admin_passkey_challenges WHERE purpose = 'login' AND expires_at > NOW()
    ), inserted AS (
      INSERT INTO admin_passkey_challenges (purpose, challenge, expires_at)
      SELECT 'login', ${challenge}::varchar, ${challengeLifetime}
      WHERE (SELECT total FROM live) < ${ADMIN_PASSKEY_MAX_LIVE_LOGIN_CHALLENGES}::int
      RETURNING id
    ) SELECT (SELECT id FROM inserted) AS id
  `));
  const challengeId = result.rows[0]?.id;
  if (!challengeId) throw new AdminPasskeyError('busy');
  return { challengeId, challenge };
}

/** 1.2: consumes the challenge, verifies the assertion and every gate, records use.
 *  Returns the account the session must be minted for. Throws AdminPasskeyError
 *  ('challenge_expired' | 'rejected' | 'email_unverified'). Does NOT mint the session. */
export async function finishAdminPasskeyLogin(input: {
  challengeId: string; credentialId: string; clientDataJSON: string;
  authenticatorData: string; signature: string; userHandle: string;
}): Promise<{ user: { id: string; name: string; email: string; staffSessionVersion: number } }> {
  const expectedChallenge = await consumeChallenge(input.challengeId, { purpose: 'login' });
  const reject = (text: string, error?: unknown): never => {
    logRefusal(`sign-in refused: ${text}`, error);
    throw new AdminPasskeyError('rejected');
  };

  // The account comes from the stored passkey; the client never names it.
  const [row] = await stored(() => db.select({
    passkeyId: adminPasskeys.id, credentialId: adminPasskeys.credentialId, publicKey: adminPasskeys.publicKey,
    signCount: adminPasskeys.signCount, passkeyVersion: adminPasskeys.staffSessionVersion,
    userId: users.id, name: users.name, email: users.email, role: users.role, emailVerified: users.emailVerified,
    staffSuspendedAt: users.staffSuspendedAt, staffSessionVersion: users.staffSessionVersion,
  }).from(adminPasskeys).innerJoin(users, eq(users.id, adminPasskeys.userId))
    .where(eq(adminPasskeys.credentialId, input.credentialId)).limit(1));
  if (!row) return reject('unknown passkey');

  let verification: VerifiedAuthenticationResponse;
  try {
    verification = await verifyAuthenticationResponse({
      response: { id: input.credentialId, rawId: input.credentialId, type: 'public-key',
        response: { clientDataJSON: input.clientDataJSON, authenticatorData: input.authenticatorData,
          signature: input.signature, userHandle: input.userHandle },
        clientExtensionResults: {} },
      expectedChallenge, expectedOrigin: ADMIN_PASSKEY_ORIGIN, expectedRPID: ADMIN_PASSKEY_RP_ID,
      // The counter is a bigint in the database; the verifier throws unless it gets a number.
      credential: { id: row.credentialId, publicKey: new Uint8Array(Buffer.from(row.publicKey, 'base64url')), counter: Number(row.signCount) },
      requireUserVerification: true,
    });
  } catch (error) {
    return reject('the response did not verify', error);
  }
  // A signature made with another key does not throw: it comes back unverified.
  const proof = verification.authenticationInfo;
  if (verification.verified !== true || !proof || proof.userVerified !== true) return reject('the signature did not verify');
  if (!Number.isSafeInteger(proof.newCounter) || proof.newCounter < 0) return reject('the counter is not a number');

  // The handle is the base64url of the user id's UTF-8 bytes. Those 36 bytes
  // have exactly one spelling, so comparing the text is the decode-and-compare
  // test without a lenient decoder in the way.
  if (input.userHandle !== Buffer.from(row.userId, 'utf8').toString('base64url')) return reject('the user handle is not this account');
  if (row.passkeyVersion !== row.staffSessionVersion) return reject('the passkey was ended by a password change, reset or suspension');
  if (row.role !== 'admin') return reject('the account is not an administrator');
  if (row.emailVerified !== true) throw new AdminPasskeyError('email_unverified');
  if (row.staffSuspendedAt) return reject('the account is suspended');

  const used = await stored(() => db.execute<{ id: string }>(sql`
    UPDATE admin_passkeys SET sign_count = GREATEST(sign_count, ${proof.newCounter}::bigint),
      backed_up = ${proof.credentialBackedUp === true}::boolean, last_used_at = NOW()
    WHERE id = ${row.passkeyId}::uuid
    RETURNING id
  `));
  if (used.rows.length === 0) return reject('the passkey was removed');
  return { user: { id: row.userId, name: row.name, email: row.email, staffSessionVersion: row.staffSessionVersion } };
}

/** 1.4: checks the lockout, then the password, then the limit; stores a challenge bound to
 *  the user and device session. Throws 'password_locked' | 'password_incorrect' | 'limit_reached'. */
export async function beginAdminPasskeyRegistration(input: {
  userId: string; deviceSessionId: string; currentPassword: string; request: Request;
}): Promise<{ challengeId: string; challenge: string; userId: string; userName: string }> {
  // The lockout is counted by the database and answered before any password hashing runs.
  const recentFailures = sql`SELECT created_at FROM audit_logs
    WHERE actor_user_id = ${input.userId}::uuid AND entity_type = ${AUDIT_ENTITY} AND action = ${PASSWORD_FAILED_ACTION}
      AND created_at > NOW() - ${ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS}::int * INTERVAL '1 second'`;
  const state = await stored(() => db.execute<{
    passwordHash: string | null; sessionVersion: number; failures: number; retryAfterSeconds: number | null;
  }>(sql`
    WITH recent AS MATERIALIZED (${recentFailures})
    SELECT u.password_hash AS "passwordHash", u.staff_session_version AS "sessionVersion",
      (SELECT count(*)::int FROM recent) AS failures,
      -- The lock lifts once fewer than the maximum are left in the window: with
      -- exactly that many recorded, that is when the oldest of them leaves it.
      (SELECT CEIL(EXTRACT(EPOCH FROM (created_at + ${ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS}::int * INTERVAL '1 second' - NOW())))::int
        FROM recent ORDER BY created_at DESC OFFSET ${ADMIN_PASSKEY_PASSWORD_MAX_FAILURES - 1}::int LIMIT 1) AS "retryAfterSeconds"
    FROM users u
    WHERE u.id = ${input.userId}::uuid AND u.role = 'admin' AND u.email_verified IS TRUE AND u.staff_suspended_at IS NULL
  `));
  const account = state.rows[0];
  if (!account) throw new Error('Passkey registration is not available for this account');
  if (Number(account.failures) >= ADMIN_PASSKEY_PASSWORD_MAX_FAILURES) {
    throw new AdminPasskeyError('password_locked',
      Math.min(ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS, Math.max(1, Number(account.retryAfterSeconds) || 1)));
  }

  const passwordMatches = typeof input.currentPassword === 'string' && input.currentPassword.length > 0 && account.passwordHash
    ? await bcrypt.compare(input.currentPassword, account.passwordHash) : false;
  if (!passwordMatches) {
    const origin = auditOrigin(input.request);
    await stored(() => db.execute(sql`
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, action, after_json, ip_address, user_agent)
      VALUES (${input.userId}::uuid, 'admin', ${AUDIT_ENTITY}, ${PASSWORD_FAILED_ACTION},
        jsonb_build_object('deviceSessionId', ${input.deviceSessionId}::text), ${origin.ip}::inet, ${origin.userAgent}::text)
    `));
    throw new AdminPasskeyError('password_incorrect');
  }

  // One statement: the account must still be on the generation whose password
  // was just checked, and the device session must still be signed in on it. A
  // password change, reset or suspension landing in between issues nothing.
  // That generation is stored with the challenge and checked again at the end.
  const challenge = randomBytes(32).toString('base64url');
  const result = await stored(() => db.execute<{
    id: string | null; userId: string | null; email: string | null; deviceOk: boolean; live: number | null;
  }>(sql`
    WITH account AS MATERIALIZED (
      SELECT id, email, staff_session_version FROM users
      WHERE id = ${input.userId}::uuid AND role = 'admin' AND email_verified IS TRUE AND staff_suspended_at IS NULL
        AND staff_session_version = ${Number(account.sessionVersion)}::int
      FOR SHARE
    ), device AS MATERIALIZED (
      SELECT s.id FROM admin_device_sessions s JOIN account a ON a.id = s.user_id
      WHERE s.id = ${input.deviceSessionId}::uuid AND s.revoked_at IS NULL AND s.staff_session_version = a.staff_session_version
    ), live AS MATERIALIZED (
      SELECT count(*)::int AS total FROM admin_passkeys p JOIN account a ON a.id = p.user_id
      WHERE p.staff_session_version = a.staff_session_version
    ), swept AS (
      DELETE FROM admin_passkey_challenges WHERE id IN (${expiredChallenges})
    ), replaced AS (
      -- One registration at a time per device: an earlier, unused challenge of it goes.
      DELETE FROM admin_passkey_challenges
      WHERE purpose = 'register' AND device_session_id IN (SELECT id FROM device) AND expires_at > NOW()
    ), inserted AS (
      INSERT INTO admin_passkey_challenges (purpose, challenge, user_id, device_session_id, expires_at)
      SELECT 'register', (${challenge}::text || '.' || a.staff_session_version)::varchar, a.id, d.id, ${challengeLifetime}
      FROM account a CROSS JOIN device d
      WHERE (SELECT total FROM live) < ${ADMIN_PASSKEY_MAX_PER_USER}::int
      RETURNING id
    )
    SELECT (SELECT id FROM inserted) AS id, (SELECT id FROM account) AS "userId", (SELECT email FROM account) AS email,
      EXISTS (SELECT 1 FROM device) AS "deviceOk", (SELECT total FROM live) AS live
  `));
  const issued = result.rows[0];
  if (issued?.id && issued.userId && issued.email) {
    // The user handle the passkey will carry: the id as the database spells it.
    return { challengeId: issued.id, challenge, userId: Buffer.from(issued.userId, 'utf8').toString('base64url'), userName: issued.email };
  }
  if (issued?.userId && issued.deviceOk === true && Number(issued.live) >= ADMIN_PASSKEY_MAX_PER_USER) {
    throw new AdminPasskeyError('limit_reached');
  }
  throw new Error('Passkey registration could not be started');
}

/** 1.5: consumes the bound challenge, verifies the attestation, stores the passkey and
 *  its audit row in one statement. Throws 'challenge_expired' | 'verification_failed'
 *  | 'already_registered' | 'limit_reached'. */
export async function finishAdminPasskeyRegistration(input: {
  userId: string; deviceSessionId: string; challengeId: string; credentialId: string;
  clientDataJSON: string; attestationObject: string; request: Request;
}): Promise<AdminPasskeyItem> {
  const issued = REGISTRATION_CHALLENGE_PATTERN.exec(await consumeChallenge(input.challengeId,
    { purpose: 'register', userId: input.userId, deviceSessionId: input.deviceSessionId }));
  if (!issued) throw new AdminPasskeyError('challenge_expired');
  const expectedChallenge = issued[1];
  const issuedGeneration = Number(issued[2]);
  const refuse = (text: string, error?: unknown): never => {
    logRefusal(`registration refused: ${text}`, error);
    throw new AdminPasskeyError('verification_failed');
  };

  let verification: VerifiedRegistrationResponse;
  try {
    verification = await verifyRegistrationResponse({
      response: { id: input.credentialId, rawId: input.credentialId, type: 'public-key',
        response: { clientDataJSON: input.clientDataJSON, attestationObject: input.attestationObject },
        clientExtensionResults: {} },
      expectedChallenge, expectedOrigin: ADMIN_PASSKEY_ORIGIN, expectedRPID: ADMIN_PASSKEY_RP_ID,
      requireUserVerification: true, supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
    });
  } catch (error) {
    return refuse('the response did not verify', error);
  }
  // An attestation that does not check out does not throw: it comes back unverified.
  const info = verification.verified === true ? verification.registrationInfo : undefined;
  if (!info || info.userVerified !== true) return refuse('the attestation did not verify');
  const credential = info.credential;
  if (credential.id !== input.credentialId) return refuse('the credential id is not the attested one');
  if (credential.id.length > 1024 || !BASE64URL_PATTERN.test(credential.id) || credential.publicKey.length === 0
    || !Number.isSafeInteger(credential.counter) || credential.counter < 0) return refuse('the credential cannot be stored');

  const origin = auditOrigin(input.request);
  const aaguid = typeof info.aaguid === 'string' && info.aaguid.length <= 36 ? info.aaguid : null;
  const backupEligible = info.credentialDeviceType === 'multiDevice';
  const backedUp = info.credentialBackedUp === true;
  // One statement. The user row stays locked while it runs, so a password
  // change, reset or suspension is either seen here or lands after the
  // insert and ends the new passkey by moving the generation on. The account
  // must still be on the generation the challenge was issued under (a change
  // may keep this very device signed in), and the device session that proved
  // the password must still be signed in on it.
  const result = await stored(() => db.execute<{
    accountOk: boolean; deviceOk: boolean; live: number | null;
    id: string | null; name: string | null; createdAt: string | null; synced: boolean | null;
  }>(sql`
    WITH account AS MATERIALIZED (
      SELECT id, staff_session_version FROM users
      WHERE id = ${input.userId}::uuid AND role = 'admin' AND email_verified IS TRUE AND staff_suspended_at IS NULL
        AND staff_session_version = ${issuedGeneration}::int
      FOR UPDATE
    ), device AS MATERIALIZED (
      SELECT s.id, left(COALESCE(NULLIF(btrim(s.model_name), ''), NULLIF(btrim(s.device_name), ''), 'iPhone'), 80) AS label
      FROM admin_device_sessions s JOIN account a ON a.id = s.user_id
      WHERE s.id = ${input.deviceSessionId}::uuid AND s.revoked_at IS NULL AND s.staff_session_version = a.staff_session_version
    ), purged AS (
      -- Passkeys of an older generation can never sign in again. A request that is refused for its account or its
      -- device changes nothing, not even those.
      DELETE FROM admin_passkeys p USING account a, device d
      WHERE p.user_id = a.id AND p.staff_session_version <> a.staff_session_version
      RETURNING p.id
    ), live AS MATERIALIZED (
      SELECT count(*)::int AS total FROM admin_passkeys p JOIN account a ON a.id = p.user_id
      WHERE p.staff_session_version = a.staff_session_version
    ), inserted AS (
      INSERT INTO admin_passkeys (user_id, credential_id, public_key, sign_count, aaguid, backup_eligible, backed_up,
        name, staff_session_version, created_session_id)
      SELECT a.id, ${credential.id}::varchar, ${Buffer.from(credential.publicKey).toString('base64url')}::text,
        ${credential.counter}::bigint, ${aaguid}::varchar, ${backupEligible}::boolean, ${backedUp}::boolean,
        d.label, a.staff_session_version, d.id
      FROM account a CROSS JOIN device d
      -- Reading "purged" makes the purge run first, so an ended passkey never blocks its own credential id.
      WHERE (SELECT total FROM live) < ${ADMIN_PASSKEY_MAX_PER_USER}::int AND (SELECT count(*) FROM purged) >= 0
      ON CONFLICT (credential_id) DO NOTHING
      RETURNING id, name, created_at, backed_up
    ), audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, after_json, ip_address, user_agent)
      SELECT ${input.userId}::uuid, 'admin', ${AUDIT_ENTITY}, i.id, 'admin_passkey_created',
        jsonb_build_object('name', i.name, 'synced', i.backed_up, 'backupEligible', ${backupEligible}::boolean,
          'aaguid', ${aaguid}::text, 'deviceSessionId', ${input.deviceSessionId}::text),
        ${origin.ip}::inet, ${origin.userAgent}::text
      FROM inserted i
    )
    SELECT EXISTS (SELECT 1 FROM account) AS "accountOk", EXISTS (SELECT 1 FROM device) AS "deviceOk",
      (SELECT total FROM live) AS live, (SELECT id FROM inserted) AS id, (SELECT name FROM inserted) AS name,
      (SELECT ${isoUtc(sql`created_at`)} FROM inserted) AS "createdAt", (SELECT backed_up FROM inserted) AS synced
  `));
  const outcome = result.rows[0];
  if (!outcome) throw new Error('Passkey registration could not be stored');
  if (outcome.id && outcome.name && outcome.createdAt) {
    return { id: outcome.id, name: outcome.name, createdAt: outcome.createdAt, lastUsedAt: null, synced: outcome.synced === true };
  }
  // The account or the session moved on since the challenge was issued.
  if (outcome.accountOk !== true || outcome.deviceOk !== true) throw new AdminPasskeyError('challenge_expired');
  if (Number(outcome.live) >= ADMIN_PASSKEY_MAX_PER_USER) throw new AdminPasskeyError('limit_reached');
  throw new AdminPasskeyError('already_registered');
}

/** 1.3 */
export async function listAdminPasskeys(userId: string): Promise<AdminPasskeyItem[]> {
  // Only passkeys of the current generation: the others can no longer sign in.
  return stored(() => db.select({ id: adminPasskeys.id, name: adminPasskeys.name,
    createdAt: isoUtc(sql`${adminPasskeys.createdAt}`), lastUsedAt: sql<string | null>`${isoUtc(sql`${adminPasskeys.lastUsedAt}`)}`,
    synced: adminPasskeys.backedUp,
  }).from(adminPasskeys).innerJoin(users, eq(users.id, adminPasskeys.userId))
    .where(and(eq(adminPasskeys.userId, userId), eq(adminPasskeys.staffSessionVersion, users.staffSessionVersion)))
    .orderBy(desc(adminPasskeys.createdAt), desc(adminPasskeys.id)).limit(50));
}

/** 1.6: true when a row of this user was deleted (audit row in the same statement). */
export async function removeAdminPasskey(input: { userId: string; passkeyId: string; request: Request }): Promise<boolean> {
  if (!UUID_PATTERN.test(input.passkeyId)) return false;
  const origin = auditOrigin(input.request);
  const result = await stored(() => db.execute<{ id: string }>(sql`
    WITH removed AS (
      DELETE FROM admin_passkeys WHERE id = ${input.passkeyId}::uuid AND user_id = ${input.userId}::uuid
      RETURNING id, name, backed_up, created_at, last_used_at
    ), audited AS (
      INSERT INTO audit_logs (actor_user_id, actor_role, entity_type, entity_id, action, before_json, ip_address, user_agent)
      SELECT ${input.userId}::uuid, 'admin', ${AUDIT_ENTITY}, r.id, 'admin_passkey_removed',
        jsonb_build_object('name', r.name, 'synced', r.backed_up, 'createdAt', r.created_at, 'lastUsedAt', r.last_used_at),
        ${origin.ip}::inet, ${origin.userAgent}::text
      FROM removed r
    ) SELECT id FROM removed
  `));
  return result.rows.length > 0;
}
