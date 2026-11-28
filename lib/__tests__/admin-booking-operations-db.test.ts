import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof drizzle>, push: vi.fn(), userId: null as string | null }));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get: (_, key) => Reflect.get(state.db, key) }) }));
vi.mock('@/lib/notifications/expo-admin-push', () => ({ sendAdminExpoPushWithResult: state.push }));
vi.mock('@/app/api/mobile/admin/_lib', () => ({ getMobileAdminUser: async () => state.userId ? { id: state.userId } : null,
  unauthorizedResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }) }));
import { getBookingOperations, updateBookingOperations, processBookingEscalations } from '@/lib/admin/booking-ownership';
import { GET, POST } from '@/app/api/mobile/admin/booking-operations/[ref]/route';

const ownerA = '10000000-0000-4000-8000-000000000001';
const ownerB = '10000000-0000-4000-8000-000000000002';
const customer = '10000000-0000-4000-8000-000000000003';
const bookingId = '20000000-0000-4000-8000-000000000001';
const now = new Date('2026-11-28T12:00:00Z');
let pg: PGlite;

async function addBooking(id: string, ref: string, status = 'paid', type = 'emergency', createdAt = '2026-11-28T11:55:00Z', driver: string | null = null) {
  await pg.query('INSERT INTO bookings (id,ref_number,status,booking_type,created_at,driver_id) VALUES ($1,$2,$3,$4,$5,$6)', [id, ref, status, type, createdAt, driver]);
}

beforeAll(async () => {
  pg = new PGlite(); state.db = drizzle(pg);
  await pg.exec(`CREATE TABLE users (id uuid PRIMARY KEY, name text NOT NULL, role text NOT NULL, email_verified boolean NOT NULL);
    CREATE TABLE bookings (id uuid PRIMARY KEY, ref_number text UNIQUE NOT NULL, status text NOT NULL, booking_type text NOT NULL, driver_id uuid, created_at timestamptz NOT NULL);
    INSERT INTO users VALUES ('${ownerA}','Operator A','admin',TRUE),('${ownerB}','Operator B','admin',TRUE),('${customer}','Customer','customer',TRUE);`);
  await pg.exec(readFileSync('drizzle/migrations/0043_admin_booking_operations.sql', 'utf8'));
}, 30_000);
afterAll(async () => { await pg.close(); });
beforeEach(async () => {
  state.userId = ownerA; state.push.mockReset(); state.push.mockResolvedValue({ accepted: 1, failed: 0, unavailable: false });
  await pg.exec(`TRUNCATE admin_booking_operations, bookings; UPDATE admin_booking_operation_settings SET activated_at = '2026-11-28T11:00:00Z', response_minutes = 2;
    UPDATE users SET role = 'admin', email_verified = TRUE WHERE id IN ('${ownerA}','${ownerB}');`);
});

