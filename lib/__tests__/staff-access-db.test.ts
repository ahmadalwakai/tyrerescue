// Real, disposable PostgreSQL (PGlite). Synthetic staff only; never reads DATABASE_URL.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import { SignJWT } from 'jose';
import * as schema from '../db/schema';

type JwtCallback = (input: { token: Record<string, unknown>; user?: unknown; account?: unknown }) => Promise<Record<string, unknown> | null>;
const state = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = 'isolated-staff-access-regression-key-0001';
  return {
    db: null as unknown,
    failDb: false,
    web: null as null | { user: { id: string; role: string; email?: string; name?: string; sessionVersion?: number } },
    jwt: null as unknown as JwtCallback,
    authorize: null as unknown as (credentials: Record<string, unknown>) => Promise<Record<string, unknown> | null>,
    released: [] as string[][],
    joined: [] as string[][],
    onJoin: null as null | (() => Promise<void>),
    webPushSent: [] as string[],
  };
});
vi.mock('@/lib/db', async () => ({ ...await import('../db/schema'), db: new Proxy({}, { get: (_, key) => {
  if (state.failDb) throw new Error('Synthetic database interruption');
  return Reflect.get(state.db as object, key);
} }) }));
vi.mock('next-auth', () => ({ default: (options: { callbacks: { jwt: JwtCallback } }) => {
  state.jwt = options.callbacks.jwt;
  return { handlers: {}, auth: async () => state.web, signIn: vi.fn(), signOut: vi.fn() };
} }));
vi.mock('next-auth/providers/credentials', () => ({ default: (options: { authorize: typeof state.authorize }) => {
  state.authorize = options.authorize;
  return {};
} }));
vi.mock('next-auth/providers/google', () => ({ default: () => ({}) }));
vi.mock('@/lib/security', () => ({ getClientIp: () => 'isolated', checkRateLimit: async () => ({ ok: true }),
  RATE_LIMITS: { login: {} }, logSecurityRejection: vi.fn() }));
vi.mock('bcryptjs', () => ({ default: {
  compare: async (password: string, hash: string) => password === 'right-password' && hash === 'stored-hash',
  hash: async (password: string) => `hashed:${password}`,
} }));
vi.mock('@/lib/notifications/fcm', () => ({
  isFcmConfigured: () => true,
  unsubscribeTokensFromFcmTopic: async (tokens: string[]) => {
    state.released.push(tokens);
    return { successCount: tokens.length, failureCount: 0 };
  },
  subscribeTokensToFcmTopic: async (tokens: string[]) => {
    state.joined.push(tokens);
    await state.onJoin?.();
    return { successCount: tokens.length, failureCount: 0 };
  },
}));
vi.mock('web-push', () => {
  const api = { setVapidDetails: () => undefined,
    sendNotification: async (subscription: { endpoint: string }) => { state.webPushSent.push(subscription.endpoint); } };
  return { ...api, default: api };
});
vi.mock('@/lib/notifications', () => ({ addSSEListener: () => () => undefined }));
vi.mock('@/lib/email/resend', () => ({ createNotificationAndSend: vi.fn(async () => ({ success: true })) }));

import { executeStaffAccessAction, releaseRemovedAdminPushTokens, replaceStaffPassword, StaffAccessError } from '../auth/staff-access';
import { consumePasswordReset, hashAccountToken, issueAccountRecoveryToken } from '../auth/account-recovery';
import { createDriverDeviceSession, driverDeviceSessionIdFromToken, verifyDriverDeviceSession } from '../auth/driver-device-sessions';
import { createAdminDeviceSession, adminDeviceSessionIdFromToken, revokeAdminDeviceSession, verifyAdminDeviceSession } from '../auth/admin-device-sessions';
import { signMobileToken, verifyMobileToken } from '../auth';
import { deleteDriverWithoutHistory } from '../admin/driver-removal';
import { activeAdminPushSession } from '../notifications/admin-device-push';
import { sendWebPushToAll } from '../notifications/send-web-push';
import { POST as driverLogin } from '../../app/api/driver/auth/login/route';
import { POST as adminLogin } from '../../app/api/mobile/admin/auth/login/route';
import { POST as driverPassword } from '../../app/api/driver/profile/password/route';
import { POST as staffAccess } from '../../app/api/admin/staff/[userId]/access/route';
import { DELETE as deleteDriverRoute } from '../../app/api/admin/drivers/[id]/route';
import { DELETE as nativeAlertSignOut, POST as nativeAlertToken } from '../../app/api/mobile/admin/native-alert-token/route';
import { POST as webPushSubscribe } from '../../app/api/admin/admin-notifications/subscribe/route';
import { GET as notificationStream } from '../../app/api/admin/admin-notifications/stream/route';

const pg = new PGlite();
const db = () => state.db as PgliteDatabase<typeof schema>;
const owner = '10000000-0000-4000-8000-000000000001';
const admin2 = '10000000-0000-4000-8000-000000000002';
const driverUser = '10000000-0000-4000-8000-000000000003';
const freshDriverUser = '10000000-0000-4000-8000-000000000004';
const customer = '10000000-0000-4000-8000-000000000005';
const auditedDriverUser = '10000000-0000-4000-8000-000000000006';
const driverId = '30000000-0000-4000-8000-000000000003';
const freshDriverId = '30000000-0000-4000-8000-000000000004';
const auditedDriverId = '30000000-0000-4000-8000-000000000006';
const bookingId = '50000000-0000-4000-8000-000000000001';

