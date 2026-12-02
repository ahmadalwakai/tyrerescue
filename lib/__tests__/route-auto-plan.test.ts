import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import type { PgTable } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown as PgliteDatabase, notify: vi.fn() }));

vi.mock('@/lib/db', async () => {
  const schema = await vi.importActual<typeof import('../db/schema')>('../db/schema');
  return { ...schema, db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }) };
});
vi.mock('@/lib/payments/payment-summary', () => ({ getBookingPaymentSummaryMap: async () => new Map() }));
vi.mock('@/lib/notifications/create-admin-notification', () => ({ createAdminNotification: state.notify }));

import { bookings, drivers, users } from '../db/schema';
import {
  MAX_AUTO_ROUTES,
  TARGET_STOPS_PER_ROUTE,
  autoPlanDay,
  getRoutePlannerSettings,
  groupStops,
  runNightlyAutoPlan,
  setAutoPlanEnabled,
} from '../routes/auto-plan';
import { RouteError, createRoute, loadDayRoutes } from '../routes/day-routes';
import { ARRIVAL_WINDOW_MINUTES, planRoute, type RouteStart, type RouteStopInput } from '../routes/plan';

const GARAGE = { lat: 55.8547, lng: -4.2206 };
const HOUR = 3_600_000;
const tenAm = Date.parse('2026-12-03T10:00:00Z');
const fromGarage: RouteStart = { ...GARAGE, departAtMs: null };

const stop = (id: string, lat: number, lng: number, startHour = 10): RouteStopInput => {
  const windowStartMs = tenAm + (startHour - 10) * HOUR;
  return { id, lat, lng, windowStartMs, windowEndMs: windowStartMs + ARRIVAL_WINDOW_MINUTES * 60_000, serviceMinutes: 30 };
};

// Two towns about 40 miles apart: Glasgow's west end and Edinburgh.
const glasgow = (n: number, hour = 10) => stop(`g${String(n).padStart(2, '0')}`, 55.87 + n * 0.002, -4.29 - n * 0.002, hour);
const edinburgh = (n: number, hour = 10) => stop(`e${String(n).padStart(2, '0')}`, 55.95 + n * 0.002, -3.19 - n * 0.002, hour);

describe('groupStops', () => {
  it('returns nothing for no stops and one route for a small day', () => {
    expect(groupStops(fromGarage, [])).toEqual([]);
    const routes = groupStops(fromGarage, [glasgow(1, 9), glasgow(2, 11), glasgow(3, 13)]);
    expect(routes).toHaveLength(1);
    expect(routes[0]).toEqual(['g01', 'g02', 'g03']);
  });

  it('keeps each town on its own route', () => {
    const stops = [1, 2, 3, 4, 5].flatMap((n) => [glasgow(n, 8 + n), edinburgh(n, 8 + n)]);
    const routes = groupStops(fromGarage, stops);
    expect(routes).toHaveLength(2);
    for (const route of routes) expect(new Set(route.map((id) => id[0])).size).toBe(1);
    expect(routes.flat().sort()).toEqual(stops.map((s) => s.id).sort());
  });

  it('gives the same answer whatever order the stops arrive in', () => {
    const stops = [1, 2, 3, 4, 5, 6].flatMap((n) => [glasgow(n, 8 + n), edinburgh(n, 8 + n)]);
    expect(groupStops(fromGarage, [...stops].reverse())).toEqual(groupStops(fromGarage, stops));
  });

  it('moves stops that would be late onto another route', () => {
    // Six jobs in one street, all in the same two-hour window: one van cannot do them all.
    const stops = [1, 2, 3, 4, 5, 6].map((n) => glasgow(n, 10));
    expect(planRoute(fromGarage, stops).lateStops).toBeGreaterThan(0);
    const routes = groupStops(fromGarage, stops);
    expect(routes.length).toBeGreaterThan(1);
    const byId = new Map(stops.map((s) => [s.id, s]));
    for (const route of routes) expect(planRoute(fromGarage, route.map((id) => byId.get(id) as RouteStopInput)).lateStops).toBe(0);
    expect(routes.flat().sort()).toEqual(stops.map((s) => s.id).sort());
  });

  it('never drafts more routes than allowed and never loses a stop', () => {
    const stops = Array.from({ length: 30 }, (_, n) => glasgow(n + 1, 10));
    const routes = groupStops(fromGarage, stops);
    expect(routes.length).toBeLessThanOrEqual(MAX_AUTO_ROUTES);
    expect(routes.flat().sort()).toEqual(stops.map((s) => s.id).sort());
    expect(groupStops(fromGarage, stops, 2).length).toBeLessThanOrEqual(2);
    expect(TARGET_STOPS_PER_ROUTE).toBe(8);
  });
});

