import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings, users } from '@/lib/db/schema';
import { claimNamePrefill, type BookingClaim } from './booking-claim';

/**
 * Database side of the booking account link. Every write attaches the booking
 * with `user_id IS NULL` in the same statement, so a booking already in an
 * account is never moved, and a new account is created in the same statement
 * as the attach, so two claims (or a register in between) can never leave two
 * users for one email: the users.email unique constraint decides.
 */

export interface ClaimBooking {
  id: string;
  refNumber: string;
  userId: string | null;
  customerName: string;
  customerPhone: string;
}

export interface ClaimAccount {
  id: string;
  role: string;
  emailVerified: boolean | null;
  customerSuspendedAt: Date | null;
}

export async function findClaimBooking(claim: BookingClaim): Promise<ClaimBooking | null> {
  const [booking] = await db
    .select({
      id: bookings.id, refNumber: bookings.refNumber, userId: bookings.userId,
      customerName: bookings.customerName, customerPhone: bookings.customerPhone,
    })
    .from(bookings)
    .where(eq(bookings.id, claim.bookingId))
    .limit(1);
  if (!booking || booking.refNumber.trim().toUpperCase() !== claim.refNumber) return null;
  return booking;
}

/** The account already using this email, whatever its letter case. */
export async function findAccountByEmail(email: string): Promise<ClaimAccount | null> {
  const [account] = await db
    .select({ id: users.id, role: users.role, emailVerified: users.emailVerified, customerSuspendedAt: users.customerSuspendedAt })
    .from(users)
    .where(sql`lower(${users.email}) = ${email.trim().toLowerCase()}`)
    .limit(1);
  return account ?? null;
}

export type CreateAndAttachResult =
  | { ok: true; userId: string }
  | { ok: false; reason: 'NOT_FOUND' | 'ALREADY_LINKED' | 'ACCOUNT_EXISTS' };

/**
 * New account for the claim's email, attached to the booking, in one
 * statement. Nothing is written unless the booking is still in no account and
 * no account uses the email. The email was proven by the link, so the account
 * starts verified. The caller picks the account's phone (claimAccountPhone)
 * and has already checked the claimer's number for a 'typed' claim.
 */
export async function createAccountAndAttach(
  claim: BookingClaim,
  input: { name: string; passwordHash: string; phone: string | null },
): Promise<CreateAndAttachResult> {
  const result = await db.execute<{ id: string }>(sql`
    WITH target AS MATERIALIZED (
      SELECT id, ${input.phone}::text AS phone FROM bookings
      WHERE id = ${claim.bookingId}::uuid AND upper(ref_number) = ${claim.refNumber} AND user_id IS NULL
      FOR UPDATE
    ), created AS (
      INSERT INTO users (name, email, password_hash, phone, role, email_verified)
      SELECT ${input.name}, ${claim.email}, ${input.passwordHash}, target.phone, 'customer', true FROM target
      WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = ${claim.email})
      ON CONFLICT (email) DO NOTHING
      RETURNING id
    ), linked AS (
      UPDATE bookings b SET user_id = created.id, updated_at = NOW()
      FROM created, target WHERE b.id = target.id AND b.user_id IS NULL
      RETURNING b.id
    ) SELECT created.id FROM created JOIN linked ON true
  `);
  const userId = result.rows[0]?.id;
  if (userId) return { ok: true, userId };

  // Nothing written: say why, so the page can offer the right next step.
  const booking = await findClaimBooking(claim);
  if (!booking) return { ok: false, reason: 'NOT_FOUND' };
  if (booking.userId) return { ok: false, reason: 'ALREADY_LINKED' };
  return { ok: false, reason: 'ACCOUNT_EXISTS' };
}

/**
 * Attach the booking to the signed-in customer whose account uses the claim's
 * email. The account is re-checked in the same statement (still that email,
 * still a customer, not suspended, same session generation).
 */
export async function attachToExistingAccount(
  claim: BookingClaim,
  account: { userId: string; sessionVersion: number },
): Promise<boolean> {
  const result = await db.execute<{ id: string }>(sql`
    UPDATE bookings SET user_id = ${account.userId}::uuid, updated_at = NOW()
    WHERE id = ${claim.bookingId}::uuid AND upper(ref_number) = ${claim.refNumber} AND user_id IS NULL
      AND EXISTS (
        SELECT 1 FROM users u WHERE u.id = ${account.userId}::uuid AND lower(u.email) = ${claim.email}
          AND u.role = 'customer' AND u.customer_suspended_at IS NULL
          AND u.customer_session_version = ${account.sessionVersion}
      )
    RETURNING id
  `);
  return result.rows.length > 0;
}

export type ClaimView =
  | { kind: 'invalid' }
  | { kind: 'linked_elsewhere'; refNumber: string }
  | { kind: 'already_yours'; refNumber: string }
  | { kind: 'create'; refNumber: string; email: string; namePrefill: string; signedInEmail: string | null; needsPhone: boolean }
  | { kind: 'sign_in'; refNumber: string; email: string }
  | { kind: 'unverified'; refNumber: string; email: string }
  | { kind: 'confirm'; refNumber: string; email: string; needsPhone: boolean }
  | { kind: 'wrong_account'; refNumber: string; email: string; signedInEmail: string }
  | { kind: 'unavailable'; refNumber: string };

export interface ClaimViewer {
  id: string;
  email: string;
  role: string;
}

/** What the claim page shows for a verified claim and whoever is signed in. */
export async function resolveClaimView(claim: BookingClaim | null, viewer: ClaimViewer | null): Promise<ClaimView> {
  if (!claim) return { kind: 'invalid' };
  const booking = await findClaimBooking(claim);
  if (!booking) return { kind: 'invalid' };
  const { refNumber } = booking;

  if (booking.userId) {
    return viewer?.id === booking.userId ? { kind: 'already_yours', refNumber } : { kind: 'linked_elsewhere', refNumber };
  }

  // A typed address may not be the customer's: show nothing of theirs and
  // ask for the booking's mobile number before anything is written.
  const needsPhone = claim.mode === 'typed';
  const account = await findAccountByEmail(claim.email);
  if (!account) {
    return {
      kind: 'create', refNumber, email: claim.email,
      namePrefill: needsPhone ? '' : claimNamePrefill(booking.customerName),
      signedInEmail: viewer?.email ?? null, needsPhone,
    };
  }
  if (account.role !== 'customer' || account.customerSuspendedAt) return { kind: 'unavailable', refNumber };
  if (viewer?.id === account.id) return { kind: 'confirm', refNumber, email: claim.email, needsPhone };
  if (viewer) return { kind: 'wrong_account', refNumber, email: claim.email, signedInEmail: viewer.email };
  if (account.emailVerified !== true) return { kind: 'unverified', refNumber, email: claim.email };
  return { kind: 'sign_in', refNumber, email: claim.email };
}
