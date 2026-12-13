// Emergency callouts quote budget tyres only (owner's rule, 2026-12-01), seen
// from the admin apps: real route handlers and pricing on a disposable
// PostgreSQL; no live account, maps, weather or messages.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({
  db: null as unknown as PgliteDatabase<typeof schema>,
  auth: vi.fn(),
  distance: {
    distanceMiles: 5, pricingDistanceMiles: 5, garageDistanceMiles: 5, durationMinutes: 15,
    distanceSource: 'garage', pricingDistanceSource: 'garage', originLat: 55.8, originLng: -4.2,
    distanceFloorApplied: false,
  },
}));

vi.mock('@/lib/db', () => ({
  db: new Proxy({}, {
    get(_target, key) {
      const value = Reflect.get(state.db, key);
      return typeof value === 'function' ? value.bind(state.db) : value;
    },
  }),
}));
vi.mock('@/lib/auth', () => ({ requireAdminMobile: state.auth }));
vi.mock('@/lib/payments/stripe-payment-lock', () => ({
  withStripePaymentLock: async (_key: string, work: (client: object) => unknown) => work({}),
}));
vi.mock('drizzle-orm/neon-serverless', () => ({
  drizzle: () => ({ transaction: (work: (tx: unknown) => Promise<unknown>) => state.db.transaction((tx) => work(tx)) }),
}));
vi.mock('@/lib/config/site', () => ({
  getAppOrigin: () => 'https://isolated.invalid',
  getOutboundUrl: () => 'https://isolated.invalid',
}));
vi.mock('@/lib/mapbox', () => ({ geocodeAddress: vi.fn(), resolveDistance: vi.fn(async () => state.distance) }));
vi.mock('@/lib/quick-book-distance', () => ({
  resolveQuickBookDistance: vi.fn(async () => state.distance),
  distanceResultToKm: () => 8.05,
}));
vi.mock('@/lib/weather', () => ({ getWeatherPricingContext: vi.fn(async () => null) }));
vi.mock('@/lib/security', () => ({
  checkRateLimit: async () => ({ ok: true }),
  getClientIp: () => 'test',
  logSecurityRejection: vi.fn(),
  RATE_LIMITS: { locationShare: {} },
  rateLimitedResponse: vi.fn(),
}));

import { POST as create } from '../../app/api/admin/quick-book/route';
import { PATCH } from '../../app/api/admin/quick-book/[id]/route';
import { POST as shareLocation } from '../../app/api/location-share/[token]/route';

const pg = new PGlite();
const adminId = '10000000-0000-4000-8000-000000000001';
const SIZE = '205/55/R16';
const appointment = '2026-06-02T09:00:00.000Z'; // 10 am London during BST.

/** The pricing fields Assisted Chat 1.0.24 sends when "Get price & ETA" is pressed. */
const tyreLines = [{ id: 'tyre-1', size: SIZE, quantity: 1 }];
const quickEntry = {
  customerName: 'Isolated caller',
  customerPhone: '07700900123',
  customerEmailMode: 'walk_in_customer',
  locationMethod: 'address',
  locationAddress: 'Isolated road',
  locationLat: 55.8,
  locationLng: -4.2,
  serviceType: 'fit',
  tyreSize: SIZE,
  tyreCount: 1,
  tyreLines,
  items: tyreLines,
  adminAdjustmentAmount: 0,
  adminAdjustmentReason: null,
  pricingContext: 'emergency_mobile_fitting',
  bookingType: 'emergency',
  scheduledAt: null,
  adminDistanceLimitMiles: 500,
};
const scheduled = { pricingContext: 'scheduled_mobile_fitting', bookingType: 'scheduled', scheduledAt: appointment };

