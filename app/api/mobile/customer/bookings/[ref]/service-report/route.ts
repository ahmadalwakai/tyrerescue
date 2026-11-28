import { NextResponse } from 'next/server';
import { authorizeCustomerBooking } from '@/lib/customer-booking-access';
import { buildCustomerServiceReport, customerServiceFeedbackSchema, findServiceReportBooking,
  saveCustomerServiceFeedback } from '@/lib/customer-service-report';
import { checkRateLimit, getClientIp, rateLimitedResponse } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };
const response = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });
type Context = { params: Promise<{ ref: string }> };

async function authorizedBooking(request: Request, context: Context) {
  const { ref } = await context.params;
  if (ref.trim().length > 30) return null;
  const booking = await findServiceReportBooking(ref.trim().toUpperCase());
  // Shared tracking links carry no service-report or feedback authority.
  return booking && await authorizeCustomerBooking(request, booking) ? booking : null;
}

export async function GET(request: Request, context: Context) {
  try {
    const booking = await authorizedBooking(request, context);
    if (!booking) return response({ error: 'Sign in to the booking account or open your secure booking confirmation.' }, 403);
    if (booking.status !== 'completed') return response({ error: 'Your service report will be available when the job is completed.' }, 409);
    return response(await buildCustomerServiceReport(booking));
  } catch {
    return response({ error: 'Unable to load your service report. Please try again.' }, 503);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const booking = await authorizedBooking(request, context);
    if (!booking) return response({ error: 'Sign in to the booking account or open your secure booking confirmation.' }, 403);
    if (booking.status !== 'completed') return response({ error: 'You can rate this service after the job is completed.' }, 409);
    let body: unknown;
    try { body = await request.json(); } catch { return response({ error: 'Choose a rating from 1 to 5 and an optional comment.' }, 400); }
    const parsed = customerServiceFeedbackSchema.safeParse(body);
    if (!parsed.success) return response({ error: 'Choose a rating from 1 to 5 and keep your comment within 1,000 characters.' }, 400);
    const limit = await checkRateLimit(`customer-service-feedback:${getClientIp(request)}:${booking.id}`, { limit: 10, windowMs: 60_000 });
    if (!limit.ok) {
      const limited = rateLimitedResponse(limit);
      Object.entries(headers).forEach(([key, value]) => limited.headers.set(key, value));
      return limited;
    }
    const feedback = await saveCustomerServiceFeedback(booking.id, parsed.data);
    if (!feedback) return response({ error: 'This booking is no longer available for feedback.' }, 409);
    return response({ success: true, feedback });
  } catch {
    return response({ error: 'Unable to save your feedback. Please try again.' }, 503);
  }
}
