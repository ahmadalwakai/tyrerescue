import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import {
  ADMIN_STOCK_EDIT_REASON,
  BOOKING_RESTORE_REASON,
  BOOKING_SALE_REASON,
  CATALOGUE_SYNC_REASON,
} from '@/lib/stock/city-stock-mirror';

export const STOCK_APP_HISTORY_DELETE_ERROR =
  'Cannot delete: this tyre has sales or deliveries recorded in the Stock app. Mark it unavailable instead.';

/**
 * City balances and stock movements reference a tyre with ON DELETE RESTRICT,
 * and every tyre now gets a city balance automatically. Before deleting a
 * tyre, call this:
 *
 *   - If staff recorded anything for the tyre in the Stock app, nothing is
 *     removed and `false` is returned: the caller must refuse the delete so
 *     that history is kept.
 *   - Otherwise the tyre's city balance and its automatic bookkeeping rows
 *     (catalogue sync, admin edits, automatic booking sales and returns) are
 *     removed, and `true` is returned: the tyre can be deleted, as it could
 *     before bookings were mirrored to the city.
 *
 * Call it before touching anything else, so a refused delete changes nothing.
 */
export async function clearCityStockBeforeTyreDelete(tyreProductId: string): Promise<boolean> {
  const staffRecorded = sql`(reason IS NULL OR reason NOT IN (${CATALOGUE_SYNC_REASON}, ${ADMIN_STOCK_EDIT_REASON}, ${BOOKING_SALE_REASON}, ${BOOKING_RESTORE_REASON}))`;

  const history = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM stock_movements
       WHERE tyre_product_id = ${tyreProductId} AND ${staffRecorded}
    ) AS has_history`);
  const firstRow = (history as unknown as { rows?: Array<{ has_history?: unknown }> }).rows?.[0];
  if (firstRow?.has_history === true || firstRow?.has_history === 't') return false;

  // One statement, so it is atomic, and it re-checks the history itself in
  // case staff record a movement between the check above and this delete.
  await db.execute(sql`
    WITH staff AS (
      SELECT 1 FROM stock_movements
       WHERE tyre_product_id = ${tyreProductId} AND ${staffRecorded}
       LIMIT 1
    ),
    removed_movements AS (
      DELETE FROM stock_movements
       WHERE tyre_product_id = ${tyreProductId}
         AND NOT EXISTS (SELECT 1 FROM staff)
      RETURNING 1
    )
    DELETE FROM stock_inventory_balances
     WHERE tyre_product_id = ${tyreProductId}
       AND NOT EXISTS (SELECT 1 FROM staff)`);
  return true;
}
