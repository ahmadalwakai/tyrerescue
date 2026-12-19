import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import type { PgTable } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as unknown as PgliteDatabase,
  driverPush: vi.fn(),
  customerPush: vi.fn(),
  email: vi.fn(),
  jobRemoved: vi.fn(),
  transitionFails: false,
}));

vi.mock('@/lib/db', async () => {
  const schema = await vi.importActual<typeof import('../db/schema')>('../db/schema');
  return { ...schema, db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }) };
});
vi.mock('@/lib/payments/payment-summary', () => ({ getBookingPaymentSummaryMap: async () => new Map() }));
vi.mock('@/lib/notifications/driver-push', () => ({ sendDriverPushNotification: state.driverPush }));
vi.mock('@/lib/notifications/customer-push', () => ({ notifyCustomerBookingStatus: state.customerPush }));
vi.mock('@/lib/bookings/job-change-notifications', () => ({ notifyDriverJobRemoved: state.jobRemoved }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: state.email }));
vi.mock('@/lib/email/templates', () => ({ driverAssigned: () => ({ subject: 'Driver assigned', html: '<p>ok</p>' }) }));
vi.mock('@/lib/customer-booking-access', () => ({ buildCustomerBookingTrackingUrl: async () => 'https://example.test/tracking' }));
vi.mock('@/lib/config/site', () => ({ getOutboundUrl: () => 'https://example.test' }));
// The real transition is a compare-and-set on status plus a history row; this does the status part.
vi.mock('@/lib/state-machine', () => ({
  executeTransition: async (bookingId: string, status: string) => {
    if (state.transitionFails) return { success: false, error: 'Status changed elsewhere' };
    const { bookings } = await import('../db/schema');
    const { eq } = await import('drizzle-orm');
    await state.db.update(bookings).set({ status }).where(eq(bookings.id, bookingId));
    return { success: true };
  },
}));

import { bookings, bookingStatusHistory, drivers, users } from '../db/schema';
import { assignRouteToDriver } from '../routes/assign-route';
import {
  RouteError,
  adSourceLabel,
  createRoute,
  deleteRoute,
  isRouteDate,
  loadDayRoutes,
  loadDriverRoute,
  londonDayRange,
  londonToday,
  suggestRouteOrder,
  updateRoute,
} from '../routes/day-routes';

const DAY = '2026-12-03';
const now = new Date('2026-12-02T18:30:00Z');
const admin = '40000000-0000-4000-8000-0000000000a0';
const samUser = '40000000-0000-4000-8000-0000000000a1';
const alexUser = '40000000-0000-4000-8000-0000000000a2';
const sam = '40000000-0000-4000-8000-0000000000d1';
const alex = '40000000-0000-4000-8000-0000000000d2';
const id = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let pg: PGlite;

// Tables as the Drizzle schema declares them, without constraints: the queries under
// test select real columns, so the columns must all exist.
function createTableSql(table: PgTable): string {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const primary = column.name === 'id' ? ' PRIMARY KEY DEFAULT gen_random_uuid()' : '';
    return `"${column.name}" ${column.getSQLType()}${primary}`;
  });
  return `CREATE TABLE "${getTableName(table)}" (${columns.join(', ')});`;
}

async function insertBooking(n: number, overrides: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id: id(n),
    ref_number: `TR-${n}`,
    source_app: 'tyre_rescue',
    source_label: 'Tyre Rescue',
    status: 'paid',
    booking_type: 'scheduled',
    service_type: 'tyre_fitting',
    address_line: `${n} Test Street, Glasgow`,
    lat: '55.864200',
    lng: '-4.251800',
    customer_name: `Customer ${n}`,
    customer_email: `customer${n}@example.test`,
    customer_phone: '07000000000',
    scheduled_at: '2026-12-03T10:00:00Z',
    quantity: 2,
    price_snapshot: '{}',
    subtotal: '100.00',
    vat_amount: '20.00',
    total_amount: '120.00',
    ...overrides,
  };
  const keys = Object.keys(row);
  await pg.query(`INSERT INTO bookings (${keys.join(', ')}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(', ')})`, keys.map((key) => row[key]));
  return id(n);
}

