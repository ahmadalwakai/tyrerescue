import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as unknown as PgliteDatabase,
  pg: null as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  push: vi.fn(),
  failSave: false,
}));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }) }));
vi.mock('@/lib/notifications/expo-admin-push', () => ({ sendAdminExpoPush: state.push }));
// The real notifier writes the row that stops a repeat; do the same here.
vi.mock('@/lib/notifications', () => ({
  createAdminNotification: async (input: { entityType: string; entityId: string; metadata: unknown; title: string; body: string }) => {
    if (state.failSave) return null;
    await state.pg.query(
      'INSERT INTO admin_notifications (entity_type, entity_id, title, body, metadata) VALUES ($1, $2, $3, $4, $5::jsonb)',
      [input.entityType, input.entityId, input.title, input.body, JSON.stringify(input.metadata)],
    );
    return { id: 'saved' };
  },
}));
import { processUnacceptedAssignments } from '../admin/unaccepted-assignments';

const now = new Date('2026-12-01T12:00:00Z');
const bookingId = '30000000-0000-4000-8000-000000000001';
const driverId = '30000000-0000-4000-8000-0000000000d1';
const userId = '30000000-0000-4000-8000-0000000000a1';
let pg: PGlite;

const minutesFromNow = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();

beforeEach(async () => {
  pg = new PGlite();
  state.db = drizzle(pg);
  state.pg = pg as never;
  state.failSave = false;
  state.push.mockReset().mockResolvedValue(undefined);
  await pg.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, name text);
    CREATE TABLE drivers (id uuid PRIMARY KEY, user_id uuid);
    CREATE TABLE bookings (id uuid PRIMARY KEY, ref_number text, status text, driver_id uuid,
      accepted_at timestamptz, assigned_at timestamptz, acceptance_deadline timestamptz,
      booking_type text, scheduled_at timestamptz, source_app text DEFAULT 'tyrerescue');
    CREATE TABLE admin_notifications (id serial PRIMARY KEY, entity_type text, entity_id text,
      title text, body text, metadata jsonb);
  `);
  await pg.query('INSERT INTO users VALUES ($1, $2)', [userId, 'Sam Driver']);
  await pg.query('INSERT INTO drivers VALUES ($1, $2)', [driverId, userId]);
});
afterEach(async () => { await pg.close(); });

async function insertBooking(overrides: Record<string, unknown> = {}) {
  const row = {
    status: 'driver_assigned', driver_id: driverId, accepted_at: null,
    assigned_at: minutesFromNow(-15), acceptance_deadline: minutesFromNow(-5),
    booking_type: 'emergency', scheduled_at: null, ...overrides,
  };
  await pg.query(
    `INSERT INTO bookings (id, ref_number, status, driver_id, accepted_at, assigned_at, acceptance_deadline, booking_type, scheduled_at)
     VALUES ($1, 'TYR-2026-UNACCEPT', $2, $3, $4, $5, $6, $7, $8)`,
    [bookingId, row.status, row.driver_id, row.accepted_at, row.assigned_at, row.acceptance_deadline, row.booking_type, row.scheduled_at],
  );
}

describe('alert when an assigned driver has not accepted, on disposable PostgreSQL', () => {
  it('alerts once for an emergency job past its acceptance deadline', async () => {
    await insertBooking();
    expect(await processUnacceptedAssignments(now)).toEqual({ checked: 1, alerted: 1 });
    expect(state.push).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Emergency job not accepted',
      body: expect.stringContaining('Sam Driver has not accepted TYR-2026-UNACCEPT (assigned 15 min ago)'),
      data: expect.objectContaining({ type: 'driver_not_accepted', bookingId }),
    }));
    // The next minute's run finds the saved alert and stays quiet.
    expect(await processUnacceptedAssignments(new Date(now.getTime() + 60_000))).toEqual({ checked: 0, alerted: 0 });
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it('watches again after the job is reassigned', async () => {
    await insertBooking();
    await processUnacceptedAssignments(now);
    await pg.query('UPDATE bookings SET assigned_at = $1, acceptance_deadline = $2', [minutesFromNow(1), minutesFromNow(11)]);
    expect((await processUnacceptedAssignments(new Date(now.getTime() + 5 * 60_000))).alerted).toBe(0);
    expect((await processUnacceptedAssignments(new Date(now.getTime() + 12 * 60_000))).alerted).toBe(1);
  });

  it.each([
    ['before the deadline', { acceptance_deadline: minutesFromNow(3) }],
    ['already accepted', { accepted_at: minutesFromNow(-2) }],
    ['driver already travelling', { status: 'en_route' }],
    ['cancelled', { status: 'cancelled' }],
    ['no driver', { driver_id: null }],
    ['a stale emergency from yesterday', { assigned_at: minutesFromNow(-26 * 60), acceptance_deadline: minutesFromNow(-26 * 60 + 10) }],
    ['a scheduled job days away', { booking_type: 'scheduled', scheduled_at: minutesFromNow(2 * 24 * 60) }],
    ['a scheduled job long past', { booking_type: 'scheduled', scheduled_at: minutesFromNow(-3 * 60) }],
  ])('stays quiet: %s', async (_label, overrides) => {
    await insertBooking(overrides);
    expect(await processUnacceptedAssignments(now)).toEqual({ checked: 0, alerted: 0 });
    expect(state.push).not.toHaveBeenCalled();
  });

  it('chases a scheduled job once it is within three hours', async () => {
    await insertBooking({ booking_type: 'scheduled', scheduled_at: minutesFromNow(150), assigned_at: minutesFromNow(-2 * 24 * 60), acceptance_deadline: minutesFromNow(-2 * 24 * 60 + 10) });
    expect((await processUnacceptedAssignments(now)).alerted).toBe(1);
    expect(state.push.mock.calls[0][0].title).toBe('Driver has not accepted');
    expect(state.push.mock.calls[0][0].body).toContain('It is booked for');
  });

  it('does not push when the alert could not be saved (it would repeat every minute)', async () => {
    await insertBooking();
    state.failSave = true;
    expect(await processUnacceptedAssignments(now)).toEqual({ checked: 1, alerted: 0 });
    expect(state.push).not.toHaveBeenCalled();
  });
});
