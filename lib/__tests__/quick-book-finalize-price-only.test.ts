// Real disposable PostgreSQL; no production credentials, Stripe or messages.
// The customer's "Get price" and "Pay" run the finalize code: price-only, then
// with the distance stored by the price. Both must price from the same inputs.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({
  db: null as unknown as PgliteDatabase<typeof schema>,
  writes: 0,
  pricing: vi.fn(),
  distance: vi.fn(),
  weather: vi.fn(),
  stripe: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get: (_, key) => {
  const value = Reflect.get(state.db, key);
  if (['insert', 'update', 'delete', 'transaction'].includes(String(key))) return () => { state.writes += 1; throw new Error('A price check must not write'); };
  return typeof value === 'function' ? value.bind(state.db) : value;
} }) }));
vi.mock('drizzle-orm/neon-serverless', () => ({ drizzle: () => new Proxy({}, { get: () => () => { state.writes += 1; throw new Error('A price check must not write'); } }) }));
vi.mock('@/lib/config/site', () => ({ getAppOrigin: () => 'https://isolated.invalid', getOutboundUrl: vi.fn() }));
vi.mock('@/lib/quick-book-pricing', async (importOriginal) => ({ ...(await importOriginal<object>()), calculateQuickBookPricing: state.pricing }));
vi.mock('@/lib/stripe', () => ({ createCheckoutSession: state.stripe, getStripePaymentSource: () => 'website', retireBookingStripePayment: vi.fn() }));
vi.mock('@/lib/notifications', () => ({ createAdminNotification: vi.fn() }));
vi.mock('@/lib/notifications/urgent-booking-push', () => ({ sendUrgentBookingTopicPush: vi.fn() }));
vi.mock('@/lib/mapbox', () => ({ resolveDistance: state.distance }));
vi.mock('@/lib/driver-distance-candidates', () => ({ loadAvailableDriverDistanceCandidates: async () => [] }));
vi.mock('@/lib/garage', () => ({ GARAGE_ADDRESS: 'Synthetic garage' }));
vi.mock('@/lib/inventory/stock-service', () => ({ commitReservationsForBooking: vi.fn() }));
vi.mock('@/lib/inventory/booking-stock-settlement', () => ({ settleBookingStock: vi.fn() }));
vi.mock('@/lib/tracking-session', () => ({ ensureTrackingSession: vi.fn() }));
vi.mock('@/lib/weather', () => ({ getWeatherPricingContext: state.weather }));
vi.mock('@/lib/email/validate-recipient', () => ({ validateRecipientEmail: vi.fn() }));
vi.mock('@/lib/email/resend', () => ({ sendBookingEmailOnce: vi.fn() }));
vi.mock('@/lib/email/templates', () => ({ bookingConfirmed: vi.fn() }));
vi.mock('@/lib/payments/payment-summary', () => ({ recordPaymentEvent: vi.fn() }));

import { finalizeQuickBookingLocked, type QuickBookFinalizeOptions } from '@/lib/quick-book-finalize';

const pg = new PGlite();
const quickId = '01000000-0000-4000-8000-000000000001';

function pricedFor(distanceMiles: number, durationMinutes: number | null) {
  // The price moves with both, as the real pricing does.
  const subtotal = 50 + distanceMiles * 2 + (durationMinutes ?? 0);
  const vatAmount = Math.round(subtotal * 0.2 * 100) / 100;
  const total = Math.round((subtotal + vatAmount) * 100) / 100;
  return {
    breakdown: {
      lineItems: [
        { label: 'Wheel assessment', amount: subtotal, type: 'service' },
        { label: 'VAT', amount: vatAmount, type: 'vat' },
        { label: 'Total', amount: total, type: 'total' },
      ],
      subtotal, vatAmount, total, distanceMiles,
    },
    tyreLineSelections: [],
    selectedTyreSnapshot: null,
    normalizedTyreSize: null,
  };
}

