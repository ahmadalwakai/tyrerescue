import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const state = vi.hoisted(() => ({ pg: null as unknown, failOn: '' }));

vi.mock('@neondatabase/serverless', () => ({
  Pool: vi.fn(function MockPool() {
    return {
      connect: async () => ({
        query: async (text: string, params?: unknown[]) => {
          if (state.failOn && text.includes(state.failOn)) throw new Error('simulated failure');
          return (state.pg as PGlite).query(text, params as unknown[]);
        },
        release: () => {},
      }),
      end: async () => {},
    };
  }),
}));

import { cleanNewTyreBrand, createTyreInCity, parseNewTyreSize } from '@/lib/stock/create-city-tyre';

const GLASGOW = '20000000-0000-4000-8000-000000000001';
const CLOSED = '20000000-0000-4000-8000-000000000003';
const pg = new PGlite();

async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query(text, params)).rows as T[];
}

beforeAll(async () => {
  state.pg = pg;
  // Same columns, NOT NULLs, defaults and unique indexes as production.
  await pg.exec(`
    CREATE TABLE tyre_catalogue (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      brand varchar(100) NOT NULL, pattern varchar(200) NOT NULL,
      width int NOT NULL, aspect int NOT NULL, rim int NOT NULL,
      size_display varchar(20) NOT NULL, season text NOT NULL DEFAULT 'allseason',
      speed_rating varchar(5), load_index int, wet_grip varchar(5), fuel_efficiency varchar(5),
      noise_db int, run_flat boolean DEFAULT false, slug varchar(255) NOT NULL UNIQUE,
      created_at timestamptz DEFAULT NOW(), tier text NOT NULL DEFAULT 'mid', suggested_price_new numeric
    );
    CREATE TABLE tyre_products (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      brand varchar(100) NOT NULL, pattern varchar(200) NOT NULL,
      width int NOT NULL, aspect int NOT NULL, rim int NOT NULL,
      size_display varchar(20) NOT NULL, season text NOT NULL,
      speed_rating varchar(5), load_index int, wet_grip varchar(5), fuel_efficiency varchar(5),
      noise_db int, run_flat boolean DEFAULT false, price_new numeric, stock_new int DEFAULT 0,
      available_new boolean DEFAULT true, featured boolean DEFAULT false, images text[],
      slug varchar(255) NOT NULL UNIQUE, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
      catalogue_id uuid REFERENCES tyre_catalogue(id), stock_ordered int DEFAULT 0,
      is_local_stock boolean DEFAULT true, barcode varchar(100)
    );
    CREATE TABLE stock_cities (id uuid PRIMARY KEY, name text, is_active boolean NOT NULL DEFAULT true);
    CREATE TABLE stock_inventory_balances (
      id uuid PRIMARY KEY, city_id uuid NOT NULL REFERENCES stock_cities(id),
      tyre_product_id uuid NOT NULL REFERENCES tyre_products(id),
      current_stock int NOT NULL CHECK (current_stock >= 0), reserved_stock int NOT NULL, ordered_stock int NOT NULL,
      min_stock int NOT NULL, target_stock int NOT NULL,
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
    );
    CREATE UNIQUE INDEX stock_inventory_balances_city_product_unique ON stock_inventory_balances (city_id, tyre_product_id);
    CREATE TYPE stock_movement_type AS ENUM ('RECEIVED','SALE','SALE_REVERSAL','RETURN','DAMAGED','CORRECTION');
    CREATE TABLE stock_movements (
      id uuid PRIMARY KEY, city_id uuid NOT NULL REFERENCES stock_cities(id),
      tyre_product_id uuid NOT NULL REFERENCES tyre_products(id),
      movement_type stock_movement_type NOT NULL,
      quantity_delta int NOT NULL CHECK (quantity_delta != 0),
      previous_balance int NOT NULL, resulting_balance int NOT NULL,
      actor_user_id uuid, reason text, note text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      occurred_at timestamptz NOT NULL, created_at timestamptz NOT NULL
    );
    INSERT INTO stock_cities VALUES ('${GLASGOW}', 'Glasgow', true), ('${CLOSED}', 'Closed', false);
  `);
}, 30_000);

