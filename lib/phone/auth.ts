import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { SignJWT, importPKCS8, jwtVerify } from 'jose';
import { PANEL_USER, type PhoneConfig } from './config';

/**
 * Two kinds of token, both made from the Voice application's private key:
 * a short one for our own calls to the Vonage API, and one that lets an admin
 * browser sign in to Vonage as the panel user and ring.
 *
 * And one check: every webhook from Vonage carries a JWT signed with the
 * account signature secret. A request without a valid one is not from Vonage.
 */

let keyCache: { pem: string; key: CryptoKey } | null = null;

async function signingKey(pem: string): Promise<CryptoKey> {
  if (keyCache?.pem === pem) return keyCache.key;
  const key = await importPKCS8(pem, 'RS256');
  keyCache = { pem, key };
  return key;
}

async function sign(config: PhoneConfig, ttlSeconds: number, claims: Record<string, unknown>, subject?: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({ application_id: config.applicationId, ...claims })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuedAt(now)
    .setJti(randomUUID())
    .setExpirationTime(now + ttlSeconds);
  if (subject) jwt.setSubject(subject);
  return jwt.sign(await signingKey(config.privateKey));
}

/** For our server's calls to the Voice API. */
export function createAppJwt(config: PhoneConfig, ttlSeconds = 300): Promise<string> {
  return sign(config, ttlSeconds, {});
}

/** What the panel user may do: its own calls and nothing account-wide. */
const PANEL_ACL = {
  paths: {
    '/*/users/**': {},
    '/*/conversations/**': {},
    '/*/sessions/**': {},
    '/*/devices/**': {},
    '/*/media/**': {},
    '/*/knocking/**': {},
    '/*/legs/**': {},
  },
};

/**
 * The panel is one shared Vonage user, so Vonage cannot tell which admin is
 * behind it. Its token is short and the browser renews it through the session
 * route, which checks the admin: a signed-out or suspended admin's browser
 * leaves the line within this time.
 */
export const PANEL_TOKEN_TTL_SECONDS = 15 * 60;

/** Each admin in Assisted Chat is their own Vonage user, so we know who answered. */
const STAFF_USER_PREFIX = 'staff-';

export function staffUserName(userId: string): string {
  return `${STAFF_USER_PREFIX}${userId.toLowerCase()}`;
}

/** The admin's user id behind a Vonage user name, or null for anyone else. */
export function staffUserId(name: string | null | undefined): string | null {
  const match = /^staff-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(name ?? '');
  return match ? match[1] : null;
}

export const STAFF_TOKEN_TTL_SECONDS = 60 * 60;

/** Signs an admin's iPhone in to Vonage as that admin, for an hour (it signs in afresh per call). */
export function createStaffUserJwt(config: PhoneConfig, userId: string, ttlSeconds = STAFF_TOKEN_TTL_SECONDS): Promise<string> {
  return sign(config, ttlSeconds, { acl: PANEL_ACL }, staffUserName(userId));
}

/** Signs an admin browser in to Vonage as the panel user, for a quarter of an hour (it renews before then). */
export function createPanelUserJwt(config: PhoneConfig, ttlSeconds = PANEL_TOKEN_TTL_SECONDS): Promise<string> {
  return sign(config, ttlSeconds, { acl: PANEL_ACL }, PANEL_USER);
}

export type WebhookCheck = 'ok' | 'missing' | 'invalid';

function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a.toLowerCase(), 'utf8');
  const right = Buffer.from(b.toLowerCase(), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Checks the token Vonage sends when it opens a WebSocket to us (the connect
 * endpoint's authorization "vonage"): the same HS256 signature as a webhook,
 * issued in the last 15 minutes, for our application. An upgrade has no body.
 */
export async function verifyVonageSocket(
  config: Pick<PhoneConfig, 'signatureSecret' | 'applicationId'>,
  authorization: string | null,
): Promise<WebhookCheck> {
  const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? '');
  if (!match) return 'missing';
  try {
    const { payload } = await jwtVerify(match[1], new TextEncoder().encode(config.signatureSecret), {
      algorithms: ['HS256'],
      maxTokenAge: '15m',
      clockTolerance: 60,
    });
    if (payload.application_id !== undefined && payload.application_id !== config.applicationId) return 'invalid';
    return 'ok';
  } catch {
    return 'invalid';
  }
}

/**
 * Checks Vonage's signature on a webhook: HS256 with the signature secret,
 * issued in the last 15 minutes, for our application, over this exact body.
 */
export async function verifyVonageWebhook(
  config: Pick<PhoneConfig, 'signatureSecret' | 'applicationId'>,
  authorization: string | null,
  rawBody: string,
): Promise<WebhookCheck> {
  const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? '');
  if (!match) return 'missing';
  try {
    const { payload } = await jwtVerify(match[1], new TextEncoder().encode(config.signatureSecret), {
      algorithms: ['HS256'],
      maxTokenAge: '15m',
      clockTolerance: 60,
    });
    if (payload.application_id !== undefined && payload.application_id !== config.applicationId) return 'invalid';
    // Every webhook of ours is a POST with a body, so the token must vouch for it.
    const hash = typeof payload.payload_hash === 'string' ? payload.payload_hash : null;
    if (!hash || !sameHex(hash, createHash('sha256').update(rawBody).digest('hex'))) return 'invalid';
    return 'ok';
  } catch {
    return 'invalid';
  }
}
