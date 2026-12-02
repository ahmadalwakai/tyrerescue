import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { createRoute, loadDayRoutes, londonToday } from '@/lib/routes/day-routes';
import { readJsonBody, routeErrorResponse } from '@/lib/routes/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A day's scheduled bookings, its routes and the drivers. The date is a London day, default today. */
export async function GET(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const date = new URL(request.url).searchParams.get('date') || londonToday();
    return NextResponse.json(await loadDayRoutes(date));
  } catch (error) {
    return routeErrorResponse(error, 'Failed to load routes');
  }
}

/** Creates a route from { date, driverId?, bookingIds? }. Returns the day, so the screen redraws from one response. */
export async function POST(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const body = await readJsonBody(request);
    const routeId = await createRoute({ date: body.date, driverId: body.driverId, bookingIds: body.bookingIds, adminId: user.id });
    return NextResponse.json({ routeId, day: await loadDayRoutes(body.date as string) }, { status: 201 });
  } catch (error) {
    return routeErrorResponse(error, 'Failed to create route');
  }
}
