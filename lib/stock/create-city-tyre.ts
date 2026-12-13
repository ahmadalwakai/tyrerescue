import { Pool, type PoolClient } from '@neondatabase/serverless';
import { getDefaultPriceString } from '@/lib/inventory/default-price-map';
import { normalizeSeason, type CanonicalSeason } from '@/lib/inventory/normalize-season';
import { parseTyreSize, type ParsedTyreSize } from '@/lib/inventory/tyre-size';
import { CATALOGUE_SYNC_REASON } from '@/lib/stock/city-catalogue-sync';
import { tierForNewTyreBrand } from '@/lib/inventory/tyre-brand-tier';

/**
 * Add a tyre size / brand that the system does not know yet, straight from
 * the Stock app, and give it a (zero) balance in the city it was added from.
 *
 * The tyre starts with no stock: the quantity is recorded afterwards as a
 * normal "Receive" movement, so it goes through the same shift and audit
 * rules as every other stock change.
 */

export const DEFAULT_NEW_TYRE_BRAND = 'Budget';

export type CreateCityTyreErrorCode = 'INVALID_SIZE' | 'INVALID_BRAND' | 'CITY_NOT_FOUND' | 'DB_ERROR';

export type CreateCityTyreResult =
  | {
      success: true;
      tyreProductId: string;
      sizeDisplay: string;
      brand: string;
      /** False when this brand + size already existed in the tyre list. */
      created: boolean;
      /** False when the city already held this tyre. */
      addedToCity: boolean;
    }
  | { success: false; code: CreateCityTyreErrorCode; error: string };

/**
 * Accept the ways staff type a size ("225/40/R17", "225/40R17", "225 40 17",
 * "2254017", "195/75/R16C", "155/R13") and return the stored form.
 */
export function parseNewTyreSize(input: unknown): ParsedTyreSize | null {
  if (typeof input !== 'string') return null;
  const text = input.trim().toUpperCase();
  if (!text || text.length > 24) return null;

  const full = text.match(/^(\d{3})[\s/.-]*(\d{2,3})[\s/.-]*Z?R?[\s/.-]*(\d{2})\s*(C?)$/);
  if (full) {
    // "2254017" has no separators: read it as 3 + 2 + 2 digits only.
    if (/^\d+C?$/.test(text) && full[2].length !== 2) return null;
    // A written profile below 20 is a typo, not a real tyre.
    if (Number(full[2]) < 20) return null;
    const parsed = parseTyreSize(`${full[1]}/${Number(full[2])}/R${full[3]}${full[4]}`);
    return parsed.valid ? parsed.size : null;
  }
  const compact = text.match(/^(\d{3})[\s/.-]*R[\s/.-]*(\d{2})\s*(C?)$/);
  if (compact) {
    const parsed = parseTyreSize(`${compact[1]}/R${compact[2]}${compact[3]}`);
    return parsed.valid ? parsed.size : null;
  }
  return null;
}

/** Trimmed, single-spaced brand, or null when it is not usable. */
export function cleanNewTyreBrand(input: unknown): string | null {
  if (input === undefined || input === null) return DEFAULT_NEW_TYRE_BRAND;
  if (typeof input !== 'string') return null;
  const brand = input.replace(/\s+/g, ' ').trim();
  if (!brand) return DEFAULT_NEW_TYRE_BRAND;
  if (brand.length > 60 || !/[A-Za-z0-9]/.test(brand)) return null;
  return brand;
}

function speedRatingFor(rim: number): string {
  if (rim <= 15) return 'H';
  if (rim <= 18) return 'V';
  return 'W';
}

function loadIndexFor(width: number, aspect: number): number {
  const volume = width * ((aspect || 80) / 100);
  if (volume < 80) return 82;
  if (volume < 95) return 86;
  if (volume < 110) return 91;
  if (volume < 125) return 94;
  if (volume < 140) return 97;
  return 100;
}

