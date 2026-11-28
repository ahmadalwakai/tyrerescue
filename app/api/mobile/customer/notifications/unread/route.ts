import { NextResponse } from 'next/server';
import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { bookings } from '@/lib/db/schema';
import { getCustomerMobileUser } from '../../_lib';
import { verifyCustomerBookingAccessToken } from '@/lib/customer-booking-access';
import { getCustomerAccountBadge, getCustomerBookingBadge } from '@/lib/notifications/customer-notification-badge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };
const response = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });

export async function GET(request: Request) {
  try {
    const ref = new URL(request.url).searchParams.get('ref')?.trim().toUpperCase();
    const user = await getCustomerMobileUser(request);
    // Signed-in refreshes use their account only; a supplied guest proof cannot
    // widen this total to another customer's bookings.
    if (!ref) {
      if (!user) return response({ error: 'Sign in or provide your booking access.' }, 401);
      return response({ unreadCount: await getCustomerAccountBadge(user.id), scope: 'account' });
    }
    if (!/^[A-Z0-9-]{3,30}$/.test(ref)) return response({ error: 'Invalid booking reference' }, 400);
    const [booking] = await db.select({ id: bookings.id, refNumber: bookings.refNumber, userId: bookings.userId })
      .from(bookings).where(eq(sql`upper(${bookings.refNumber})`, ref)).limit(1);
    const ownerId = user && booking?.userId === user.id ? user.id : null;
    const capability = request.headers.get('X-Booking-Access')?.trim();
    if (!booking || (!ownerId && (!capability || !await verifyCustomerBookingAccessToken(capability, booking)))) {
      return response({ error: 'Booking access is required' }, 403);
    }
    return response({ unreadCount: await getCustomerBookingBadge(booking.id, ownerId), scope: 'booking' });
  } catch {
    return response({ error: 'Unable to refresh notifications. Please try again.' }, 503);
  }
}