const statusOf = async (bookingId: string) => (await pg.query<{ status: string; driver_id: string | null }>('SELECT status, driver_id FROM bookings WHERE id = $1', [bookingId])).rows[0];

beforeEach(async () => {
  pg = new PGlite();
  state.db = drizzle(pg);
  state.transitionFails = false;
  state.driverPush.mockReset().mockResolvedValue(true);
  state.customerPush.mockReset().mockResolvedValue(true);
  state.email.mockReset().mockResolvedValue(undefined);
  state.jobRemoved.mockReset().mockResolvedValue(undefined);
  await pg.exec([users, drivers, bookings, bookingStatusHistory].map(createTableSql).join('\n'));
  const migration = readFileSync('drizzle/migrations/0046_driver_routes.sql', 'utf8');
  await pg.exec(migration);
  await pg.exec(migration); // safe to run twice
  await pg.query('INSERT INTO users (id, email, name, role) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12)', [
    admin, 'admin@example.test', 'Admin', 'admin', samUser, 'sam@example.test', 'Sam Driver', 'driver', alexUser, 'alex@example.test', 'Alex Driver', 'driver',
  ]);
  await pg.query('INSERT INTO drivers (id, user_id, is_online, status) VALUES ($1, $2, true, $3), ($4, $5, false, $6)', [sam, samUser, 'available', alex, alexUser, 'offline']);
});
afterEach(async () => { await pg.close(); });

describe('dates', () => {
  it('accepts only real calendar dates', () => {
    expect(isRouteDate('2026-12-03')).toBe(true);
    expect(isRouteDate('2026-02-30')).toBe(false);
    expect(isRouteDate('03/12/2026')).toBe(false);
    expect(isRouteDate(undefined)).toBe(false);
  });

  it('bounds a London day in UTC through summer time', () => {
    expect(londonDayRange('2026-12-03')).toEqual({ from: new Date('2026-12-03T00:00:00Z'), to: new Date('2026-12-04T00:00:00Z') });
    expect(londonDayRange('2026-07-01')).toEqual({ from: new Date('2026-06-30T23:00:00Z'), to: new Date('2026-07-01T23:00:00Z') });
    expect(londonToday(new Date('2026-07-01T23:30:00Z'))).toBe('2026-07-02');
  });
});

describe('adSourceLabel', () => {
  const none = { gclid: null, utmMedium: null, utmCampaign: null, notes: null };
  it('reads Tyre Rescue columns and a Kerbside Source line', () => {
    expect(adSourceLabel({ ...none, gclid: 'abc' })).toBe('Google Ads');
    expect(adSourceLabel({ ...none, notes: 'Kerbside scheduled booking, mobile\nSource: google / cpc / campaign=mobile-fitting-central; gclid=x' })).toBe('Google Ads');
    expect(adSourceLabel({ ...none, utmMedium: 'integration', utmCampaign: 'kerbside_tyres_booking_handoff', notes: 'Kerbside scheduled booking' })).toBeNull();
    expect(adSourceLabel(none)).toBeNull();
  });
});

