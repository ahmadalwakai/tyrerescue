import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@/lib/db/schema';

// The journey statements run against real PostgreSQL: the assignment rechecks
// live in SQL, so a mocked database would not show whether they hold.
// beforeExecute runs once, just before the next raw statement: it stands in for
// an admin changing the booking between the module's SELECT and its write.
const state = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof drizzle>,
  beforeExecute: null as null | (() => Promise<unknown>),
}));
vi.mock('@/lib/db', async () => ({
  ...(await vi.importActual<typeof import('@/lib/db/schema')>('@/lib/db/schema')),
  db: new Proxy({}, {
    get: (_, key) => key === 'execute'
      ? async (...args: Parameters<ReturnType<typeof drizzle>['execute']>) => {
        const hook = state.beforeExecute;
        state.beforeExecute = null;
        if (hook) await hook();
        return state.db.execute(...args);
      }
      : Reflect.get(state.db, key),
  }),
}));
vi.mock('@/lib/mapbox', () => ({
  getDirections: vi.fn(async () => null),
  haversineDistanceMiles: (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
    const rad = Math.PI / 180;
    const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2
      + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lng - a.lng) * rad / 2) ** 2;
    return 2 * 3958.8 * Math.asin(Math.sqrt(h));
  },
}));
vi.mock('@/lib/notifications/create-admin-notification', () => ({ createAdminNotification: vi.fn(async () => undefined) }));
const push = vi.hoisted(() => vi.fn(async (input: { title: string }) => ({ accepted: input.title ? 1 : 0, failed: 0, unavailable: false })));
vi.mock('@/lib/notifications/admin-status-push', () => ({ sendAdminStatusUpdatePushWithResult: push }));

import { getDirections } from '@/lib/mapbox';
import { decideDriverJourney, processDriverJourneyFix } from '@/lib/tracking/driver-journeys';

const driverA = '30000000-0000-4000-8000-00000000000a';
const driverB = '30000000-0000-4000-8000-00000000000b';
const admin = '10000000-0000-4000-8000-000000000001';
const start = Date.parse('2026-10-21T12:00:00Z');
const longitudeMeters = 111_320 * Math.cos(55.86 * Math.PI / 180);
const lngAt = (east: number) => -4.25 + east / longitudeMeters;
let pg: PGlite;
let clock = 0;
let position = 0;
let bookingNumber = 0;

const enumNames = new Set((Object.values(schema) as unknown[])
  .filter((value): value is { enumName: string } => typeof value === 'function' && 'enumName' in value)
  .map((value) => value.enumName));
function createTableSql(table: PgTable) {
  const config = getTableConfig(table);
  const columns = config.columns.map((column) => {
    const type = column.getSQLType();
    const base = type.replace(/\[\]$/, '');
    return `"${column.name}" ${enumNames.has(base) ? type.replace(base, 'text') : type}${column.primary ? ' PRIMARY KEY' : ''}`;
  });
  return `CREATE TABLE "${config.name}" (${columns.join(', ')});`;
}

beforeAll(async () => {
  pg = new PGlite();
  state.db = drizzle(pg, { schema });
  await pg.exec([schema.users, schema.drivers, schema.bookings].map(createTableSql).join('\n'));
  await pg.exec(readFileSync(path.resolve(__dirname, '../../drizzle/migrations/0029_driver_journey_monitor.sql'), 'utf8'));
}, 30_000);
afterAll(async () => { await pg.close(); });
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock = 0;
  position = 0;
  state.beforeExecute = null;
  push.mockClear();
  vi.mocked(getDirections).mockResolvedValue(null);
  await pg.exec(`TRUNCATE driver_journey_events, driver_journey_observations, driver_journey_states, bookings, drivers, users CASCADE;
    INSERT INTO users (id, name) VALUES ('${admin}', 'Admin'), ('20000000-0000-4000-8000-00000000000a', 'Driver A'), ('20000000-0000-4000-8000-00000000000b', 'Driver B');
    INSERT INTO drivers (id, user_id, is_online) VALUES ('${driverA}', '20000000-0000-4000-8000-00000000000a', TRUE), ('${driverB}', '20000000-0000-4000-8000-00000000000b', TRUE);`);
});
afterEach(() => { vi.useRealTimers(); });

