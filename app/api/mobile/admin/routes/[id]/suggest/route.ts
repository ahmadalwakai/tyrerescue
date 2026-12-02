import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { suggestRouteOrder } from '@/lib/routes/day-routes';
import { routeErrorResponse } from '@/lib/routes/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ id: string }>;
}

/** The order the planner suggests for this route. Nothing is saved: the admin applies it with PATCH. */
export async function POST(request: Request, { params }: Props) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();
  try {
    const { id } = await params;
    return NextResponse.json(await suggestRouteOrder(id));
  } catch (error) {
    return routeErrorResponse(error, 'Failed to suggest an order');
  }
}
