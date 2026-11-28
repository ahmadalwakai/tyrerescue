import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown as PgliteDatabase, push: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }) }));
vi.mock('@/lib/notifications/expo-admin-push', () => ({ sendAdminExpoPushWithResult: state.push }));
import { processScheduledDriverReminders } from '../admin/scheduled-driver-reminders';

const now = new Date('2026-11-28T12:00:00Z');
const bookingId = '20000000-0000-4000-8000-000000000001';
let pg: PGlite;

beforeEach(async () => {
  pg = new PGlite(); state.db = drizzle(pg);
  await pg.exec(`CREATE TABLE bookings (id uuid PRIMARY KEY, ref_number text, scheduled_at timestamptz,
    booking_type text DEFAULT 'scheduled', driver_id uuid, status text DEFAULT 'paid', source_app text DEFAULT 'tyrerescue');`);
  await pg.exec(readFileSync('drizzle/migrations/0044_scheduled_driver_assignment_reminders.sql', 'utf8'));
  // Migrations must also be safe to retry after an interrupted release.
  await pg.exec(readFileSync('drizzle/migrations/0044_scheduled_driver_assignment_reminders.sql', 'utf8'));
  state.push.mockReset().mockResolvedValue({ accepted: 1, failed: 0, unavailable: false });
});
afterEach(async () => { await pg.close(); });

async function insertBooking(minutes: number, status = 'paid', driver: string | null = null, type = 'scheduled') {
  await pg.query('INSERT INTO bookings (id, ref_number, scheduled_at, status, driver_id, booking_type) VALUES ($1,$2,$3,$4,$5,$6)',
    [bookingId, 'TR-TEST', new Date(now.getTime() + minutes * 60_000).toISOString(), status, driver, type]);
}

describe('scheduled booking admin assignment reminder on disposable PostgreSQL', () => {
  it('sends at 90 minutes with an audible payload and a booking deep link, once per appointment', async () => {
    await insertBooking(90);
    expect(await processScheduledDriverReminders(now)).toEqual({ checked: 1, accepted: 1, retry: 0 });
    expect(state.push).toHaveBeenCalledWith(expect.objectContaining({ sound: 'default', platforms: ['ios'],
      data: expect.objectContaining({ type: 'scheduled_driver_assignment', bookingId, refNumber: 'TR-TEST', reminderMinutes: 90 }) }));
    expect((await processScheduledDriverReminders(now)).accepted).toBe(0);
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it.each([
    [91, 'paid', null, 'scheduled'], [0, 'paid', null, 'scheduled'], [-1, 'paid', null, 'scheduled'],
    [45, 'draft', null, 'scheduled'], [45, 'completed', null, 'scheduled'],
    [45, 'cancelled', null, 'scheduled'], [45, 'cancelled_refund_pending', null, 'scheduled'],
    [45, 'refunded', null, 'scheduled'], [45, 'refunded_partial', null, 'scheduled'],
    [45, 'en_route', null, 'scheduled'], [45, 'paid', bookingId, 'scheduled'], [45, 'paid', null, 'emergency'],
  ])('excludes ineligible booking: %s minutes / %s / driver=%s / %s', async (minutes, status, driver, type) => {
    await insertBooking(Number(minutes), String(status), driver as string | null, String(type));
    expect((await processScheduledDriverReminders(now)).checked).toBe(0);
    expect(state.push).not.toHaveBeenCalled();
  });

  it.each(['deposit_paid', 'awaiting_payment', 'confirmed'])('includes actionable %s appointments', async (status) => {
    await insertBooking(89, status);
    expect((await processScheduledDriverReminders(now)).accepted).toBe(1);
  });

  it('catches an appointment created inside the reminder window', async () => {
    await insertBooking(35);
    expect((await processScheduledDriverReminders(now)).accepted).toBe(1);
  });

  it('retries after zero acceptance with backoff, and stops after partial acceptance', async () => {
    await insertBooking(89);
    state.push.mockResolvedValueOnce({ accepted: 0, failed: 1, unavailable: true });
    expect((await processScheduledDriverReminders(now)).retry).toBe(1);
    expect((await processScheduledDriverReminders(new Date(now.getTime() + 30_000))).checked).toBe(0);
    state.push.mockResolvedValueOnce({ accepted: 1, failed: 1, unavailable: true });
    expect((await processScheduledDriverReminders(new Date(now.getTime() + 60_000))).accepted).toBe(1);
    expect((await processScheduledDriverReminders(new Date(now.getTime() + 120_000))).checked).toBe(0);
    expect(state.push).toHaveBeenCalledTimes(2);
  });

  it('gives a changed appointment a new reminder without replaying the previous time', async () => {
    await insertBooking(89);
    await processScheduledDriverReminders(now);
    await pg.query('UPDATE bookings SET scheduled_at = $1 WHERE id = $2', [new Date(now.getTime() + 80 * 60_000).toISOString(), bookingId]);
    expect((await processScheduledDriverReminders(now)).accepted).toBe(1);
    expect(state.push).toHaveBeenCalledTimes(2);
  });

  it('prevents overlapping workers from broadcasting the same reminder', async () => {
    await insertBooking(89);
    const outcomes = await Promise.all([processScheduledDriverReminders(now), processScheduledDriverReminders(now)]);
    expect(outcomes.reduce((sum, value) => sum + value.accepted, 0)).toBe(1);
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it('does not send after a driver is assigned while another reminder is being sent', async () => {
    await insertBooking(80);
    const otherId = '20000000-0000-4000-8000-000000000002';
    await pg.query('INSERT INTO bookings (id, ref_number, scheduled_at) VALUES ($1,$2,$3)',
      [otherId, 'TR-OTHER', new Date(now.getTime() + 85 * 60_000).toISOString()]);
    state.push.mockImplementationOnce(async () => {
      await pg.query('UPDATE bookings SET driver_id = $1 WHERE id = $1', [otherId]);
      return { accepted: 1, failed: 0, unavailable: false };
    });
    expect((await processScheduledDriverReminders(now)).accepted).toBe(1);
    expect(state.push).toHaveBeenCalledTimes(1);
  });
});
