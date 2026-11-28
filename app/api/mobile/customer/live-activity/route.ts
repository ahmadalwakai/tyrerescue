import { after, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db';
import { bookings } from '@/lib/db/schema';
import { authorizeCustomerBooking } from '@/lib/customer-booking-access';
import { checkRateLimit, getClientIp, rateLimitedResponse } from '@/lib/security';
import { customerLiveActivitiesConfigured } from '@/lib/live-activities/apns';
import { dispatchCustomerLiveActivity } from '@/lib/live-activities/dispatch';
import { registerCustomerLiveActivity, revokeCustomerLiveActivity } from '@/lib/live-activities/store';
import { getCustomerMobileUser } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const response = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const tokenSchema = z.object({ activityId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9-]+$/), pushToken: z.string().regex(/^[a-f0-9]{64,512}$/i) });
const registrationSchema = tokenSchema.extend({ refNumber: z.string().trim().min(3).max(30), environment: z.enum(['production', 'sandbox']) }).strict();

export async function GET() { return response({ available: customerLiveActivitiesConfigured() }); }

export async function POST(request: Request) {
  const limited = await checkRateLimit(`register:live-activity:${getClientIp(request)}`, { limit: 30, windowMs: 60_000 });
  if (!limited.ok) return rateLimitedResponse(limited);
  try {
    const input = registrationSchema.safeParse(await request.json());
    if (!input.success) return response({ error: 'Invalid Live Activity request.' }, 400);
    const user = await getCustomerMobileUser(request);
    if (request.headers.get('authorization') && !user) return response({ error: 'Unauthorized' }, 401);
    const [booking] = await db.select({ id: bookings.id, refNumber: bookings.refNumber, userId: bookings.userId, status: bookings.status })
      .from(bookings).where(eq(bookings.refNumber, input.data.refNumber.toUpperCase())).limit(1);
    if (!booking || !await authorizeCustomerBooking(request, booking)) return response({ error: 'Open your own booking to enable Lock Screen updates.' }, 403);
    if (!['en_route', 'arrived', 'in_progress'].includes(booking.status)) return response({ error: 'Lock Screen updates are available during your rescue.' }, 409);
    if (!customerLiveActivitiesConfigured()) return response({ error: 'Lock Screen updates are not available yet.' }, 503);
    const saved = await registerCustomerLiveActivity({ bookingId: booking.id, ...input.data,
      account: user ? { userId: user.id, sessionVersion: user.customerSessionVersion ?? 0 } : null });
    if (!saved) return response({ error: 'This Live Activity has ended. Start a new one.' }, 409);
    after(() => dispatchCustomerLiveActivity(booking.id));
    return response({ success: true });
  } catch (error) {
    return response({ error: error instanceof SyntaxError ? 'Invalid request.' : 'Unable to enable Lock Screen updates.' }, error instanceof SyntaxError ? 400 : 503);
  }
}

export async function DELETE(request: Request) {
  const limited = await checkRateLimit(`register:live-activity-revoke:${getClientIp(request)}`, { limit: 60, windowMs: 60_000 });
  if (!limited.ok) return rateLimitedResponse(limited);
  try {
    const input = tokenSchema.strict().safeParse(await request.json());
    if (!input.success) return response({ error: 'Invalid Live Activity request.' }, 400);
    await revokeCustomerLiveActivity(input.data.activityId, input.data.pushToken);
    return response({ success: true });
  } catch { return response({ error: 'Unable to stop Lock Screen updates.' }, 503); }
}
