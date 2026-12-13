/**
 * Keeps the per-city stock counter in step with `tyre_products.stock_new`.
 *
 * There are two counters for the same tyres:
 *   - `tyre_products.stock_new`      one total per tyre (website, Assisted Chat "Stock")
 *   - `stock_inventory_balances`     one count per city (Stock app, Assisted Chat "Garage")
 *
 * A Stock-app movement already rewrites `stock_new` from the city balances.
 * Nothing went the other way, so an admin edit of `stock_new` was invisible
 * in the Stock app and was overwritten by the next movement there. The
 * helpers here close that gap for explicit "set the stock to N" edits.
 *
 * Booking sales are deliberately NOT mirrored: staff also record some of them
 * by hand in the Stock app, so mirroring would deduct those tyres twice.
 */

export interface StockQueryRunner {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export const ADMIN_STOCK_EDIT_REASON = 'admin_stock_edit';

/** The city that receives stock no city has claimed: the oldest active one. */
export const PRIMARY_STOCK_CITY_SQL = `SELECT id
     FROM stock_cities
    WHERE is_active = true
    ORDER BY created_at ASC, id ASC
    LIMIT 1`;

export interface MirrorStockTotalParams {
  tyreProductId: string;
  /** The total the admin just set on `tyre_products.stock_new`. */
  newTotal: number;
  actorUserId?: string | null;
  note?: string | null;
  /** Where the edit came from, stored on the movement for audit. */
  source: string;
}

export interface MirrorStockTotalResult {
  cityId: string;
  previousBalance: number;
  resultingBalance: number;
  /** Null when the city already held the right number. */
  movementId: string | null;
}

function toInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/**
 * Give the product a (zero) balance row in the primary city if it has none.
 * Inserts nothing when the product or an active city does not exist.
 */
export async function ensurePrimaryCityBalance(
  client: StockQueryRunner,
  tyreProductId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO stock_inventory_balances
       (id, city_id, tyre_product_id, current_stock, reserved_stock, ordered_stock, min_stock, target_stock, created_at, updated_at)
     SELECT gen_random_uuid(), city.id, p.id, 0, 0, 0, 0, 0, NOW(), NOW()
       FROM tyre_products p
      CROSS JOIN (${PRIMARY_STOCK_CITY_SQL}) AS city
      WHERE p.id = $1
     ON CONFLICT (city_id, tyre_product_id) DO NOTHING`,
    [tyreProductId],
  );
}

/**
 * Create the primary-city balance if missing, then lock every city balance
 * of a product. Call it BEFORE locking the `tyre_products` row: Stock-app
 * movements take the balance first and the product second, and creating or
 * locking a balance while already holding the product lock could deadlock.
 */
export async function lockCityBalancesForProduct(
  client: StockQueryRunner,
  tyreProductId: string,
): Promise<void> {
  await ensurePrimaryCityBalance(client, tyreProductId);
  await client.query(
    `SELECT id
       FROM stock_inventory_balances
      WHERE tyre_product_id = $1
      ORDER BY id
      FOR UPDATE`,
    [tyreProductId],
  );
}

/**
 * Make the primary city's balance agree with a total an admin just set.
 *
 * The primary city ends up holding `newTotal` minus whatever other cities
 * hold (never below zero), so the sum of all city balances equals the new
 * total whenever that is possible. Runs inside the caller's transaction.
 * Returns null when there is no active stock city.
 */
export async function mirrorStockTotalToPrimaryCity(
  client: StockQueryRunner,
  params: MirrorStockTotalParams,
): Promise<MirrorStockTotalResult | null> {
  const newTotal = Math.max(0, toInt(params.newTotal));

  const cityResult = await client.query(PRIMARY_STOCK_CITY_SQL);
  const cityId = cityResult.rows[0]?.id;
  if (typeof cityId !== 'string' || !cityId) return null;

  // A no-op when the caller already went through lockCityBalancesForProduct.
  await ensurePrimaryCityBalance(client, params.tyreProductId);

  const balances = await client.query(
    `SELECT id, city_id, current_stock
       FROM stock_inventory_balances
      WHERE tyre_product_id = $1
      ORDER BY id
      FOR UPDATE`,
    [params.tyreProductId],
  );

  let balanceId: string | null = null;
  let previousBalance = 0;
  let heldElsewhere = 0;
  for (const row of balances.rows) {
    if (row.city_id === cityId) {
      balanceId = typeof row.id === 'string' ? row.id : null;
      previousBalance = Math.max(0, toInt(row.current_stock));
    } else {
      heldElsewhere += Math.max(0, toInt(row.current_stock));
    }
  }
  if (!balanceId) return null;

  const resultingBalance = Math.max(0, newTotal - heldElsewhere);
  if (resultingBalance === previousBalance) {
    return { cityId, previousBalance, resultingBalance, movementId: null };
  }

  await client.query(
    `UPDATE stock_inventory_balances
        SET current_stock = $1,
            updated_at = NOW()
      WHERE id = $2`,
    [resultingBalance, balanceId],
  );

  const inserted = await client.query(
    `INSERT INTO stock_movements
       (id, city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance,
        actor_user_id, reason, note, metadata, occurred_at, created_at)
     VALUES
       (gen_random_uuid(), $1, $2, 'CORRECTION', $3, $4, $5,
        $6, $7, $8, $9::jsonb, NOW(), NOW())
     RETURNING id`,
    [
      cityId,
      params.tyreProductId,
      resultingBalance - previousBalance,
      previousBalance,
      resultingBalance,
      params.actorUserId ?? null,
      ADMIN_STOCK_EDIT_REASON,
      params.note ?? `Stock set to ${newTotal} outside the Stock app`,
      JSON.stringify({ source: params.source, newTotal }),
    ],
  );

  const movementId = inserted.rows[0]?.id;
  return {
    cityId,
    previousBalance,
    resultingBalance,
    movementId: typeof movementId === 'string' ? movementId : null,
  };
}
