import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { canReadBonlineCalls, getBonlineConfig } from '@/lib/bonline/config';
import { readDailyCallers } from '@/lib/calls/daily-callers';
import { isRouteDate, londonDayRange, londonToday } from '@/lib/routes/day-routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Authorization, Cookie' };

/** The day's callers in order: bOnline rings, and numbers sent a location link from another line. */
export async function GET(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  const date = new URL(request.url).searchParams.get('date') ?? londonToday();
  if (!isRouteDate(date)) {
    return NextResponse.json({ error: 'date must be YYYY-MM-DD' }, { status: 400, headers });
  }
  const config = getBonlineConfig();
  const bonlineScope = config && canReadBonlineCalls(config, user.id) ? config.scope : null;
  const { from, to } = londonDayRange(date);
  try {
    const day = await readDailyCallers(from, to, bonlineScope);
    return NextResponse.json({ date, today: londonToday(), bonlineEnabled: Boolean(bonlineScope), ...day }, { headers });
  } catch {
    console.error('[daily-callers] The day\'s callers could not be read.');
    return NextResponse.json({ error: 'Today\'s callers are temporarily unavailable.' }, { status: 503, headers });
  }
}
