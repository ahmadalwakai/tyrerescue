import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings } from '@/lib/db/schema';
import { authorizeCustomerBooking } from '@/lib/customer-booking-access';
import { bookingCustomerInvoiceResponse } from '@/lib/invoices/booking-customer-invoice-response';
import { checkRateLimit } from '@/lib/security/rate-limit';
import { getClientIp } from '@/lib/security/request-meta';

/**
 * The invoice PDF for a booking made without an account (the location link,
 * a payment link): the booking's signed access link or cookie is the key, as
 * for its success and tracking pages. A reference alone is guessable and
 * opens nothing.
 */
export async function GET(request: Request, props: { params: Promise<{ ref: string }> }) {
  const ip = getClientIp(request);
  const limited = await checkRateLimit(`customer-booking-invoice:${ip}`, { limit: 30, windowMs: 10 * 60_000 });
  if (!limited.ok) {
    return NextResponse.json({ error: 'Too many requests. Please try again shortly.' }, { status: 429 });
  }

  const { ref } = await props.params;
  const refNumber = ref.trim().toUpperCase();
  if (!refNumber || refNumber.length > 40) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
  }

  const [booking] = await db
    .select({ id: bookings.id, refNumber: bookings.refNumber, userId: bookings.userId })
    .from(bookings)
    .where(eq(bookings.refNumber, refNumber))
    .limit(1);
  if (!booking || !(await authorizeCustomerBooking(request, booking, { allowLinkScope: true }).catch(() => false))) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
  }

  return bookingCustomerInvoiceResponse(and(eq(bookings.id, booking.id), eq(bookings.refNumber, booking.refNumber)), 'customer-link', { showPhone: false });
}