function slugFor(...parts: Array<string | number>): string {
  return parts
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function patternFor(season: CanonicalSeason): string {
  return season === 'winter' ? 'Winter' : season === 'allseason' ? 'All-Season' : 'Summer';
}

export interface CreateCityTyreParams {
  cityId: string;
  size: unknown;
  brand?: unknown;
  season?: unknown;
  actorUserId?: string | null;
}

export async function createTyreInCity(params: CreateCityTyreParams): Promise<CreateCityTyreResult> {
  const size = parseNewTyreSize(params.size);
  if (!size) {
    return { success: false, code: 'INVALID_SIZE', error: 'Enter the size like 225/40/R17.' };
  }
  const typedBrand = cleanNewTyreBrand(params.brand);
  if (!typedBrand) {
    return { success: false, code: 'INVALID_BRAND', error: 'Enter a brand name of up to 60 characters.' };
  }
  const season: CanonicalSeason = params.season === undefined || params.season === null || params.season === ''
    ? 'summer'
    : normalizeSeason(params.season);

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8_000 });
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    console.error('[createTyreInCity] could not connect:', err);
    await pool.end().catch(() => {});
    return { success: false, code: 'DB_ERROR', error: 'Could not add this tyre. Please try again.' };
  }
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '8s'");

    // Two taps on "Add" must not create the same tyre twice.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `stock-new-tyre:${typedBrand.toLowerCase()}:${size.sizeDisplay}`,
    ]);

    const city = await client.query('SELECT id FROM stock_cities WHERE id = $1 AND is_active = true', [params.cityId]);
    if (!city.rows[0]) {
      await client.query('ROLLBACK');
      return { success: false, code: 'CITY_NOT_FOUND', error: 'Stock city not found.' };
    }

    // Reuse the spelling already in the tyre list ("goodyear" -> "Goodyear").
    const spelling = await client.query(
      `SELECT btrim(brand) AS brand
         FROM tyre_products
        WHERE lower(btrim(brand)) = lower($1)
        GROUP BY btrim(brand)
        ORDER BY COUNT(*) DESC, btrim(brand) ASC
        LIMIT 1`,
      [typedBrand],
    );
    const brand = typeof spelling.rows[0]?.brand === 'string' && spelling.rows[0].brand ? spelling.rows[0].brand : typedBrand;

    const existing = await client.query(
      `SELECT id, stock_new
         FROM tyre_products
        WHERE lower(btrim(brand)) = lower($1) AND size_display = $2
        ORDER BY created_at ASC NULLS LAST, id ASC
        LIMIT 1`,
      [brand, size.sizeDisplay],
    );

    let tyreProductId: string | null = typeof existing.rows[0]?.id === 'string' ? existing.rows[0].id : null;
    const created = !tyreProductId;

    if (!tyreProductId) {
      const pattern = patternFor(season);
      const speedRating = speedRatingFor(size.rim);
      const loadIndex = loadIndexFor(size.width, size.aspect);
      const price = getDefaultPriceString(size.rim);
      const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const catalogue = await client.query(
        `SELECT id
           FROM tyre_catalogue
          WHERE lower(btrim(brand)) = lower($1) AND width = $2 AND aspect = $3 AND rim = $4 AND size_display = $5
          ORDER BY created_at ASC NULLS LAST, id ASC
          LIMIT 1`,
        [brand, size.width, size.aspect, size.rim, size.sizeDisplay],
      );
      let catalogueId: string | null = typeof catalogue.rows[0]?.id === 'string' ? catalogue.rows[0].id : null;
      if (!catalogueId) {
        const insertedCatalogue = await client.query(
          `INSERT INTO tyre_catalogue
             (brand, pattern, width, aspect, rim, size_display, season, speed_rating, load_index,
              wet_grip, fuel_efficiency, noise_db, run_flat, tier, suggested_price_new, slug)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'C', 'C', 71, false, $10, $11, $12)
           RETURNING id`,
          [
            brand, pattern, size.width, size.aspect, size.rim, size.sizeDisplay, season, speedRating, loadIndex,
            tierForNewTyreBrand(brand), price,
            slugFor(brand, pattern, size.width, size.aspect, `r${size.rim}`, stamp),
          ],
        );
        catalogueId = insertedCatalogue.rows[0].id as string;
      }

      const insertedProduct = await client.query(
        `INSERT INTO tyre_products
           (catalogue_id, brand, pattern, width, aspect, rim, size_display, season, speed_rating, load_index,
            wet_grip, fuel_efficiency, noise_db, run_flat, price_new, stock_new, stock_ordered,
            is_local_stock, available_new, featured, slug)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'C', 'C', 71, false, $11, 0, 0, true, true, false, $12)
         RETURNING id`,
        [
          catalogueId, brand, pattern, size.width, size.aspect, size.rim, size.sizeDisplay, season, speedRating, loadIndex,
          price, slugFor(brand, size.sizeDisplay, season, stamp),
        ],
      );
      tyreProductId = insertedProduct.rows[0].id as string;
    }

    // An existing tyre that no city holds yet keeps its total as the opening
    // count; starting it at zero would wipe that stock on the next movement.
    let openingStock = 0;
    if (!created) {
      const held = await client.query(
        'SELECT 1 FROM stock_inventory_balances WHERE tyre_product_id = $1 LIMIT 1',
        [tyreProductId],
      );
      if (!held.rows[0]) openingStock = Math.max(0, Math.trunc(Number(existing.rows[0]?.stock_new) || 0));
    }

    const balance = await client.query(
      `INSERT INTO stock_inventory_balances
         (id, city_id, tyre_product_id, current_stock, reserved_stock, ordered_stock, min_stock, target_stock, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 0, 0, 0, 0, NOW(), NOW())
       ON CONFLICT (city_id, tyre_product_id) DO NOTHING
       RETURNING id`,
      [params.cityId, tyreProductId, openingStock],
    );
    if (balance.rows[0] && openingStock > 0) {
      await client.query(
        `INSERT INTO stock_movements
           (id, city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance,
            actor_user_id, reason, note, metadata, occurred_at, created_at)
         VALUES (gen_random_uuid(), $1, $2, 'CORRECTION', $3, 0, $3, $4, $5,
                 'Added to city stock from the tyre list', '{"source":"stock_app_add_tyre"}'::jsonb, NOW(), NOW())`,
        [params.cityId, tyreProductId, openingStock, params.actorUserId ?? null, CATALOGUE_SYNC_REASON],
      );
    }

    await client.query('COMMIT');
    return {
      success: true,
      tyreProductId,
      sizeDisplay: size.sizeDisplay,
      brand,
      created,
      addedToCity: Boolean(balance.rows[0]),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[createTyreInCity] error:', err);
    return { success: false, code: 'DB_ERROR', error: 'Could not add this tyre. Please try again.' };
  } finally {
    client.release();
    await pool.end();
  }
}
