// Disposable PostgreSQL and real route handlers; no live account, Stripe or messages.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';

const state = vi.hoisted(() => ({
  db: null as unknown as PgliteDatabase<typeof schema>, activeTx: null as unknown as PgliteDatabase<typeof schema> | null,
  auth: vi.fn(), pricing: vi.fn(), checkout: vi.fn(), retire: vi.fn(), push: vi.fn(), tracking: vi.fn(), weather: vi.fn(), opsPush: vi.fn(),
  beforeTransaction: null as (() => Promise<void>) | null, slotLocks: 0,
  afterExecute: null as ((text: string, result: unknown) => Promise<void>) | null,
}));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get(_, key) {
  const current = state.activeTx ?? state.db;
  const value = Reflect.get(current, key);
  return typeof value === 'function' ? value.bind(current) : value;
} }) }));
vi.mock('@/lib/auth', () => ({ requireAdminMobile: state.auth }));
vi.mock('@/lib/quick-book-pricing', async (importOriginal) => ({ ...await importOriginal<object>(), calculateQuickBookPricing: state.pricing }));
vi.mock('@/lib/stripe', () => ({ createCheckoutSession: state.checkout, retireBookingStripePayment: state.retire, getStripePaymentSource: () => 'admin', StripePaymentConflict: class extends Error {} }));
vi.mock('@/lib/payments/stripe-payment-lock', () => ({ withStripePaymentLock: async (_key: string, work: (client: object) => unknown) => work({}) }));
vi.mock('drizzle-orm/neon-serverless', () => ({ drizzle: () => ({ transaction: async (work: (tx: unknown) => unknown) => {
  await state.beforeTransaction?.();
  return state.db.transaction(async (tx) => {
    state.activeTx = tx as unknown as PgliteDatabase<typeof schema>;
    try { return await work(new Proxy(tx, { get(target, key) {
      if (key === 'execute') return async (...args: Parameters<typeof tx.execute>) => {
        // Count slot row locks only; invoice numbering runs its own SQL here too.
        const query = args[0];
        const text = typeof query === 'string' ? query : new PgDialect().sqlToQuery((query as { getSQL(): Parameters<PgDialect['sqlToQuery']>[0] }).getSQL()).sql;
        if (/availability_slots/i.test(text)) state.slotLocks += 1;
        const result = await tx.execute(...args);
        await state.afterExecute?.(text, result);
        return result;
      };
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    } })); } finally { state.activeTx = null; }
  });
} }) }));
vi.mock('@/lib/config/site', () => ({ getAppOrigin: () => 'https://isolated.invalid', getOutboundUrl: () => 'https://isolated.invalid' }));
vi.mock('@/lib/mapbox', () => ({ geocodeAddress: vi.fn(), resolveDistance: vi.fn(async () => ({ distanceMiles: 5, pricingDistanceMiles: 5, garageDistanceMiles: 5, durationMinutes: 15, distanceSource: 'garage', pricingDistanceSource: 'garage', originLat: 55.8, originLng: -4.2, distanceFloorApplied: false })) }));
vi.mock('@/lib/quick-book-distance', () => ({ resolveQuickBookDistance: vi.fn(async () => ({ distanceMiles: 5, pricingDistanceMiles: 5, garageDistanceMiles: 5, durationMinutes: 15, distanceSource: 'garage', pricingDistanceSource: 'garage', originLat: 55.8, originLng: -4.2 })), distanceResultToKm: () => 8.05 }));
vi.mock('@/lib/driver-distance-candidates', () => ({ loadAvailableDriverDistanceCandidates: vi.fn(async () => []) }));
vi.mock('@/lib/weather', () => ({ getWeatherPricingContext: state.weather }));
vi.mock('@/lib/notifications', () => ({ createAdminNotification: vi.fn(async () => undefined) }));
vi.mock('@/lib/notifications/urgent-booking-push', () => ({ sendUrgentBookingTopicPush: state.push }));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPushInBackground: state.opsPush, sendAdminOpsPush: vi.fn(async () => ({ accepted: 0, failed: 0 })) }));
vi.mock('@/lib/tracking-session', () => ({ ensureTrackingSession: state.tracking }));
vi.mock('@/lib/inventory/stock-service', () => ({ commitReservationsForBooking: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/payments/payment-summary', () => ({ recordPaymentEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/email/resend', () => ({ sendBookingEmailOnce: vi.fn(async () => undefined) }));

import { POST as create } from '../../app/api/admin/quick-book/route';
import { GET as read, PATCH } from '../../app/api/admin/quick-book/[id]/route';
import { GET as recover, POST as finalize } from '../../app/api/admin/quick-book/[id]/finalize/route';
import { readQuickBookSchedule, resolveQuickBookSchedule, validateQuickBookSchedule } from '../quick-book-schedule';
import { expireSavedQuotesForNewJob } from '../location-share/expire-saved-quotes';

const pg = new PGlite();
const adminId = '10000000-0000-4000-8000-000000000001';
const quickId = '20000000-0000-4000-8000-000000000001';
const slotId = '30000000-0000-4000-8000-000000000001';
const appointment = '2026-06-02T09:00:00.000Z'; // 10 am London during BST.
const schedule = { bookingType: 'scheduled' as const, scheduledAt: appointment };
const context = { params: Promise.resolve({ id: quickId }) };
const request = (method: string, body?: unknown, workspace?: string) => new Request(`https://isolated.invalid/api/admin/quick-book/${quickId}`, {
  method, headers: { 'Content-Type': 'application/json', ...(workspace === undefined ? {} : { 'x-workspace-source-app': workspace }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const baseBody = { customerName: 'Isolated caller', customerPhone: '07700900123', locationMethod: 'address', locationLat: 55.8, locationLng: -4.2, locationAddress: 'Isolated road', serviceType: 'assess', pricingContext: 'emergency_mobile_fitting' };
const priceResult = () => ({ breakdown: { subtotal: 100, vatAmount: 20, total: 120, distanceMiles: 5, lineItems: [{ label: 'Inspection', amount: 100, type: 'service' }] }, tyreSelections: [], tyreLineSelections: [], selectedTyreSnapshot: null, normalizedTyreSize: null });

beforeAll(async () => {
  await pg.exec('CREATE SEQUENCE admin_quote_ref_seq');
  const dialect = new PgDialect();
  for (const table of [schema.quickBookings, schema.bookings, schema.adminQuoteDrafts, schema.availabilitySlots, schema.bookingTyres, schema.bookingStatusHistory, schema.invoices, schema.invoiceItems, schema.payments, schema.paymentEvents]) {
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
  // As in production (drizzle/migrations/0001_fresh_sphinx.sql), so a reused number fails.
  await pg.exec('ALTER TABLE invoices ADD CONSTRAINT invoices_invoice_number_unique UNIQUE (invoice_number)');
  state.db = drizzle(pg, { schema });
}, 30_000);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-06-01T08:00:00Z'));
  vi.clearAllMocks(); state.activeTx = null; state.beforeTransaction = null; state.slotLocks = 0; state.afterExecute = null;
  state.auth.mockResolvedValue({ user: { id: adminId } });
  state.pricing.mockImplementation(priceResult); state.push.mockResolvedValue(undefined); state.tracking.mockResolvedValue(undefined); state.weather.mockResolvedValue(null); state.retire.mockResolvedValue(undefined);
  state.checkout.mockResolvedValue({ checkoutUrl: 'https://checkout.isolated.invalid/pay', sessionId: 'cs_isolated', paymentIntentId: null, expiresAt: null, amountInPence: 12000 });
  await pg.exec('TRUNCATE quick_bookings, bookings, admin_quote_drafts, availability_slots, booking_tyres, booking_status_history, invoices, invoice_items, payments, payment_events');
  await state.db.insert(schema.availabilitySlots).values({ id: slotId, date: '2026-06-02', timeStart: '10:00', timeEnd: '11:00', maxBookings: 1, active: true });
});
afterAll(async () => { vi.useRealTimers(); await pg.close(); });

async function seedQuick(timing: object = schedule) {
  await state.db.insert(schema.quickBookings).values({ id: quickId, adminId, customerName: 'Isolated caller', customerPhone: '07700900123', locationLat: '55.8', locationLng: '-4.2', locationAddress: 'Isolated road', serviceType: 'assess', priceBreakdown: { ...priceResult().breakdown, pricingContext: 'scheduled_mobile_fitting', ...timing } });
}
async function occupySlot() {
  await state.db.insert(schema.bookings).values({ refNumber: 'OTHER-CALLER', status: 'awaiting_payment', bookingType: 'scheduled', scheduledAt: new Date(appointment), serviceType: 'locking_nut_removal', addressLine: 'Other road', lat: '55', lng: '-4', customerName: 'Other caller', customerEmail: 'other@isolated.invalid', customerPhone: '07700900456', priceSnapshot: {}, subtotal: '100', vatAmount: '20', totalAmount: '120' });
}

describe('scheduled quick booking route lifecycle', () => {
  it('retains the chosen workspace through creation, repricing and finalization under the same admin identity', async () => {
    const created = await create(request('POST', { ...baseBody, ...schedule }, 'duke_street_tyres'));
    expect(created.status).toBe(201);
    const draft = (await created.json()).booking;
    expect(draft.adminId).toBe(adminId);
    expect(draft.priceBreakdown).toMatchObject({ workspaceSourceApp: 'duke_street_tyres', workspaceSourceLabel: 'Duke Street Tyres' });
    const createdContext = { params: Promise.resolve({ id: draft.id }) };
    const repriced = await PATCH(request('PATCH', { adminAdjustmentAmount: 5 }, 'duke_street_tyres'), createdContext);
    expect(repriced.status).toBe(200);
    expect((await repriced.json()).booking.priceBreakdown.workspaceSourceApp).toBe('duke_street_tyres');
    const finalized = await finalize(request('POST', { paymentMethod: 'cash', ...schedule }, 'duke_street_tyres'), createdContext);
    expect(finalized.status).toBe(200);
    const [booking] = await state.db.select().from(schema.bookings);
    expect(booking).toMatchObject({ sourceApp: 'duke_street_tyres', sourceLabel: 'Duke Street Tyres' });
    expect(booking.priceSnapshot).toMatchObject({ workspaceSourceApp: 'duke_street_tyres' });
    const [history] = await state.db.select().from(schema.bookingStatusHistory);
    const [invoice] = await state.db.select().from(schema.invoices);
    expect(history).toMatchObject({ actorUserId: adminId, actorRole: 'admin' });
    expect(invoice).toMatchObject({ createdBy: adminId, updatedBy: adminId });
  });
  it('keeps the customer\'s tyre size answer when the admin reprices the draft', async () => {
    const customerTyreReport = { answer: 'size', sizes: ['205/55/R16'], at: '2026-06-01T07:59:00.000Z' };
    await seedQuick({ ...schedule, customerTyreReport });
    const repriced = await PATCH(request('PATCH', { adminAdjustmentAmount: 5 }), context);
    expect(repriced.status).toBe(200);
    expect(state.pricing).toHaveBeenCalled();
    expect((await repriced.json()).booking.priceBreakdown).toMatchObject({ customerTyreReport });
  });
  it("keeps the customer's price when an admin action reprices it to the same amount", async () => {
    const link = {
      customerQuote: { totalPence: 12000, quotedAt: '2026-06-01T07:55:00.000Z', expiresAt: '2026-06-01T08:55:00.000Z', etaMinutes: null },
      customerPageSeenAt: '2026-06-01T07:59:50.000Z',
      customerPriceConfirmed: { at: '2026-06-01T07:55:00.000Z', by: adminId, workedOutPence: 12000, totalPence: 12000 },
    };
    await seedQuick({ ...schedule, ...link });
    // The app sends price fields when staff copy or resend the link; the price comes out the same.
    const repriced = await PATCH(request('PATCH', { pricingContext: 'scheduled_mobile_fitting', ...schedule }), context);
    expect(repriced.status).toBe(200);
    expect(state.pricing).toHaveBeenCalled();
    expect((await repriced.json()).booking.priceBreakdown).toMatchObject(link);
  });
  it("starts the customer's price again for another time, service or place, even at the same price", async () => {
    const link = {
      customerQuote: { totalPence: 12000, quotedAt: '2026-06-01T07:55:00.000Z', expiresAt: '2026-06-01T08:55:00.000Z', etaMinutes: null },
      customerPriceConfirmed: { at: '2026-06-01T07:55:00.000Z', by: adminId, workedOutPence: 12000, totalPence: 12000 },
    };
    await state.db.insert(schema.availabilitySlots).values({ id: '30000000-0000-4000-8000-000000000002', date: '2026-06-02', timeStart: '11:00', timeEnd: '12:00', maxBookings: 1, active: true });
    for (const change of [
      { bookingType: 'scheduled', scheduledAt: '2026-06-02T10:00:00.000Z' },
      { serviceType: 'locking_nut' },
      // An address edit with the price fields the app sends alongside it.
      { locationAddress: 'Another road', pricingContext: 'scheduled_mobile_fitting', ...schedule },
      { locationLat: 55.9 },
    ]) {
      await pg.exec('TRUNCATE quick_bookings');
      await seedQuick({ ...schedule, ...link });
      const repriced = await PATCH(request('PATCH', change), context);
      expect(repriced.status, JSON.stringify(change)).toBe(200);
      const saved = (await repriced.json()).booking.priceBreakdown;
      expect(saved.customerQuote, JSON.stringify(change)).toBeUndefined();
      expect(saved.customerPriceConfirmed, JSON.stringify(change)).toBeUndefined();
    }
  });
  it("starts the customer's price again when the admin changes it, keeping when the page was open", async () => {
    const link = {
      customerQuote: { totalPence: 12000, quotedAt: '2026-06-01T07:55:00.000Z', expiresAt: '2026-06-01T08:55:00.000Z', etaMinutes: null },
      customerPageSeenAt: '2026-06-01T07:59:50.000Z',
      customerPriceConfirmed: { at: '2026-06-01T07:55:00.000Z', by: adminId, workedOutPence: 12000, totalPence: 12000 },
    };
    await seedQuick({ ...schedule, ...link });
    state.pricing.mockImplementation(() => ({ ...priceResult(), breakdown: { ...priceResult().breakdown, total: 125, subtotal: 104.17 } }));
    const repriced = await PATCH(request('PATCH', { adminAdjustmentAmount: 5 }), context);
    expect(repriced.status).toBe(200);
    const saved = (await repriced.json()).booking.priceBreakdown;
    expect(saved.customerPageSeenAt).toBe(link.customerPageSeenAt);
    expect(saved.customerQuote).toBeUndefined();
    expect(saved.customerPriceConfirmed).toBeUndefined();
  });
  it('keeps the customer\'s tyre size answer through finalize, so a cancelled finalize does not ask again', async () => {
    const customerTyreReport = { answer: 'confirm', sizes: ['205/55/R16'], at: '2026-06-01T07:59:00.000Z' };
    await seedQuick({ ...schedule, customerTyreReport });
    const response = await finalize(request('POST', { paymentMethod: 'cash', ...schedule }), context);
    expect(response.status).toBe(200);
    const [quick] = await state.db.select().from(schema.quickBookings);
    expect(quick.bookingId).not.toBeNull();
    expect(quick.priceBreakdown).toMatchObject({ customerTyreReport });
  });
  it('rejects an unknown workspace and prevents another workspace from relabeling a saved draft', async () => {
    const invalid = await create(request('POST', baseBody, 'untrusted-workspace'));
    expect(invalid.status).toBe(400); expect((await invalid.json()).code).toBe('INVALID_WORKSPACE');
    expect(state.pricing).not.toHaveBeenCalled();
    await seedQuick({ ...schedule, workspaceSourceApp: 'fitmytyre', workspaceSourceLabel: 'Forged label' });
    const changed = await PATCH(request('PATCH', { adminAdjustmentAmount: 5 }, 'duke_street_tyres'), context);
    expect(changed.status).toBe(409); expect((await changed.json()).code).toBe('WORKSPACE_CHANGED');
    const finalizeChanged = await finalize(request('POST', { paymentMethod: 'stripe', ...schedule }, 'duke_street_tyres'), context);
    expect(finalizeChanged.status).toBe(409); expect((await finalizeChanged.json()).code).toBe('WORKSPACE_CHANGED');
    expect(state.checkout).not.toHaveBeenCalled(); expect(await state.db.select().from(schema.bookings)).toHaveLength(0);
    const allowed = await finalize(request('POST', { paymentMethod: 'cash', ...schedule }), context);
    expect(allowed.status).toBe(200);
    expect((await state.db.select().from(schema.bookings))[0]).toMatchObject({ sourceApp: 'fitmytyre', sourceLabel: 'FitMyTyre' });
  });
  it('keeps old drafts in Tyre Rescue and does not treat a workspace header as authentication', async () => {
    await seedQuick();
    expect((await finalize(request('POST', { paymentMethod: 'cash', ...schedule }, 'fitmytyre'), context)).status).toBe(409);
    state.auth.mockRejectedValue(new Error('Unauthorized'));
    expect((await create(request('POST', baseBody, 'duke_street_tyres'))).status).toBe(401);
    expect((await PATCH(request('PATCH', { adminAdjustmentAmount: 1 }, 'duke_street_tyres'), context)).status).toBe(401);
    expect((await finalize(request('POST', { paymentMethod: 'stripe' }, 'duke_street_tyres'), context)).status).toBe(401);
    expect(state.pricing).not.toHaveBeenCalled(); expect(state.checkout).not.toHaveBeenCalled();
  });
  it('requires a valid appointment and cannot create a scheduled quote with emergency pricing', async () => {
    expect((await create(request('POST', { ...baseBody, bookingType: 'scheduled' }))).status).toBe(400);
    expect(state.pricing).not.toHaveBeenCalled();
    const response = await create(request('POST', { ...baseBody, ...schedule }));
    expect(response.status).toBe(201);
    expect((await response.json()).booking).toMatchObject({ ...schedule, priceBreakdown: schedule });
    expect(state.pricing).toHaveBeenCalledWith(expect.objectContaining({ pricingContext: 'scheduled_mobile_fitting', bookingDate: new Date(appointment), weatherContext: null, durationMinutes: null }));
    expect(state.weather).not.toHaveBeenCalled();
  });
  it('retains timing while repricing and expires linked saved quotes when the appointment changes', async () => {
    await seedQuick();
    await state.db.insert(schema.availabilitySlots).values({ date: '2026-06-03', timeStart: '10:00', timeEnd: '11:00', maxBookings: 1, active: true });
    await state.db.insert(schema.adminQuoteDrafts).values({ quoteRef: 'ISOLATED-QUOTE', quickBookingId: quickId, quoteStatus: 'CONFIRMED_BY_PHONE', priceAmount: 12000, expiresAt: new Date('2026-06-04'), confirmedAt: new Date(), selectedPaymentOption: 'CASH_ON_ARRIVAL' });
    const next = '2026-06-03T09:00:00.000Z';
    const response = await PATCH(request('PATCH', { ...schedule, scheduledAt: next, adminAdjustmentAmount: 5 }), context);
    expect(response.status).toBe(200); expect((await response.json()).booking.scheduledAt).toBe(next);
    const [quote] = await state.db.select().from(schema.adminQuoteDrafts);
    expect(quote).toMatchObject({ quoteStatus: 'EXPIRED', confirmedAt: null, selectedPaymentOption: null });
    expect((await (await read(request('GET'), context)).json()).booking.scheduledAt).toBe(next);
  });
  it('rejects full slots before creating a Stripe session or booking', async () => {
    await seedQuick(); await occupySlot();
    const response = await finalize(request('POST', { paymentMethod: 'stripe', ...schedule }), context);
    expect(response.status).toBe(409); expect((await response.json()).code).toBe('SLOT_FULL');
    expect(state.checkout).not.toHaveBeenCalled(); expect((await state.db.select().from(schema.bookings))).toHaveLength(1);
  });
  it('rechecks capacity after taking the shared slot row lock before preparing Stripe', async () => {
    await seedQuick(); state.beforeTransaction = occupySlot;
    const response = await finalize(request('POST', { paymentMethod: 'stripe', ...schedule }), context);
    expect(response.status).toBe(409); expect((await response.json()).code).toBe('SLOT_FULL');
    expect(state.slotLocks).toBe(1); expect(state.checkout).not.toHaveBeenCalled();
    expect((await state.db.select().from(schema.bookings))).toHaveLength(1);
  });
  it('saves a scheduled cash booking, retains the appointment on recovery, and sends no emergency/tracking action', async () => {
    await seedQuick();
    const response = await finalize(request('POST', { paymentMethod: 'cash', ...schedule }), context);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject(schedule);
    const [booking] = await state.db.select().from(schema.bookings);
    expect(booking.bookingType).toBe('scheduled'); expect(booking.scheduledAt?.toISOString()).toBe(appointment);
    expect(booking.driverId).toBeNull(); expect(state.slotLocks).toBe(1);
    expect(state.push).not.toHaveBeenCalled(); expect(state.tracking).not.toHaveBeenCalled();
    expect((await (await recover(request('GET'), context)).json()).response).toMatchObject(schedule);
    expect((await finalize(request('POST', { paymentMethod: 'cash', ...schedule }), context)).status).toBe(409);
    expect((await state.db.select().from(schema.bookings))).toHaveLength(1);
  });
  it('creates a scheduled card link only while the slot is locked and persists the same appointment', async () => {
    await seedQuick();
    state.checkout.mockImplementation(async () => {
      expect(state.activeTx).not.toBeNull(); expect(state.slotLocks).toBe(1);
      return { checkoutUrl: 'https://checkout.isolated.invalid/pay', sessionId: 'cs_isolated', paymentIntentId: null, expiresAt: null, amountInPence: 12000 };
    });
    const response = await finalize(request('POST', { paymentMethod: 'stripe', ...schedule }), context);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ...schedule, paymentUrl: 'https://checkout.isolated.invalid/pay' });
    const [booking] = await state.db.select().from(schema.bookings);
    expect(booking.stripePiId).toBe('cs_isolated'); expect(booking.scheduledAt?.toISOString()).toBe(appointment);
    expect(state.retire).not.toHaveBeenCalled(); expect(state.push).not.toHaveBeenCalled();
  });
  it('retires an undisclosed card link if its appointment expires during checkout setup', async () => {
    await seedQuick();
    state.checkout.mockImplementation(async () => {
      vi.setSystemTime(new Date('2026-06-02T09:01:00Z'));
      return { checkoutUrl: 'https://checkout.isolated.invalid/pay', sessionId: 'cs_isolated', paymentIntentId: null, expiresAt: null, amountInPence: 12000 };
    });
    const response = await finalize(request('POST', { paymentMethod: 'stripe', ...schedule }), context);
    expect(response.status).toBe(409); expect((await response.json()).code).toBe('SLOT_EXPIRED');
    expect(state.retire).toHaveBeenCalledWith('cs_isolated', 120, expect.objectContaining({ customerEmail: 'phone-booking@tyrerescue.uk' }));
    expect((await state.db.select().from(schema.bookings))).toHaveLength(0);
    expect((await state.db.select().from(schema.quickBookings))[0].bookingId).toBeNull();
  });
  it('numbers the invoice after the greatest number this year, so a deleted invoice cannot block finalizing', async () => {
    // INV-2026-0002 was deleted: a row count + 1 would reuse INV-2026-0003 and fail on the unique index.
    const invoiceRow = (invoiceNumber: string) => ({
      invoiceNumber, status: 'issued', customerName: 'Earlier caller', customerEmail: 'earlier@isolated.invalid',
      companyName: 'Tyre Rescue', companyAddress: 'Isolated garage', companyPhone: '0000', companyEmail: 'garage@isolated.invalid',
      issueDate: new Date(), dueDate: new Date(), subtotal: '10.00', vatAmount: '0.00', totalAmount: '10.00',
    });
    await state.db.insert(schema.invoices).values([invoiceRow('INV-2026-0001'), invoiceRow('INV-2026-0003'), invoiceRow('INV-2025-0099')]);
    await seedQuick({ bookingType: 'emergency', scheduledAt: null, pricingContext: 'emergency_mobile_fitting' });
    const response = await finalize(request('POST', { paymentMethod: 'cash' }), context);
    expect(response.status).toBe(200);
    expect((await response.json()).invoiceNumber).toBe('INV-2026-0004');
    const [booking] = await state.db.select().from(schema.bookings);
    const [invoice] = await state.db.select().from(schema.invoices).where(eq(schema.invoices.bookingId, booking.id));
    expect(invoice.invoiceNumber).toBe('INV-2026-0004');
  });
  it('keeps the booking when another creator takes the invoice number mid-finalize, and uses the next one', async () => {
    const invoiceRow = (invoiceNumber: string) => ({
      invoiceNumber, status: 'draft', customerName: 'Manual invoice', customerEmail: 'manual@isolated.invalid',
      companyName: 'Tyre Rescue', companyAddress: 'Isolated garage', companyPhone: '0000', companyEmail: 'garage@isolated.invalid',
      issueDate: new Date(), dueDate: new Date(), subtotal: '10.00', vatAmount: '0.00', totalAmount: '10.00',
    });
    await state.db.insert(schema.invoices).values(invoiceRow('INV-2026-0001'));
    let raced: string | null = null;
    // Right after finalize reads the greatest number, an unlocked creator (web/mobile
    // manual invoice) stores the same next number. Without the savepoint and retry
    // the unique index would abort the whole booking transaction.
    state.afterExecute = async (text, result) => {
      if (raced || !/last_number/.test(text)) return;
      const last = Number((result as { rows: Array<{ last_number: unknown }> }).rows[0].last_number);
      raced = `INV-2026-${String(last + 1).padStart(4, '0')}`;
      await state.activeTx!.insert(schema.invoices).values(invoiceRow(raced));
    };
    await seedQuick({ bookingType: 'emergency', scheduledAt: null, pricingContext: 'emergency_mobile_fitting' });
    const response = await finalize(request('POST', { paymentMethod: 'cash' }), context);
    expect(response.status).toBe(200);
    expect(raced).toBe('INV-2026-0002');
    expect((await response.json()).invoiceNumber).toBe('INV-2026-0003');
    const [booking] = await state.db.select().from(schema.bookings);
    expect(booking).toBeTruthy();
    const numbers = (await state.db.select({ n: schema.invoices.invoiceNumber }).from(schema.invoices)).map((row) => row.n).sort();
    expect(numbers).toEqual(['INV-2026-0001', 'INV-2026-0002', 'INV-2026-0003']);
  });
  it('keeps the existing emergency booking path and immediate tracking behaviour', async () => {
    await seedQuick({ bookingType: 'emergency', scheduledAt: null, pricingContext: 'emergency_mobile_fitting' });
    const response = await finalize(request('POST', { paymentMethod: 'cash' }), context);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ bookingType: 'emergency', scheduledAt: null });
    expect(state.slotLocks).toBe(0); expect(state.tracking).toHaveBeenCalledTimes(1); expect(state.push).toHaveBeenCalledTimes(1);
    expect(state.pricing).toHaveBeenCalledWith(expect.objectContaining({ pricingContext: 'emergency_mobile_fitting', bookingDate: undefined }));
  });
  it('preserves emergency defaults and rejects stale timing changes at finalize', async () => {
    const response = await create(request('POST', baseBody));
    expect(response.status).toBe(201); expect((await response.json()).booking).toMatchObject({ bookingType: 'emergency', scheduledAt: null });
    await seedQuick();
    const changed = await finalize(request('POST', { paymentMethod: 'cash', bookingType: 'emergency', scheduledAt: null }), context);
    expect(changed.status).toBe(409); expect((await changed.json()).code).toBe('BOOKING_TIMING_CHANGED');
    expect((await state.db.select().from(schema.bookings))).toHaveLength(0);
  });
  it('requires an explicit reviewed appointment from the client before finalizing a scheduled draft', async () => {
    await seedQuick();
    const response = await finalize(request('POST', { paymentMethod: 'cash' }), context);
    expect(response.status).toBe(409); expect((await response.json()).code).toBe('BOOKING_TIMING_REQUIRED');
    expect(state.checkout).not.toHaveBeenCalled(); expect((await state.db.select().from(schema.bookings))).toHaveLength(0);
  });
  it('does not alter a paid quote or finalized booking timing', async () => {
    await seedQuick();
    await state.db.insert(schema.adminQuoteDrafts).values({ quoteRef: 'PAID-QUOTE', quickBookingId: quickId, quoteStatus: 'PAID', priceAmount: 12000, expiresAt: new Date('2026-06-04') });
    const response = await PATCH(request('PATCH', { bookingType: 'emergency', scheduledAt: null }), context);
    expect(response.status).toBe(409); expect((await response.json()).code).toBe('PAID_QUOTE_LOCKED');
    expect(readQuickBookSchedule((await state.db.select().from(schema.quickBookings))[0].priceBreakdown)).toEqual(schedule);
  });
  it(' rejects past, too-far, and non-slot-start appointments, including London BST conversion', async () => {
    await expect(validateQuickBookSchedule({ ...schedule, scheduledAt: '2026-05-31T09:00:00Z' })).rejects.toMatchObject({ code: 'SLOT_EXPIRED' });
    await expect(validateQuickBookSchedule({ ...schedule, scheduledAt: '2026-06-20T09:00:00Z' })).rejects.toMatchObject({ code: 'SLOT_EXPIRED' });
    await expect(validateQuickBookSchedule({ ...schedule, scheduledAt: '2026-06-02T09:30:00Z' })).rejects.toMatchObject({ code: 'SLOT_NOT_FOUND' });
    await expect(validateQuickBookSchedule(schedule)).resolves.toEqual({ slotId });
    expect(resolveQuickBookSchedule({ bookingType: 'scheduled', scheduledAt: '2026-06-02T10:00:00+01:00' })).toEqual(schedule);
    expect(() => resolveQuickBookSchedule({ pricingContext: 'scheduled_mobile_fitting' })).toThrow(/available date and time/);
  });
});

describe('the service the customer chose on their location link', () => {
  const chosen = { service: 'repair', at: '2026-06-01T07:50:00.000Z' };
  async function seedChosen(customerService: object | null = chosen, columns: object = {}, breakdown: object = {}) {
    await state.db.insert(schema.quickBookings).values({ id: quickId, adminId, customerName: 'Isolated caller', customerPhone: '07700900123', locationLat: '55.8', locationLng: '-4.2', locationAddress: 'Isolated road', serviceType: 'repair', tyreSize: '205/55/R16', tyreCount: 1, ...columns,
      priceBreakdown: { ...priceResult().breakdown, pricingContext: 'emergency_mobile_fitting', bookingType: 'emergency', scheduledAt: null, ...breakdown, ...(customerService ? { customerService } : {}) } });
  }
  const stored = async () => (await state.db.select().from(schema.quickBookings).where(eq(schema.quickBookings.id, quickId)))[0];
  // Assisted Chat's draft still holds the service it had when the link went out. These
  // requests leave out the tyres the app sends with it, so how many Tyre lists is not
  // known; the app's own one-tyre request is in 'names the number of tyres'.
  const staleDraft = { serviceType: 'fit', tyreSize: '205/55/R16', tyreCount: 1, pricingContext: 'emergency_mobile_fitting' };
  const otherAdmin = '10000000-0000-4000-8000-000000000002';

  const steps = 'In Tyre, select Tyre repair, keep one tyre and set Tyres to repair to 1, then press Get Price or Refresh Price on the main screen. Quick entry needs the word repair.';
  const otherJob = 'If the job really is different, start a new quote and send a new link.';
  const alert = {
    kind: 'customer_service_choice',
    title: 'Customer chose Tyre repair',
    body: `Isolated caller chose Tyre repair on their link, so the change to Replacement tyre was not saved. ${steps}`,
    data: { quickBookingId: quickId },
  };

  it('refuses an edit that would undo the choice, says what to do in the app, and alerts every staff iPhone', async () => {
    await seedChosen();
    const before = await stored();
    const refused = await PATCH(request('PATCH', staleDraft), context);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      code: 'CUSTOMER_CHOSE_SERVICE',
      customerService: 'repair',
      error: `The customer chose Tyre repair on their link, so nothing was changed. ${steps} ${otherJob}`,
    });
    expect(state.pricing).not.toHaveBeenCalled();
    expect(state.opsPush).toHaveBeenCalledTimes(1);
    expect(state.opsPush).toHaveBeenCalledWith(alert);
    const row = await stored();
    expect(row.serviceType).toBe('repair');
    expect(row.updatedAt).toEqual(before.updatedAt);
    // Only who was alerted is kept; the rest of the quote is as it was.
    expect(row.priceBreakdown).toEqual({ ...priceResult().breakdown, pricingContext: 'emergency_mobile_fitting', bookingType: 'emergency', scheduledAt: null,
      customerService: { ...chosen, warned: { service: 'fit', at: '2026-06-01T08:00:00.000Z' }, told: { user: adminId, at: '2026-06-01T08:00:00.000Z' } } });
  });

  it('keeps refusing the same edit: every phone once in ten minutes, and the admin who sent it in between, once in thirty seconds', async () => {
    await seedChosen();
    const patchAt = async (time: string, body: object = staleDraft) => {
      vi.setSystemTime(new Date(time));
      return (await PATCH(request('PATCH', body), context)).status;
    };
    expect(await patchAt('2026-06-01T08:00:00Z')).toBe(400);
    expect(state.opsPush).toHaveBeenCalledTimes(1);
    // A moment later: refused again, and nobody rung.
    expect(await patchAt('2026-06-01T08:00:29Z')).toBe(400);
    expect(state.opsPush).toHaveBeenCalledTimes(1);
    // Then the admin's own phone.
    expect(await patchAt('2026-06-01T08:00:30Z')).toBe(400);
    expect(state.opsPush).toHaveBeenCalledTimes(2);
    expect(state.opsPush).toHaveBeenLastCalledWith({ ...alert, recipientUserIds: [adminId] });
    expect((await stored()).priceBreakdown).toMatchObject({ customerService: { ...chosen,
      warned: { service: 'fit', at: '2026-06-01T08:00:00.000Z' }, told: { user: adminId, at: '2026-06-01T08:00:30.000Z' } } });
    expect(await patchAt('2026-06-01T08:09:59Z')).toBe(400);
    expect(state.opsPush).toHaveBeenCalledTimes(3);
    expect(state.opsPush).toHaveBeenLastCalledWith({ ...alert, recipientUserIds: [adminId] });
    // Ten minutes on, every phone again.
    expect(await patchAt('2026-06-01T08:10:00Z')).toBe(400);
    expect(state.opsPush).toHaveBeenCalledTimes(4);
    expect(state.opsPush).toHaveBeenLastCalledWith(alert);
    expect((await stored()).priceBreakdown).toMatchObject({ customerService: { ...chosen,
      warned: { service: 'fit', at: '2026-06-01T08:10:00.000Z' }, told: { user: adminId, at: '2026-06-01T08:10:00.000Z' } } });
    // Another service is another edit, alerted at once.
    expect(await patchAt('2026-06-01T08:10:00Z', { ...staleDraft, serviceType: 'locking_nut' })).toBe(400);
    expect(state.opsPush).toHaveBeenCalledTimes(5);
    expect(state.opsPush.mock.lastCall?.[0]).toMatchObject({ body: expect.stringContaining('so the change to Locking wheel nut removal was not saved') });
    expect(state.opsPush.mock.lastCall?.[0]).not.toHaveProperty('recipientUserIds');
    expect((await stored()).serviceType).toBe('repair');
    expect(state.pricing).not.toHaveBeenCalled();
  });

  it('tells another admin who sends the same edit on their own phone at once', async () => {
    await seedChosen();
    expect((await PATCH(request('PATCH', staleDraft), context)).status).toBe(400);
    state.auth.mockResolvedValue({ user: { id: otherAdmin } });
    vi.setSystemTime(new Date('2026-06-01T08:00:05Z'));
    expect((await PATCH(request('PATCH', staleDraft), context)).status).toBe(400);
    expect(state.opsPush).toHaveBeenCalledTimes(2);
    expect(state.opsPush).toHaveBeenLastCalledWith({ ...alert, recipientUserIds: [otherAdmin] });
  });

  it("names the number of tyres on the customer's quote", async () => {
    // A repair of two tyres, from a draft with its one tyre.
    await seedChosen(chosen, { tyreCount: 2 });
    const refused = await PATCH(request('PATCH', { ...staleDraft, tyreCount: 2, tyreLines: [{ id: 'front', size: '205/55R16', quantity: 2 }] }), context);
    expect((await refused.json()).error).toContain('set Tyres to repair to 2, then press Get Price');
    // A draft that sends no tyres keeps up to that many.
    const refusedBare = await PATCH(request('PATCH', { ...staleDraft, tyreCount: 2 }), context);
    expect((await refusedBare.json()).error).toContain('keep up to 2 tyres and make Tyres to repair add up to 2, then press Get Price');
    await pg.exec('TRUNCATE quick_bookings');
    // New tyres the customer chose: the quote's tyre lines count.
    await seedChosen({ service: 'fit', at: chosen.at }, { serviceType: 'fit' },
      { tyreLines: [{ id: 'front', productId: 'tyre-product-1', unitPrice: 80, quantity: 2, sizeDisplay: '205/55R16' }] });
    const refusedFit = await PATCH(request('PATCH', { ...staleDraft, serviceType: 'repair', tyreLines: [{ id: 'front', size: '205/55R16', quantity: 2 }] }), context);
    expect(refusedFit.status).toBe(400);
    expect((await refusedFit.json()).error).toContain("check the Quantity (the customer's quote has 2 tyres)");
  });

  it('names no tyre to remove when the draft has several, but no more than the quote', async () => {
    // Four new tyres the customer kept: a front and a rear pair.
    const pairs = [
      { id: 'front', productId: 'tyre-product-1', unitPrice: 80, quantity: 2, sizeDisplay: '205/55R16' },
      { id: 'rear', productId: 'tyre-product-2', unitPrice: 90, quantity: 2, sizeDisplay: '225/45R17' },
    ];
    await seedChosen({ service: 'fit', at: chosen.at }, { serviceType: 'fit', tyreCount: 4 }, { tyreLines: pairs });
    const draftPairs = [{ id: 'front', size: '205/55R16', quantity: 2 }, { id: 'rear', size: '225/45R17', quantity: 2 }];
    const refused = await PATCH(request('PATCH', { ...staleDraft, serviceType: 'repair', tyreCount: 4, tyreLines: draftPairs, items: draftPairs }), context);
    expect(refused.status).toBe(400);
    const addUp = 'In Tyre, select Replacement tyre and make the Quantity add up to 4, then press Get Price or Refresh Price on the main screen.';
    expect((await refused.json()).error).toBe(`The customer chose Replacement tyre on their link, so nothing was changed. ${addUp} ${otherJob}`);
    expect(state.opsPush).toHaveBeenCalledWith({ ...alert, title: 'Customer chose Replacement tyre',
      body: `Isolated caller chose Replacement tyre on their link, so the change to Tyre repair was not saved. ${addUp}` });
    expect((await stored()).serviceType).toBe('fit');
  });

  it('gives a service-only draft, which sends no tyres, steps that hold for any number', async () => {
    await seedChosen();
    // What the app sends for Unknown / inspection, though Tyre keeps the draft's tyres.
    const refused = await PATCH(request('PATCH', { ...staleDraft, serviceType: 'assess', tyreLines: [], items: [] }), context);
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe(`The customer chose Tyre repair on their link, so nothing was changed. ${steps} ${otherJob}`);
    expect(state.opsPush).toHaveBeenCalledWith({ ...alert, body: `Isolated caller chose Tyre repair on their link, so the change to Unknown / inspection required was not saved. ${steps}` });
    expect((await stored()).serviceType).toBe('repair');
  });

  it('counts a draft with more tyres than the quote as a total, telling staff to remove the extra ones', async () => {
    // A front and a rear tyre still in the draft, for a repair the link priced as one.
    await seedChosen();
    const frontAndRear = [{ id: 'front', size: '205/55R16', quantity: 1 }, { id: 'rear', size: '225/45R17', quantity: 1 }];
    const refused = await PATCH(request('PATCH', { ...staleDraft, tyreCount: 2, tyreLines: frontAndRear }), context);
    expect(refused.status).toBe(400);
    const several = 'In Tyre, select Tyre repair, remove extra tyres and make Tyres to repair add up to 1, then press Get Price or Refresh Price on the main screen. Quick entry needs the word repair.';
    expect((await refused.json()).error).toBe(`The customer chose Tyre repair on their link, so nothing was changed. ${several} ${otherJob}`);
    expect(state.opsPush).toHaveBeenCalledWith({ ...alert, body: `Isolated caller chose Tyre repair on their link, so the change to Replacement tyre was not saved. ${several}` });
    // The same from a draft that sends its tyres as items.
    const refusedItems = await PATCH(request('PATCH', { ...staleDraft, items: frontAndRear }), context);
    expect((await refusedItems.json()).error).toContain('remove extra tyres and make Tyres to repair add up to 1,');
    await pg.exec('TRUNCATE quick_bookings');
    // A new tyre the customer chose, and a draft with two repairs.
    await seedChosen({ service: 'fit', at: chosen.at }, { serviceType: 'fit' },
      { tyreLines: [{ id: 'front', productId: 'tyre-product-1', unitPrice: 80, quantity: 1, sizeDisplay: '205/55R16' }] });
    const refusedFit = await PATCH(request('PATCH', { ...staleDraft, serviceType: 'repair', tyreLines: frontAndRear }), context);
    expect((await refusedFit.json()).error).toContain('In Tyre, select Replacement tyre, remove extra tyres and make the Quantity add up to 1, then press Get Price');
  });

  it('saves the repairs staff set once they choose the repair, the number given or another', async () => {
    // Two new tyres the customer turned into a repair: the link priced one.
    await seedChosen();
    const twoNewTyres = [{ id: 'front', size: '205/55R16', quantity: 2 }];
    const refused = await PATCH(request('PATCH', { ...staleDraft, tyreCount: 2, tyreLines: twoNewTyres }), context);
    expect((await refused.json()).error).toContain('set Tyres to repair to 1,');
    const followed = await PATCH(request('PATCH', { ...staleDraft, serviceType: 'repair', tyreLines: [{ ...twoNewTyres[0], quantity: 1 }] }), context);
    expect(followed.status).toBe(200);
    expect(await stored()).toMatchObject({ serviceType: 'repair', tyreCount: 1 });
    // The number is staff's to set: the server does not force it.
    expect((await PATCH(request('PATCH', { ...staleDraft, serviceType: 'repair', tyreLines: twoNewTyres }), context)).status).toBe(200);
    expect(state.pricing.mock.lastCall?.[0]).toMatchObject({ serviceType: 'repair', tyreLines: [{ quantity: 2 }] });
    expect(await stored()).toMatchObject({ serviceType: 'repair', tyreCount: 2 });
  });

  it('answers an edit from another workspace with that, and alerts nothing', async () => {
    await seedChosen(chosen, {}, { workspaceSourceApp: 'fitmytyre' });
    const changed = await PATCH(request('PATCH', staleDraft, 'duke_street_tyres'), context);
    expect(changed.status).toBe(409);
    expect((await changed.json()).code).toBe('WORKSPACE_CHANGED');
    expect(state.opsPush).not.toHaveBeenCalled();
    expect((await stored()).priceBreakdown).toMatchObject({ customerService: chosen });
    expect((await stored()).priceBreakdown).not.toHaveProperty('customerService.warned');
    expect((await stored()).priceBreakdown).not.toHaveProperty('customerService.told');
  });

  it("lets through an edit that keeps the customer's service, one without a service, and an override", async () => {
    await seedChosen();
    expect((await PATCH(request('PATCH', { ...staleDraft, serviceType: 'repair' }), context)).status).toBe(200);
    expect((await PATCH(request('PATCH', { adminAdjustmentAmount: 5 }), context)).status).toBe(200);
    // Kept through the reprices.
    expect((await stored()).priceBreakdown).toMatchObject({ customerService: chosen });
    expect((await PATCH(request('PATCH', { ...staleDraft, overrideCustomerService: true }), context)).status).toBe(200);
    expect((await stored()).serviceType).toBe('fit');
    expect(state.opsPush).not.toHaveBeenCalled();
  });

  it('changes the service as before on a quote without a choice', async () => {
    await seedChosen(null);
    expect((await PATCH(request('PATCH', staleDraft), context)).status).toBe(200);
    expect((await stored()).serviceType).toBe('fit');
  });

  it('keeps the choice on the quote when it is booked', async () => {
    await seedChosen();
    const finalized = await finalize(request('POST', { paymentMethod: 'cash' }), context);
    expect(finalized.status).toBe(200);
    expect((await stored()).priceBreakdown).toMatchObject({ customerService: chosen });
  });
});