const request = (method: string, body: unknown, id = '') =>
  new Request(`https://isolated.invalid/api/admin/quick-book/${id}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
const patch = (id: string, body: unknown) => PATCH(request('PATCH', body, id), { params: Promise.resolve({ id }) });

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
async function addTyre(
  tier: 'budget' | 'mid' | 'premium', price: string, stock: number, featured = false,
  [width, aspect, rim]: [number, number, number] = [205, 55, 16],
): Promise<string> {
  serial += 1;
  const shared = {
    brand: `Brand ${serial}`,
    pattern: `Pattern ${serial}`,
    width,
    aspect,
    rim,
    sizeDisplay: `${width}/${aspect}/R${rim}`,
    season: 'summer' as const,
    slug: `tyre-${serial}`,
  };
  const [catalogue] = await state.db
    .insert(schema.tyreCatalogue)
    .values({ ...shared, tier })
    .returning({ id: schema.tyreCatalogue.id });
  const [product] = await state.db
    .insert(schema.tyreProducts)
    .values({ ...shared, catalogueId: catalogue.id, priceNew: price, stockNew: stock, featured })
    .returning({ id: schema.tyreProducts.id });
  return product.id;
}

const drafts = () => state.db.select().from(schema.quickBookings);
const setStock = (tyreId: string, stockNew: number) =>
  state.db.update(schema.tyreProducts).set({ stockNew }).where(eq(schema.tyreProducts.id, tyreId));

beforeAll(async () => {
  await pg.exec('CREATE SEQUENCE admin_quote_ref_seq');
  for (const table of [
    schema.quickBookings, schema.bookings, schema.paymentEvents, schema.adminQuoteDrafts, schema.availabilitySlots,
    schema.tyreCatalogue, schema.tyreProducts, schema.pricingRules, schema.bankHolidays,
  ]) {
    await createTable(table);
  }
  state.db = drizzle(pg, { schema });
}, 30_000);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T08:00:00Z')); // A Monday morning.
  state.auth.mockResolvedValue({ user: { id: adminId } });
  await pg.exec(
    'TRUNCATE quick_bookings, bookings, payment_events, admin_quote_drafts, availability_slots, tyre_catalogue, tyre_products, pricing_rules, bank_holidays',
  );
  await state.db.insert(schema.availabilitySlots).values({
    date: '2026-06-02', timeStart: '10:00', timeEnd: '11:00', maxBookings: 1, active: true,
  });
});

afterAll(async () => {
  vi.useRealTimers();
  await pg.close();
});

describe('Get price & ETA on an emergency', () => {
  it('prices the budget tyre and stores it on the draft', async () => {
    await addTyre('premium', '150.00', 9, true);
    const budget = await addTyre('budget', '55.00', 4);

    const response = await create(request('POST', quickEntry));

    expect(response.status).toBe(201);
    const { booking } = await response.json();
    expect(booking).toMatchObject({
      bookingType: 'emergency',
      selectedTyreProductId: budget,
      selectedTyreUnitPrice: '55.00',
    });
    expect(booking.priceBreakdown.tyreLines).toMatchObject([{ productId: budget, unitPrice: 55, quantity: 1 }]);
    expect(booking.priceBreakdown.totalTyreCost).toBe(55);
  });

  it('is not refused when only premium is held: the draft is priced with the usual pick', async () => {
    const premium = await addTyre('premium', '150.00', 9, true);
    await addTyre('mid', '90.00', 6);

    const response = await create(request('POST', quickEntry));

    expect(response.status).toBe(201);
    const { booking } = await response.json();
    expect(booking).toMatchObject({ bookingType: 'emergency', selectedTyreProductId: premium, selectedTyreUnitPrice: '150.00' });
    expect(await drafts()).toHaveLength(1);
  });

  it('still makes an emergency location link from the web quick-book form when no budget tyre is held', async () => {
    const premium = await addTyre('premium', '150.00', 9, true);

    // The web form sends one size and a count, and can ask for a location link first.
    const response = await create(request('POST', {
      customerName: 'Isolated caller',
      customerPhone: '07700900123',
      customerEmailMode: 'walk_in_customer',
      locationMethod: 'link',
      serviceType: 'fit',
      tyreSize: SIZE,
      tyreCount: 1,
      pricingContext: 'admin_quick_book',
    }));

    expect(response.status).toBe(201);
    const [row] = await drafts();
    expect(row).toMatchObject({ locationMethod: 'link', selectedTyreProductId: premium });
    expect(row.locationLinkToken).toBeTruthy();
  });

  it('still prices an emergency puncture repair in a size with no budget tyre', async () => {
    await addTyre('premium', '150.00', 9, true);

    const response = await create(request('POST', { ...quickEntry, serviceType: 'repair' }));

    expect(response.status).toBe(201);
    const { booking } = await response.json();
    expect(booking.selectedTyreProductId).toBeNull();
    expect(booking.priceBreakdown.totalTyreCost).toBe(0);
    expect(Number(booking.totalPrice)).toBeGreaterThan(0);
  });

  it('a booking for later is still quoted with the usual pick, budget or not', async () => {
    const premium = await addTyre('premium', '150.00', 9, true);

    const response = await create(request('POST', { ...quickEntry, ...scheduled }));

    expect(response.status).toBe(201);
    const { booking } = await response.json();
    expect(booking).toMatchObject({ bookingType: 'scheduled', scheduledAt: appointment, selectedTyreProductId: premium });
    expect(booking.priceBreakdown.pricingContext).toBe('scheduled_mobile_fitting');
  });
});

describe('pricing a saved emergency draft again', () => {
  async function savedDraft() {
    await addTyre('premium', '150.00', 9, true);
    const budget = await addTyre('budget', '55.00', 1);
    const response = await create(request('POST', quickEntry));
    expect(response.status).toBe(201);
    const { booking } = await response.json();
    return { id: booking.id as string, budget, totalPrice: booking.totalPrice as string };
  }

  it('prices again with the tyre on the shelf once the budget tyre is counted at zero', async () => {
    const draft = await savedDraft();
    await setStock(draft.budget, 0);

    const response = await patch(draft.id, quickEntry);

    expect(response.status).toBe(200);
    const { booking } = await response.json();
    expect(booking.selectedTyreProductId).not.toBe(draft.budget);
    expect(booking.priceBreakdown.tyreLines).toMatchObject([{ unitPrice: 150, quantity: 1 }]);
  });

  it('keeps the budget tyre when it is priced again and still on the shelf', async () => {
    const draft = await savedDraft();

    const response = await patch(draft.id, quickEntry);

    expect(response.status).toBe(200);
    const { booking } = await response.json();
    expect(booking).toMatchObject({ selectedTyreProductId: draft.budget, totalPrice: draft.totalPrice });
  });

  it('still takes a price adjustment, because the stored tyre is not picked again', async () => {
    const draft = await savedDraft();
    await setStock(draft.budget, 0);

    const response = await patch(draft.id, { adminAdjustmentAmount: 5, adminAdjustmentReason: 'Locking nut' });

    expect(response.status).toBe(200);
    const { booking } = await response.json();
    expect(booking.selectedTyreProductId).toBe(draft.budget);
    expect(Number(booking.totalPrice)).toBe(Number(draft.totalPrice) + 5);
  });

  it('moves to Scheduled with the usual pick when the budget tyre has gone', async () => {
    const draft = await savedDraft();
    await setStock(draft.budget, 0);

    const response = await patch(draft.id, { ...quickEntry, ...scheduled });

    expect(response.status).toBe(200);
    const { booking } = await response.json();
    expect(booking).toMatchObject({ bookingType: 'scheduled', scheduledAt: appointment });
    expect(booking.selectedTyreProductId).not.toBe(draft.budget);
    expect(booking.priceBreakdown.tyreLines).toMatchObject([{ unitPrice: 150, quantity: 1 }]);
  });
});

describe('a draft booked for later is switched to Emergency', () => {
  const toEmergency = { pricingContext: 'emergency_mobile_fitting', bookingType: 'emergency', scheduledAt: null };

  async function scheduledDraft() {
    const premium = await addTyre('premium', '150.00', 9, true);
    const budget = await addTyre('budget', '55.00', 4);
    const response = await create(request('POST', { ...quickEntry, ...scheduled }));
    expect(response.status).toBe(201);
    const { booking } = await response.json();
    // Featured first for a later booking: the premium tyre.
    expect(booking).toMatchObject({ bookingType: 'scheduled', selectedTyreProductId: premium });
    return { id: booking.id as string, premium, budget };
  }

  it('picks the tyre again, budget first, even when the app sends only the timing', async () => {
    const draft = await scheduledDraft();

    const response = await patch(draft.id, toEmergency);

    expect(response.status).toBe(200);
    const { booking } = await response.json();
    expect(booking).toMatchObject({
      bookingType: 'emergency',
      selectedTyreProductId: draft.budget,
      selectedTyreUnitPrice: '55.00',
    });
    expect(booking.priceBreakdown.tyreLines).toMatchObject([{ productId: draft.budget, unitPrice: 55, quantity: 1 }]);
    expect(booking.priceBreakdown.totalTyreCost).toBe(55);
  });

  it('keeps the tyre it has when no budget tyre is on the shelf', async () => {
    const draft = await scheduledDraft();
    await setStock(draft.budget, 0);

    const response = await patch(draft.id, toEmergency);

    expect(response.status).toBe(200);
    const { booking } = await response.json();
    expect(booking).toMatchObject({ bookingType: 'emergency', selectedTyreProductId: draft.premium });
  });

  it('does not pick again when an emergency draft only gets a price adjustment', async () => {
    // The stored tyre stays even though a cheaper budget tyre has since arrived.
    await addTyre('premium', '150.00', 9, true);
    const first = await addTyre('budget', '55.00', 1);
    const created = await create(request('POST', quickEntry));
    const { booking: saved } = await created.json();
    expect(saved.selectedTyreProductId).toBe(first);
    await addTyre('budget', '40.00', 6);

    const response = await patch(saved.id, { adminAdjustmentAmount: 5, adminAdjustmentReason: 'Locking nut' });

    expect(response.status).toBe(200);
    expect((await response.json()).booking.selectedTyreProductId).toBe(first);
  });
});

describe('a customer shares their location on an emergency draft with a size but no tyre yet', () => {
  const token = 'a'.repeat(64);
  const share = () => shareLocation(
    new Request(`https://isolated.invalid/api/location-share/${token}`, {
      method: 'POST',
      body: JSON.stringify({ lat: 55.86, lng: -4.25, address: '12 High Street' }),
    }),
    { params: Promise.resolve({ token }) },
  );

  beforeEach(async () => {
    await state.db.insert(schema.quickBookings).values({
      adminId,
      customerName: 'Isolated caller',
      customerPhone: '07700900123',
      locationMethod: 'link',
      locationLinkToken: token,
      locationLinkExpiry: new Date('2026-06-01T10:00:00Z'),
      serviceType: 'fit',
      tyreSize: SIZE,
      tyreCount: 1,
    });
  });

  it('saves the location and prices with the usual pick when no budget tyre is held', async () => {
    await addTyre('premium', '150.00', 9, true);

    const response = await share();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, bookingType: 'emergency' });
    const [row] = await drafts();
    expect(row).toMatchObject({ status: 'location_received', locationLinkUsed: true });
    expect((row.priceBreakdown as { totalTyreCost?: number }).totalTyreCost).toBe(150);
    expect(Number(row.totalPrice)).toBeGreaterThan(150);
  });

  it('prices it with the budget tyre when one is held', async () => {
    await addTyre('premium', '150.00', 9, true);
    await addTyre('budget', '55.00', 4);

    const response = await share();

    expect(response.status).toBe(200);
    const [row] = await drafts();
    expect(row.status).toBe('location_received');
    expect((row.priceBreakdown as { totalTyreCost?: number }).totalTyreCost).toBe(55);
  });
});

