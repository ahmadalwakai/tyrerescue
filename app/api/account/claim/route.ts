import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authMobile } from '@/lib/auth';
import { hashPassword } from '@/lib/password-hashing';
import {
  CLAIM_SUPPORT_PHONE, claimAccountPhone, claimNameSchema, claimPasswordSchema, claimPhoneDigestMatches, claimPhoneMatches,
  verifyBookingClaimToken,
} from '@/lib/account/booking-claim';
import { attachToExistingAccount, createAccountAndAttach, findClaimBooking } from '@/lib/account/booking-claim-store';
import { looksMachineMadeName, MACHINE_NAME_MESSAGE } from '@/lib/security/signup-abuse';
import { checkRateLimit, getClientIp, logSecurityRejection, RATE_LIMITS, rateLimitedResponse } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ROUTE = '/api/account/claim';

const bodySchema = z.object({
  token: z.string().min(1).max(4096),
  name: z.string().max(255).optional(),
  password: z.string().max(200).optional(),
  phone: z.string().max(40).optional(),
});

const fail = (status: number, code: string, error: string) => NextResponse.json({ error, code }, { status });

const invalidLink = () => fail(400, 'INVALID_TOKEN',
  `This link has expired or is not valid. Ask for a new one from your booking page, or call us on ${CLAIM_SUPPORT_PHONE}.`);
const alreadyLinked = () => fail(409, 'ALREADY_LINKED',
  `This booking is already in another account. If that is not right, call us on ${CLAIM_SUPPORT_PHONE}.`);

/**
 * POST /api/account/claim
 *
 * Completes a "create account" link (lib/account/booking-claim.ts).
 * - { token, name, password }: no account uses the link's email yet. Creates
 *   one (verified: the link proved the email) and attaches the booking.
 * - { token }: an account uses the email. The caller must be signed in to
 *   that very account; the booking is attached to it.
 * A link sent to a typed address (claim mode 'typed') also needs `phone`, the
 * mobile number the booking was made with, on both paths, checked before
 * anything is written. A booking already in an account is never moved.
 */
export async function POST(request: Request) {
  const ip = getClientIp(request);
  const limited = await checkRateLimit(`accountClaim:${ip}`, RATE_LIMITS.accountClaim);
  if (!limited.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: ROUTE, status: 429, routeKey: 'accountClaim' });
    return rateLimitedResponse(limited);
  }

  try {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return invalidLink();
    const { token, name, password, phone } = parsed.data;

    const claim = await verifyBookingClaimToken(token);
    if (!claim) return invalidLink();
    const booking = await findClaimBooking(claim);
    if (!booking) return invalidLink();

    // The typed address may be a typo or someone else's: only the person who
    // booked knows the number. Checked against the booking read just now,
    // before any write.
    // Every try also counts against the booking, so guessing the number from
    // many addresses runs out too.
    if (claim.mode === 'typed') {
      const perBooking = await checkRateLimit(`accountClaimBooking:${booking.id}`, RATE_LIMITS.accountClaimBooking);
      if (!perBooking.ok) {
        logSecurityRejection({ req: request, reason: 'rate_limited', route: ROUTE, status: 429, routeKey: 'accountClaimBooking' });
        return rateLimitedResponse(perBooking);
      }
      // A booking that had no real number: the one given with the email,
      // which the link carries only as a keyed digest.
      const phoneMatches = claim.phoneDigest
        ? await claimPhoneDigestMatches(phone, claim.phoneDigest)
        : claimPhoneMatches(phone, booking.customerPhone);
      if (!phoneMatches) {
        logSecurityRejection({ req: request, reason: 'phone_mismatch', route: ROUTE, status: 400, routeKey: 'accountClaim' });
        return fail(400, 'PHONE_MISMATCH',
          `That mobile number does not match booking ${booking.refNumber}. Enter the number you gave us for this booking, or call us on ${CLAIM_SUPPORT_PHONE}.`);
      }
    }

    if (password !== undefined) {
      if (booking.userId) return alreadyLinked();
      const checkedName = claimNameSchema.safeParse(name ?? '');
      if (!checkedName.success) return fail(400, 'INVALID_INPUT', checkedName.error.issues[0].message);
      if (looksMachineMadeName(checkedName.data)) return fail(400, 'INVALID_INPUT', MACHINE_NAME_MESSAGE);
      const checkedPassword = claimPasswordSchema.safeParse(password);
      if (!checkedPassword.success) return fail(400, 'INVALID_INPUT', checkedPassword.error.issues[0].message);

      const passwordHash = await hashPassword(checkedPassword.data);
      // The number just checked against the link when the booking had none,
      // else the booking's own (never its all-zeros placeholder).
      const accountPhone = claimAccountPhone(claim.phoneDigest ? phone : booking.customerPhone);
      const created = await createAccountAndAttach(claim, { name: checkedName.data, passwordHash, phone: accountPhone });
      if (!created.ok) {
        if (created.reason === 'NOT_FOUND') return invalidLink();
        if (created.reason === 'ALREADY_LINKED') return alreadyLinked();
        return fail(409, 'ACCOUNT_EXISTS', 'An account already uses this email. Sign in to add the booking to it.');
      }
      return NextResponse.json({ linked: true, created: true, refNumber: booking.refNumber, email: claim.email });
    }

    const session = await authMobile(request);
    const user = session?.user;
    if (!user?.id) {
      return fail(401, 'SIGN_IN_REQUIRED', `Sign in to add booking ${booking.refNumber} to your account.`);
    }
    if (booking.userId) {
      if (booking.userId === user.id) {
        return NextResponse.json({ linked: true, created: false, refNumber: booking.refNumber, email: claim.email });
      }
      return alreadyLinked();
    }
    if (user.role !== 'customer' || (user.email ?? '').trim().toLowerCase() !== claim.email) {
      return fail(403, 'WRONG_ACCOUNT', 'This link is for a different account. Sign out, then sign in with the email the link was sent to.');
    }

    const attached = await attachToExistingAccount(claim, { userId: user.id, sessionVersion: user.sessionVersion ?? 0 });
    if (!attached) {
      const now = await findClaimBooking(claim);
      if (now?.userId === user.id) {
        return NextResponse.json({ linked: true, created: false, refNumber: booking.refNumber, email: claim.email });
      }
      if (now?.userId) return alreadyLinked();
      return fail(403, 'WRONG_ACCOUNT', 'Your account changed. Sign in again, then use the link.');
    }
    return NextResponse.json({ linked: true, created: false, refNumber: booking.refNumber, email: claim.email });
  } catch (error) {
    console.error('[account:claim] error:', error);
    return fail(500, 'SERVER_ERROR', `Something went wrong. Please call us on ${CLAIM_SUPPORT_PHONE}.`);
  }
}
