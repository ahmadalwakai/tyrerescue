import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { autoPlanDay } from '@/lib/routes/auto-plan';
import { loadDayRoutes } from '@/lib/routes/day-routes';
import { readJsonBody, routeErrorResponse } from '@/lib/routes/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Drafts routes for the day's unrouted scheduled bookings from { date }. Returns what it did and the day. */
export async function POST(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const body = await readJsonBody(request);
    const result = await autoPlanDay({ date: body.date, adminId: user.id });
    return NextResponse.json({ result, day: await loadDayRoutes(result.date) }, { status: result.routeIds.length > 0 ? 201 : 200 });
  } catch (error) {
    return routeErrorResponse(error, 'Failed to plan the day');
  }
}