describe('a customer shares their location on a draft that is already priced', () => {
  type Line = { productId: string; quantity: number; unitPrice: number };
  type Stored = { tyreLines?: Line[]; totalTyreCost?: number; total?: number };

  /** A link draft as the app makes it: priced straight away, waiting for the location. */
  async function createLinkDraft(lines: { id: string; size: string; quantity: number }[]) {
    const response = await create(request('POST', {
      ...quickEntry,
      locationMethod: 'link',
      locationAddress: undefined,
      locationLat: undefined,
      locationLng: undefined,
      tyreSize: lines[0].size,
      tyreCount: lines.reduce((sum, line) => sum + line.quantity, 0),
      tyreLines: lines,
      items: lines,
    }));
    expect(response.status).toBe(201);
    const [row] = await drafts();
    expect(row.locationLinkToken).toBeTruthy();
    return { id: row.id, token: row.locationLinkToken as string, breakdown: row.priceBreakdown as Stored };
  }

  const share = (token: string) => shareLocation(
    new Request(`https://isolated.invalid/api/location-share/${token}`, {
      method: 'POST',
      body: JSON.stringify({ lat: 55.86, lng: -4.25, address: '12 High Street' }),
    }),
    { params: Promise.resolve({ token }) },
  );

  it('keeps every tyre line, not only the first', async () => {
    const front = await addTyre('budget', '55.00', 4);
    const rear = await addTyre('budget', '80.00', 4, false, [225, 45, 17]);
    const draft = await createLinkDraft([
      { id: 'tyre-1', size: SIZE, quantity: 2 },
      { id: 'tyre-2', size: '225/45/R17', quantity: 2 },
    ]);
    expect(draft.breakdown.totalTyreCost).toBe(270);

    expect((await share(draft.token)).status).toBe(200);

    const [row] = await drafts();
    const stored = row.priceBreakdown as Stored;
    expect(row.status).toBe('location_received');
    expect(stored.totalTyreCost).toBe(270);
    expect(stored.tyreLines).toMatchObject([
      { productId: front, quantity: 2, unitPrice: 55 },
      { productId: rear, quantity: 2, unitPrice: 80 },
    ]);
  });

  it('a later price adjustment changes the price by the adjustment, not the tyre', async () => {
    await addTyre('premium', '150.00', 9, true);
    const budget = await addTyre('budget', '55.00', 1);
    const draft = await createLinkDraft([{ id: 'tyre-1', size: SIZE, quantity: 1 }]);
    expect((await share(draft.token)).status).toBe(200);
    const [shared] = await drafts();
    const before = Number(shared.totalPrice);
    await setStock(budget, 0);

    const response = await patch(draft.id, { adminAdjustmentAmount: 5, adminAdjustmentReason: 'Locking nut' });

    expect(response.status).toBe(200);
    const { booking } = await response.json();
    expect(booking.selectedTyreProductId).toBe(budget);
    expect(Number(booking.totalPrice)).toBeCloseTo(before + 5, 2);
  });
});