async function job(east: number, driverId: string | null, status = driverId ? 'driver_assigned' : 'paid', scheduledAt: Date | null = null) {
  const id = `40000000-0000-4000-8000-${String(++bookingNumber).padStart(12, '0')}`;
  await pg.query(`INSERT INTO bookings (id, ref_number, status, driver_id, lat, lng, created_at, scheduled_at, booking_type, customer_name)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Customer')`,
  [id, `TR-${bookingNumber}`, status, driverId, 55.86, lngAt(east), new Date(start - 3_600_000), scheduledAt, scheduledAt ? 'scheduled' : 'emergency']);
  return id;
}

/** Driver A drives along one road, one GPS sample every 10 seconds; step is metres east per sample. */
async function drive(samples: number, step = 100) {
  for (let i = 0; i < samples; i += 1) {
    const at = start + clock * 10_000;
    vi.setSystemTime(at + 500);
    await pg.query('UPDATE drivers SET location_at = $1 WHERE id = $2', [new Date(at + 500), driverA]);
    if (clock > 0) position += step;
    await processDriverJourneyFix(driverA, { lat: 55.86, lng: lngAt(position), at, accuracy: 5,
      speed: Math.abs(step) / 10, heading: step === 0 ? null : step > 0 ? 90 : 270 });
    clock += 1;
  }
}
async function revisionOf(id: string) {
  const { rows } = await pg.query<{ revision: number; status: string }>('SELECT revision, status FROM driver_journey_observations WHERE id = $1', [id]);
  return rows[0];
}

async function journeys() {
  const { rows } = await pg.query<{ id: string; booking_id: string; status: string; responded_by: string | null }>(
    'SELECT id, booking_id, status, responded_by FROM driver_journey_observations ORDER BY inferred_at, id');
  return rows;
}
async function confirmationEvents() {
  const { rows } = await pg.query<{ observation_id: string; read_at: Date | null }>(
    "SELECT observation_id, read_at FROM driver_journey_events WHERE kind = 'confirmation'");
  return rows;
}

