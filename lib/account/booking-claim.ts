import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';

/**
 * "Create account in one tap" for a booking made without an account.
 *
 * The booking page asks for an email; we send a link carrying this signed
 * claim. The booking joins an account only when the owner of that email
 * completes the link (sets a password for a new account, or signs in to the
 * one they have). A mistyped email therefore never shows a stranger the
 * booking, and no user row exists until the link is used.
 *
 * The token is a different credential from the booking access link
 * (lib/customer-booking-access.ts): its own purpose and audience, so neither
 * can stand in for the other.
 *
 * Two modes, signed into the token:
 * - 'booking': the booking has a real email and the link went there. Owning
 *   that inbox is the proof.
 * - 'typed': the booking only has a placeholder email (a phone or location
 *   link booking), so the customer typed one. A typo, or whoever holds a
 *   forwarded booking link, could send it to a stranger, so completing it
 *   also needs the mobile number the booking was made with. A booking made
 *   with no real number either (the staff app's placeholder) asks for one
 *   next to the email. The token carries only a keyed digest of that number
 *   (`ph`), never the number: anyone holding a JWT can read its payload, so a
 *   stranger who gets the email must not be able to read the number out of
 *   the link. Completing the link needs the number whose digest matches.
 */

const CLAIM_PURPOSE = 'booking_account_claim';
const CLAIM_ISSUER = 'tyrerescue';
const CLAIM_AUDIENCE = 'booking-account-claim';
export const BOOKING_CLAIM_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

export type ClaimMode = 'booking' | 'typed';

export interface BookingClaim {
  bookingId: string;
  refNumber: string;
  /** Lowercased and trimmed. */
  email: string;
  mode: ClaimMode;
  /**
   * 'typed' only: keyed digest of the mobile number the customer gave with
   * the email, for a booking that has no real number. Completing the link
   * must give a number with the same digest (see claimPhoneDigestMatches).
   */
  phoneDigest?: string;
}

/** What signing takes: the number itself, which only its digest leaves. */
export interface BookingClaimInput extends Omit<BookingClaim, 'phoneDigest'> {
  phone?: string;
}

/** Longest phone text accepted with the email. */
const MAX_CLAIM_PHONE_LENGTH = 32;

/** users.phone is varchar(20). */
const MAX_ACCOUNT_PHONE_LENGTH = 20;

/** Separates phone digests from every other use of the signing secret. */
const CLAIM_PHONE_DIGEST_CONTEXT = 'tyrerescue:booking-claim-phone:v1:';

/** A SHA-256 HMAC, base64url without padding. */
const PHONE_DIGEST_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function signingKey() {
  const secret = process.env.CUSTOMER_BOOKING_ACCESS_SECRET
    ?? process.env.NEXTAUTH_SECRET ?? process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error('Booking claim signing is not configured');
  return new TextEncoder().encode(secret);
}

export function normalizeClaimEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizeClaimRef(refNumber: string): string {
  return refNumber.trim().toUpperCase();
}

