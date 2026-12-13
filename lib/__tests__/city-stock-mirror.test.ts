import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';

const state = vi.hoisted(() => ({ db: null as unknown, pg: null as unknown, failMirror: false }));

vi.mock('@/lib/db', () => ({
  db: new Proxy({}, { get: (_target, property) => (state.db as Record<PropertyKey, unknown>)[property] }),
}));

vi.mock('@/lib/integrations/tyrerepair-stock-notify', () => ({
  fireTyrerepairStockChanged: vi.fn(),
}));

// adjustStock opens its own pooled connection; hand it the isolated database.
vi.mock('@neondatabase/serverless', () => ({
  Pool: vi.fn(function MockPool() {
    return {
      connect: async () => ({
        query: async (text: string, params?: unknown[]) => {
          if (state.failMirror && text.includes('INSERT INTO stock_movements')) {
            throw new Error('simulated stock_movements failure');
          }
          return (state.pg as PGlite).query(text, params as unknown[]);
        },
        release: () => {},
      }),
      end: async () => {},
    };
  }),
}));

import { adjustStock } from '@/lib/inventory/stock-service';
import {
  ADD_UNPLACED_TYRES_TO_PRIMARY_CITY_SQL,
  addUnplacedTyresToPrimaryCity,
} from '@/lib/stock/city-catalogue-sync';
import { mirrorStockTotalToPrimaryCity } from '@/lib/stock/city-stock-mirror';
import { clearCityStockBeforeTyreDelete } from '@/lib/stock/city-stock-delete';

const GLASGOW = '20000000-0000-4000-8000-000000000001';
const EDINBURGH = '20000000-0000-4000-8000-000000000002';
const CLOSED_CITY = '20000000-0000-4000-8000-000000000003';
const USER_ID = '10000000-0000-4000-8000-000000000001';
const tyre = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const pg = new PGlite();

async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query(text, params)).rows as T[];
}

async function cityStock(tyreId: string, cityId = GLASGOW): Promise<number | null> {
  const [row] = await rows<{ current_stock: number }>(
    'SELECT current_stock FROM stock_inventory_balances WHERE tyre_product_id = $1 AND city_id = $2',
    [tyreId, cityId],
  );
  return row ? row.current_stock : null;
}

async function totalStock(tyreId: string): Promise<number> {
  const [row] = await rows<{ stock_new: number }>('SELECT stock_new FROM tyre_products WHERE id = $1', [tyreId]);
  return row.stock_new;
}

async function addTyre(n: number, stockNew: number) {
  await pg.query('INSERT INTO tyre_products (id, size_display, stock_new) VALUES ($1, $2, $3)', [
    tyre(n),
    `205/55/R${n}`,
    stockNew,
  ]);
}

async function addBalance(n: number, cityId: string, currentStock: number) {
  await pg.query(
    'INSERT INTO stock_inventory_balances (city_id, tyre_product_id, current_stock) VALUES ($1, $2, $3)',
    [cityId, tyre(n), currentStock],
  );
}