describe('the day board', () => {
  it('lists scheduled bookings of the London day that are still live, with their flags', async () => {
    await insertBooking(1, { notes: 'Kerbside scheduled booking, mobile\nSPECIAL ORDER: tyres to be ordered in', source_app: 'kerbside_tyres', source_label: 'Kerbside Tyres' });
    await insertBooking(2, { scheduled_at: '2026-12-03T14:00:00Z', notes: 'Kerbside scheduled booking, at the garage' });
    await insertBooking(3, { scheduled_at: '2026-12-04T10:00:00Z' });
    await insertBooking(4, { booking_type: 'emergency', scheduled_at: null });
    await insertBooking(5, { status: 'cancelled' });

    const day = await loadDayRoutes(DAY, now);
    expect(day.bookings.map((booking) => booking.refNumber)).toEqual(['TR-1', 'TR-2']);
    expect(day.bookings[0]).toMatchObject({ specialOrder: true, atGarage: false, sourceLabel: 'Kerbside Tyres', lat: 55.8642, lng: -4.2518, routeId: null, locked: false });
    expect(day.bookings[0].windowEndAt).toBe('2026-12-03T12:00:00.000Z');
    expect(day.bookings[1].atGarage).toBe(true);
    expect(day.drivers.map((driver) => driver.name)).toEqual(['Alex Driver', 'Sam Driver']);
    expect(day.routes).toEqual([]);
  });

  it('rejects a date that is not a date', async () => {
    await expect(loadDayRoutes('tomorrow', now)).rejects.toMatchObject({ status: 400 });
  });
});

