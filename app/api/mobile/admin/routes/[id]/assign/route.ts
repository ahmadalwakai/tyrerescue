import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { assignRouteToDriver } from '@/lib/routes/assign-route';
import { loadDayRoutes } from '@/lib/routes/day-routes';
import { readJsonBody, routeErrorResponse } from '@/lib/routes/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ id: string }>;
}

/** Assigns every open stop to the driver ({ driverId? }, default the route's planned driver) and tells them once. */
export async function POST(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const { id } = await params;
    const body = await readJsonBody(request);
    const result = await assignRouteToDriver({ routeId: id, driverId: body.driverId, admin: { id: user.id } });
    return NextResponse.json({ result, day: await loadDayRoutes(result.date) });
  } catch (error) {
    return routeErrorResponse(error, 'Failed to assign route');
  }
}