beforeAll(async () => {
  state.pg = pg;
  state.db = drizzle(pg);
  await pg.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY);
    CREATE TABLE tyre_products (
      id uuid PRIMARY KEY, size_display text, stock_new int DEFAULT 0,
      updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE stock_cities (
      id uuid PRIMARY KEY, name text, is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE stock_inventory_balances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      city_id uuid NOT NULL REFERENCES stock_cities(id),
      tyre_product_id uuid NOT NULL REFERENCES tyre_products(id),
      current_stock int NOT NULL DEFAULT 0 CHECK (current_stock >= 0),
      reserved_stock int NOT NULL DEFAULT 0,
      ordered_stock int NOT NULL DEFAULT 0,
      min_stock int NOT NULL DEFAULT 0,
      target_stock int NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT NOW(),
      updated_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX stock_inventory_balances_city_product_unique
      ON stock_inventory_balances (city_id, tyre_product_id);
    -- The real column is an enum: a looser text column would hide a missing cast.
    CREATE TYPE stock_movement_type AS ENUM ('RECEIVED','SALE','SALE_REVERSAL','RETURN','DAMAGED','CORRECTION');
    CREATE TABLE stock_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      city_id uuid NOT NULL REFERENCES stock_cities(id),
      tyre_product_id uuid NOT NULL REFERENCES tyre_products(id),
      movement_type stock_movement_type NOT NULL,
      quantity_delta int NOT NULL CHECK (quantity_delta != 0),
      previous_balance int NOT NULL CHECK (previous_balance >= 0),
      resulting_balance int NOT NULL CHECK (resulting_balance >= 0),
      actor_user_id uuid REFERENCES users(id),
      reason text, note text,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      occurred_at timestamptz NOT NULL DEFAULT NOW(),
      created_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE inventory_movements (
      id uuid PRIMARY KEY, tyre_id uuid, booking_id uuid, movement_type text,
      quantity_delta int, stock_after int, actor_user_id uuid, note text
    );
    INSERT INTO users VALUES ('${USER_ID}');
  `);
}, 30_000);

afterAll(async () => { await pg.close(); });

beforeEach(async () => {
  state.failMirror = false;
  await pg.exec(`
    DELETE FROM stock_movements; DELETE FROM inventory_movements;
    DELETE FROM stock_inventory_balances; DELETE FROM tyre_products; DELETE FROM stock_cities;
    INSERT INTO stock_cities (id, name, is_active, created_at) VALUES
      ('${EDINBURGH}', 'Edinburgh', true, '2026-06-01'),
      ('${GLASGOW}', 'Glasgow', true, '2026-03-01'),
      ('${CLOSED_CITY}', 'Closed', false, '2026-01-01');
  `);
});

describe('tyres added outside the Stock app', () => {
  it('places an unplaced tyre in the oldest active city with its stock as the opening count', async () => {
    await addTyre(1, 3);

    await addUnplacedTyresToPrimaryCity();

    expect(await cityStock(tyre(1), GLASGOW)).toBe(3);
    expect(await cityStock(tyre(1), EDINBURGH)).toBeNull();
    expect(await cityStock(tyre(1), CLOSED_CITY)).toBeNull();
    expect(await totalStock(tyre(1))).toBe(3);
    expect(await rows('SELECT movement_type, quantity_delta, previous_balance, resulting_balance, reason FROM stock_movements')).toEqual([
      { movement_type: 'CORRECTION', quantity_delta: 3, previous_balance: 0, resulting_balance: 3, reason: 'catalogue_sync' },
    ]);
  });

  it('places a tyre with no stock without logging an empty movement', async () => {
    await addTyre(1, 0);

    await addUnplacedTyresToPrimaryCity();

    expect(await cityStock(tyre(1))).toBe(0);
    expect(await rows('SELECT id FROM stock_movements')).toEqual([]);
  });

  it('leaves tyres alone that any city already holds, and is safe to run twice', async () => {
    await addTyre(1, 5);
    await addTyre(2, 9);
    await addTyre(3, 4);
    await addBalance(1, GLASGOW, 7);   // differs from stock_new on purpose
    await addBalance(2, EDINBURGH, 2); // held only by another city

    await pg.query(ADD_UNPLACED_TYRES_TO_PRIMARY_CITY_SQL);
    await pg.query(ADD_UNPLACED_TYRES_TO_PRIMARY_CITY_SQL);

    expect(await cityStock(tyre(1), GLASGOW)).toBe(7);
    expect(await cityStock(tyre(2), GLASGOW)).toBeNull();
    expect(await cityStock(tyre(2), EDINBURGH)).toBe(2);
    expect(await cityStock(tyre(3), GLASGOW)).toBe(4);
    expect(await rows('SELECT tyre_product_id FROM stock_movements')).toEqual([{ tyre_product_id: tyre(3) }]);
  });

  it('does nothing, and does not throw, when there is no active city', async () => {
    await pg.exec('UPDATE stock_cities SET is_active = false');
    await addTyre(1, 3);

    await expect(addUnplacedTyresToPrimaryCity()).resolves.toBeUndefined();

    expect(await rows('SELECT id FROM stock_inventory_balances')).toEqual([]);
  });
});

describe('admin stock edits reach the Stock app', () => {
  it('sets the city balance to the edited total and logs a correction', async () => {
    await addTyre(1, 10);
    await addBalance(1, GLASGOW, 10);

    const result = await adjustStock({
      productId: tyre(1), newStock: 14, reason: 'manual-edit', actor: 'admin', actorUserId: USER_ID,
    });

    expect(result).toMatchObject({ success: true, stockBefore: 10, stockAfter: 14, delta: 4 });
    expect(await totalStock(tyre(1))).toBe(14);
    expect(await cityStock(tyre(1))).toBe(14);
    expect(await rows('SELECT movement_type, quantity_delta, previous_balance, resulting_balance, actor_user_id, reason, metadata FROM stock_movements')).toEqual([{
      movement_type: 'CORRECTION', quantity_delta: 4, previous_balance: 10, resulting_balance: 14,
      actor_user_id: USER_ID, reason: 'admin_stock_edit',
      metadata: { source: 'adjustStock:manual-edit', newTotal: 14 },
    }]);
  });

  it('lowers the city balance when the total is edited down', async () => {
    await addTyre(1, 6);
    await addBalance(1, GLASGOW, 6);

    await adjustStock({ productId: tyre(1), newStock: 0, reason: 'manual-edit', actor: 'admin' });

    expect(await cityStock(tyre(1))).toBe(0);
    expect(await rows('SELECT quantity_delta FROM stock_movements')).toEqual([{ quantity_delta: -6 }]);
  });

  it('ends an existing mismatch for the edited tyre: both counters show the new number', async () => {
    await addTyre(1, 9);
    await addBalance(1, GLASGOW, 10); // the drift seen in production

    await adjustStock({ productId: tyre(1), newStock: 12, reason: 'manual-edit', actor: 'admin' });

    expect(await totalStock(tyre(1))).toBe(12);
    expect(await cityStock(tyre(1))).toBe(12);
    expect(await rows('SELECT quantity_delta, previous_balance, resulting_balance FROM stock_movements')).toEqual([
      { quantity_delta: 2, previous_balance: 10, resulting_balance: 12 },
    ]);
  });

  it('creates the city balance when the edited tyre had none', async () => {
    await addTyre(1, 1);

    await adjustStock({ productId: tyre(1), newStock: 5, reason: 'manual-edit', actor: 'admin' });

    expect(await cityStock(tyre(1), GLASGOW)).toBe(5);
  });

  it('keeps what other cities hold and puts the rest in the primary city', async () => {
    await addTyre(1, 8);
    await addBalance(1, GLASGOW, 5);
    await addBalance(1, EDINBURGH, 3);

    await adjustStock({ productId: tyre(1), newStock: 10, reason: 'manual-edit', actor: 'admin' });

    expect(await cityStock(tyre(1), EDINBURGH)).toBe(3);
    expect(await cityStock(tyre(1), GLASGOW)).toBe(7);
  });

  it('never takes the primary city below zero', async () => {
    await addTyre(1, 8);
    await addBalance(1, GLASGOW, 5);
    await addBalance(1, EDINBURGH, 3);

    await adjustStock({ productId: tyre(1), newStock: 1, reason: 'manual-edit', actor: 'admin' });

    expect(await cityStock(tyre(1), GLASGOW)).toBe(0);
    expect(await cityStock(tyre(1), EDINBURGH)).toBe(3);
  });

  it('changes nothing when the total is saved unchanged', async () => {
    await addTyre(1, 9);
    await addBalance(1, GLASGOW, 10);

    const result = await adjustStock({ productId: tyre(1), newStock: 9, reason: 'manual-edit', actor: 'admin' });

    expect(result).toMatchObject({ success: true, delta: 0 });
    expect(await cityStock(tyre(1))).toBe(10);
    expect(await rows('SELECT id FROM stock_movements')).toEqual([]);
  });

  it('still saves the admin edit when the city mirror fails', async () => {
    await addTyre(1, 4);
    await addBalance(1, GLASGOW, 4);
    state.failMirror = true;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await adjustStock({ productId: tyre(1), newStock: 7, reason: 'manual-edit', actor: 'admin' });

    expect(result).toMatchObject({ success: true, stockAfter: 7 });
    expect(await totalStock(tyre(1))).toBe(7);
    // The half-done mirror is rolled back as a whole, not left half applied.
    expect(await cityStock(tyre(1))).toBe(4);
    expect(await rows('SELECT id FROM stock_movements')).toEqual([]);
    expect(await rows('SELECT quantity_delta, stock_after FROM inventory_movements')).toEqual([
      { quantity_delta: 3, stock_after: 7 },
    ]);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('skips the mirror when there is no active stock city', async () => {
    await pg.exec('UPDATE stock_cities SET is_active = false');
    await addTyre(1, 4);

    const mirrored = await mirrorStockTotalToPrimaryCity(pg, { tyreProductId: tyre(1), newTotal: 9, source: 'test' });

    expect(mirrored).toBeNull();
    expect(await rows('SELECT id FROM stock_inventory_balances')).toEqual([]);
  });
});

describe('deleting a tyre that has city stock rows', () => {
  async function deleteTyre(n: number) {
    await pg.query('DELETE FROM tyre_products WHERE id = $1', [tyre(n)]);
  }

  it('a tyre placed automatically can still be deleted', async () => {
    await addTyre(1, 3);
    await addUnplacedTyresToPrimaryCity();
    await adjustStock({ productId: tyre(1), newStock: 5, reason: 'manual-edit', actor: 'admin' });
    // Without the cleanup the database refuses the delete.
    await expect(deleteTyre(1)).rejects.toThrow();

    expect(await clearCityStockBeforeTyreDelete(tyre(1))).toBe(true);

    await deleteTyre(1);
    expect(await rows('SELECT id FROM tyre_products')).toEqual([]);
  });

  it('keeps everything and refuses when staff recorded a movement in the Stock app', async () => {
    await addTyre(1, 3);
    await addTyre(2, 2);
    await addUnplacedTyresToPrimaryCity();
    await pg.query(
      `INSERT INTO stock_movements (city_id, tyre_product_id, movement_type, quantity_delta, previous_balance, resulting_balance, reason)
       VALUES ($1, $2, 'SALE', -1, 3, 2, NULL)`,
      [GLASGOW, tyre(1)],
    );

    expect(await clearCityStockBeforeTyreDelete(tyre(1))).toBe(false);

    expect(await cityStock(tyre(1))).toBe(3);
    expect(await rows('SELECT movement_type FROM stock_movements WHERE tyre_product_id = $1 ORDER BY movement_type', [tyre(1)])).toEqual([
      { movement_type: 'SALE' }, { movement_type: 'CORRECTION' },
    ]);
    // Another tyre's rows are never touched.
    expect(await clearCityStockBeforeTyreDelete(tyre(1))).toBe(false);
    expect(await cityStock(tyre(2))).toBe(2);
  });

  it('is fine for a tyre with no city rows at all', async () => {
    await addTyre(1, 0);

    expect(await clearCityStockBeforeTyreDelete(tyre(1))).toBe(true);
    await deleteTyre(1);
  });
});
