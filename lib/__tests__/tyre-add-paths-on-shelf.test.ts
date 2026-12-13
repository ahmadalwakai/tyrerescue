import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';

/**
 * A tyre that staff add with a quantity is on the shelf, and a budget one must
 * then be sellable at once: shown as available on the site and offered for an
 * emergency. These run the real add routes against a real database.
 */

const state = vi.hoisted(() => ({ db: null as unknown, pg: null as unknown, webAdmin: true }));

// adjustStock takes its own connection: hand it the same database.
vi.mock('@neondatabase/serverless', () => ({
  Pool: vi.fn(function MockPool() {
    return {
      connect: async () => ({
        query: async (text: string, params?: unknown[]) => (state.pg as PGlite).query(text, params as unknown[]),
        release: () => {},
      }),
      end: async () => {},
    };
  }),
}));
vi.mock('@/lib/integrations/tyrerepair-stock-notify', () => ({ fireTyrerepairStockChanged: vi.fn() }));

vi.mock('@/lib/db', async () => ({
  ...(await import('@/lib/db/schema')),
  db: new Proxy({}, { get: (_target, property) => (state.db as Record<PropertyKey, unknown>)[property] }),
}));
vi.mock('@/app/api/mobile/admin/_lib', () => ({
  getMobileAdminUser: async () => ({ id: '10000000-0000-4000-8000-000000000001', role: 'admin' }),
  unauthorizedResponse: () => new Response(null, { status: 401 }),
  parsePageParams: () => ({ page: 1, limit: 50, offset: 0 }),
}));
vi.mock('@/lib/auth', () => ({
  auth: async () => (state.webAdmin ? { user: { id: '10000000-0000-4000-8000-000000000001', role: 'admin' } } : null),
}));

import { POST as addFromAssistedChat } from '@/app/api/mobile/admin/stock/route';
import { POST as importCsv } from '@/app/api/mobile/admin/stock/bulk/route';
import { POST as addFromWebAdmin } from '@/app/api/admin/stock/route';
import { classifyTyre, pickEmergencyTyre } from '@/lib/budget-inventory';
import { getStockBadge } from '@/lib/inventory/stock-domain';
import { addUnplacedTyresToPrimaryCity } from '@/lib/stock/city-catalogue-sync';

const pg = new PGlite();
const GLASGOW = '20000000-0000-4000-8000-000000000001';

type SavedTyre = {
  id: string; brand: string; size_display: string; season: string; price_new: string | null;
  stock_new: number; is_local_stock: boolean | null; tier: string | null;
};

