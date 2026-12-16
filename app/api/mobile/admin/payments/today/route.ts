import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { normalizeProjectSourceApp } from '@/lib/integrations/project-sources';
import { getCollectedForWindow } from '@/lib/payments/payment-summary';
import { isRouteDate, londonDayRange, londonToday } from '@/lib/routes/day-routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Authorization, Cookie' };

/**
 * Money that reached us on one London day (today by default): card and link
 * payments, deposits and cash, less refunds paid out that day. The
 * Assisted Chat header shows it in red under the bell.
 */
export async function GET(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();

  const url = new URL(request.url);
  const date = url.searchParams.get('date') ?? londonToday();
  if (!isRouteDate(date)) {
    return NextResponse.json({ error: 'date must be YYYY-MM-DD' }, { status: 400, headers });
  }
  const source = normalizeProjectSourceApp(url.searchParams.get('sourceApp'));
  const sourceApp = source && source !== 'all' ? source : null;
  const { from, to } = londonDayRange(date);

  try {
    const day = await getCollectedForWindow(from, to, sourceApp);
    return NextResponse.json({
      date,
      sourceApp,
      currency: 'gbp',
      netPence: day.netPence,
      collectedPence: day.collectedPence,
      refundedPence: day.refundedPence,
      payments: day.payments,
      bookings: day.bookings,
      serverTime: new Date().toISOString(),
    }, { headers });
  } catch {
    console.error('[payments/today] The day total could not be read.');
    return NextResponse.json({ error: 'The day total is temporarily unavailable.' }, { status: 503, headers });
  }
}