describe('building a route', () => {
  it('creates a route, keeps the order given and plans it from the garage', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2, { scheduled_at: '2026-12-03T12:00:00Z', lat: '55.953300', lng: '-3.188300' });
    const routeId = await createRoute({ date: DAY, driverId: sam, bookingIds: [b, a], adminId: admin });

    const day = await loadDayRoutes(DAY, now);
    const route = day.routes[0];
    expect(route).toMatchObject({ id: routeId, driverId: sam, driverName: 'Sam Driver', status: 'draft', stopIds: [b, a] });
    expect(route.start.label).toBe('Garage');
    expect(route.plan.stops.map((stop) => stop.id)).toEqual([b, a]);
    // Edinburgh at 12:00 first, then back to Glasgow after its 10:00 to 12:00 window: late.
    expect(route.plan.lateStops).toBe(1);
    expect(day.bookings.every((booking) => booking.routeId === routeId)).toBe(true);
    expect(day.drivers.find((driver) => driver.id === sam)?.routeId).toBe(routeId);
  });

  it('keeps one fixed timetable from the garage while the live plan moves with the clock', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2, { scheduled_at: '2026-12-03T12:00:00Z' });
    await createRoute({ date: DAY, bookingIds: [a, b], adminId: admin });

    const before = (await loadDayRoutes(DAY, now)).routes[0];
    // The evening before, both read the same.
    expect(before.schedule.stops.map((stop) => stop.arriveAtMs)).toEqual(before.plan.stops.map((stop) => stop.arriveAtMs));
    expect(before.schedule.stops[0].arriveAtMs).toBe(Date.parse('2026-12-03T10:00:00Z'));
    expect(before.schedule.backAtMs).toBe((before.schedule.finishAtMs as number) + before.schedule.returnMinutes * 60_000);
    expect(before.schedule.returnMinutes).toBeGreaterThan(0);

    // On the day at 11:30 the van has not left: the live plan slips, the timetable does not.
    const late = (await loadDayRoutes(DAY, new Date('2026-12-03T11:30:00Z'))).routes[0];
    expect(late.schedule).toEqual(before.schedule);
    expect(late.plan.stops[0].arriveAtMs).toBeGreaterThan(before.plan.stops[0].arriveAtMs);
    expect(late.plan.backAtMs).not.toBeNull();
  });

  it('keeps a finished stop on the timetable and times a job under way first', async () => {
    const done = await insertBooking(1, { status: 'completed', driver_id: sam, completed_at: '2026-12-03T10:40:00Z' });
    const waiting = await insertBooking(2, { status: 'driver_assigned', driver_id: sam, scheduled_at: '2026-12-03T12:00:00Z' });
    const underWay = await insertBooking(3, { status: 'en_route', driver_id: sam, scheduled_at: '2026-12-03T12:00:00Z', lat: '55.845600', lng: '-4.423900' });
    await createRoute({ date: DAY, driverId: sam, bookingIds: [done, waiting, underWay], adminId: admin });

    const day = await loadDayRoutes(DAY, new Date('2026-12-03T11:00:00Z'));
    const route = day.routes[0];
    expect(route.stopIds).toEqual([done, waiting, underWay]);
    expect(route.schedule.stops.map((stop) => stop.id)).toEqual([done, waiting, underWay]);
    expect(route.plan.stops.map((stop) => stop.id)).toEqual([underWay, waiting]);
    expect(day.bookings.find((booking) => booking.id === done)?.completedAt).toBe('2026-12-03T10:40:00.000Z');
    expect(day.bookings.find((booking) => booking.id === waiting)?.completedAt).toBeNull();
  });

  it('suggests the order that keeps both windows, without saving it', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2, { scheduled_at: '2026-12-03T12:00:00Z', lat: '55.953300', lng: '-3.188300' });
    const routeId = await createRoute({ date: DAY, bookingIds: [b, a], adminId: admin });

    const suggestion = await suggestRouteOrder(routeId, now);
    expect(suggestion).toMatchObject({ stopIds: [a, b], unchanged: false });
    expect(suggestion.plan.lateStops).toBe(0);
    expect((await loadDayRoutes(DAY, now)).routes[0].stopIds).toEqual([b, a]);

    await updateRoute(routeId, { bookingIds: suggestion.stopIds });
    expect((await loadDayRoutes(DAY, now)).routes[0].stopIds).toEqual([a, b]);
    expect((await suggestRouteOrder(routeId, now)).unchanged).toBe(true);
  });

  it('reorders, drops and moves stops between routes', async () => {
    const [a, b, c] = [await insertBooking(1), await insertBooking(2), await insertBooking(3)];
    const first = await createRoute({ date: DAY, driverId: sam, bookingIds: [a, b, c], adminId: admin });
    await updateRoute(first, { bookingIds: [c, a] });
    let day = await loadDayRoutes(DAY, now);
    expect(day.routes[0].stopIds).toEqual([c, a]);
    expect(day.bookings.find((booking) => booking.id === b)?.routeId).toBeNull();

    const second = await createRoute({ date: DAY, driverId: alex, bookingIds: [b, a], adminId: admin });
    day = await loadDayRoutes(DAY, now);
    expect(day.routes.find((route) => route.id === first)?.stopIds).toEqual([c]);
    expect(day.routes.find((route) => route.id === second)?.stopIds).toEqual([b, a]);
  });

  it('refuses a stop from another day, an emergency, a second route for one driver, and junk ids', async () => {
    const a = await insertBooking(1);
    const other = await insertBooking(2, { scheduled_at: '2026-12-04T10:00:00Z' });
    const emergency = await insertBooking(3, { booking_type: 'emergency' });
    await expect(createRoute({ date: DAY, bookingIds: [a, other], adminId: admin })).rejects.toMatchObject({ status: 400 });
    await expect(createRoute({ date: DAY, bookingIds: [emergency], adminId: admin })).rejects.toMatchObject({ status: 400 });
    await expect(createRoute({ date: DAY, bookingIds: ['1; DROP TABLE bookings'], adminId: admin })).rejects.toMatchObject({ status: 400 });
    await expect(createRoute({ date: DAY, driverId: id(999), bookingIds: [a], adminId: admin })).rejects.toMatchObject({ status: 404 });

    await createRoute({ date: DAY, driverId: sam, bookingIds: [a], adminId: admin });
    await expect(createRoute({ date: DAY, driverId: sam, bookingIds: [], adminId: admin })).rejects.toMatchObject({ status: 409 });
    await expect(updateRoute('not-an-id', { bookingIds: [] })).rejects.toBeInstanceOf(RouteError);
  });

  it('deletes a route and leaves the bookings alone', async () => {
    const a = await insertBooking(1, { status: 'driver_assigned', driver_id: sam });
    const routeId = await createRoute({ date: DAY, driverId: sam, bookingIds: [a], adminId: admin });
    await deleteRoute(routeId);
    const day = await loadDayRoutes(DAY, now);
    expect(day.routes).toEqual([]);
    expect(day.bookings[0]).toMatchObject({ routeId: null, driverId: sam, status: 'driver_assigned' });
  });
});