export async function signBookingClaimToken(input: BookingClaimInput): Promise<string> {
  let phoneDigest: string | null = null;
  if (input.phone !== undefined) {
    if (input.mode !== 'typed') throw new Error('Only a typed claim carries a phone');
    phoneDigest = await claimPhoneDigest(input.phone);
    if (!phoneDigest) throw new Error('Unusable claim phone');
  }
  return new SignJWT({
    purpose: CLAIM_PURPOSE,
    refNumber: normalizeClaimRef(input.refNumber),
    email: normalizeClaimEmail(input.email),
    m: input.mode,
    ...(phoneDigest ? { ph: phoneDigest } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(CLAIM_ISSUER)
    .setAudience(CLAIM_AUDIENCE)
    .setSubject(input.bookingId)
    .setIssuedAt()
    .setExpirationTime(`${BOOKING_CLAIM_LIFETIME_SECONDS}s`)
    .sign(signingKey());
}

/** The claim the token carries, or null for anything not a live claim token of ours. */
export async function verifyBookingClaimToken(token: unknown): Promise<BookingClaim | null> {
  if (typeof token !== 'string' || !token || token.length > 4096) return null;
  try {
    const { payload } = await jwtVerify(token, signingKey(), {
      algorithms: ['HS256'], issuer: CLAIM_ISSUER, audience: CLAIM_AUDIENCE,
    });
    const { sub, refNumber, email, m: mode, ph: phoneDigest, iat, exp } = payload;
    if (payload.purpose !== CLAIM_PURPOSE) return null;
    if (typeof sub !== 'string' || !sub) return null;
    if (typeof refNumber !== 'string' || !refNumber || refNumber !== normalizeClaimRef(refNumber)) return null;
    if (typeof email !== 'string' || !email || email !== normalizeClaimEmail(email)) return null;
    if (mode !== 'booking' && mode !== 'typed') return null;
    if (typeof iat !== 'number' || typeof exp !== 'number' || exp <= iat) return null;
    if (exp - iat > BOOKING_CLAIM_LIFETIME_SECONDS) return null;
    // A readable number is never accepted in a link.
    if (payload.p !== undefined) return null;
    if (phoneDigest === undefined) return { bookingId: sub, refNumber, email, mode };
    if (mode !== 'typed' || typeof phoneDigest !== 'string' || !PHONE_DIGEST_PATTERN.test(phoneDigest)) return null;
    return { bookingId: sub, refNumber, email, mode, phoneDigest };
  } catch {
    return null;
  }
}

/** "sam.smith@gmail.com" -> "sa***@gmail.com": enough to spot a typo, not to read the address. */
export function maskEmail(email: string): string {
  const normalized = normalizeClaimEmail(email);
  const at = normalized.lastIndexOf('@');
  if (at <= 0) return '***';
  const local = normalized.slice(0, at);
  const shown = local.length > 2 ? local.slice(0, 2) : local.slice(0, 1);
  return `${shown}***${normalized.slice(at)}`;
}

/** Names staff put in when they did not take one, and anything that is not a name. */
const PLACEHOLDER_NAMES = new Set([
  'walk-in', 'walk-in customer', 'walkin', 'walk in', 'walk in customer',
  'customer', 'unknown', 'guest', 'n/a', 'na',
]);

/** The booking's name, ready to prefill the account form, or '' for a placeholder. */
export function claimNamePrefill(customerName: string | null | undefined): string {
  const name = (customerName ?? '').trim().replace(/\s+/g, ' ');
  if (!name || PLACEHOLDER_NAMES.has(name.toLowerCase()) || /\d/.test(name)) return '';
  return name;
}

// Same rules as /api/auth/register.
export const claimNameSchema = z.string().trim().min(2, 'Name must be at least 2 characters').max(255, 'Name is too long');
export const claimPasswordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(200, 'Password is too long')
  .regex(/[A-Z]/, 'Password must contain an uppercase letter')
  .regex(/[a-z]/, 'Password must contain a lowercase letter')
  .regex(/[0-9]/, 'Password must contain a number');

/**
 * A UK phone number reduced to what identifies it: digits only, +44 / 0044
 * read as 0, then the last 10 digits (the whole number when shorter). Null
 * when too short to be a phone number, or all zeros: the staff app saves
 * "0000000000" when the customer's number was not taken.
 */
export function claimPhoneKey(phone: string | null | undefined): string | null {
  let digits = (phone ?? '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('44')) digits = `0${digits.slice(2)}`;
  if (digits.length < 7 || /^0+$/.test(digits)) return null;
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** A typed mobile number fit to sign into a claim, or null. */
export function claimPhoneInput(phone: unknown): string | null {
  if (typeof phone !== 'string') return null;
  const trimmed = phone.trim();
  return trimmed.length <= MAX_CLAIM_PHONE_LENGTH && hasUsableClaimPhone(trimmed) ? trimmed : null;
}

/**
 * Keyed digest of what identifies a phone number (claimPhoneKey), or null for
 * a number that is not usable. Needs the server secret, so a link's digest
 * cannot be turned back into the number by trying every number.
 */
export async function claimPhoneDigest(phone: string | null | undefined): Promise<string | null> {
  const key = claimPhoneKey(phone);
  if (!key) return null;
  const hmacKey = await crypto.subtle.importKey('raw', signingKey(), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(CLAIM_PHONE_DIGEST_CONTEXT + key)));
  let binary = '';
  for (const byte of mac) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The number typed when completing the link is the one given with the email. */
export async function claimPhoneDigestMatches(typed: string | null | undefined, phoneDigest: string): Promise<boolean> {
  const digest = await claimPhoneDigest(typed);
  if (!digest || digest.length !== phoneDigest.length) return false;
  let diff = 0;
  for (let i = 0; i < digest.length; i += 1) diff |= digest.charCodeAt(i) ^ phoneDigest.charCodeAt(i);
  return diff === 0;
}

/**
 * The phone a new account keeps: as written when it fits the column, else
 * without spaces and brackets, else none. Never the all-zeros placeholder.
 */
export function claimAccountPhone(phone: string | null | undefined): string | null {
  if (!hasUsableClaimPhone(phone)) return null;
  const trimmed = (phone ?? '').trim();
  if (trimmed.length <= MAX_ACCOUNT_PHONE_LENGTH) return trimmed;
  const compact = trimmed.replace(/[^\d+]/g, '');
  return compact.length <= MAX_ACCOUNT_PHONE_LENGTH ? compact : null;
}

/** Whether a booking's phone is good enough to check a 'typed' claim against. */
export function hasUsableClaimPhone(phone: string | null | undefined): boolean {
  return claimPhoneKey(phone) !== null;
}

/** The number the claimer typed is the booking's own. */
export function claimPhoneMatches(typed: string | null | undefined, bookingPhone: string | null | undefined): boolean {
  const a = claimPhoneKey(typed);
  const b = claimPhoneKey(bookingPhone);
  return a !== null && b !== null && a === b;
}

/** Statuses that never get an account link: the job is off. */
export const CLAIM_CLOSED_STATUSES: ReadonlySet<string> = new Set(['cancelled', 'cancelled_refund_pending', 'refunded']);

export const CLAIM_SUPPORT_PHONE = '0333 015 2519';
