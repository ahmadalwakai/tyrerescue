import { z } from 'zod';
import { auditLogs, db } from '@/lib/db';
import { createTyreInCity } from '@/lib/stock/create-city-tyre';
import {
  getStockApiUser,
  getStockCityAccess,
  stockCorsPreflight,
  stockJsonResponse,
  unauthorizedResponse,
  validationErrorResponse,
} from '../../../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const newTyreSchema = z.object({
  size: z.string().trim().min(5).max(24),
  brand: z.string().trim().max(60).optional(),
  season: z.enum(['summer', 'winter', 'allseason']).optional(),
});

/**
 * POST /api/stock/cities/[cityId]/tyres
 * Add a tyre size / brand the tyre list does not have yet and place it in
 * this city with no stock. Managers only; the quantity is then recorded as a
 * normal Receive movement.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ cityId: string }> },
) {
  const user = await getStockApiUser(request);
  if (!user) return unauthorizedResponse(request);

  const { cityId } = await params;
  if (!z.string().uuid().safeParse(cityId).success) {
    return stockJsonResponse(request, { error: 'Stock city not found' }, { status: 404 });
  }
  const access = await getStockCityAccess(user, cityId, ['manager']);
  if (!access) {
    return stockJsonResponse(request, { error: 'Manager access is required to add a new tyre' }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return validationErrorResponse('Invalid request body', request);
  }
  const parsed = newTyreSchema.safeParse(body);
  if (!parsed.success) return validationErrorResponse(parsed.error.flatten(), request);

  const result = await createTyreInCity({ cityId, ...parsed.data, actorUserId: user.id });
  if (!result.success) {
    const status = result.code === 'CITY_NOT_FOUND' ? 404 : result.code === 'DB_ERROR' ? 500 : 400;
    return stockJsonResponse(request, { error: result.error, code: result.code }, { status });
  }

  if (result.created) {
    // Record who added the tyre; never fail the request over the log.
    await db.insert(auditLogs).values({
      actorUserId: user.id,
      actorRole: user.role,
      entityType: 'tyre_product',
      entityId: result.tyreProductId,
      action: 'stock_app_add_tyre',
      beforeJson: null,
      afterJson: { cityId, sizeDisplay: result.sizeDisplay, brand: result.brand, season: parsed.data.season ?? 'summer' },
    }).catch((err: unknown) => console.error('[stock add tyre] audit log failed:', err));
  }

  return stockJsonResponse(request, {
    city: access.city,
    tyreProductId: result.tyreProductId,
    sizeDisplay: result.sizeDisplay,
    brand: result.brand,
    created: result.created,
    addedToCity: result.addedToCity,
  }, { status: result.created ? 201 : 200 });
}

export async function OPTIONS(request: Request) {
  return stockCorsPreflight(request);
}