describe('assigning a route', () => {
  it('assigns every open stop, emails each customer and tells the driver once', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2, { status: 'deposit_paid', scheduled_at: '2026-12-03T12:00:00Z' });
    const routeId = await createRoute({ date: DAY, driverId: sam, bookingIds: [a, b], adminId: admin });

    const result = await assignRouteToDriver({ routeId, admin: { id: admin } });
    expect(result).toMatchObject({ driverId: sam, driverName: 'Sam Driver', assigned: 2, skipped: 0, driverNotified: true });
    expect(await statusOf(a)).toEqual({ status: 'driver_assigned', driver_id: sam });
    expect(await statusOf(b)).toEqual({ status: 'driver_assigned', driver_id: sam });
    expect(state.email).toHaveBeenCalledTimes(2);
    expect(state.customerPush).toHaveBeenCalledTimes(2);
    expect(state.driverPush).toHaveBeenCalledTimes(1);
    expect(state.driverPush.mock.calls[0][3]).toMatchObject({ type: 'route_assigned', routeId, date: DAY, stops: '2' });

    const day = await loadDayRoutes(DAY, now);
    expect(day.routes[0]).toMatchObject({ status: 'assigned', driverId: sam });
    expect(day.routes[0].assignedAt).not.toBeNull();
  });

  it('moves a not-yet-started job from another driver and leaves a started one where it is', async () => {
    const waiting = await insertBooking(1, { status: 'driver_assigned', driver_id: alex });
    const started = await insertBooking(2, { status: 'en_route', driver_id: alex });
    const mine = await insertBooking(3, { status: 'driver_assigned', driver_id: sam });
    const routeId = await createRoute({ date: DAY, driverId: sam, bookingIds: [waiting, started, mine], adminId: admin });

    const result = await assignRouteToDriver({ routeId, admin: { id: admin } });
    expect(result.results.map((entry) => entry.outcome)).toEqual(['reassigned', 'skipped', 'unchanged']);
    expect(result.results[1].reason).toMatch(/on the way/);
    expect(await statusOf(waiting)).toEqual({ status: 'driver_assigned', driver_id: sam });
    expect(await statusOf(started)).toEqual({ status: 'en_route', driver_id: alex });
    expect(state.jobRemoved).toHaveBeenCalledTimes(1);
    expect(state.jobRemoved.mock.calls[0][0]).toMatchObject({ driverId: alex, kind: 'reassigned' });
    expect(state.email).not.toHaveBeenCalled();
    const history = await pg.query<{ note: string }>('SELECT note FROM booking_status_history');
    expect(history.rows.map((row) => row.note)).toEqual(['Driver reassigned with a day route']);
  });

  it('puts a booking back as it was when its status change is refused', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2, { status: 'driver_assigned', driver_id: sam });
    const routeId = await createRoute({ date: DAY, driverId: sam, bookingIds: [a, b], adminId: admin });
    state.transitionFails = true;

    const result = await assignRouteToDriver({ routeId, admin: { id: admin } });
    expect(result.results[0]).toMatchObject({ outcome: 'skipped', reason: 'Status changed elsewhere' });
    expect(await statusOf(a)).toEqual({ status: 'paid', driver_id: null });
    expect(state.email).not.toHaveBeenCalled();
  });

  it('needs a driver, at least one stop, and something assignable', async () => {
    const a = await insertBooking(1, { status: 'completed', driver_id: alex });
    const empty = await createRoute({ date: DAY, driverId: alex, bookingIds: [], adminId: admin });
    await expect(assignRouteToDriver({ routeId: empty, admin: { id: admin } })).rejects.toMatchObject({ status: 400 });
    const noDriver = await createRoute({ date: DAY, bookingIds: [a], adminId: admin });
    await expect(assignRouteToDriver({ routeId: noDriver, admin: { id: admin } })).rejects.toMatchObject({ status: 400 });
    await expect(assignRouteToDriver({ routeId: noDriver, driverId: sam, admin: { id: admin } })).rejects.toMatchObject({ status: 409 });
    expect(state.driverPush).not.toHaveBeenCalled();
  });

  it('offers no route to a suspended driver, and still names them on their bookings', async () => {
    const a = await insertBooking(1, { driver_id: sam, status: 'driver_assigned' });
    const b = await insertBooking(2);
    const draft = await createRoute({ date: DAY, bookingIds: [b], adminId: admin });
    await pg.query('UPDATE users SET staff_suspended_at = now() WHERE id = $1', [samUser]);
    const day = await loadDayRoutes(DAY, now);
    expect(day.drivers.map((driver) => driver.id)).toEqual([alex]);
    expect(day.bookings.find((booking) => booking.id === a)?.driverName).toBe('Sam Driver');
    await expect(createRoute({ date: DAY, driverId: sam, bookingIds: [], adminId: admin })).rejects.toMatchObject({ status: 409 });
    await expect(updateRoute(draft, { driverId: sam })).rejects.toMatchObject({ status: 409 });
    await expect(assignRouteToDriver({ routeId: draft, driverId: sam, admin: { id: admin } })).rejects.toMatchObject({ status: 409 });
  });

  it('can assign a draft to a driver chosen at that moment, but not to one who already has a route', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2);
    const draft = await createRoute({ date: DAY, bookingIds: [a], adminId: admin });
    await createRoute({ date: DAY, driverId: alex, bookingIds: [b], adminId: admin });
    await expect(assignRouteToDriver({ routeId: draft, driverId: alex, admin: { id: admin } })).rejects.toMatchObject({ status: 409 });
    const result = await assignRouteToDriver({ routeId: draft, driverId: sam, admin: { id: admin } });
    expect(result.assigned).toBe(1);
    expect((await loadDayRoutes(DAY, now)).routes.find((route) => route.id === draft)).toMatchObject({ driverId: sam, status: 'assigned' });
  });
});

