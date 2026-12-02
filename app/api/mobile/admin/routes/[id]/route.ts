import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { deleteRoute, loadDayRoutes, updateRoute } from '@/lib/routes/day-routes';
import { readJsonBody, routeErrorResponse } from '@/lib/routes/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ id: string }>;
}

/** Saves the stop order and/or the planned driver from { bookingIds?, driverId? }. Assigns nothing. */
export async function PATCH(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const { id } = await params;
    const body = await readJsonBody(request);
    const date = await updateRoute(id, { bookingIds: body.bookingIds, driverId: body.driverId });
    return NextResponse.json({ routeId: id, day: await loadDayRoutes(date) });
  } catch (error) {
    return routeErrorResponse(error, 'Failed to save route');
  }
}

/** Removes the route. Bookings keep the driver they have. */
export async function DELETE(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const { id } = await params;
    const date = await deleteRoute(id);
    return NextResponse.json({ day: await loadDayRoutes(date) });
  } catch (error) {
    return routeErrorResponse(error, 'Failed to delete route');
  }
}