describe('the web screens change the size or quantity of a one-line draft', () => {
  type Stored = { totalTyreCost?: number; tyreLines?: { productId: string; quantity: number; normalizedSize?: string }[] };
  const breakdownOf = async () => (await drafts())[0].priceBreakdown as Stored;

  async function draftFor(size: string, quantity: number) {
    const response = await create(request('POST', {
      ...quickEntry, tyreSize: size, tyreCount: quantity,
      tyreLines: [{ id: 'tyre-1', size, quantity }], items: [{ id: 'tyre-1', size, quantity }],
    }));
    expect(response.status).toBe(201);
    return (await drafts())[0].id;
  }

  it('prices the new size, not the stored one', async () => {
    await addTyre('budget', '55.00', 4);
    const other = await addTyre('budget', '80.00', 4, false, [225, 45, 17]);
    const id = await draftFor(SIZE, 1);

    const response = await patch(id, { tyreSize: '225/45/R17', tyreCount: 2 });

    expect(response.status).toBe(200);
    const stored = await breakdownOf();
    expect(stored.totalTyreCost).toBe(160);
    expect(stored.tyreLines).toMatchObject([{ productId: other, quantity: 2 }]);
  });

  it('a new quantity keeps the quoted tyre', async () => {
    await addTyre('premium', '150.00', 9, true);
    const budget = await addTyre('budget', '55.00', 4);
    const id = await draftFor(SIZE, 1);

    expect((await patch(id, { tyreSize: SIZE, tyreCount: 3 })).status).toBe(200);

    const stored = await breakdownOf();
    expect(stored.totalTyreCost).toBe(165);
    expect(stored.tyreLines).toMatchObject([{ productId: budget, quantity: 3 }]);
  });
});
