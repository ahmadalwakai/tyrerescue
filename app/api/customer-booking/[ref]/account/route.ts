import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings } from '@/lib/db/schema';
import { authorizeCustomerBooking } from '@/lib/customer-booking-access';
import { getBrandBySourceApp, getOutboundUrl } from '@/lib/config/site';
import { createNotificationAndSend } from '@/lib/email/resend';
import { validateRecipientEmail } from '@/lib/email/validate-recipient';
import { bookingAccountClaim } from '@/lib/email/templates/booking-account-claim';
import {
  CLAIM_CLOSED_STATUSES, CLAIM_SUPPORT_PHONE, claimPhoneInput, hasUsableClaimPhone, maskEmail, normalizeClaimRef, signBookingClaimToken,
  type ClaimMode,
} from '@/lib/account/booking-claim';
import { findAccountByEmail } from '@/lib/account/booking-claim-store';
import { checkRateLimit, getClientIp, logSecurityRejection, RATE_LIMITS, rateLimitedResponse } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ROUTE = '/api/customer-booking/[ref]/account';

const notFound = () => NextResponse.json({ error: 'Booking not found', code: 'NOT_FOUND' }, { status: 404 });

/**
 * POST /api/customer-booking/[ref]/account  { email?: string, phone?: string }
 *
 * "Create account" for a booking made without one. Emails a link; the booking
 * joins an account only when that link is completed, never here. The answer
 * is the same whether or not an account already uses the address.
 *
 * - The booking has a real email: the link always goes there, whatever the
 *   body says. Anyone holding the booking link can only mail its own customer.
 * - The booking has the placeholder email (phone and location-link bookings):
 *   the typed address is used, and completing the link will also need the
 *   booking's mobile number, so a typo cannot hand the booking to a stranger.
 * - The booking has neither (the staff app saved placeholders): the customer
 *   gives an email and a mobile number together. The number is signed into
 *   the link and completing it needs the same number. `needsPhone: true` on
 *   an INVALID_EMAIL / INVALID_PHONE answer tells the page to ask for both.
 */
export async function POST(request: Request, props: { params: Promise<{ ref: string }> }) {
  const { ref } = await props.params;
  const refNumber = normalizeClaimRef(ref ?? '');
  if (!refNumber || refNumber.length > 40) return notFound();

  const ip = getClientIp(request);
  const limited = await checkRateLimit(`bookingAccountLink:${ip}:${refNumber}`, RATE_LIMITS.bookingAccountLink);
  if (!limited.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: ROUTE, status: 429, routeKey: 'bookingAccountLink' });
    return rateLimitedResponse(limited);
  }

  try {
    const body: unknown = await request.json().catch(() => null);
    const requestedEmail = body && typeof body === 'object' ? (body as { email?: unknown }).email : undefined;
    const requestedPhone = body && typeof body === 'object' ? (body as { phone?: unknown }).phone : undefined;

    const [booking] = await db
      .select({
        id: bookings.id, refNumber: bookings.refNumber, userId: bookings.userId, status: bookings.status,
        customerEmail: bookings.customerEmail, customerPhone: bookings.customerPhone, sourceApp: bookings.sourceApp,
      })
      .from(bookings)
      .where(eq(bookings.refNumber, refNumber))
      .limit(1);
    // A reference is guessable: an unknown one and one the caller may not see
    // get the same answer.
    if (!booking || !(await authorizeCustomerBooking(request, booking, { allowLinkScope: true }).catch(() => false))) return notFound();

    if (booking.userId) {
      return NextResponse.json({ error: 'This booking is already in an account.', code: 'ALREADY_LINKED' }, { status: 409 });
    }
    if (CLAIM_CLOSED_STATUSES.has(booking.status)) {
      return NextResponse.json({ error: 'This booking was cancelled, so it cannot be added to an account.', code: 'NOT_AVAILABLE' }, { status: 409 });
    }

    const bookingEmail = validateRecipientEmail(booking.customerEmail);
    let email: string;
    let mode: ClaimMode;
    let phone: string | undefined;
    if (bookingEmail.ok) {
      email = bookingEmail.email;
      mode = 'booking';
    } else {
      const needsPhone = !hasUsableClaimPhone(booking.customerPhone);
      const typed = validateRecipientEmail(requestedEmail);
      if (!typed.ok || typed.email.length > 255) {
        return NextResponse.json({ error: 'Enter a valid email address.', code: 'INVALID_EMAIL', needsPhone }, { status: 400 });
      }
      if (needsPhone) {
        const typedPhone = claimPhoneInput(requestedPhone);
        if (!typedPhone) {
          return NextResponse.json({ error: 'Enter your mobile number.', code: 'INVALID_PHONE', needsPhone }, { status: 400 });
        }
        phone = typedPhone;
      }
      email = typed.email;
      mode = 'typed';
    }

    const perBooking = await checkRateLimit(`bookingAccountLinkBooking:${booking.id}`, RATE_LIMITS.bookingAccountLinkBooking);
    if (!perBooking.ok) {
      logSecurityRejection({ req: request, reason: 'rate_limited', route: ROUTE, status: 429, routeKey: 'bookingAccountLinkBooking' });
      return rateLimitedResponse(perBooking);
    }

    // Decides the wording only. The reply below never depends on it.
    const account = await findAccountByEmail(email);
    const token = await signBookingClaimToken({ bookingId: booking.id, refNumber: booking.refNumber, email, mode, phone });
    const claimUrl = `${getOutboundUrl(booking.sourceApp)}/account/claim?token=${encodeURIComponent(token)}`;
    const message = bookingAccountClaim({
      variant: account ? 'existing' : 'new',
      needsPhone: mode === 'typed',
      refNumber: booking.refNumber,
      claimUrl,
      accountSiteName: getBrandBySourceApp(booking.sourceApp).name,
      sourceApp: booking.sourceApp,
    });

    const sent = await createNotificationAndSend({
      to: email, subject: message.subject, html: message.html, sender: message.sender,
      type: 'booking-account-claim', bookingId: booking.id,
    }).catch((error: unknown) => {
      console.error('[customer-booking:account] email failed:', error);
      return null;
    });
    if (!sent || (!sent.success && sent.mayHaveSent !== true)) {
      return NextResponse.json({
        error: `We could not send the email just now. Please try again, or call us on ${CLAIM_SUPPORT_PHONE}.`,
        code: 'EMAIL_FAILED',
      }, { status: 502 });
    }

    return NextResponse.json({ sent: true, email: maskEmail(email) });
  } catch (error) {
    console.error('[customer-booking:account] error:', error);
    return NextResponse.json({ error: `Something went wrong. Please call us on ${CLAIM_SUPPORT_PHONE}.`, code: 'SERVER_ERROR' }, { status: 500 });
  }
}
