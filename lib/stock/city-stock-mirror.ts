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
 * A paid booking also deducts its tyres from the primary city, and a refund
 * or cancellation puts them back (owner's decision, 2026-12-13). Staff no
 * longer record booking sales by hand in the Stock app.
 */

export interface StockQueryRunner {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export const ADMIN_STOCK_EDIT_REASON = 'admin_stock_edit';
export const CATALOGUE_SYNC_REASON = 'catalogue_sync';
export const BOOKING_SALE_REASON = 'booking_sale';
export const BOOKING_RESTORE_REASON = 'booking_restore';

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

const UNREVERSED = `NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_movement_id = m.id)`;

/**
 * Get the city balances of a booking's tyres ready and locked. Call it BEFORE
 * locking any `tyre_products` row (see lockCityBalancesForProduct).
 *
 * A tyre that no city holds yet is placed in the primary city with its
 * current total as the opening count, so the sale that follows is deducted
 * from the right number instead of from zero.
 */
export async function prepareCityBalancesForBooking(
  client: StockQueryRunner,
  tyreProductIds: string[],
): Promise<void> {
  const ids = [...new Set(tyreProductIds)].sort();
  if (ids.length === 0) return;

  await client.query(
    `WITH city AS (${PRIMARY_STOCK_CITY_SQL}),
     placed AS (
       INSERT INTO stock_inventory_balances
         (id, city_id, tyre_product_id, current_stock, reserved_stock, ordered_stock, min_stock, target_stock, created_at, updated_at)
       SELECT gen_random_uuid(), city.id, p.id, GREATEST(0, COALESCE(p.stock_new, 0)), 0, 0, 0, 0, NOW(), NOW()
         FROM tyre_products p
        CROSS JOIN city
        WHERE p.id = ANY($1::uuid[])
          AND NOT EXISTS (SELECT 1 FROM stock_inventory_balances b WHERE b.tyre_product_id = p.id)
       ON CONFLICT (city_id, tyre_product_id) DO NOTHING
       RETURNING city_id, tyre_product_id, current_stock
     )
     INSERT INTO stock_movements
       (id, city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance,
        reason, note, metadata, occurred_at, created_at)
     SELECT gen_random_uuid(), placed.city_id, placed.tyre_product_id, 'CORRECTION', placed.current_stock, 0, placed.current_stock,
            $2, 'Added to city stock automatically from the tyre list', '{"source":"booking_commit"}'::jsonb, NOW(), NOW()
       FROM placed
      WHERE placed.current_stock > 0`,
    [ids, CATALOGUE_SYNC_REASON],
  );

  await client.query(
    `SELECT id
       FROM stock_inventory_balances
      WHERE tyre_product_id = ANY($1::uuid[])
      ORDER BY id
      FOR UPDATE`,
    [ids],
  );
}

export interface MirrorBookingSaleParams {
  bookingId: string;
  tyreProductId: string;
  quantity: number;
  actorUserId?: string | null;
}

export interface MirrorBookingSaleResult {
  /** Tyres taken off the city balance. */
  deducted: number;
  /** Tyres the booking sold that the city balance did not have. */
  shortfall: number;
  movementId: string | null;
}

/**
 * True when staff recorded this booking's sale of this tyre in the Stock app:
 * it has already come off both counters.
 */
export async function saleRecordedByStaff(
  client: StockQueryRunner,
  params: { bookingId: string; tyreProductId: string },
): Promise<boolean> {
  const recorded = await client.query(
    `SELECT m.id
       FROM stock_movements m
      WHERE m.booking_id = $1 AND m.tyre_product_id = $2 AND m.movement_type = 'SALE'
        AND m.reason IS DISTINCT FROM $3 AND ${UNREVERSED}
      LIMIT 1`,
    [params.bookingId, params.tyreProductId, BOOKING_SALE_REASON],
  );
  return Boolean(recorded.rows[0]);
}

/**
 * Take the tyres a paid booking sold off the primary city's balance.
 *
 * Returns null, and changes nothing, when there is nothing to do: the sale
 * was already mirrored, staff already recorded a sale for this booking and
 * tyre in the Stock app, or the primary city does not hold the tyre. The city
 * balance never goes below zero: a shortfall is recorded on the movement
 * (when the city has none of the tyre left, there is no movement to write).
 * Runs inside the caller's transaction, after prepareCityBalancesForBooking.
 */
export async function mirrorBookingSaleToPrimaryCity(
  client: StockQueryRunner,
  params: MirrorBookingSaleParams,
): Promise<MirrorBookingSaleResult | null> {
  const quantity = Math.max(0, toInt(params.quantity));
  if (quantity === 0) return null;

  const recorded = await client.query(
    `SELECT m.id
       FROM stock_movements m
      WHERE m.booking_id = $1 AND m.tyre_product_id = $2 AND m.movement_type = 'SALE' AND ${UNREVERSED}
      LIMIT 1`,
    [params.bookingId, params.tyreProductId],
  );
  if (recorded.rows[0]) return null;

  const cityResult = await client.query(PRIMARY_STOCK_CITY_SQL);
  const cityId = cityResult.rows[0]?.id;
  if (typeof cityId !== 'string' || !cityId) return null;

  const balance = await client.query(
    `SELECT id, current_stock
       FROM stock_inventory_balances
      WHERE city_id = $1 AND tyre_product_id = $2
      FOR UPDATE`,
    [cityId, params.tyreProductId],
  );
  const balanceId = balance.rows[0]?.id;
  if (typeof balanceId !== 'string' || !balanceId) return null;

  const previousBalance = Math.max(0, toInt(balance.rows[0]?.current_stock));
  const deducted = Math.min(quantity, previousBalance);
  const shortfall = quantity - deducted;
  if (deducted === 0) return { deducted: 0, shortfall, movementId: null };

  const resultingBalance = previousBalance - deducted;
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
        actor_user_id, booking_id, sale_channel, idempotency_key, reason, note, metadata, occurred_at, created_at)
     VALUES
       (gen_random_uuid(), $1, $2, 'SALE', $3, $4, $5,
        $6, $7, 'EMERGENCY_CALL_OUT', $8, $9, $10, $11::jsonb, NOW(), NOW())
     RETURNING id`,
    [
      cityId,
      params.tyreProductId,
      -deducted,
      previousBalance,
      resultingBalance,
      params.actorUserId ?? null,
      params.bookingId,
      `booking-sale:${params.bookingId}:${params.tyreProductId}`,
      BOOKING_SALE_REASON,
      'Sold through a paid booking (recorded automatically)',
      JSON.stringify({ source: 'booking_commit', sold: quantity, shortfall }),
    ],
  );
  const movementId = inserted.rows[0]?.id;
  return { deducted, shortfall, movementId: typeof movementId === 'string' ? movementId : null };
}

/** Lock the city balances of tyres whose booking sale is about to be undone. */
export async function lockCityBalancesForBookingRestore(
  client: StockQueryRunner,
  tyreProductIds: string[],
): Promise<void> {
  const ids = [...new Set(tyreProductIds)].sort();
  if (ids.length === 0) return;
  await client.query(
    `SELECT id
       FROM stock_inventory_balances
      WHERE tyre_product_id = ANY($1::uuid[])
      ORDER BY id
      FOR UPDATE`,
    [ids],
  );
}

/**
 * Put back what mirrorBookingSaleToPrimaryCity took for one booking tyre.
 * Only automatic booking sales are undone, each exactly once: a booking that
 * was never mirrored (paid before this existed, or recorded by staff) is left
 * alone. Returns the number of tyres returned to the city.
 */
export async function restoreBookingSaleInCity(
  client: StockQueryRunner,
  params: { bookingId: string; tyreProductId: string; actorUserId?: string | null },
): Promise<number> {
  const sales = await client.query(
    `SELECT m.id, m.city_id, m.quantity_delta
       FROM stock_movements m
      WHERE m.booking_id = $1 AND m.tyre_product_id = $2 AND m.movement_type = 'SALE'
        AND m.reason = $3 AND ${UNREVERSED}
      ORDER BY m.id
      FOR UPDATE`,
    [params.bookingId, params.tyreProductId, BOOKING_SALE_REASON],
  );

  let restored = 0;
  for (const sale of sales.rows) {
    const quantity = Math.abs(toInt(sale.quantity_delta));
    if (quantity === 0 || typeof sale.id !== 'string' || typeof sale.city_id !== 'string') continue;

    const balance = await client.query(
      `SELECT id, current_stock
         FROM stock_inventory_balances
        WHERE city_id = $1 AND tyre_product_id = $2
        FOR UPDATE`,
      [sale.city_id, params.tyreProductId],
    );
    const balanceId = balance.rows[0]?.id;
    if (typeof balanceId !== 'string' || !balanceId) continue;

    const previousBalance = Math.max(0, toInt(balance.rows[0]?.current_stock));
    const resultingBalance = previousBalance + quantity;
    await client.query(
      `UPDATE stock_inventory_balances
          SET current_stock = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [resultingBalance, balanceId],
    );
    await client.query(
      `INSERT INTO stock_movements
         (id, city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance,
          actor_user_id, booking_id, reverses_movement_id, idempotency_key, reason, note, metadata, occurred_at, created_at)
       VALUES
         (gen_random_uuid(), $1, $2, 'SALE_REVERSAL', $3, $4, $5,
          $6, $7, $8, $9, $10, $11, '{"source":"booking_restore"}'::jsonb, NOW(), NOW())`,
      [
        sale.city_id,
        params.tyreProductId,
        quantity,
        previousBalance,
        resultingBalance,
        params.actorUserId ?? null,
        params.bookingId,
        sale.id,
        `booking-restore:${sale.id}`,
        BOOKING_RESTORE_REASON,
        'Booking cancelled or refunded (returned automatically)',
      ],
    );
    restored += quantity;
  }
  return restored;
}