describe('the saved quotes of a job the customer changed on their link', () => {
  const otherQuickId = '20000000-0000-4000-8000-000000000002';
  const before = new Date('2026-05-31T08:00:00Z');

  it('are expired while open or confirmed for cash, with the confirmation cleared, and no other quote is touched', async () => {
    await seedQuick();
    await state.db.insert(schema.quickBookings).values({ id: otherQuickId, adminId, customerName: 'Other caller', customerPhone: '07700900456', locationLat: '55.8', locationLng: '-4.2', locationAddress: 'Other road', serviceType: 'fit', priceBreakdown: priceResult().breakdown });
    const statuses = ['DRAFT', 'QUOTED', 'PAYMENT_PENDING', 'CONFIRMED_BY_PHONE', 'PAID', 'CANCELLED', 'EXPIRED'] as const;
    const expiresAt = new Date('2026-06-04T00:00:00Z');
    const confirmedAt = new Date('2026-05-31T07:00:00Z');
    const confirmation = { confirmedAt, selectedPaymentOption: 'CASH_ON_ARRIVAL' as const, confirmationMethod: 'PHONE' as const };
    for (const quoteStatus of statuses) {
      await state.db.insert(schema.adminQuoteDrafts).values({ quoteRef: `J-${quoteStatus}`, quickBookingId: quickId, quoteStatus, priceAmount: 12000, expiresAt, updatedAt: before, ...confirmation });
    }
    await state.db.insert(schema.adminQuoteDrafts).values({ quoteRef: 'OTHER-JOB', quickBookingId: otherQuickId, quoteStatus: 'CONFIRMED_BY_PHONE', priceAmount: 9000, expiresAt, updatedAt: before, ...confirmation });
    await state.db.insert(schema.adminQuoteDrafts).values({ quoteRef: 'NO-JOB', quoteStatus: 'QUOTED', priceAmount: 9000, expiresAt, updatedAt: before });

    const now = new Date('2026-06-01T08:00:00Z');
    expect(await expireSavedQuotesForNewJob(quickId, now)).toBe(4);
    const rows = await state.db.select().from(schema.adminQuoteDrafts);
    // Status, updatedAt, expiresAt, then the confirmation: when, how paid, how confirmed.
    const expired = ['EXPIRED', now.toISOString(), now.toISOString(), null, null, null];
    const kept = (status: string) => [status, before.toISOString(), expiresAt.toISOString(), confirmedAt.toISOString(), 'CASH_ON_ARRIVAL', 'PHONE'];
    expect(Object.fromEntries(rows.map((row) => [row.quoteRef, [
      row.quoteStatus, row.updatedAt.toISOString(), row.expiresAt?.toISOString() ?? null,
      row.confirmedAt?.toISOString() ?? null, row.selectedPaymentOption ?? null, row.confirmationMethod ?? null,
    ]]))).toEqual({
      'J-DRAFT': expired,
      'J-QUOTED': expired,
      'J-PAYMENT_PENDING': expired,
      'J-CONFIRMED_BY_PHONE': expired,
      'J-PAID': kept('PAID'),
      'J-CANCELLED': kept('CANCELLED'),
      'J-EXPIRED': kept('EXPIRED'),
      'OTHER-JOB': kept('CONFIRMED_BY_PHONE'),
      'NO-JOB': ['QUOTED', before.toISOString(), expiresAt.toISOString(), null, null, null],
    });
    // Nothing more to expire.
    expect(await expireSavedQuotesForNewJob(quickId, now)).toBe(0);
  });
});