describe("the driver's route", () => {
  it('is empty until the route is assigned, then lists only their stops in order', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2, { scheduled_at: '2026-12-03T12:00:00Z' });
    const done = await insertBooking(3, { status: 'completed', driver_id: sam });
    const routeId = await createRoute({ date: DAY, driverId: sam, bookingIds: [done, a, b], adminId: admin });
    expect((await loadDriverRoute(sam, DAY, now)).stops).toEqual([]);

    await assignRouteToDriver({ routeId, admin: { id: admin } });
    const route = await loadDriverRoute(sam, DAY, now);
    expect(route.routeId).toBe(routeId);
    expect(route.stops.map((stop) => [stop.position, stop.refNumber, stop.status])).toEqual([[1, 'TR-3', 'completed'], [2, 'TR-1', 'driver_assigned'], [3, 'TR-2', 'driver_assigned']]);
    expect(route.stops[0].plannedArrivalAt).toBeNull();
    expect(route.stops[1].plannedArrivalAt).toBe('2026-12-03T10:00:00.000Z');
    expect(route.nextStopRef).toBe('TR-1');
    expect((await loadDriverRoute(alex, DAY, now)).stops).toEqual([]);
  });

  it('drops a stop that was later given to someone else', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2);
    const routeId = await createRoute({ date: DAY, driverId: sam, bookingIds: [a, b], adminId: admin });
    await assignRouteToDriver({ routeId, admin: { id: admin } });
    await pg.query('UPDATE bookings SET driver_id = $1 WHERE id = $2', [alex, b]);
    expect((await loadDriverRoute(sam, DAY, now)).stops.map((stop) => stop.refNumber)).toEqual(['TR-1']);
  });
});