const run = (changes: Partial<QuickBookFinalizeOptions> = {}) => finalizeQuickBookingLocked({
  id: quickId,
  lockClient: {} as QuickBookFinalizeOptions['lockClient'],
  request: new Request('https://isolated.invalid/api/location-share/x/quote', { method: 'POST' }),
  actor: { userId: null, role: 'customer' },
  paymentMethod: 'stripe',
  depositPercent: 0.2,
  customerEmailMode: 'walk_in_customer',
  bodyTyreLines: null,
  bodyTiming: { bookingType: 'emergency', scheduledAt: null },
  dryRun: true,
  ...changes,
});

beforeAll(async () => {
  const dialect = new PgDialect();
  for (const table of [schema.quickBookings]) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map((column) => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${defaultSql}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  state.db = drizzle(pg, { schema });
}, 30_000);

beforeEach(async () => {
  vi.clearAllMocks();
  state.writes = 0;
  state.pricing.mockImplementation(async (input: { distanceMiles: number; durationMinutes: number | null }) =>
    pricedFor(input.distanceMiles, input.durationMinutes));
  state.weather.mockResolvedValue(null);
  state.distance.mockResolvedValue({
    distanceMiles: 6.2, pricingDistanceMiles: 7.4, distanceSource: 'driver', durationMinutes: 19,
    garageDurationMinutes: 33, garageDistanceMiles: 11.8, pricingDistanceSource: 'driver', distanceFloorApplied: false,
  });
  await pg.exec('TRUNCATE quick_bookings');
  await state.db.insert(schema.quickBookings).values({
    id: quickId, adminId: '03000000-0000-4000-8000-000000000001', customerName: 'Synthetic customer', customerPhone: '0000000000',
    serviceType: 'assess', status: 'location_received', locationLat: '55.86', locationLng: '-4.25', locationLinkUsed: true,
    priceBreakdown: { pricingContext: 'assisted_chat', workspaceSourceApp: 'tyre_rescue', bookingType: 'emergency' },
  });
  state.writes = 0;
});
afterAll(async () => { await pg.close(); });

it('works the price out with a fresh distance and writes, charges and sends nothing', async () => {
  const priced = await run();
  expect(priced.status).toBe(200);
  expect(priced.body).toMatchObject({ dryRun: true, totalPence: Math.round(pricedFor(7.4, 19).breakdown.total * 100), etaMinutes: 19 });
  expect(state.pricing).toHaveBeenCalledWith(expect.objectContaining({ distanceMiles: 7.4, durationMinutes: 19 }));
  expect(state.writes).toBe(0);
  expect(state.stripe).not.toHaveBeenCalled();
});

it('prices the payment from the inputs the shown price was worked out from', async () => {
  const quoted = await run();
  // Saved the way the quote route saves it.
  await state.db.update(schema.quickBookings).set({
    priceBreakdown: quoted.body.breakdown as Record<string, unknown>,
    distanceKm: (quoted.body.distanceKm as number).toFixed(2),
  }).where(eq(schema.quickBookings.id, quickId));
  state.writes = 0;
  // The nearest fitter moved meanwhile: a fresh distance would change the price.
  state.distance.mockResolvedValue({
    distanceMiles: 2, pricingDistanceMiles: 2, distanceSource: 'driver', durationMinutes: 5,
    garageDurationMinutes: 33, garageDistanceMiles: 11.8, pricingDistanceSource: 'driver', distanceFloorApplied: false,
  });

  const paying = await run({ useStoredDistance: true, expectedTotalPence: quoted.body.totalPence as number });
  expect(paying.status).toBe(200);
  expect(paying.body.totalPence).toBe(quoted.body.totalPence);
  expect(state.distance).toHaveBeenCalledTimes(1);
  expect(state.pricing.mock.calls[1][0]).toMatchObject({ distanceMiles: 7.4, durationMinutes: 19 });
  expect(state.writes).toBe(0);
});

it('refuses, with the new total, when the price is not the one the customer agreed to', async () => {
  const priced = await run({ expectedTotalPence: 1 });
  expect(priced.status).toBe(409);
  expect(priced.body).toMatchObject({ code: 'PRICE_CHANGED', totalPence: Math.round(pricedFor(7.4, 19).breakdown.total * 100) });
  expect(state.writes).toBe(0);
  expect(state.stripe).not.toHaveBeenCalled();
});