const DAY = '2026-12-03';
const evening = new Date('2026-12-02T18:00:00Z');
const admin = '40000000-0000-4000-8000-0000000000a0';
const samUser = '40000000-0000-4000-8000-0000000000a1';
const sam = '40000000-0000-4000-8000-0000000000d1';
const id = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let pg: PGlite;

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
    lat: String(55.87 + n * 0.002),
    lng: String(-4.29 - n * 0.002),
    customer_name: `Customer ${n}`,
    customer_email: `customer${n}@example.test`,
    customer_phone: '07000000000',
    scheduled_at: `2026-12-03T${String(8 + n).padStart(2, '0')}:00:00Z`,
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

beforeEach(async () => {
  pg = new PGlite();
  state.db = drizzle(pg);
  state.notify.mockReset().mockResolvedValue({ id: 'n1' });
  await pg.exec([users, drivers, bookings].map(createTableSql).join('\n'));
  await pg.exec(readFileSync('drizzle/migrations/0046_driver_routes.sql', 'utf8'));
  const migration = readFileSync('drizzle/migrations/0047_route_planner_settings.sql', 'utf8');
  await pg.exec(migration);
  await pg.exec(migration); // safe to run twice
  await pg.query('INSERT INTO users (id, email, name, role) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)', [admin, 'admin@example.test', 'Admin', 'admin', samUser, 'sam@example.test', 'Sam Driver', 'driver']);
  await pg.query('INSERT INTO drivers (id, user_id, is_online, status) VALUES ($1, $2, true, $3)', [sam, samUser, 'available']);
});
afterEach(async () => { await pg.close(); });

