import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { getRoutePlannerSettings, setAutoPlanEnabled } from '@/lib/routes/auto-plan';
import { readJsonBody, routeErrorResponse } from '@/lib/routes/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Whether the evening run drafts the next day's routes, and when it last ran. */
export async function GET(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    return NextResponse.json(await getRoutePlannerSettings());
  } catch (error) {
    return routeErrorResponse(error, 'Failed to load route settings');
  }
}

/** Turns the evening run on or off from { autoPlanEnabled }. */
export async function PUT(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const body = await readJsonBody(request);
    return NextResponse.json(await setAutoPlanEnabled(body.autoPlanEnabled, user.id));
  } catch (error) {
    return routeErrorResponse(error, 'Failed to save route settings');
  }
}