afterAll(async () => { await pg.close(); });

beforeEach(async () => {
  state.failOn = '';
  await pg.exec('DELETE FROM stock_movements; DELETE FROM stock_inventory_balances; DELETE FROM tyre_products; DELETE FROM tyre_catalogue;');
});

describe('reading the size staff typed', () => {
  it.each([
    ['225/40/R17', '225/40/R17'],
    ['225/40R17', '225/40/R17'],
    ['225/40/17', '225/40/R17'],
    ['225 40 17', '225/40/R17'],
    ['2254017', '225/40/R17'],
    [' 225/40 zr17 ', '225/40/R17'],
    ['195/75/r16c', '195/75/R16C'],
    ['155/R13', '155/R13'],
  ])('%s -> %s', (typed, stored) => {
    expect(parseNewTyreSize(typed)?.sizeDisplay).toBe(stored);
  });

  it.each(['225/40', '225', 'budget', '', '999/40/R17', '225/40/R99', '22/40/R17', '225/00/R17', '225/05/R17', '22540170', null, 17])('rejects %s', (typed) => {
    expect(parseNewTyreSize(typed)).toBeNull();
  });

  it('cleans the brand and falls back to Budget', () => {
    expect(cleanNewTyreBrand('  Good   year ')).toBe('Good year');
    expect(cleanNewTyreBrand('')).toBe('Budget');
    expect(cleanNewTyreBrand(undefined)).toBe('Budget');
    expect(cleanNewTyreBrand('---')).toBeNull();
    expect(cleanNewTyreBrand('x'.repeat(61))).toBeNull();
    expect(cleanNewTyreBrand(5)).toBeNull();
  });
});