async function saved(size: string): Promise<SavedTyre> {
  const { rows } = await pg.query<SavedTyre>(
    `SELECT p.id, p.brand, p.size_display, p.season, p.price_new, p.stock_new, p.is_local_stock, c.tier
       FROM tyre_products p LEFT JOIN tyre_catalogue c ON c.id = p.catalogue_id
      WHERE p.size_display = $1`,
    [size],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** The tyre as the public tyres API hands it to the site and to the emergency pick. */
function asTheSiteSeesIt(tyre: SavedTyre) {
  const { isOrderOnly, leadTimeLabel } = classifyTyre(tyre.size_display, tyre.stock_new, tyre.season, tyre.tier);
  return {
    badge: getStockBadge(tyre.stock_new, tyre.is_local_stock, { isOrderOnly, leadTimeLabel }).text,
    emergencyPick: pickEmergencyTyre([{
      id: tyre.id,
      priceNew: tyre.price_new == null ? null : Number(tyre.price_new),
      stockNew: tyre.stock_new,
      tier: tyre.tier,
      isOrderOnly,
      isLocalStock: tyre.is_local_stock,
    }], 1)?.id ?? null,
  };
}

const post = (body: unknown) =>
  new Request('https://www.tyrerescue.uk/api/stock', { method: 'POST', body: JSON.stringify(body) });

const size = (width: number, aspect: number, rim: number) =>
  ({ sizeDisplay: `${width}/${aspect}/R${rim}`, width, aspect, rim });

/** The count the Stock app shows for a tyre, or null when it has no city row. */
async function inStockApp(tyreId: string): Promise<number | null> {
  const { rows } = await pg.query<{ current_stock: number }>(
    'SELECT current_stock FROM stock_inventory_balances WHERE tyre_product_id = $1',
    [tyreId],
  );
  return rows.length === 0 ? null : Number(rows[0].current_stock);
}

beforeAll(async () => {
  state.db = drizzle(pg);
  state.pg = pg;
  // Same columns and defaults as production.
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
    CREATE TABLE stock_cities (
      id uuid PRIMARY KEY, name text, is_active boolean NOT NULL DEFAULT true, created_at timestamptz DEFAULT NOW()
    );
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
    CREATE TABLE inventory_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tyre_id uuid REFERENCES tyre_products(id), booking_id uuid,
      movement_type text, quantity_delta int NOT NULL, stock_after int NOT NULL, actor_user_id uuid, note text,
      created_at timestamptz DEFAULT NOW()
    );
    INSERT INTO stock_cities (id, name) VALUES ('${GLASGOW}', 'Glasgow');
  `);
}, 30_000);

beforeEach(async () => {
  await pg.exec('DELETE FROM inventory_movements; DELETE FROM stock_movements; DELETE FROM stock_inventory_balances; DELETE FROM tyre_products; DELETE FROM tyre_catalogue;');
  state.webAdmin = true;
});

afterAll(async () => { await pg.close(); });

describe('Assisted Chat "+ Add"', () => {
  it('a budget tyre added with a quantity, typed "BU", is on sale at once and offered for an emergency', async () => {
    const response = await addFromAssistedChat(post({ ...size(265, 30, 20), brand: 'BU', stockNew: 2 }));
    expect(response.status).toBe(200);

    const tyre = await saved('265/30/R20');
    expect(tyre).toMatchObject({ brand: 'BU', tier: 'budget', season: 'summer', stock_new: 2, is_local_stock: true });
    expect(asTheSiteSeesIt(tyre)).toEqual({ badge: 'Available for fitting', emergencyPick: tyre.id });
  });

  it('the default brand is the budget brand, and behaves the same', async () => {
    await addFromAssistedChat(post({ ...size(255, 40, 17), stockNew: 1 }));

    const tyre = await saved('255/40/R17');
    expect(tyre).toMatchObject({ brand: 'Budget', tier: 'budget', is_local_stock: true });
    expect(asTheSiteSeesIt(tyre)).toEqual({ badge: 'Available for fitting', emergencyPick: tyre.id });
  });

  it('a tyre added with no quantity is not on the shelf: it stays a special order', async () => {
    await addFromAssistedChat(post({ ...size(225, 40, 17), brand: 'Budget', stockNew: 0 }));

    const tyre = await saved('225/40/R17');
    expect(tyre).toMatchObject({ tier: 'budget', stock_new: 0, is_local_stock: false });
    expect(asTheSiteSeesIt(tyre)).toEqual({ badge: 'Special order', emergencyPick: null });
  });

  it('another brand is on the shelf too, but is never an emergency tyre', async () => {
    await addFromAssistedChat(post({ ...size(205, 50, 19), brand: 'Goodyear', stockNew: 1 }));

    const tyre = await saved('205/50/R19');
    expect(tyre).toMatchObject({ brand: 'Goodyear', tier: 'mid', stock_new: 1, is_local_stock: true });
    expect(asTheSiteSeesIt(tyre)).toEqual({ badge: 'Special order', emergencyPick: null });
  });

  it('a brand with a plus sign is not taken for the budget brand', async () => {
    await addFromAssistedChat(post({ ...size(245, 45, 18), brand: 'B+', stockNew: 2 }));

    const tyre = await saved('245/45/R18');
    expect(tyre.tier).toBe('mid');
    expect(asTheSiteSeesIt(tyre).emergencyPick).toBeNull();
  });
});

describe('Assisted Chat CSV import', () => {
  it('budget rows with a quantity are on sale at once; a row with none is not on the shelf', async () => {
    const response = await importCsv(post({
      rows: [
        { size: '265/30/R20', brand: 'Budget', season: 'summer', stock: 4 },
        { size: '255/35/R19', brand: 'Budg', season: 'summer', stock: 1 },
        { size: '275/35/R22', brand: 'B', season: 'summer', stock: 0 },
        { size: '205/55/R16', brand: 'Michelin', season: 'summer', stock: 2 },
      ],
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ imported: 4, updated: 0, errors: [] });

    const first = await saved('265/30/R20');
    expect(first).toMatchObject({ tier: 'budget', stock_new: 4, is_local_stock: true });
    expect(asTheSiteSeesIt(first)).toEqual({ badge: 'Available for fitting', emergencyPick: first.id });

    const shortened = await saved('255/35/R19');
    expect(shortened).toMatchObject({ brand: 'Budg', tier: 'budget', is_local_stock: true });
    expect(asTheSiteSeesIt(shortened)).toEqual({ badge: 'Available for fitting', emergencyPick: shortened.id });

    const none = await saved('275/35/R22');
    expect(none).toMatchObject({ tier: 'budget', stock_new: 0, is_local_stock: false });
    expect(asTheSiteSeesIt(none)).toEqual({ badge: 'Special order', emergencyPick: null });

    const other = await saved('205/55/R16');
    expect(other).toMatchObject({ tier: 'mid', is_local_stock: true });
    expect(asTheSiteSeesIt(other)).toEqual({ badge: 'Special order', emergencyPick: null });
  });
});

describe('Assisted Chat CSV import over a size already in stock', () => {
  it('sets the same count on the site and in the Stock app, and records it in both ledgers', async () => {
    await importCsv(post({ rows: [{ size: '265/30/R20', brand: 'Budget', season: 'summer', stock: 1 }] }));
    const first = await saved('265/30/R20');
    // The Stock app gives it a city row the next time its list is opened.
    await pg.query(
      `INSERT INTO stock_inventory_balances (id, city_id, tyre_product_id, current_stock, reserved_stock, ordered_stock, min_stock, target_stock, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, 1, 0, 0, 0, 0, NOW(), NOW())`,
      [GLASGOW, first.id],
    );

    const response = await importCsv(post({ rows: [{ size: '265/30/R20', brand: 'Budget', season: 'summer', stock: 4 }] }));
    expect(await response.json()).toMatchObject({ imported: 0, updated: 1, errors: [] });

    expect(await saved('265/30/R20')).toMatchObject({ stock_new: 4, is_local_stock: true });
    expect(await inStockApp(first.id)).toBe(4);
    const site = await pg.query('SELECT movement_type, quantity_delta, stock_after FROM inventory_movements');
    expect(site.rows).toEqual([{ movement_type: 'import', quantity_delta: 3, stock_after: 4 }]);
    const app = await pg.query(`SELECT movement_type::text AS movement_type, quantity_delta, resulting_balance, reason FROM stock_movements`);
    expect(app.rows).toEqual([{ movement_type: 'CORRECTION', quantity_delta: 3, resulting_balance: 4, reason: 'admin_stock_edit' }]);
  });

  it('puts an "ordered in" tyre on the shelf when the import gives it a quantity', async () => {
    await importCsv(post({ rows: [{ size: '205/50/R19', brand: 'Budget', season: 'summer', stock: 0 }] }));
    expect(await saved('205/50/R19')).toMatchObject({ is_local_stock: false });

    await importCsv(post({ rows: [{ size: '205/50/R19', brand: 'Budget', season: 'summer', stock: 2 }] }));

    const tyre = await saved('205/50/R19');
    expect(tyre).toMatchObject({ stock_new: 2, is_local_stock: true });
    expect(await inStockApp(tyre.id)).toBe(2);
    expect(asTheSiteSeesIt(tyre).badge).toBe('Available for fitting');
  });

  it('keeps the counted stock when the file gives 0, which the app also sends for an empty cell', async () => {
    await importCsv(post({ rows: [{ size: '255/40/R17', brand: 'Budget', season: 'summer', stock: 3 }] }));

    await importCsv(post({ rows: [{ size: '255/40/R17', brand: 'Budget', season: 'summer', stock: 0 }] }));

    expect((await saved('255/40/R17')).stock_new).toBe(3);
  });
});

describe('Assisted Chat CSV import never turns one brand into another', () => {
  const row = (brand: string | undefined, stock: number, price?: number) =>
    ({ size: '205/55/R16', brand, season: 'summer', stock, price });
  const tyres = async () => (await pg.query<{ brand: string; stock_new: number; price_new: string }>(
    `SELECT brand, stock_new, price_new FROM tyre_products ORDER BY brand`,
  )).rows.map((tyre) => [tyre.brand, Number(tyre.stock_new), Number(tyre.price_new)]);

  it('adds a second brand beside the first and leaves the budget tyres counted', async () => {
    await importCsv(post({ rows: [row('Budget', 4, 45)] }));
    await importCsv(post({ rows: [row('Michelin', 2, 90)] }));

    expect(await tyres()).toEqual([['Budget', 4, 45], ['Michelin', 2, 90]]);
  });

  it('updates the budget tyre however the budget brand is typed, keeping its price when none is given', async () => {
    await importCsv(post({ rows: [row('Budget', 4, 45)] }));
    const response = await importCsv(post({ rows: [row('Budg', 6)] }));

    expect(await response.json()).toMatchObject({ imported: 0, updated: 1 });
    expect(await tyres()).toEqual([['Budg', 6, 45]]);
  });

  it('a row with no brand updates the only tyre of that size without renaming it', async () => {
    await importCsv(post({ rows: [row('Goodyear', 1, 70)] }));
    await importCsv(post({ rows: [row(undefined, 3)] }));

    expect(await tyres()).toEqual([['Goodyear', 3, 70]]);
  });

  it('a row with no brand for a size held in two brands is reported and changes nothing', async () => {
    await importCsv(post({ rows: [row('Budget', 4, 45), row('Michelin', 2, 90)] }));
    const response = await importCsv(post({ rows: [row(undefined, 9)] }));

    expect((await response.json()).errors).toHaveLength(1);
    expect(await tyres()).toEqual([['Budget', 4, 45], ['Michelin', 2, 90]]);
  });

  it('a price list with no quantities changes the price and leaves the counted stock alone', async () => {
    await importCsv(post({ rows: [row('Budget', 4, 45)] }));
    const { id } = await saved('205/55/R16');
    // Opening the list in the Stock app gives a new tyre its city count.
    await addUnplacedTyresToPrimaryCity();
    expect(await inStockApp(id)).toBe(4);

    const response = await importCsv(post({ rows: [row('Budget', 0, 50)] }));

    const body = await response.json();
    expect(body).toMatchObject({ updated: 1 });
    expect(body.errors[0].message).toContain('left as it is');
    expect(await tyres()).toEqual([['Budget', 4, 50]]);
    expect(await inStockApp(id)).toBe(4);
  });

  it('"insert new only" still leaves a listed size alone', async () => {
    await importCsv(post({ rows: [row('Budget', 4, 45)] }));
    await importCsv(post({ rows: [row('Michelin', 2, 90)], mode: 'insert' }));

    expect(await tyres()).toEqual([['Budget', 4, 45]]);
  });
});

describe('web admin "Current Stock" add', () => {
  it('a summer budget tyre typed "B" is on sale at once and offered for an emergency', async () => {
    const response = await addFromWebAdmin(post({ ...size(265, 30, 20), brand: 'B', stockNew: 2, season: 'summer' }));
    expect(response.status).toBe(201);

    const tyre = await saved('265/30/R20');
    expect(tyre).toMatchObject({ tier: 'budget', season: 'summer', is_local_stock: true });
    expect(asTheSiteSeesIt(tyre)).toEqual({ badge: 'Available for fitting', emergencyPick: tyre.id });
  });

  it('refuses a caller who is not an admin', async () => {
    state.webAdmin = false;
    const response = await addFromWebAdmin(post({ ...size(265, 30, 20), brand: 'B', stockNew: 2 }));
    expect(response.status).toBe(401);
    expect((await pg.query('SELECT 1 FROM tyre_products')).rows).toHaveLength(0);
  });
});