describe('a puncture repair on more than one tyre', () => {
  const frontAndRear = [{ id: 'front', size: '205/55R16', quantity: 1 }, { id: 'rear', size: '225/45R17', quantity: 1 }];
  const stored = async () => (await state.db.select().from(schema.quickBookings).where(eq(schema.quickBookings.id, quickId)))[0];

  it('is saved with every repair counted, so paying prices the same repairs', async () => {
    await state.db.insert(schema.quickBookings).values({ id: quickId, adminId, customerName: 'Isolated caller', customerPhone: '07700900123', locationLat: '55.8', locationLng: '-4.2', locationAddress: 'Isolated road', serviceType: 'repair', tyreSize: '205/55/R16', tyreCount: 1,
      priceBreakdown: { ...priceResult().breakdown, pricingContext: 'emergency_mobile_fitting', bookingType: 'emergency', scheduledAt: null } });
    const patched = await PATCH(request('PATCH', { serviceType: 'repair', tyreLines: frontAndRear, pricingContext: 'emergency_mobile_fitting' }), context);
    expect(patched.status).toBe(200);
    expect(state.pricing.mock.calls[0][0]).toMatchObject({ serviceType: 'repair', tyreLines: [{ quantity: 1 }, { quantity: 1 }] });
    expect((await stored()).tyreCount).toBe(2);
  });

  it('is created the same way, and a new tyre keeps its first line\'s count', async () => {
    expect((await create(request('POST', { ...baseBody, ...schedule, serviceType: 'repair', tyreLines: frontAndRear }))).status).toBe(201);
    expect((await state.db.select().from(schema.quickBookings))[0].tyreCount).toBe(2);
    await pg.exec('TRUNCATE quick_bookings');
    expect((await create(request('POST', { ...baseBody, ...schedule, serviceType: 'fit', tyreLines: [{ ...frontAndRear[0], quantity: 2 }, frontAndRear[1]] }))).status).toBe(201);
    expect((await state.db.select().from(schema.quickBookings))[0].tyreCount).toBe(2);
  });
});