const TABLES: PgTable[] = [
  schema.users, schema.drivers, schema.accounts, schema.bookings, schema.adminDeviceSessions, schema.driverDeviceSessions,
  schema.adminPushTokens, schema.passwordResetTokens, schema.emailVerificationTokens, schema.pushSubscriptions,
  schema.auditLogs, schema.notifications, schema.driverNotifications, schema.chatSessions, schema.driverLocationHistory,
  schema.bookingStatusHistory, schema.bookingMessages, schema.wheelNutConsents, schema.driverRoutes, schema.stockShifts,
  schema.customerEmailChanges, schema.customerPushTokens, schema.customerLiveActivities,
  schema.bookingConversations, schema.driverJourneyObservations, schema.payrollEmployees, schema.vehicleTyreFitments,
  schema.virtualLandlineInteractions,
];

/** Columns, defaults and foreign keys (with their delete rules) from the real schema. */
async function buildDatabase() {
  const dialect = new PgDialect();
  for (const value of Object.values(schema)) {
    const candidate = value as { enumName?: unknown; enumValues?: unknown };
    if (typeof value === 'function' && typeof candidate.enumName === 'string' && Array.isArray(candidate.enumValues)) {
      await pg.exec(`CREATE TYPE "${candidate.enumName}" AS ENUM (${candidate.enumValues.map((v: string) => `'${v}'`).join(',')})`);
    }
  }
  const created = new Set(TABLES.map((table) => getTableConfig(table).name));
  for (const table of TABLES) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map((column) => {
      let defaultSql = '';
      if (column.default !== undefined) defaultSql = ` DEFAULT ${typeof column.default === 'object'
        ? dialect.sqlToQuery(column.default as Parameters<PgDialect['sqlToQuery']>[0]).sql
        : typeof column.default === 'string' ? `'${column.default}'` : column.default}`;
      return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${column.isUnique ? ' UNIQUE' : ''}${defaultSql}`;
    });
    await pg.exec(`CREATE TABLE "${name}" (${definitions.join(',')})`);
  }
  for (const table of TABLES) {
    const { name, foreignKeys } = getTableConfig(table);
    for (const fk of foreignKeys) {
      const reference = fk.reference();
      const target = getTableConfig(reference.foreignTable).name;
      if (!created.has(target)) continue;
      await pg.exec(`ALTER TABLE "${name}" ADD FOREIGN KEY (${reference.columns.map((c) => `"${c.name}"`).join(',')})
        REFERENCES "${target}" (${reference.foreignColumns.map((c) => `"${c.name}"`).join(',')})${fk.onDelete ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : ''}`);
    }
  }
}

function request(url: string, body?: unknown, bearer?: string) {
  return new Request(`https://isolated.invalid${url}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'isolated-test', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const actionRequest = () => request('/api/admin/staff/x/access');
const user = async (id: string) => (await db().select().from(schema.users).where(eq(schema.users.id, id)))[0];
const jwtFor = (id: string, role: 'admin' | 'driver', sessionVersion?: number) => signMobileToken({ id, role,
  email: `${id}@isolated.invalid`, name: 'Synthetic', ...(role === 'driver' ? { driverId } : {}), ...(sessionVersion === undefined ? {} : { sessionVersion }) });
async function rejects(promise: Promise<unknown>) {
  await expect(promise).rejects.toBeTruthy();
}

beforeAll(async () => {
  await buildDatabase();
  state.db = drizzle(pg, { schema });
}, 60_000);

beforeEach(async () => {
  state.failDb = false;
  state.web = null;
  state.released = [];
  state.joined = [];
  state.onJoin = null;
  state.webPushSent = [];
  await pg.exec(`TRUNCATE ${TABLES.map((table) => `"${getTableConfig(table).name}"`).join(',')} CASCADE`);
  const base = { passwordHash: 'stored-hash', emailVerified: true };
  await db().insert(schema.users).values([
    { id: owner, email: 'owner@isolated.invalid', name: 'Owner', role: 'admin', createdAt: new Date('2024-01-01'), ...base },
    { id: admin2, email: 'admin2@isolated.invalid', name: 'Second admin', role: 'admin', createdAt: new Date('2025-01-01'), ...base },
    { id: driverUser, email: 'driver@isolated.invalid', name: 'Busy driver', role: 'driver', ...base },
    { id: freshDriverUser, email: 'fresh@isolated.invalid', name: 'New driver', role: 'driver', ...base },
    { id: auditedDriverUser, email: 'audited@isolated.invalid', name: 'Audited driver', role: 'driver', ...base },
    { id: customer, email: 'customer@isolated.invalid', name: 'Customer', role: 'customer', ...base },
  ]);
  await db().insert(schema.drivers).values([
    { id: driverId, userId: driverUser, isOnline: true, status: 'available', pushToken: 'driver-push', pushTokenPlatform: 'ios' },
    { id: freshDriverId, userId: freshDriverUser },
    { id: auditedDriverId, userId: auditedDriverUser },
  ]);
  await db().insert(schema.bookings).values({ id: bookingId, refNumber: 'TR-ISOLATED-1', bookingType: 'emergency', serviceType: 'fit',
    addressLine: '1 Synthetic Street', lat: '55.86', lng: '-4.25', customerName: 'Customer', customerEmail: 'customer@isolated.invalid',
    customerPhone: '07000000000', priceSnapshot: {}, subtotal: '50', vatAmount: '10', totalAmount: '60', status: 'driver_assigned', driverId });
});

afterAll(async () => { await pg.close(); });

describe('staff suspension with actual PostgreSQL', () => {
  it('suspends a driver everywhere in one step while every job record stays intact', async () => {
    const device = await createDriverDeviceSession(driverUser);
    const signed = await jwtFor(driverUser, 'driver', 0);
    const webToken = { id: driverUser, role: 'driver', sessionVersion: 0 };
    expect((await verifyMobileToken(signed)).id).toBe(driverUser);
    expect(await state.jwt({ token: { ...webToken } })).not.toBeNull();

    const result = await executeStaffAccessAction(driverUser, { action: 'suspend', reason: 'Left the company' }, owner, actionRequest());
    expect(result).toMatchObject({ action: 'suspend', activeAssignments: 1, staff: { id: driverUser, role: 'driver' } });
    expect(result.message).toContain('reassign');

    expect(await user(driverUser)).toMatchObject({ staffSessionVersion: 1, staffSuspensionReason: 'Left the company', staffSuspendedBy: owner });
    expect((await user(driverUser)).staffSuspendedAt).toBeInstanceOf(Date);
    expect((await db().select().from(schema.driverDeviceSessions))[0].revokedAt).toBeInstanceOf(Date);
    expect((await db().select().from(schema.drivers).where(eq(schema.drivers.id, driverId)))[0])
      .toMatchObject({ isOnline: false, status: 'offline', pushToken: null });
    expect((await db().select().from(schema.bookings))[0]).toMatchObject({ driverId, status: 'driver_assigned' });
    expect(await db().select().from(schema.auditLogs)).toEqual([expect.objectContaining({ actorUserId: owner, entityId: driverUser,
      entityType: 'staff', action: 'staff_suspend' })]);

    await rejects(verifyMobileToken(signed));
    await rejects(verifyMobileToken(device));
    await rejects(verifyDriverDeviceSession(device));
    expect(await state.jwt({ token: { ...webToken } })).toBeNull();
    expect(await state.authorize({ email: 'driver@isolated.invalid', password: 'right-password' })).toBeNull();
    expect((await driverLogin(request('/api/driver/auth/login', { email: 'driver@isolated.invalid', password: 'right-password', persistentSession: true }))).status).toBe(401);
    expect((await driverLogin(request('/api/driver/auth/login', { email: 'driver@isolated.invalid', password: 'right-password' }))).status).toBe(401);
    await rejects(createDriverDeviceSession(driverUser));
    expect(await issueAccountRecoveryToken('password', driverUser, 'driver@isolated.invalid', hashAccountToken('late-link'))).toBeNull();

    const reactivated = await executeStaffAccessAction(driverUser, { action: 'reactivate' }, owner, actionRequest());
    expect(reactivated.staff.suspendedAt).toBeNull();
    expect(reactivated.message).toBe('Driver reactivated. They must sign in again.');
    expect(await user(driverUser)).toMatchObject({ staffSuspendedAt: null, staffSuspensionReason: null, staffSessionVersion: 1 });
    // Credentials from before the suspension never come back.
    await rejects(verifyMobileToken(signed));
    await rejects(verifyMobileToken(device));
    const login = await driverLogin(request('/api/driver/auth/login', { email: 'driver@isolated.invalid', password: 'right-password' }));
    expect(login.status).toBe(200);
    expect((await verifyMobileToken((await login.json()).token)).id).toBe(driverUser);
    expect(await state.authorize({ email: 'driver@isolated.invalid', password: 'right-password' })).toMatchObject({ id: driverUser, sessionVersion: 1 });
  });

  it('lets only the owner manage admins, never oneself, and ends admin devices and pushes', async () => {
    await expect(executeStaffAccessAction(owner, { action: 'suspend', reason: 'Takeover attempt' }, admin2, actionRequest()))
      .rejects.toMatchObject({ status: 403 });
    expect((await user(owner)).staffSuspendedAt).toBeNull();
    await expect(executeStaffAccessAction(owner, { action: 'suspend', reason: 'Myself' }, owner, actionRequest()))
      .rejects.toMatchObject({ status: 409 });
    // Any active admin may manage drivers.
    await executeStaffAccessAction(freshDriverUser, { action: 'suspend', reason: 'Probation' }, admin2, actionRequest());

    const device = await createAdminDeviceSession(admin2);
    const signed = await jwtFor(admin2, 'admin');
    await db().insert(schema.adminPushTokens).values([
      { userId: admin2, deviceSessionId: adminDeviceSessionIdFromToken(device), token: 'fcm-raw-linked', platform: 'android' },
      { userId: admin2, token: 'fcm-raw-legacy', platform: 'android' },
      { userId: admin2, token: 'ExponentPushToken[legacy]', platform: 'ios' },
      { userId: owner, token: 'owner-token', platform: 'android' },
    ]);
    await db().insert(schema.pushSubscriptions).values({ userId: admin2, endpoint: 'https://push.invalid/1', p256dh: 'k', auth: 'a' });
    expect((await verifyMobileToken(signed)).id).toBe(admin2);

    const result = await executeStaffAccessAction(admin2, { action: 'suspend', reason: 'Left the company' }, owner, actionRequest());
    expect(result.staff.role).toBe('admin');
    expect((await db().select().from(schema.adminDeviceSessions))[0]).toMatchObject({ revokedBy: owner });
    expect((await db().select().from(schema.adminDeviceSessions))[0].revokedAt).toBeInstanceOf(Date);
    expect((await db().select().from(schema.adminPushTokens)).map((row) => row.token)).toEqual(['owner-token']);
    expect(await db().select().from(schema.pushSubscriptions)).toEqual([]);
    expect(state.released).toHaveLength(1);
    expect([...state.released[0]].sort()).toEqual(['fcm-raw-legacy', 'fcm-raw-linked']);
    await rejects(verifyMobileToken(signed));
    await rejects(verifyAdminDeviceSession(device));
    expect((await adminLogin(request('/api/mobile/admin/auth/login', { email: 'admin2@isolated.invalid', password: 'right-password' }))).status).toBe(401);
    expect((await adminLogin(request('/api/mobile/admin/auth/login', { email: 'admin2@isolated.invalid', password: 'right-password', persistentSession: true }))).status).toBe(401);

    // A suspended admin can no longer act, even with a request already in flight.
    await expect(executeStaffAccessAction(driverUser, { action: 'suspend', reason: 'Revenge' }, admin2, actionRequest()))
      .rejects.toMatchObject({ status: 401 });
    expect((await user(driverUser)).staffSuspendedAt).toBeNull();
    await expect(executeStaffAccessAction(driverUser, { action: 'reactivate' }, owner, actionRequest()))
      .rejects.toMatchObject({ status: 409, message: 'This account is already active.' });

    state.web = { user: { id: owner, role: 'admin' } };
    const viaRoute = await staffAccess(request(`/api/admin/staff/${admin2}/access`, { action: 'reactivate' }), { params: Promise.resolve({ userId: admin2 }) });
    expect(viaRoute.status).toBe(200);
    expect((await viaRoute.json()).message).toMatch(/must sign in again.*older Android version.*sign out there first/);
    expect((await user(admin2)).staffSuspendedAt).toBeNull();
    const invalid = await staffAccess(request(`/api/admin/staff/${admin2}/access`, { action: 'suspend', reason: 'x' }), { params: Promise.resolve({ userId: admin2 }) });
    expect(invalid.status).toBe(400);
    const customerTarget = await staffAccess(request(`/api/admin/staff/${customer}/access`, { action: 'suspend', reason: 'Not staff' }), { params: Promise.resolve({ userId: customer }) });
    expect(customerTarget.status).toBe(404);
    state.web = { user: { id: driverUser, role: 'driver' } };
    expect((await staffAccess(request(`/api/admin/staff/${admin2}/access`, { action: 'reactivate' }), { params: Promise.resolve({ userId: admin2 }) })).status).toBe(403);
  });

  it('keeps the device that changed a staff password and signs every other session out', async () => {
    const current = await createDriverDeviceSession(driverUser);
    const other = await createDriverDeviceSession(driverUser);
    const signed = await jwtFor(driverUser, 'driver', 0);
    const response = await driverPassword(request('/api/driver/profile/password',
      { currentPassword: 'right-password', newPassword: 'brand-new-password' }, current));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, signInAgain: false });
    expect(await user(driverUser)).toMatchObject({ passwordHash: 'hashed:brand-new-password', staffSessionVersion: 1 });
    expect((await verifyDriverDeviceSession(current)).id).toBe(driverUser);
    await rejects(verifyDriverDeviceSession(other));
    await rejects(verifyMobileToken(signed));
    expect(await state.jwt({ token: { id: driverUser, role: 'driver', sessionVersion: 0 } })).toBeNull();
    // The phone that made the change keeps its job notifications.
    expect((await db().select().from(schema.drivers).where(eq(schema.drivers.id, driverId)))[0].pushToken).toBe('driver-push');

    // A change made against a stale hash changes nothing.
    expect(await replaceStaffPassword({ userId: driverUser, role: 'driver', previousHash: 'stored-hash', newHash: 'late',
      keepDriverSessionId: driverDeviceSessionIdFromToken(current) })).toBe(false);
    expect(await user(driverUser)).toMatchObject({ passwordHash: 'hashed:brand-new-password', staffSessionVersion: 1 });
    expect((await verifyDriverDeviceSession(current)).id).toBe(driverUser);
  });

  it('accepts signed staff tokens issued before session versions until the first security action', async () => {
    const legacy = await new SignJWT({ id: admin2, email: 'admin2@isolated.invalid', name: 'Second admin', role: 'admin' })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(admin2).setIssuedAt().setExpirationTime('7d')
      .sign(new TextEncoder().encode(process.env.NEXTAUTH_SECRET));
    expect((await verifyMobileToken(legacy)).id).toBe(admin2);
    expect(await state.jwt({ token: { id: admin2, role: 'admin' } })).toMatchObject({ id: admin2, sessionVersion: 0 });
    expect(await replaceStaffPassword({ userId: admin2, role: 'admin', previousHash: 'stored-hash', newHash: 'next' })).toBe(true);
    await rejects(verifyMobileToken(legacy));
    expect(await state.jwt({ token: { id: admin2, role: 'admin' } })).toBeNull();
  });

  it('keeps staff web sessions through a database outage instead of signing everyone out', async () => {
    state.failDb = true;
    for (const role of ['admin', 'driver']) {
      expect(await state.jwt({ token: { id: driverUser, role } })).toEqual({ id: driverUser, role });
    }
  });

  it('ends every admin session on a password reset, and refuses suspended staff', async () => {
    const device = await createAdminDeviceSession(admin2);
    const signed = await jwtFor(admin2, 'admin');
    await db().insert(schema.adminPushTokens).values([
      { userId: admin2, deviceSessionId: adminDeviceSessionIdFromToken(device), token: 'fcm-reset-linked', platform: 'android' },
      { userId: admin2, token: 'fcm-reset-legacy', platform: 'android' },
    ]);
    await db().insert(schema.pushSubscriptions).values([
      { userId: admin2, endpoint: 'https://push.invalid/admin2', p256dh: 'k', auth: 'a' },
      { userId: owner, endpoint: 'https://push.invalid/owner', p256dh: 'k', auth: 'a' },
    ]);
    expect(await issueAccountRecoveryToken('password', admin2, 'admin2@isolated.invalid', hashAccountToken('first-link'))).not.toBeNull();
    expect(await issueAccountRecoveryToken('password', admin2, 'admin2@isolated.invalid', hashAccountToken('second-link'))).not.toBeNull();

    expect(await consumePasswordReset(hashAccountToken('second-link'), 'reset-hash')).toBe(true);
    expect(await user(admin2)).toMatchObject({ passwordHash: 'reset-hash', staffSessionVersion: 1 });
    await rejects(verifyAdminDeviceSession(device));
    await rejects(verifyMobileToken(signed));
    // The signed-in app device is removed and leaves the urgent topic: it
    // registers again after signing in. An older Android build never would, so
    // its registration stays until a suspension.
    expect((await db().select().from(schema.adminPushTokens)).map((row) => row.token)).toEqual(['fcm-reset-legacy']);
    expect((await db().select().from(schema.pushSubscriptions)).map((row) => row.endpoint)).toEqual(['https://push.invalid/owner']);
    expect(state.released).toEqual([['fcm-reset-linked']]);
    // Only the consumed link remains, marked used; the other outstanding link is gone.
    expect(await db().select({ hash: schema.passwordResetTokens.tokenHash, used: schema.passwordResetTokens.used }).from(schema.passwordResetTokens))
      .toEqual([{ hash: hashAccountToken('second-link'), used: true }]);
    expect(await consumePasswordReset(hashAccountToken('first-link'), 'replayed')).toBe(false);

    // Driver reset also drops the phone's job notifications.
    expect(await issueAccountRecoveryToken('password', driverUser, 'driver@isolated.invalid', hashAccountToken('driver-link'))).not.toBeNull();
    expect(await consumePasswordReset(hashAccountToken('driver-link'), 'driver-reset')).toBe(true);
    expect((await db().select().from(schema.drivers).where(eq(schema.drivers.id, driverId)))[0].pushToken).toBeNull();

    // A link that reaches a suspended account cannot restore access.
    await executeStaffAccessAction(freshDriverUser, { action: 'suspend', reason: 'Left' }, owner, actionRequest());
    await db().insert(schema.passwordResetTokens).values({ userId: freshDriverUser, tokenHash: hashAccountToken('smuggled'),
      email: 'fresh@isolated.invalid', expiresAt: new Date(Date.now() + 3_600_000), used: false });
    expect(await consumePasswordReset(hashAccountToken('smuggled'), 'smuggled-hash')).toBe(false);
    expect((await user(freshDriverUser)).passwordHash).toBe('stored-hash');
  });

  it('refuses a suspended account even through a device session that escaped revocation', async () => {
    const adminDevice = await createAdminDeviceSession(admin2);
    const driverDevice = await createDriverDeviceSession(driverUser);
    await db().update(schema.users).set({ staffSuspendedAt: new Date() }).where(eq(schema.users.id, admin2));
    await db().update(schema.users).set({ staffSuspendedAt: new Date() }).where(eq(schema.users.id, driverUser));
    await rejects(verifyAdminDeviceSession(adminDevice));
    await rejects(verifyDriverDeviceSession(driverDevice));
    await rejects(createAdminDeviceSession(admin2));
  });

  it('refuses a device session issued under a generation that has since moved on', async () => {
    // A session inserted while a password change or suspension commits keeps
    // the generation it was checked against, so it can never outlive that change.
    const adminDevice = await createAdminDeviceSession(admin2);
    const driverDevice = await createDriverDeviceSession(driverUser);
    await db().update(schema.users).set({ staffSessionVersion: 1 }).where(eq(schema.users.id, admin2));
    await db().update(schema.users).set({ staffSessionVersion: 1 }).where(eq(schema.users.id, driverUser));
    await rejects(verifyAdminDeviceSession(adminDevice));
    await rejects(verifyDriverDeviceSession(driverDevice));
    await rejects(verifyMobileToken(adminDevice));
    await rejects(verifyMobileToken(driverDevice));

    const freshAdmin = await createAdminDeviceSession(admin2);
    const freshDriver = await createDriverDeviceSession(driverUser);
    expect((await verifyAdminDeviceSession(freshAdmin)).id).toBe(admin2);
    expect((await verifyDriverDeviceSession(freshDriver)).id).toBe(driverUser);
    expect((await db().select().from(schema.adminDeviceSessions)
      .where(eq(schema.adminDeviceSessions.id, adminDeviceSessionIdFromToken(freshAdmin)!)))[0].staffSessionVersion).toBe(1);
  });

  it('cuts every app and push channel on a password change made from the web', async () => {
    const phone = await createDriverDeviceSession(driverUser);
    await db().insert(schema.pushSubscriptions).values([
      { userId: driverUser, endpoint: 'https://push.invalid/driver', p256dh: 'k', auth: 'a' },
      { userId: owner, endpoint: 'https://push.invalid/owner', p256dh: 'k', auth: 'a' },
    ]);
    expect(await replaceStaffPassword({ userId: driverUser, role: 'driver', previousHash: 'stored-hash', newHash: 'web-change' })).toBe(true);
    await rejects(verifyDriverDeviceSession(phone));
    expect((await db().select().from(schema.drivers).where(eq(schema.drivers.id, driverId)))[0])
      .toMatchObject({ pushToken: null, pushTokenPlatform: null });
    expect((await db().select().from(schema.pushSubscriptions)).map((row) => row.endpoint)).toEqual(['https://push.invalid/owner']);

    // A kept admin device moves to the new generation with the account and
    // keeps its alerts; the other device loses both.
    const kept = await createAdminDeviceSession(admin2);
    const other = await createAdminDeviceSession(admin2);
    await db().delete(schema.adminPushTokens);
    await db().insert(schema.adminPushTokens).values([
      { userId: admin2, deviceSessionId: adminDeviceSessionIdFromToken(kept), token: 'fcm-kept-device', platform: 'android' },
      { userId: admin2, deviceSessionId: adminDeviceSessionIdFromToken(other), token: 'fcm-other-device', platform: 'android' },
    ]);
    state.released = [];
    expect(await replaceStaffPassword({ userId: admin2, role: 'admin', previousHash: 'stored-hash', newHash: 'admin-change',
      keepAdminSessionId: adminDeviceSessionIdFromToken(kept) })).toBe(true);
    expect((await verifyAdminDeviceSession(kept)).id).toBe(admin2);
    await rejects(verifyAdminDeviceSession(other));
    expect((await db().select().from(schema.adminPushTokens)).map((row) => row.token)).toEqual(['fcm-kept-device']);
    expect(state.released).toEqual([['fcm-other-device']]);
  });

  it('keeps urgent topic membership in step with the device registration', async () => {
    const device = await createAdminDeviceSession(owner);
    const register = (token: string, bearer: string, platform = 'android') => nativeAlertToken(
      request('/api/mobile/admin/native-alert-token', { token, platform }, bearer) as never);
    expect((await register('fcm-owner-phone', device)).status).toBe(200);
    expect(state.joined).toEqual([['fcm-owner-phone']]);
    expect((await register('fcm-owner-ipad', device, 'ios')).status).toBe(200);
    expect(state.joined).toEqual([['fcm-owner-phone']]);

    // Signing the device out also takes it off the broadcast.
    expect(await revokeAdminDeviceSession(device)).toBe(true);
    expect(state.released.map((tokens) => [...tokens].sort())).toEqual([['fcm-owner-ipad', 'fcm-owner-phone']]);

    // Signing back in rejoins; a late release never removes a token that is registered again.
    const again = await createAdminDeviceSession(owner);
    expect((await register('fcm-owner-phone', again)).status).toBe(200);
    expect(state.joined).toEqual([['fcm-owner-phone'], ['fcm-owner-phone']]);
    state.released = [];
    await releaseRemovedAdminPushTokens(['fcm-owner-phone', 'ExponentPushToken[never-joined]', 'fcm-gone']);
    expect(state.released).toEqual([['fcm-gone']]);

    // Older builds sign in with a signed token that names no device, so their
    // registrations join the topic but are never released from it here: the
    // request cannot tell which phone it came from.
    const legacy = await jwtFor(admin2, 'admin');
    state.joined = []; state.released = [];
    expect((await register('fcm-legacy-old', legacy)).status).toBe(200);
    expect((await register('fcm-legacy-new', legacy)).status).toBe(200);
    expect(state.joined).toEqual([['fcm-legacy-old'], ['fcm-legacy-new']]);
    expect(state.released).toEqual([]);
    const signOut = await nativeAlertSignOut(new Request('https://isolated.invalid/api/mobile/admin/native-alert-token',
      { method: 'DELETE', headers: { Authorization: `Bearer ${legacy}` } }) as never);
    expect(signOut.status).toBe(200);
    expect(state.released).toEqual([]);
  });

  it('keeps an older Android build on the urgent topic through a password change, but not through a suspension', async () => {
    const device = await createAdminDeviceSession(admin2);
    await db().insert(schema.adminPushTokens).values([
      { userId: admin2, deviceSessionId: adminDeviceSessionIdFromToken(device), token: 'fcm-current-app', platform: 'android' },
      { userId: admin2, token: 'fcm-older-build', platform: 'android' },
    ]);
    expect(await replaceStaffPassword({ userId: admin2, role: 'admin', previousHash: 'stored-hash', newHash: 'changed' })).toBe(true);
    expect((await db().select().from(schema.adminPushTokens)).map((row) => row.token)).toEqual(['fcm-older-build']);
    expect(state.released).toEqual([['fcm-current-app']]);

    state.released = [];
    await executeStaffAccessAction(admin2, { action: 'suspend', reason: 'Left the company' }, owner, actionRequest());
    expect(state.released).toEqual([['fcm-older-build']]);
  });

  it('never leaves a suspended admin on the urgent topic through a late join or a leftover registration', async () => {
    const device = await createAdminDeviceSession(admin2);
    // The suspension commits and releases the token while the join is still on
    // its way to Google, so the join lands last: the route leaves again.
    state.onJoin = async () => {
      state.onJoin = null;
      await executeStaffAccessAction(admin2, { action: 'suspend', reason: 'Left the company' }, owner, actionRequest());
    };
    const response = await nativeAlertToken(request('/api/mobile/admin/native-alert-token',
      { token: 'fcm-racing', platform: 'android' }, device) as never);
    expect(response.status).toBe(200);
    expect(state.joined).toEqual([['fcm-racing']]);
    expect(state.released).toEqual([['fcm-racing'], ['fcm-racing']]);

    // A registration that slipped in for the suspended account keeps nothing
    // on the topic; one of an active admin still does.
    await db().insert(schema.adminPushTokens).values([
      { userId: admin2, token: 'fcm-leftover', platform: 'android' },
      { userId: owner, token: 'fcm-owner-active', platform: 'android' },
    ]);
    state.released = [];
    await releaseRemovedAdminPushTokens(['fcm-leftover', 'fcm-owner-active']);
    expect(state.released).toEqual([['fcm-leftover']]);
  });

  it('sends browser push only to active administrators', async () => {
    const saved = { pub: process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY, priv: process.env.VAPID_PRIVATE_KEY, subject: process.env.VAPID_SUBJECT };
    Object.assign(process.env, { NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'isolated-public', VAPID_PRIVATE_KEY: 'isolated-private', VAPID_SUBJECT: 'mailto:test@isolated.invalid' });
    try {
      await db().update(schema.users).set({ staffSuspendedAt: new Date() }).where(eq(schema.users.id, admin2));
      await db().insert(schema.pushSubscriptions).values([owner, admin2, driverUser, customer].map((userId) => (
        { userId, endpoint: `https://push.invalid/${userId}`, p256dh: 'k', auth: 'a' })));
      // The same browser saved twice (two tabs) is notified once.
      await db().insert(schema.pushSubscriptions).values({ userId: owner, endpoint: `https://push.invalid/${owner}`, p256dh: 'k', auth: 'a' });
      await sendWebPushToAll({ title: 'Synthetic', body: 'Synthetic' });
      expect(state.webPushSent).toEqual([`https://push.invalid/${owner}`]);

      // A browser saved under an older generation (a request in flight while
      // the password changed) is never notified; one saved now is.
      await pg.exec('DELETE FROM push_subscriptions');
      state.web = { user: { id: owner, role: 'admin', sessionVersion: 0 } };
      const save = (endpoint: string) => webPushSubscribe(request('/api/admin/admin-notifications/subscribe',
        { subscription: { endpoint, keys: { p256dh: 'k', auth: 'a' } } }) as never);
      expect((await save('https://push.invalid/in-flight')).status).toBe(200);
      await db().update(schema.users).set({ staffSessionVersion: 1 }).where(eq(schema.users.id, owner));
      state.web = { user: { id: owner, role: 'admin', sessionVersion: 1 } };
      expect((await save('https://push.invalid/current')).status).toBe(200);
      state.webPushSent = [];
      await sendWebPushToAll({ title: 'Synthetic', body: 'Synthetic' });
      expect(state.webPushSent).toEqual(['https://push.invalid/current']);
    } finally {
      for (const [key, value] of [['NEXT_PUBLIC_VAPID_PUBLIC_KEY', saved.pub], ['VAPID_PRIVATE_KEY', saved.priv], ['VAPID_SUBJECT', saved.subject]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it('closes an open admin notification stream once that admin is suspended', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      state.web = { user: { id: admin2, role: 'admin', sessionVersion: 0 } };
      const response = await notificationStream(new Request('https://isolated.invalid/api/admin/admin-notifications/stream') as never);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toContain('connected');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(decoder.decode((await reader.read()).value)).toContain('keepalive');
      await executeStaffAccessAction(admin2, { action: 'suspend', reason: 'Left the company' }, owner, actionRequest());
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await reader.read()).done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only sends admin pushes to active, unsuspended administrators', async () => {
    await db().update(schema.users).set({ staffSuspendedAt: new Date() }).where(eq(schema.users.id, admin2));
    await db().insert(schema.adminPushTokens).values([
      { userId: owner, token: 'owner-token' },
      { userId: admin2, token: 'suspended-admin-token' },
      { userId: customer, token: 'customer-token' },
    ]);
    const rows = await db().select({ token: schema.adminPushTokens.token }).from(schema.adminPushTokens).where(activeAdminPushSession());
    expect(rows.map((row) => row.token)).toEqual(['owner-token']);

    // A device session from an older generation is not a recipient either.
    const device = await createAdminDeviceSession(owner);
    await db().insert(schema.adminPushTokens).values({ userId: owner, token: 'owner-device', deviceSessionId: adminDeviceSessionIdFromToken(device) });
    const recipients = async () => (await db().select({ token: schema.adminPushTokens.token }).from(schema.adminPushTokens)
      .where(activeAdminPushSession())).map((row) => row.token).sort();
    expect(await recipients()).toEqual(['owner-device', 'owner-token']);
    await db().update(schema.users).set({ staffSessionVersion: 1 }).where(eq(schema.users.id, owner));
    expect(await recipients()).toEqual(['owner-token']);
  });
});

describe('driver deletion with actual PostgreSQL', () => {
  it('deletes a driver with no history completely, in one step', async () => {
    await createDriverDeviceSession(freshDriverUser);
    await db().insert(schema.notifications).values({ userId: freshDriverUser, type: 'system' });
    await db().insert(schema.driverNotifications).values({ driverId: freshDriverId, type: 'system', title: 'Hi', body: 'Welcome' });
    await db().insert(schema.driverLocationHistory).values({ driverId: freshDriverId, lat: '55.86', lng: '-4.25' });
    await db().insert(schema.chatSessions).values({ userId: freshDriverUser });

    expect(await deleteDriverWithoutHistory(freshDriverId)).toBe('deleted');
    expect(await user(freshDriverUser)).toBeUndefined();
    expect(await db().select().from(schema.drivers).where(eq(schema.drivers.id, freshDriverId))).toEqual([]);
    expect(await db().select().from(schema.notifications)).toEqual([]);
    expect(await db().select().from(schema.driverDeviceSessions)).toEqual([]);
  });

  it('keeps a driver with jobs and every booking untouched', async () => {
    expect(await deleteDriverWithoutHistory(driverId)).toBe('has_history');
    expect((await user(driverUser)).role).toBe('driver');
    expect((await db().select().from(schema.bookings))[0].driverId).toBe(driverId);

    state.web = { user: { id: owner, role: 'admin' } };
    const response = await deleteDriverRoute(new Request('https://isolated.invalid') as never, { params: Promise.resolve({ id: driverId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'DRIVER_HAS_HISTORY' });
    expect((await deleteDriverRoute(new Request('https://isolated.invalid') as never, { params: Promise.resolve({ id: 'not-a-driver' }) })).status).toBe(404);
  });

  it('keeps a driver whose history would otherwise be silently unlinked or cascaded away', async () => {
    await db().insert(schema.driverRoutes).values({ routeDate: '2026-12-01', driverId: freshDriverId });
    expect(await deleteDriverWithoutHistory(freshDriverId)).toBe('has_history');
    expect((await db().select().from(schema.driverRoutes))[0].driverId).toBe(freshDriverId);
    await pg.exec('DELETE FROM driver_routes');
    await db().insert(schema.stockShifts).values({ userId: freshDriverUser, cityId: '60000000-0000-4000-8000-000000000001' });
    expect(await deleteDriverWithoutHistory(freshDriverId)).toBe('has_history');
    expect(await db().select().from(schema.stockShifts)).toHaveLength(1);
  });

  it('keeps a driver whose direct admin chat or journey records would cascade away', async () => {
    const [conversation] = await db().insert(schema.bookingConversations)
      .values({ channel: 'admin_driver', directDriverId: freshDriverId }).returning();
    // An empty direct conversation holds no history and goes with the account.
    await db().insert(schema.bookingMessages).values({ conversationId: conversation.id, senderId: owner, senderRole: 'admin', body: 'Hello' });
    expect(await deleteDriverWithoutHistory(freshDriverId)).toBe('has_history');
    expect(await db().select().from(schema.bookingMessages)).toHaveLength(1);
    await pg.exec('DELETE FROM booking_messages');

    await db().insert(schema.driverJourneyObservations).values({ driverId: freshDriverId, bookingId, serviceDay: '2026-12-01',
      expiresAt: new Date(), lastEvidenceAt: new Date() });
    expect(await deleteDriverWithoutHistory(freshDriverId)).toBe('has_history');
    await pg.exec('DELETE FROM driver_journey_observations');

    expect(await deleteDriverWithoutHistory(freshDriverId)).toBe('deleted');
    expect(await db().select().from(schema.bookingConversations)).toEqual([]);
  });

  it('rolls the whole delete back when any other record still points at the driver', async () => {
    await db().insert(schema.notifications).values({ userId: auditedDriverUser, type: 'system' });
    await db().insert(schema.auditLogs).values({ actorUserId: auditedDriverUser, actorRole: 'driver', action: 'driver_did_something' });
    expect(await deleteDriverWithoutHistory(auditedDriverId)).toBe('has_history');
    expect((await user(auditedDriverUser)).role).toBe('driver');
    expect(await db().select().from(schema.notifications).where(eq(schema.notifications.userId, auditedDriverUser))).toHaveLength(1);
    expect(await deleteDriverWithoutHistory('30000000-0000-4000-8000-0000000000ff')).toBe('not_found');
  });
});

describe('StaffAccessError', () => {
  it('carries an HTTP status', () => {
    expect(new StaffAccessError(409, 'x')).toMatchObject({ status: 409, message: 'x' });
  });
});
