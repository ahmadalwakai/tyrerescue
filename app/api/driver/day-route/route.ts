import { NextResponse } from 'next/server';
import { requireDriverMobile } from '@/lib/auth';
import { loadDriverRoute, londonToday } from '@/lib/routes/day-routes';
import { routeErrorResponse } from '@/lib/routes/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The signed-in driver's assigned route for a London day (default today), in the admin's order. */
export async function GET(request: Request) {
  let driverId: string;
  try {
    ({ driverId } = await requireDriverMobile(request));
  } catch (error) {
    if (error instanceof Error && error.message.includes('Forbidden')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const date = new URL(request.url).searchParams.get('date') || londonToday();
    return NextResponse.json(await loadDriverRoute(driverId, date));
  } catch (error) {
    return routeErrorResponse(error, 'Failed to load route');
  }
}