describe('booking responsibility on disposable PostgreSQL', () => {
  it('migration is additive and preserves the activation date on repeat', async () => {
    await pg.exec(readFileSync('drizzle/migrations/0043_admin_booking_operations.sql', 'utf8'));
    const result = await pg.query<{ activated_at: Date }>('SELECT activated_at FROM admin_booking_operation_settings');
    expect(result.rows[0].activated_at.toISOString()).toBe('2026-11-28T11:00:00.000Z');
  });

  it('rejects anonymous reads and writes, malformed actions and JSON', async () => {
    const context = { params: Promise.resolve({ ref: 'TR-OPS' }) };
    state.userId = null;
    expect((await GET(new Request('https://isolated.invalid'), context)).status).toBe(401);
    expect((await POST(new Request('https://isolated.invalid', { method: 'POST', body: '{}' }), context)).status).toBe(401);
    state.userId = ownerA;
    expect((await POST(new Request('https://isolated.invalid', { method: 'POST', body: 'invalid' }), context)).status).toBe(400);
    expect((await POST(new Request('https://isolated.invalid', { method: 'POST', body: '{"action":"claim","version":"0"}' }), context)).status).toBe(400);
  });

  it('atomic claims allow one winner and reject stale overwrite, unauthorised release and transfer', async () => {
    await addBooking(bookingId, 'TR-OPS');
    const initial = await getBookingOperations('TR-OPS', ownerA);
    expect(initial.operation.ownerUserId).toBeNull();
    expect(initial.operation.responseDueAt).toBe('2026-11-28T11:57:00.000Z');
    const results = await Promise.allSettled([updateBookingOperations('TR-OPS', ownerA, { action: 'claim', version: 0 }), updateBookingOperations('TR-OPS', ownerB, { action: 'claim', version: 0 })]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const claimed = await getBookingOperations('TR-OPS', ownerA);
    const winner = claimed.operation.ownerUserId!;
    const loser = winner === ownerA ? ownerB : ownerA;
    expect(claimed.operation.responseDueAt).toBeNull();
    await expect(updateBookingOperations('TR-OPS', loser, { action: 'release', version: 1 })).rejects.toMatchObject({ status: 409 });
    await expect(updateBookingOperations('TR-OPS', loser, { action: 'transfer', version: 1, ownerUserId: loser })).rejects.toMatchObject({ status: 409 });
    await expect(updateBookingOperations('TR-OPS', winner, { action: 'transfer', version: 1, ownerUserId: customer })).rejects.toMatchObject({ status: 409 });
    const transferred = await updateBookingOperations('TR-OPS', winner, { action: 'transfer', version: 1, ownerUserId: loser });
    expect(transferred.operation.ownerUserId).toBe(loser);
    expect(state.push).toHaveBeenCalledWith(expect.objectContaining({ recipientUserIds: [loser], data: expect.objectContaining({ type: 'booking_responsibility', refNumber: 'TR-OPS' }) }));
    await expect(updateBookingOperations('TR-OPS', loser, { action: 'release', version: 1 })).rejects.toMatchObject({ status: 409 });
    const released = await updateBookingOperations('TR-OPS', loser, { action: 'release', version: 2 });
    expect(released.operation.ownerUserId).toBeNull();
    expect(released.operation.responseDueAt).not.toBeNull();
  });

  it('bounds response timers and blocks terminal bookings and demoted targets', async () => {
    await addBooking(bookingId, 'TR-OPS');
    await getBookingOperations('TR-OPS', ownerA);
    for (const responseMinutes of [0, 61, 2.5, '2']) await expect(updateBookingOperations('TR-OPS', ownerA, { action: 'deadline', version: 0, responseMinutes })).rejects.toMatchObject({ status: 400 });
    const deadline = await updateBookingOperations('TR-OPS', ownerA, { action: 'deadline', version: 0, responseMinutes: 5 });
    expect(deadline.operation.version).toBe(1);
    await pg.query("UPDATE bookings SET status = 'completed' WHERE id = $1", [bookingId]);
    expect((await getBookingOperations('TR-OPS', ownerA)).canManage).toBe(false);
    await expect(updateBookingOperations('TR-OPS', ownerA, { action: 'claim', version: 1 })).rejects.toMatchObject({ status: 409 });
  });

  it('escalates new unclaimed emergencies once and ignores historical, assigned, scheduled and terminal jobs', async () => {
    await addBooking(bookingId, 'TR-NEW');
    await addBooking('20000000-0000-4000-8000-000000000002', 'TR-OLD', 'paid', 'emergency', '2026-11-28T10:59:00Z');
    await addBooking('20000000-0000-4000-8000-000000000003', 'TR-SCHEDULED', 'paid', 'scheduled');
    await addBooking('20000000-0000-4000-8000-000000000004', 'TR-DONE', 'completed');
    await addBooking('20000000-0000-4000-8000-000000000005', 'TR-DRAFT', 'draft');
    await addBooking('20000000-0000-4000-8000-000000000006', 'TR-ASSIGNED', 'driver_assigned', 'emergency', '2026-11-28T11:55:00Z', ownerB);
    const outcomes = await Promise.all([processBookingEscalations(now), processBookingEscalations(now)]);
    expect(outcomes.reduce((sum, result) => sum + result.accepted, 0)).toBe(1);
    expect(state.push).toHaveBeenCalledTimes(1);
    expect(state.push).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: 'booking_escalation', refNumber: 'TR-NEW', urgent: true }) }));
    await processBookingEscalations(new Date(now.getTime() + 300_000));
    expect(state.push).toHaveBeenCalledTimes(1);
  });

  it('claiming stops escalation; zero accepted tickets retry with a bounded lease and attempt limit', async () => {
    await addBooking(bookingId, 'TR-OPS');
    await updateBookingOperations('TR-OPS', ownerA, { action: 'claim', version: 0 });
    await processBookingEscalations(now);
    expect(state.push).not.toHaveBeenCalled();
    await updateBookingOperations('TR-OPS', ownerA, { action: 'release', version: 1 });
    await pg.query('UPDATE admin_booking_operations SET response_due_at = $1', [new Date(now.getTime() - 1)]);
    state.push.mockResolvedValue({ accepted: 0, failed: 0, unavailable: true });
    await processBookingEscalations(now);
    await processBookingEscalations(now);
    expect(state.push).toHaveBeenCalledTimes(1);
    for (let minute = 1; minute < 8; minute += 1) await processBookingEscalations(new Date(now.getTime() + minute * 60_000));
    expect(state.push).toHaveBeenCalledTimes(5);
    expect((await pg.query<{ escalated_at: Date | null }>('SELECT escalated_at FROM admin_booking_operations')).rows[0].escalated_at).toBeNull();
  });

  it('returns a demoted administrator’s unassigned booking to the team with a fresh response window', async () => {
    await addBooking(bookingId, 'TR-OPS');
    await updateBookingOperations('TR-OPS', ownerA, { action: 'claim', version: 0 });
    await pg.query("UPDATE users SET role = 'customer' WHERE id = $1", [ownerA]);
    await processBookingEscalations(now);
    const released = await getBookingOperations('TR-OPS', ownerB);
    expect(released.operation.ownerUserId).toBeNull();
    expect(released.operation.responseDueAt).toBe('2026-11-28T12:02:00.000Z');
    expect(state.push).not.toHaveBeenCalled();
    await expect(updateBookingOperations('TR-OPS', ownerA, { action: 'claim', version: released.operation.version })).rejects.toMatchObject({ status: 409 });
    await processBookingEscalations(new Date(now.getTime() + 120_000));
    expect(state.push).toHaveBeenCalledTimes(1);
  });
});