describe('autoPlanDay', () => {
  it('drafts driverless routes for the unrouted bookings and leaves the rest alone', async () => {
    const a = await insertBooking(1);
    const b = await insertBooking(2);
    const c = await insertBooking(3);
    const routed = await insertBooking(4);
    await insertBooking(5, { lat: null, lng: null });
    await insertBooking(6, { notes: 'Fitting at the garage' });
    await insertBooking(7, { driver_id: sam, status: 'driver_assigned' });
    await insertBooking(8, { status: 'in_progress', driver_id: sam });
    await insertBooking(9, { booking_type: 'emergency' });
    await insertBooking(10, { scheduled_at: '2026-12-04T10:00:00Z' });
    const existing = await createRoute({ date: DAY, bookingIds: [routed], adminId: admin });

    const result = await autoPlanDay({ date: DAY, adminId: admin, now: evening });
    expect(result.planned).toBe(3);
    expect(result.routeIds).toHaveLength(1);
    expect(result.lateStops).toBe(0);
    expect(result.skipped).toEqual({ noLocation: 1, atGarage: 1, hasDriver: 1, underway: 1 });

    const day = await loadDayRoutes(DAY, evening);
    const draft = day.routes.find((route) => route.id === result.routeIds[0]);
    expect(draft).toMatchObject({ status: 'draft', driverId: null });
    expect([...(draft?.stopIds ?? [])].sort()).toEqual([a, b, c]);
    expect(draft?.plan.lateStops).toBe(0);
    expect(day.routes.find((route) => route.id === existing)?.stopIds).toEqual([routed]);
    // Nothing was assigned: bookings keep their status and have no driver.
    const rows = await pg.query<{ status: string; driver_id: string | null }>('SELECT status, driver_id FROM bookings WHERE id = ANY($1)', [[a, b, c]]);
    expect(rows.rows).toEqual([{ status: 'paid', driver_id: null }, { status: 'paid', driver_id: null }, { status: 'paid', driver_id: null }]);
  });

  it('adds nothing when run again', async () => {
    await insertBooking(1);
    await insertBooking(2);
    const first = await autoPlanDay({ date: DAY, adminId: admin, now: evening });
    const second = await autoPlanDay({ date: DAY, adminId: admin, now: evening });
    expect(first.routeIds).toHaveLength(1);
    expect(second).toMatchObject({ routeIds: [], planned: 0 });
    expect((await loadDayRoutes(DAY, evening)).routes).toHaveLength(1);
  });

  it('rejects a bad date and refuses to pile up driverless drafts', async () => {
    await expect(autoPlanDay({ date: 'tomorrow', adminId: admin })).rejects.toBeInstanceOf(RouteError);
    for (let n = 0; n < MAX_AUTO_ROUTES; n += 1) await createRoute({ date: DAY, adminId: admin });
    await insertBooking(1);
    await expect(autoPlanDay({ date: DAY, adminId: admin, now: evening })).rejects.toMatchObject({ status: 409 });
  });
});

describe('the evening run', () => {
  it('is off until an admin turns it on', async () => {
    await insertBooking(1);
    expect(await getRoutePlannerSettings()).toEqual({ autoPlanEnabled: false, lastRunAt: null, lastRunDate: null });
    expect(await runNightlyAutoPlan(evening)).toEqual({ ran: false, reason: 'disabled', date: DAY });
    expect((await loadDayRoutes(DAY, evening)).routes).toHaveLength(0);
    expect(state.notify).not.toHaveBeenCalled();
  });

  it('drafts tomorrow once, tells the admins, and ignores a retry', async () => {
    await insertBooking(1);
    await insertBooking(2);
    await expect(setAutoPlanEnabled('yes', admin)).rejects.toMatchObject({ status: 400 });
    expect((await setAutoPlanEnabled(true, admin)).autoPlanEnabled).toBe(true);

    const outcome = await runNightlyAutoPlan(evening);
    expect(outcome).toMatchObject({ ran: true, date: DAY, planned: 2 });
    expect(state.notify).toHaveBeenCalledTimes(1);
    expect(state.notify.mock.calls[0][0]).toMatchObject({ type: 'routes.drafted', entityType: 'route', entityId: DAY, severity: 'info' });
    expect(await getRoutePlannerSettings()).toEqual({ autoPlanEnabled: true, lastRunAt: evening.toISOString(), lastRunDate: DAY });

    expect(await runNightlyAutoPlan(new Date('2026-12-02T18:05:00Z'))).toEqual({ ran: false, reason: 'already_ran', date: DAY });
    expect(state.notify).toHaveBeenCalledTimes(1);
    expect((await loadDayRoutes(DAY, evening)).routes).toHaveLength(1);
  });

  it('says nothing when there was nothing to plan, and can be switched off again', async () => {
    await setAutoPlanEnabled(true, admin);
    expect(await runNightlyAutoPlan(evening)).toMatchObject({ ran: true, routeIds: [], planned: 0 });
    expect(state.notify).not.toHaveBeenCalled();
    expect((await setAutoPlanEnabled(false, admin)).autoPlanEnabled).toBe(false);
    expect(await runNightlyAutoPlan(new Date('2026-12-03T18:00:00Z'))).toMatchObject({ ran: false, reason: 'disabled' });
  });
});