describe('assigned drivers are watched, not asked about (real PostgreSQL)', () => {
  it('watches the driver\'s only job as soon as he is seen heading to it, with no question', async () => {
    const own = await job(2_000, driverA);
    await drive(5);
    expect(await journeys()).toEqual([expect.objectContaining({ booking_id: own, status: 'confirmed', responded_by: null })]);
    expect(await confirmationEvents()).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it('watches neither of two jobs down the same road until he marks one en route', async () => {
    await job(3_000, driverA);
    const farther = await job(10_000, driverA);
    await drive(5);
    expect(await journeys()).toEqual([]);
    await pg.query("UPDATE bookings SET status = 'en_route' WHERE id = $1", [farther]);
    await drive(1);
    expect(await journeys()).toEqual([expect.objectContaining({ booking_id: farther, status: 'confirmed' })]);
  });

  it('never asks about or watches another driver\'s job, and still asks about an unassigned one', async () => {
    await job(2_000, driverB);
    await drive(5);
    expect(await journeys()).toEqual([]);
    const open = await job(4_000, null);
    await drive(1);
    const [question] = await journeys();
    expect(question).toMatchObject({ booking_id: open, status: 'pending' });
    expect(await confirmationEvents()).toEqual([expect.objectContaining({ observation_id: question.id })]);
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ title: 'Confirm driver journey' }));
  });

  it('an assignment made while the question is open answers it', async () => {
    const open = await job(2_000, null);
    await drive(5);
    const [question] = await journeys();
    expect(question.status).toBe('pending');
    await pg.query('UPDATE bookings SET driver_id = $1 WHERE id = $2', [driverA, open]);
    await drive(1);
    expect(await journeys()).toEqual([expect.objectContaining({ id: question.id, status: 'confirmed', responded_by: null })]);
    expect((await confirmationEvents())[0].read_at).not.toBeNull();
  });

  it('stops watching when the driver declines the job, and does not ask about it instead', async () => {
    const own = await job(2_000, driverA);
    await drive(5);
    await pg.query("UPDATE bookings SET driver_id = NULL, status = 'paid' WHERE id = $1", [own]);
    await drive(3);
    expect(await journeys()).toEqual([expect.objectContaining({ booking_id: own, status: 'ended' })]);
    expect(await confirmationEvents()).toEqual([]);
  });

  it('keeps watching when he is given a second job, and moves the watch when he marks that one en route', async () => {
    const first = await job(2_000, driverA);
    await drive(5);
    const second = await job(5_000, driverA);
    await drive(2);
    expect((await journeys()).map((row) => [row.booking_id, row.status])).toEqual([[first, 'confirmed']]);
    await pg.query("UPDATE bookings SET status = 'en_route' WHERE id = $1", [second]);
    // One GPS sample ends the old watch and starts the new one.
    await drive(1);
    expect((await journeys()).map((row) => [row.booking_id, row.status]))
      .toEqual([[first, 'ended'], [second, 'confirmed']]);
  });

  it('keeps watching his job when the office hands him another driver\'s job that was already en route', async () => {
    const own = await job(2_000, driverA);
    await drive(5);
    const handed = await job(-4_000, driverA, 'en_route');
    await pg.query('UPDATE bookings SET en_route_at = $1, assigned_at = $2 WHERE id = $3',
      [new Date(start - 1_800_000), new Date(start), handed]);
    await drive(2);
    expect((await journeys()).map((row) => [row.booking_id, row.status])).toEqual([[own, 'confirmed']]);
  });

  it('sends no stopped alert while he works 100 m short of a rough pin', async () => {
    await job(2_000, driverA);
    await drive(20); // stops 100 m short of the pin
    await drive(14, 0);
    expect(push).not.toHaveBeenCalled();
  });

  it('says "near" once per driver, job and day, even when the watch restarts', async () => {
    vi.mocked(getDirections).mockResolvedValue({ duration: 200, distance: 1_500 } as Awaited<ReturnType<typeof getDirections>>);
    const own = await job(2_000, driverA);
    await drive(5);
    await drive(14); // two road ETA checks under five minutes
    const nearPushes = () => push.mock.calls.filter(([input]) => input.title === 'Driver within 5 minutes').length;
    expect(nearPushes()).toBe(1);
    await drive(25, -300); // drives well away: the watch ends
    await drive(20, 300); // and comes back: a new watch starts
    expect((await journeys()).map((row) => [row.booking_id, row.status])).toEqual([[own, 'ended'], [own, 'confirmed']]);
    await drive(14);
    expect(nearPushes()).toBe(1);
  });

  it('does not take a No for a question whose job has just been assigned to that driver', async () => {
    const open = await job(2_000, null);
    await drive(5);
    const [question] = await journeys();
    await pg.query('UPDATE bookings SET driver_id = $1 WHERE id = $2', [driverA, open]);
    vi.setSystemTime(Date.now() + 1_000);
    expect(await decideDriverJourney(question.id, 'no', admin)).toBeNull();
  });

  it('does not watch a job booked for this evening, but does one whose slot is near', async () => {
    await job(2_000, driverA, 'driver_assigned', new Date(start + 4 * 3_600_000));
    await drive(5);
    expect(await journeys()).toEqual([]);
    const soon = await job(3_000, driverA, 'driver_assigned', new Date(start + 45 * 60_000));
    // The evening job does not count yet, so the near one is clearly where he is going.
    await drive(1);
    expect(await journeys()).toEqual([expect.objectContaining({ booking_id: soon, status: 'confirmed' })]);
  });

  it('ends a Yes-confirmed journey when he marks one of his own jobs en route', async () => {
    const open = await job(2_000, null);
    await drive(5);
    const [question] = await journeys();
    vi.setSystemTime(Date.now() + 1_000);
    expect(await decideDriverJourney(question.id, 'yes', admin)).not.toBeNull();
    await job(-3_000, driverA, 'en_route');
    await drive(1);
    expect((await journeys()).map((row) => [row.booking_id, row.status])).toEqual([[open, 'ended']]);
  });

  it('sends the stopped alert for a watched job, and ends the watch quietly once he drives well away', async () => {
    const own = await job(2_000, driverA);
    await drive(5);
    await drive(14, 0); // parked for over two minutes on the way
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ title: 'Driver stopped for over 2 minutes' }));
    push.mockClear();
    await drive(20, -300); // heads 6 km the other way
    expect(await journeys()).toEqual([expect.objectContaining({ booking_id: own, status: 'ended' })]);
    await drive(14, 0); // and stops there
    expect(push).not.toHaveBeenCalled();
  });

  it('watches the job after an earlier No, once the admin assigns him to it', async () => {
    const open = await job(2_000, null);
    await drive(5);
    const [question] = await journeys();
    vi.setSystemTime(Date.now() + 1_000);
    expect(await decideDriverJourney(question.id, 'no', admin)).not.toBeNull();
    await pg.query('UPDATE bookings SET driver_id = $1 WHERE id = $2', [driverA, open]);
    await drive(1);
    expect((await journeys()).map((row) => row.status)).toEqual(['rejected', 'confirmed']);
  });

  it('does not watch a job again once he has reached it today', async () => {
    const own = await job(2_000, driverA);
    await pg.query(`INSERT INTO driver_journey_observations (driver_id, booking_id, service_day, status, state, expires_at, last_evidence_at)
      VALUES ($1, $2, '2026-10-21', 'ended', '{"monitor":{"arrived":true}}', $3, $3)`, [driverA, own, new Date(start - 600_000)]);
    await drive(5);
    expect((await journeys()).map((row) => row.status)).toEqual(['ended']);
  });

  it('starts no watch if the job goes to another driver just before the watch is written', async () => {
    const own = await job(2_000, driverA);
    state.beforeExecute = () => pg.query('UPDATE bookings SET driver_id = $1 WHERE id = $2', [driverB, own]);
    await drive(5);
    expect(await journeys()).toEqual([]);
  });

  it('asks nothing if the job is assigned just before the question is written', async () => {
    const open = await job(2_000, null);
    state.beforeExecute = () => pg.query('UPDATE bookings SET driver_id = $1 WHERE id = $2', [driverB, open]);
    await drive(5);
    expect(await journeys()).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it('does not update a watch whose job was unassigned just before the update', async () => {
    const own = await job(2_000, driverA);
    await drive(5);
    const [watch] = await journeys();
    const before = await revisionOf(watch.id);
    state.beforeExecute = () => pg.query("UPDATE bookings SET driver_id = NULL, status = 'paid' WHERE id = $1", [own]);
    await drive(1);
    expect(await revisionOf(watch.id)).toEqual(before);
  });

  it('refuses a Yes for a job that went to another driver after the question was sent', async () => {
    const open = await job(2_000, null);
    await drive(5);
    const [question] = await journeys();
    await pg.query('UPDATE bookings SET driver_id = $1 WHERE id = $2', [driverB, open]);
    vi.setSystemTime(Date.now() + 1_000);
    expect(await decideDriverJourney(question.id, 'yes', admin)).toBeNull();
    expect((await journeys())[0].status).toBe('pending');
  });
});
