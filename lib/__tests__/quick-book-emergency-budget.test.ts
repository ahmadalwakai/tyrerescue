// Emergency callouts quote a budget tyre first (owner's rule, 2026-12-01),
// and are never refused over stock: without one the size is priced as before.
// Disposable PostgreSQL and the real pricing function; no live database.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({ db: null as unknown as PgliteDatabase<typeof schema> }));

vi.mock('@/lib/db', () => ({
  db: new Proxy({}, {
    get(_target, key) {
      const value = Reflect.get(state.db, key);
      return typeof value === 'function' ? value.bind(state.db) : value;
    },
  }),
}));

import {
  calculateQuickBookPricing,
  QuickBookPricingError,
  type QuickBookPricingInput,
  type QuickBookTyreLineSelection,
} from '../quick-book-pricing';
import { isBudgetTyre } from '../budget-inventory';

const pg = new PGlite();
const SIZE = '205/55/R16';
const OTHER_SIZE = '225/45/R17';
const TUESDAY = new Date('2026-06-02T10:00:00Z'); // No weekend or bank holiday fee.

async function createTable(table: PgTable) {
  const dialect = new PgDialect();
  const { name, columns } = getTableConfig(table);
  const definitions = columns.map((column) => {
    let defaultSql = '';
    if (column.default !== undefined) {
      defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
    }
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
  });
  await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
}

let serial = 0;

interface TyreSeed {
  size?: string;
  /** null leaves the tyre without a catalogue row, so it has no tier. */
  tier?: 'budget' | 'mid' | 'premium' | null;
  price?: string | null;
  stock?: number;
  season?: schema.TyreSeason;
  featured?: boolean;
  local?: boolean;
}

async function addTyre(seed: TyreSeed): Promise<string> {
  serial += 1;
  const shared = {
    brand: `Brand ${serial}`,
    pattern: `Pattern ${serial}`,
    width: 205,
    aspect: 55,
    rim: 16,
    sizeDisplay: seed.size ?? SIZE,
    season: seed.season ?? 'summer',
    slug: `tyre-${serial}`,
  };
  let catalogueId: string | null = null;
  if (seed.tier !== null) {
    const [catalogue] = await state.db
      .insert(schema.tyreCatalogue)
      .values({ ...shared, tier: seed.tier ?? 'budget' })
      .returning({ id: schema.tyreCatalogue.id });
    catalogueId = catalogue.id;
  }
  const [product] = await state.db
    .insert(schema.tyreProducts)
    .values({
      ...shared,
      catalogueId,
      priceNew: seed.price === undefined ? '50.00' : seed.price,
      stockNew: seed.stock ?? 0,
      featured: seed.featured ?? false,
      isLocalStock: seed.local ?? true,
    })
    .returning({ id: schema.tyreProducts.id });
  return product.id;
}

/** A size held in every type: what the shelf looks like on a normal day. */
async function seedMixedShelf() {
  const premium = await addTyre({ tier: 'premium', price: '150.00', stock: 9, featured: true });
  const mid = await addTyre({ tier: 'mid', price: '90.00', stock: 6 });
  const budgetDear = await addTyre({ tier: 'budget', price: '60.00', stock: 2 });
  const budgetCheap = await addTyre({ tier: 'budget', price: '55.00', stock: 4 });
  const budgetSoldOut = await addTyre({ tier: 'budget', price: '40.00', stock: 0 });
  const budgetOrderedIn = await addTyre({ tier: 'budget', price: '45.00', stock: 5, local: false });
  return { premium, mid, budgetDear, budgetCheap, budgetSoldOut, budgetOrderedIn };
}

/** Pricing from a typed size, as Quick entry and admin quick-book ask for it. */
function priceFromSize(overrides: Partial<QuickBookPricingInput> = {}) {
  return calculateQuickBookPricing({
    serviceType: 'fit',
    tyreSize: SIZE,
    tyreCount: 1,
    distanceMiles: 5,
    bookingDate: TUESDAY,
    resolveTyreFromSize: true,
    requireTyreForFit: true,
    pricingContext: 'assisted_chat',
    ...overrides,
  });
}

async function refusal(pricing: Promise<unknown>): Promise<QuickBookPricingError> {
  const error = await pricing.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(QuickBookPricingError);
  return error as QuickBookPricingError;
}

beforeAll(async () => {
  for (const table of [schema.tyreCatalogue, schema.tyreProducts, schema.pricingRules, schema.bankHolidays]) {
    await createTable(table);
  }
  state.db = drizzle(pg, { schema });
}, 30_000);

beforeEach(async () => {
  await pg.exec('TRUNCATE tyre_catalogue, tyre_products, pricing_rules, bank_holidays');
});

afterAll(async () => {
  await pg.close();
});

