import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { CATALOGUE_SYNC_REASON } from '@/lib/stock/city-stock-mirror';

export { CATALOGUE_SYNC_REASON };

/**
 * Put every tyre that no city holds into the primary (oldest active) stock
 * city, carrying over its `stock_new` as the opening count.
 *
 * A tyre created outside the Stock app (Assisted Chat "+ Add", CSV import,
 * the admin site) only gets a `tyre_products` row. The Stock app lists city
 * balances, so such a tyre never showed up there. This is one idempotent
 * statement: a tyre that already has a balance in any city is left alone,
 * and two concurrent runs cannot add the same tyre twice.
 */
export const ADD_UNPLACED_TYRES_TO_PRIMARY_CITY_SQL = `
WITH city AS (
  SELECT id
    FROM stock_cities
   WHERE is_active = true
   ORDER BY created_at ASC, id ASC
   LIMIT 1
),
placed AS (
  INSERT INTO stock_inventory_balances
    (id, city_id, tyre_product_id, current_stock, reserved_stock, ordered_stock, min_stock, target_stock, created_at, updated_at)
  SELECT gen_random_uuid(), city.id, p.id, GREATEST(0, COALESCE(p.stock_new, 0)), 0, 0, 0, 0, NOW(), NOW()
    FROM tyre_products p
   CROSS JOIN city
   WHERE NOT EXISTS (
           SELECT 1 FROM stock_inventory_balances b WHERE b.tyre_product_id = p.id
         )
  ON CONFLICT (city_id, tyre_product_id) DO NOTHING
  RETURNING city_id, tyre_product_id, current_stock
)
INSERT INTO stock_movements
  (id, city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance,
   reason, note, metadata, occurred_at, created_at)
SELECT gen_random_uuid(), placed.city_id, placed.tyre_product_id, 'CORRECTION', placed.current_stock, 0, placed.current_stock,
       '${CATALOGUE_SYNC_REASON}', 'Added to city stock automatically from the tyre list',
       '{"source":"catalogue_sync"}'::jsonb, NOW(), NOW()
  FROM placed
 WHERE placed.current_stock > 0`;

/**
 * Best effort: a failure here must never break the screen that called it.
 * The next call simply tries again.
 */
export async function addUnplacedTyresToPrimaryCity(): Promise<void> {
  try {
    await db.execute(sql.raw(ADD_UNPLACED_TYRES_TO_PRIMARY_CITY_SQL));
  } catch (err) {
    console.error('[city-catalogue-sync] could not place new tyres in a stock city:', err);
  }
}