describe('adding a new tyre from the Stock app', () => {
  it('creates the tyre with no stock and places it in the city', async () => {
    const result = await createTyreInCity({ cityId: GLASGOW, size: '225 40 17' });

    expect(result).toMatchObject({ success: true, sizeDisplay: '225/40/R17', brand: 'Budget', created: true, addedToCity: true });
    expect(await rows('SELECT brand, pattern, width, aspect, rim, size_display, season, stock_new, available_new, is_local_stock, price_new IS NOT NULL AS priced, catalogue_id IS NOT NULL AS linked FROM tyre_products')).toEqual([{
      brand: 'Budget', pattern: 'Summer', width: 225, aspect: 40, rim: 17, size_display: '225/40/R17', season: 'summer',
      stock_new: 0, available_new: true, is_local_stock: true, priced: true, linked: true,
    }]);
    expect(await rows('SELECT tier, size_display FROM tyre_catalogue')).toEqual([{ tier: 'budget', size_display: '225/40/R17' }]);
    expect(await rows('SELECT city_id, current_stock FROM stock_inventory_balances')).toEqual([{ city_id: GLASGOW, current_stock: 0 }]);
  });

  it('adding the same tyre again creates nothing new', async () => {
    const first = await createTyreInCity({ cityId: GLASGOW, size: '225/40/R17', brand: 'Budget' });
    const second = await createTyreInCity({ cityId: GLASGOW, size: '225/40R17', brand: 'budget' });

    expect(second).toMatchObject({ success: true, created: false, addedToCity: false });
    expect(second.success && first.success && second.tyreProductId === first.tyreProductId).toBe(true);
    expect(await rows('SELECT id FROM tyre_products')).toHaveLength(1);
    expect(await rows('SELECT id FROM tyre_catalogue')).toHaveLength(1);
    expect(await rows('SELECT id FROM stock_inventory_balances')).toHaveLength(1);
  });

  it('a different brand of the same size is a separate tyre, spelled like the existing brand', async () => {
    await pg.query(
      `INSERT INTO tyre_products (brand, pattern, width, aspect, rim, size_display, season, slug)
       VALUES ('Goodyear ', 'Summer', 205, 50, 19, '205/50/R19', 'summer', 'existing-goodyear')`,
    );
    await createTyreInCity({ cityId: GLASGOW, size: '225/40/R17' });

    const result = await createTyreInCity({ cityId: GLASGOW, size: '225/40/R17', brand: 'goodyear', season: 'winter' });

    expect(result).toMatchObject({ success: true, created: true, brand: 'Goodyear' });
    expect(await rows("SELECT brand, season, pattern FROM tyre_products WHERE size_display = '225/40/R17' ORDER BY brand")).toEqual([
      { brand: 'Budget', season: 'summer', pattern: 'Summer' },
      { brand: 'Goodyear', season: 'winter', pattern: 'Winter' },
    ]);
    expect(await rows("SELECT tier FROM tyre_catalogue WHERE brand = 'Goodyear'")).toEqual([{ tier: 'mid' }]);
  });

  it('saves a shortened budget brand as a budget tyre, not mid-range', async () => {
    // Staff type "B", "BU" or "Budg". As mid-range the tyre is a special
    // order online and is never offered for an emergency.
    const result = await createTyreInCity({ cityId: GLASGOW, size: '265/30/R20', brand: 'Budg' });

    expect(result).toMatchObject({ success: true, created: true, brand: 'Budg' });
    expect(await rows("SELECT tier FROM tyre_catalogue WHERE size_display = '265/30/R20'")).toEqual([{ tier: 'budget' }]);
  });

  it('places a tyre that exists in the list but not in this city, without duplicating it', async () => {
    const [existing] = await rows<{ id: string }>(
      `INSERT INTO tyre_products (brand, pattern, width, aspect, rim, size_display, season, slug, stock_new)
       VALUES ('Budget', 'Summer', 255, 40, 17, '255/40/R17', 'summer', 'existing-budget', 1) RETURNING id`,
    );

    const result = await createTyreInCity({ cityId: GLASGOW, size: '255/40/R17' });

    expect(result).toMatchObject({ success: true, tyreProductId: existing.id, created: false, addedToCity: true });
    expect(await rows('SELECT id FROM tyre_products')).toHaveLength(1);
    // Its existing total becomes the city count instead of being lost.
    expect(await rows('SELECT current_stock FROM stock_inventory_balances')).toEqual([{ current_stock: 1 }]);
    expect(await rows('SELECT movement_type, quantity_delta, previous_balance, resulting_balance, reason FROM stock_movements')).toEqual([
      { movement_type: 'CORRECTION', quantity_delta: 1, previous_balance: 0, resulting_balance: 1, reason: 'catalogue_sync' },
    ]);
  });

  it('rejects a bad size or brand without touching the database', async () => {
    expect(await createTyreInCity({ cityId: GLASGOW, size: '225/40' })).toMatchObject({ success: false, code: 'INVALID_SIZE' });
    expect(await createTyreInCity({ cityId: GLASGOW, size: '225/40/R17', brand: '***' })).toMatchObject({ success: false, code: 'INVALID_BRAND' });
    expect(await rows('SELECT id FROM tyre_products')).toEqual([]);
  });

  it('refuses an inactive city', async () => {
    expect(await createTyreInCity({ cityId: CLOSED, size: '225/40/R17' })).toMatchObject({ success: false, code: 'CITY_NOT_FOUND' });
    expect(await rows('SELECT id FROM tyre_products')).toEqual([]);
  });

  it('leaves nothing behind when a later step fails', async () => {
    state.failOn = 'INSERT INTO stock_inventory_balances';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await createTyreInCity({ cityId: GLASGOW, size: '225/40/R17' })).toMatchObject({ success: false, code: 'DB_ERROR' });

    expect(await rows('SELECT id FROM tyre_products')).toEqual([]);
    expect(await rows('SELECT id FROM tyre_catalogue')).toEqual([]);
    logged.mockRestore();
  });
});