describe('emergency price from a size alone', () => {
  it.each([
    ['assisted_chat'],
    ['admin_quick_book'],
    ['emergency_mobile_fitting'],
    [undefined],
  ] as const)('quotes the cheapest budget tyre held in stock (context %s)', async (pricingContext) => {
    const shelf = await seedMixedShelf();

    const result = await priceFromSize({ pricingContext });

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: shelf.budgetCheap, unitPrice: 55 });
    expect(result.tyreSelections).toEqual([
      { tyreId: shelf.budgetCheap, quantity: 1, unitPrice: 55, service: 'fit' },
    ]);
    expect(result.breakdown.totalTyreCost).toBe(55);
    expect(result.breakdown.mode).toBe('emergency_mobile');
  });

  it('quotes a budget tyre in a size that was never on the first stock sheet', async () => {
    const size = '275/40/R20';
    expect(isBudgetTyre(size)).toBe(false);
    // With the budget tyre alone in its size, any way of picking would return it.
    await addTyre({ size, tier: 'premium', price: '210.00', stock: 9, featured: true });
    const budget = await addTyre({ size, tier: 'budget', price: '120.00', stock: 2 });

    const result = await priceFromSize({ tyreSize: ' 275/40/r20 ' });

    expect(result.normalizedTyreSize).toBe(size);
    expect(result.selectedTyreSnapshot?.productId).toBe(budget);
  });

  it('prefers the budget tyre over a featured, better-stocked premium one', async () => {
    // The case the old pick got wrong: featured first, then most stock.
    await addTyre({ tier: 'premium', price: '150.00', stock: 9, featured: true });
    const budget = await addTyre({ tier: 'budget', price: '55.00', stock: 1 });

    const result = await priceFromSize();

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: budget, unitPrice: 55 });
    expect(result.breakdown.totalTyreCost).toBe(55);
  });

  it('prefers a budget tyre the shelf holds, even one short of the job', async () => {
    await addTyre({ tier: 'premium', price: '150.00', stock: 9, featured: true });
    const budget = await addTyre({ tier: 'budget', price: '55.00', stock: 1 });

    const result = await priceFromSize({ tyreCount: 2 });

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: budget, unitPrice: 55 });
    expect(result.breakdown.totalTyreCost).toBe(110);
  });

  it('takes the budget tyre that covers the whole job before a cheaper one that does not', async () => {
    await addTyre({ tier: 'budget', price: '55.00', stock: 1 });
    const enough = await addTyre({ tier: 'budget', price: '70.00', stock: 2 });

    const result = await priceFromSize({ tyreCount: 2 });

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: enough, unitPrice: 70 });
    expect(result.breakdown.totalTyreCost).toBe(140);
  });

  it('counts lines that share a size together', async () => {
    const small = await addTyre({ tier: 'budget', price: '55.00', stock: 3 });
    const large = await addTyre({ tier: 'budget', price: '70.00', stock: 4 });
    const tyreLines = [
      { id: 'front', size: SIZE, quantity: 2 },
      { id: 'rear', size: ' 205/55/r16 ', quantity: 2 },
    ];

    // Four of one size: the cheaper tyre holds three, so the dearer one is the pick for both lines.
    const result = await priceFromSize({ tyreCount: 4, tyreLines });
    expect(result.tyreLineSelections.map((line) => [line.id, line.productId, line.quantity])).toEqual([
      ['front', large, 2],
      ['rear', large, 2],
    ]);
    expect(result.breakdown.totalTyreCost).toBe(280);

    await state.db.update(schema.tyreProducts).set({ stockNew: 4 });
    const cheaper = await priceFromSize({ tyreCount: 4, tyreLines });
    expect(cheaper.tyreLineSelections.map((line) => line.productId)).toEqual([small, small]);
    expect(cheaper.breakdown.totalTyreCost).toBe(220);
  });
});

describe('an emergency is never refused over stock', () => {
  // Without a budget tyre on the shelf the size is priced with the tyre the
  // automatic pick has always used: featured, then local, most stock, cheapest.
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('prices a size held only as mid-range or premium with the usual pick', async () => {
    const premium = await addTyre({ tier: 'premium', price: '150.00', stock: 9, featured: true });
    await addTyre({ tier: 'mid', price: '90.00', stock: 6 });

    const result = await priceFromSize();

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: premium, unitPrice: 150 });
    expect(result.breakdown.mode).toBe('emergency_mobile');
    expect(warn).toHaveBeenCalledWith(
      '[quick-book] emergency priced without a budget tyre in stock',
      { size: SIZE, quantity: 1 },
    );
  });

  it('prices with the tyre on the shelf when the budget tyre is counted at zero', async () => {
    // The count may be behind, but the shelf tyre is the one that can be fitted now.
    await addTyre({ tier: 'budget', price: '55.00', stock: 0 });
    const mid = await addTyre({ tier: 'mid', price: '90.00', stock: 1 });

    const result = await priceFromSize();

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: mid, unitPrice: 90 });
  });

  it('still prices a budget tyre counted at zero when it is the only tyre in that size', async () => {
    const budget = await addTyre({ tier: 'budget', price: '55.00', stock: 0 });

    const result = await priceFromSize();

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: budget, unitPrice: 55 });
  });

  it.each([
    ['ordered in rather than held', { tier: 'budget', local: false }],
    ['all-season, which classifyTyre marks special order', { tier: 'budget', season: 'allseason' }],
    ['without a tier', { tier: null }],
  ] as const)('prices the only tyre in a size when it is %s', async (_label, seed) => {
    const only = await addTyre({ ...seed, price: '45.00', stock: 5 });

    const result = await priceFromSize();

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: only, unitPrice: 45 });
  });

  it('does not log when a budget tyre was found', async () => {
    await addTyre({ tier: 'budget', price: '55.00', stock: 2 });

    await priceFromSize();

    expect(warn).not.toHaveBeenCalled();
  });

  it('prices each size of a mixed job on its own', async () => {
    const budget = await addTyre({ tier: 'budget', price: '55.00', stock: 4 });
    const premium = await addTyre({ size: OTHER_SIZE, tier: 'premium', price: '180.00', stock: 4 });

    const result = await priceFromSize({
      tyreCount: 4,
      tyreLines: [
        { id: 'front', size: SIZE, quantity: 2 },
        { id: 'rear', size: OTHER_SIZE, quantity: 2 },
      ],
    });

    expect(result.tyreLineSelections.map((line) => [line.id, line.productId])).toEqual([
      ['front', budget],
      ['rear', premium],
    ]);
    expect(result.breakdown.totalTyreCost).toBe(470);
  });

  it('keeps the old message for a size that is not sold at all', async () => {
    const error = await refusal(priceFromSize());

    expect(error.status).toBe(400);
    expect(error.message).toBe(`No active tyre product found for ${SIZE}`);
    // The customer's location link tries the van (C) tyre only on this refusal.
    expect(error.code).toBe('NO_TYRE');
  });
});

describe('what stays as it was', () => {
  it.each([
    ['scheduled_mobile_fitting'],
    ['manual_quote'],
  ] as const)('a later booking is still quoted with any type (context %s)', async (pricingContext) => {
    const shelf = await seedMixedShelf();

    const result = await priceFromSize({ pricingContext });

    // Featured first, then local, most stock, cheapest: the premium tyre.
    expect(result.selectedTyreSnapshot).toMatchObject({ productId: shelf.premium, unitPrice: 150 });
    expect(result.breakdown.totalTyreCost).toBe(150);
    expect(result.breakdown.mode).toBe('scheduled_mobile');
  });

  it('a later booking can be quoted with a tyre that has to be ordered', async () => {
    const mid = await addTyre({ tier: 'mid', price: '90.00', stock: 0 });

    const result = await priceFromSize({ pricingContext: 'scheduled_mobile_fitting' });

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: mid, unitPrice: 90 });
  });

  it('an emergency is priced with the tyre the admin chose, budget or not', async () => {
    const shelf = await seedMixedShelf();

    const result = await priceFromSize({
      resolveTyreFromSize: false,
      selectedTyreSnapshot: {
        productId: shelf.premium,
        unitPrice: 150,
        brand: 'Chosen brand',
        pattern: 'Chosen pattern',
        sizeDisplay: SIZE,
      },
    });

    expect(result.selectedTyreSnapshot).toMatchObject({ productId: shelf.premium, unitPrice: 150, brand: 'Chosen brand' });
    expect(result.breakdown.totalTyreCost).toBe(150);
    expect(result.breakdown.mode).toBe('emergency_mobile');
  });

  it('an emergency keeps its stored tyre lines, as finalize sends them, with no budget stock left', async () => {
    const premium = await addTyre({ tier: 'premium', price: '150.00', stock: 0 });
    const stored: QuickBookTyreLineSelection = {
      id: 'tyre-1',
      productId: premium,
      unitPrice: 150,
      brand: 'Stored brand',
      pattern: 'Stored pattern',
      sizeDisplay: SIZE,
      requestedSize: SIZE,
      normalizedSize: SIZE,
      quantity: 2,
      service: 'fit',
    };

    const result = await priceFromSize({
      tyreCount: 2,
      tyreLines: [{ id: 'tyre-1', size: SIZE, quantity: 2 }],
      resolveTyreFromSize: false,
      selectedTyreSnapshots: [stored],
    });

    expect(result.tyreLineSelections).toHaveLength(1);
    expect(result.tyreLineSelections[0]).toMatchObject({ productId: premium, unitPrice: 150, quantity: 2 });
    expect(result.breakdown.totalTyreCost).toBe(300);
  });

  it.each([
    ['repair'],
    ['assess'],
    ['locking_nut'],
  ] as const)('an emergency %s job needs no tyre in stock', async (serviceType) => {
    await addTyre({ tier: 'premium', price: '150.00', stock: 9 });

    const result = await priceFromSize({ serviceType, requireTyreForFit: false });

    expect(result.selectedTyreSnapshot).toBeNull();
    expect(result.tyreSelections).toEqual([]);
    expect(result.breakdown.totalTyreCost).toBe(0);
    expect(result.breakdown.total).toBeGreaterThan(0);
  });
});
