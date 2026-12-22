import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminPasskeyItem, AdminPasskeyRefusal } from '@/lib/auth/admin-passkeys';

// Handler tests for the six passkey routes. The passkey logic module is mocked
// (its own tests run it against real SQL). Sign-in, device sessions and the
// password route are the real code, on the in-memory store that
// admin-device-session-auth.test.ts uses.

type User = { id: string; email: string; name: string; role: string; emailVerified: boolean; passwordHash: string | null;
  staffSuspendedAt: Date | null; staffSessionVersion: number };
type Session = { id: string; userId: string; tokenHash: string; createdAt: Date; revokedAt: Date | null;
  lastSeenAt?: Date | null; lastLoginAt?: Date | null; lastActiveAt?: Date | null; deviceName?: string | null;
  modelName?: string | null; platform?: string | null; osVersion?: string | null; appVersion?: string | null;
  userAgent?: string | null; firstIp?: string | null; lastIp?: string | null; revokedBy?: string | null; staffSessionVersion?: number };
type Predicate = { column: string; value: unknown; op?: 'gte' | 'lte' } | { any: Predicate[] } | Predicate[];
type PasskeyModule = typeof import('@/lib/auth/admin-passkeys');
type RateLimitAnswer = { ok: boolean; remaining: number; retryAfterSeconds: number };

const fixture = vi.hoisted(() => {
  const usersTable = { id: 'users.id', email: 'users.email', name: 'users.name', role: 'users.role', emailVerified: 'users.emailVerified',
    staffSuspendedAt: 'users.staffSuspendedAt', staffSessionVersion: 'users.staffSessionVersion' };
  const sessionsTable = Object.fromEntries(['id', 'userId', 'tokenHash', 'revokedAt', 'lastSeenAt', 'lastLoginAt', 'lastActiveAt',
    'deviceName', 'modelName', 'platform', 'osVersion', 'appVersion', 'userAgent', 'firstIp', 'lastIp', 'createdAt', 'staffSessionVersion']
    .map((key) => [key, `session.${key}`]));
  return { usersTable, sessionsTable, users: [] as User[], sessions: [] as Session[], unavailable: false, webAuth: vi.fn() };
});
const security = vi.hoisted(() => ({
  getClientIp: () => '203.0.113.7',
  checkRateLimit: vi.fn<(key: string, preset: unknown) => Promise<RateLimitAnswer>>(async () => ({ ok: true, remaining: 1, retryAfterSeconds: 0 })),
  logSecurityRejection: vi.fn(),
  // One marker per preset, so a route that names the wrong one is caught.
  RATE_LIMITS: { login: { preset: 'login' }, adminPasskeyOptions: { preset: 'adminPasskeyOptions' },
    adminPasskeyLogin: { preset: 'adminPasskeyLogin' }, adminPasskeyManage: { preset: 'adminPasskeyManage' } },
}));
const passkeys = vi.hoisted(() => {
  // Same constructor as the real class: the routes only read these two fields.
  class AdminPasskeyError extends Error {
    constructor(public readonly reason: AdminPasskeyRefusal, public readonly retryAfterSeconds?: number) {
      super(reason);
      this.name = 'AdminPasskeyError';
    }
  }
  return { AdminPasskeyError,
    beginAdminPasskeyLogin: vi.fn<PasskeyModule['beginAdminPasskeyLogin']>(),
    finishAdminPasskeyLogin: vi.fn<PasskeyModule['finishAdminPasskeyLogin']>(),
    beginAdminPasskeyRegistration: vi.fn<PasskeyModule['beginAdminPasskeyRegistration']>(),
    finishAdminPasskeyRegistration: vi.fn<PasskeyModule['finishAdminPasskeyRegistration']>(),
    listAdminPasskeys: vi.fn<PasskeyModule['listAdminPasskeys']>(),
    removeAdminPasskey: vi.fn<PasskeyModule['removeAdminPasskey']>() };
});

vi.mock('drizzle-orm', () => ({ eq: (column: string, value: unknown) => ({ column, value }), and: (...args: Predicate[]) => args,
  isNull: (column: string) => ({ column, value: null }), or: (...args: Predicate[]) => ({ any: args }),
  lte: (column: string, value: unknown) => ({ column, value, op: 'lte' }), gte: (column: string, value: unknown) => ({ column, value, op: 'gte' }),
  desc: (column: string) => column, sql: (parts: TemplateStringsArray, ...values: unknown[]) => ({ parts, values }) }));
vi.mock('@/lib/db', () => {
  const field = (record: Record<string, Record<string, unknown>>, column: string) => { const [table, key] = column.split('.'); return record[table]?.[key]; };
  const matches = (record: Record<string, Record<string, unknown>>, condition: Predicate): boolean => {
    if (Array.isArray(condition)) return condition.every((item) => matches(record, item));
    if ('any' in condition) return condition.any.some((item) => matches(record, item));
    const actual = field(record, condition.column);
    if (condition.op) return actual instanceof Date && condition.value instanceof Date
      && (condition.op === 'gte' ? actual >= condition.value : actual <= condition.value);
    return actual === condition.value;
  };
  const project = (record: Record<string, Record<string, unknown>>, selection: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(
    Object.entries(selection).map(([key, value]) => [key, typeof value === 'string' ? field(record, value) : project(record, value as Record<string, unknown>)]),
  );
  return { users: fixture.usersTable, adminDeviceSessions: fixture.sessionsTable, accounts: {}, drivers: { id: 'drivers.id', userId: 'drivers.userId' }, db: {
    select: (selection?: Record<string, unknown>) => ({ from: (table: unknown) => {
      let condition: Predicate = [];
      const query = { innerJoin: () => query, orderBy: () => query, where: (predicate: Predicate) => { condition = predicate; return query; },
        limit: async () => {
          if (fixture.unavailable) throw new Error('isolated database failure marker');
          const records = table === fixture.usersTable ? fixture.users.map((user) => ({ users: user }))
            : fixture.sessions.map((session) => ({ session, users: fixture.users.find((user) => user.id === session.userId)! }));
          return records.filter((record) => matches(record as unknown as Record<string, Record<string, unknown>>, condition))
            .map((record) => selection ? project(record as unknown as Record<string, Record<string, unknown>>, selection)
              : table === fixture.usersTable ? record.users : ('session' in record ? record.session : undefined));
        } };
      return query;
    } }),
    insert: () => ({ values: async (session: Omit<Session, 'createdAt' | 'revokedAt'>) => {
      if (fixture.unavailable) throw new Error('isolated database failure marker');
      fixture.sessions.push({ lastActiveAt: null, lastLoginAt: null, lastSeenAt: null, deviceName: null, modelName: null, platform: null,
        osVersion: null, appVersion: null, userAgent: null, firstIp: null, lastIp: null, ...session, createdAt: new Date(), revokedAt: null });
    } }),
    update: () => ({ set: (changes: Partial<Session>) => ({ where: async (condition: Predicate) => {
      if (fixture.unavailable) throw new Error('isolated database failure marker');
      fixture.sessions.filter((session) => matches({ session: session as unknown as Record<string, unknown> }, condition))
        .forEach((session) => Object.assign(session, changes));
    } }) }),
  } };
});
vi.mock('next-auth', () => ({ default: () => ({ handlers: {}, auth: fixture.webAuth, signIn: vi.fn(), signOut: vi.fn() }) }));
vi.mock('@/lib/security', () => security);
vi.mock('bcryptjs', () => ({ default: { compare: async (password: string) => password === 'test-password' } }));
vi.mock('@/lib/auth/admin-passkeys', () => passkeys);
vi.mock('@/lib/auth/admin-device-sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/admin-device-sessions')>();
  // The real functions, wrapped only so a test can read their arguments or make one call fail.
  return { ...actual, getCurrentAdminDeviceSessionId: vi.fn(actual.getCurrentAdminDeviceSessionId),
    adminDeviceSessionMetadataFromRequest: vi.fn(actual.adminDeviceSessionMetadataFromRequest),
    createAdminDeviceSession: vi.fn(actual.createAdminDeviceSession) };
});

import { signMobileToken, verifyMobileToken } from '@/lib/auth';
import { AdminDeviceSessionUnauthorizedError, adminDeviceSessionMetadataFromRequest, createAdminDeviceSession,
  getCurrentAdminDeviceSessionId } from '@/lib/auth/admin-device-sessions';
import { POST as passwordLogin } from '@/app/api/mobile/admin/auth/login/route';
import * as loginOptionsRoute from '@/app/api/mobile/admin/auth/passkeys/login/options/route';
import * as loginVerifyRoute from '@/app/api/mobile/admin/auth/passkeys/login/verify/route';
import * as listRoute from '@/app/api/mobile/admin/auth/passkeys/route';
import * as registerOptionsRoute from '@/app/api/mobile/admin/auth/passkeys/register/options/route';
import * as registerVerifyRoute from '@/app/api/mobile/admin/auth/passkeys/register/verify/route';
import * as removeRoute from '@/app/api/mobile/admin/auth/passkeys/[id]/route';

const adminId = '10000000-0000-4000-8000-000000000001';
const challengeId = '30000000-0000-4000-8000-000000000003';
const passkeyId = '40000000-0000-4000-8000-000000000004';
const admin = { id: adminId, name: 'Test admin', email: 'admin@isolated.invalid' };
const challenge = Buffer.alloc(32, 7).toString('base64url');
const userHandle = Buffer.from(adminId, 'utf8').toString('base64url');
const device = { deviceName: 'Admin iPhone', modelName: 'iPhone 15', platform: 'ios', osVersion: '18.5', appVersion: '1.0.44' };
const assertion = { challengeId, credentialId: 'Y3JlZGVudGlhbC1pZA', clientDataJSON: 'Y2xpZW50LWRhdGEtanNvbg',
  authenticatorData: 'YXV0aGVudGljYXRvci1kYXRh', signature: 'c2lnbmF0dXJlLWJ5dGVz', userHandle };
const loginBody = { ...assertion, persistentSession: true, device };
const registrationBody = { challengeId, credentialId: assertion.credentialId, clientDataJSON: assertion.clientDataJSON,
  attestationObject: 'YXR0ZXN0YXRpb24tb2JqZWN0' };
const currentPassword = 'correct horse battery staple';
const passkey: AdminPasskeyItem = { id: passkeyId, name: 'iPhone 15', createdAt: '2026-12-21T10:00:00.000Z', lastUsedAt: null, synced: true };
const olderPasskey: AdminPasskeyItem = { id: '50000000-0000-4000-8000-000000000005', name: 'iPad',
  createdAt: '2026-12-01T09:30:00.000Z', lastUsedAt: '2026-12-20T18:45:00.000Z', synced: false };
const failure = 'isolated database failure marker';
const reasons: AdminPasskeyRefusal[] = ['challenge_expired', 'rejected', 'email_unverified', 'password_incorrect', 'password_locked',
  'limit_reached', 'verification_failed', 'already_registered', 'busy'];
// Values that must never reach the console, whatever a route does with them.
const secrets = [currentPassword, challenge, userHandle, assertion.credentialId, assertion.clientDataJSON, assertion.authenticatorData,
  assertion.signature, registrationBody.attestationObject, failure];

const disabled = { error: 'Passkey sign-in is not available.', code: 'PASSKEYS_DISABLED' };
const rateLimited = { ok: false, error: 'Too many attempts. Please try again shortly.', code: 'RATE_LIMITED' };
const unauthorized = { error: 'Unauthorized' };
const deviceSessionRequired = { error: 'Sign out and sign in again to manage passkeys.', code: 'DEVICE_SESSION_REQUIRED' };
const unavailable = { error: 'Passkeys are unavailable. Please try again.' };
const invalid = { error: 'Invalid request' };
const rejected = { error: 'Invalid credentials', code: 'PASSKEY_REJECTED' };
const limitReached = { error: 'You already have 5 passkeys. Remove one first.', code: 'PASSKEY_LIMIT_REACHED' };

type Method = 'GET' | 'POST' | 'DELETE' | 'OPTIONS';
type RequestOptions = { body?: unknown; token?: string; headers?: Record<string, string> };
interface Route { name: string; method: Method; path: string; body?: unknown;
  handle: (req: Request) => Promise<Response>; options: (req: Request) => Promise<Response> }

function request(method: Method, path: string, options: RequestOptions = {}) {
  return new Request(`https://isolated.invalid/api/mobile/admin/auth/passkeys${path}`, { method,
    headers: { 'Content-Type': 'application/json', ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}), ...options.headers },
    ...(options.body === undefined ? {} : { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) }) });
}
const routes = {
  loginOptions: { name: 'POST /login/options', method: 'POST', path: '/login/options', body: {},
    handle: loginOptionsRoute.POST, options: loginOptionsRoute.OPTIONS },
  loginVerify: { name: 'POST /login/verify', method: 'POST', path: '/login/verify', body: loginBody,
    handle: loginVerifyRoute.POST, options: loginVerifyRoute.OPTIONS },
  list: { name: 'GET /', method: 'GET', path: '', handle: listRoute.GET, options: listRoute.OPTIONS },
  registerOptions: { name: 'POST /register/options', method: 'POST', path: '/register/options', body: { currentPassword },
    handle: registerOptionsRoute.POST, options: registerOptionsRoute.OPTIONS },
  registerVerify: { name: 'POST /register/verify', method: 'POST', path: '/register/verify', body: registrationBody,
    handle: registerVerifyRoute.POST, options: registerVerifyRoute.OPTIONS },
  remove: { name: 'DELETE /[id]', method: 'DELETE', path: `/${passkeyId}`,
    handle: (req: Request) => removeRoute.DELETE(req, { params: Promise.resolve({ id: passkeyId }) }), options: removeRoute.OPTIONS },
} satisfies Record<string, Route>;
const allRoutes: Route[] = Object.values(routes);
const ceremonies: Route[] = [routes.loginOptions, routes.loginVerify, routes.registerOptions, routes.registerVerify];
const deviceRoutes: Route[] = [routes.list, routes.registerOptions, routes.registerVerify, routes.remove];

const build = (route: Route, options: RequestOptions = {}) => request(route.method, route.path, { body: route.body, ...options });
const send = (route: Route, options: RequestOptions = {}) => route.handle(build(route, options));

/** Every answer is JSON that must not be stored; the body is compared exactly. */
async function expectAnswer(response: Response, status: number, body: unknown) {
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.get('Content-Type')).toMatch(/^application\/json/);
  expect({ status: response.status, body: await response.json() }).toStrictEqual({ status, body });
}
function expectNoPasskeyWork() {
  for (const call of Object.values(passkeys)) if (vi.isMockFunction(call)) expect(call).not.toHaveBeenCalled();
  expect(createAdminDeviceSession).not.toHaveBeenCalled();
}

let logged: unknown[][] = [];
let minted: string[] = [];
/** A real acs_v1 device session, as a password sign-in creates it. */
async function deviceToken(userId = adminId) {
  const token = await createAdminDeviceSession(userId, { deviceName: 'Admin iPhone', modelName: 'iPhone 15' });
  vi.mocked(createAdminDeviceSession).mockClear();
  minted.push(token);
  return token;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ADMIN_PASSKEYS_ENABLED', 'true');
  vi.stubEnv('NEXTAUTH_SECRET', 'isolated-passkey-routes-key-never-a-production-key');
  fixture.sessions = []; fixture.unavailable = false;
  fixture.users = [{ ...admin, role: 'admin', emailVerified: true, passwordHash: 'mock-hash', staffSuspendedAt: null, staffSessionVersion: 0 }];
  logged = []; minted = [];
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push([level, ...args]); });
  }
  passkeys.beginAdminPasskeyLogin.mockResolvedValue({ challengeId, challenge });
  passkeys.finishAdminPasskeyLogin.mockResolvedValue({ user: { ...admin, staffSessionVersion: 0 } });
  passkeys.beginAdminPasskeyRegistration.mockResolvedValue({ challengeId, challenge, userId: userHandle, userName: admin.email });
  passkeys.finishAdminPasskeyRegistration.mockResolvedValue(passkey);
  passkeys.listAdminPasskeys.mockResolvedValue([passkey, olderPasskey]);
  passkeys.removeAdminPasskey.mockResolvedValue(true);
});
afterEach(() => {
  // Whatever a test did, nothing secret may have been written to the console.
  const output = logged.flat().map(String).join('\n');
  for (const secret of [...secrets, ...minted]) expect(output).not.toContain(secret);
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});

describe('passkey route files', () => {
  it('export their one handler and OPTIONS, and nothing else', () => {
    for (const route of [loginOptionsRoute, loginVerifyRoute, registerOptionsRoute, registerVerifyRoute]) {
      expect(Object.keys(route).sort()).toEqual(['OPTIONS', 'POST']);
    }
    expect(Object.keys(listRoute).sort()).toEqual(['GET', 'OPTIONS']);
    expect(Object.keys(removeRoute).sort()).toEqual(['DELETE', 'OPTIONS']);
  });
  it.each(allRoutes)('$name answers a preflight like the other admin routes', async (route) => {
    const allowed = await route.options(request('OPTIONS', route.path, { headers: { Origin: 'http://localhost:8081' } }));
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8081');
    expect(allowed.headers.get('Access-Control-Allow-Methods')).toContain(route.method);
    const other = await route.options(request('OPTIONS', route.path, { headers: { Origin: 'https://attacker.invalid' } }));
    expect(other.status).toBe(204);
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
  it.each(allRoutes)('$name builds its answers with the Expo dev CORS helper', async (route) => {
    const token = await deviceToken();
    const dev = await send(route, { token, headers: { Origin: 'http://localhost:8081' } });
    expect(dev.status).toBe(200);
    expect(dev.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8081');
    const other = await send(route, { token, headers: { Origin: 'https://attacker.invalid' } });
    expect(other.status).toBe(200);
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('the ADMIN_PASSKEYS_ENABLED switch', () => {
  it.each(ceremonies)('$name answers 404 before anything is counted, checked or read, unless the value is exactly "true"', async (route) => {
    const token = await deviceToken();
    for (const value of [undefined, '', 'false', '0', '1', 'TRUE', 'True', ' true', 'true ', 'yes', 'on']) {
      vi.stubEnv('ADMIN_PASSKEYS_ENABLED', value);
      for (const options of [{}, { token }]) {
        const req = build(route, options);
        await expectAnswer(await route.handle(req), 404, disabled);
        expect(req.bodyUsed).toBe(false);
      }
    }
    expect(security.checkRateLimit).not.toHaveBeenCalled();
    expect(getCurrentAdminDeviceSessionId).not.toHaveBeenCalled();
    expect(fixture.webAuth).not.toHaveBeenCalled();
    expectNoPasskeyWork();
  });
  it('leaves listing and removing working while it is off, and the list reports it', async () => {
    const token = await deviceToken();
    vi.stubEnv('ADMIN_PASSKEYS_ENABLED', undefined);
    await expectAnswer(await send(routes.list, { token }), 200, { ok: true, enabled: false, max: 5, items: [passkey, olderPasskey] });
    await expectAnswer(await send(routes.remove, { token }), 200, { ok: true });
    expect(passkeys.removeAdminPasskey).toHaveBeenCalledTimes(1);
    vi.stubEnv('ADMIN_PASSKEYS_ENABLED', 'true');
    expect((await (await send(routes.list, { token })).json()).enabled).toBe(true);
  });
});

describe('rate limits', () => {
  const manage = { key: `admin-passkey-manage:${adminId}`, preset: 'adminPasskeyManage', routeKey: 'admin-passkey-manage' } as const;
  const limited = [
    { route: routes.loginOptions, key: 'admin-passkey-options:203.0.113.7', preset: 'adminPasskeyOptions', routeKey: 'admin-passkey-options',
      logged: '/api/mobile/admin/auth/passkeys/login/options' },
    { route: routes.loginVerify, key: 'admin-passkey-login:203.0.113.7', preset: 'adminPasskeyLogin', routeKey: 'admin-passkey-login',
      logged: '/api/mobile/admin/auth/passkeys/login/verify' },
    { route: routes.registerOptions, ...manage, logged: '/api/mobile/admin/auth/passkeys/register/options' },
    { route: routes.registerVerify, ...manage, logged: '/api/mobile/admin/auth/passkeys/register/verify' },
    { route: routes.remove, ...manage, logged: '/api/mobile/admin/auth/passkeys/[id]' },
  ] as const;

  it.each(limited)('$route.name counts once in $key with the $preset preset', async ({ route, key, preset }) => {
    const token = await deviceToken();
    expect((await send(route, { token })).status).toBe(200);
    expect(security.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(security.checkRateLimit).toHaveBeenCalledWith(key, security.RATE_LIMITS[preset]);
    expect(security.logSecurityRejection).not.toHaveBeenCalled();
  });
  it.each(limited)('$route.name answers 429 in the house shape before reading the body or doing any work', async ({ route, routeKey, logged: path }) => {
    const token = await deviceToken();
    security.checkRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0, retryAfterSeconds: 37 });
    const req = build(route, { token, headers: { Origin: 'http://localhost:8081' } });
    const response = await route.handle(req);
    expect(response.headers.get('Retry-After')).toBe('37');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8081');
    await expectAnswer(response, 429, rateLimited);
    expect(security.logSecurityRejection).toHaveBeenCalledTimes(1);
    expect(security.logSecurityRejection).toHaveBeenCalledWith({ req, reason: 'rate_limited', route: path, status: 429, routeKey });
    expect(req.bodyUsed).toBe(false);
    // The management bucket is checked as soon as the admin is known, before the device session is looked up.
    expect(getCurrentAdminDeviceSessionId).not.toHaveBeenCalled();
    expectNoPasskeyWork();
  });
  it('does not count listing, which the app repeats every time the screen opens', async () => {
    expect((await send(routes.list, { token: await deviceToken() })).status).toBe(200);
    expect(security.checkRateLimit).not.toHaveBeenCalled();
  });
  it('gives creating and removing one bucket per admin, whichever device asks', async () => {
    const first = await deviceToken();
    const second = await deviceToken();
    await send(routes.registerOptions, { token: first });
    await send(routes.registerVerify, { token: second });
    await send(routes.remove, { token: second });
    expect(security.checkRateLimit.mock.calls).toEqual(Array(3).fill([manage.key, security.RATE_LIMITS.adminPasskeyManage]));
  });
});

describe('the device session the four management routes need', () => {
  it.each(deviceRoutes)('$name answers 401 without a token and to a token that does not verify', async (route) => {
    const token = await deviceToken();
    const driver = await signMobileToken({ ...admin, role: 'driver', driverId: 'driver-id' });
    for (const options of [{}, { token: 'not-a-token' }, { token: `acs_v1.${passkeyId}.${'x'.repeat(43)}` }, { token: `${token.slice(0, -3)}xxx` },
      { token: driver }, { headers: { Authorization: `Basic ${token}` } }]) {
      await expectAnswer(await send(route, options), 401, unauthorized);
    }
    expect(security.checkRateLimit).not.toHaveBeenCalled();
    expectNoPasskeyWork();
  });
  it.each(deviceRoutes)('$name answers 401 once the session is revoked, the admin suspended or the password changed', async (route) => {
    const token = await deviceToken();
    fixture.sessions[0].revokedAt = new Date();
    await expectAnswer(await send(route, { token }), 401, unauthorized);
    fixture.sessions[0].revokedAt = null; fixture.users[0].staffSuspendedAt = new Date();
    await expectAnswer(await send(route, { token }), 401, unauthorized);
    fixture.users[0].staffSuspendedAt = null; fixture.users[0].staffSessionVersion = 1;
    await expectAnswer(await send(route, { token }), 401, unauthorized);
    expectNoPasskeyWork();
  });
  it.each(deviceRoutes)('$name answers 409 to an old signed token and to a web cookie session', async (route) => {
    const legacy = await signMobileToken({ ...admin, role: 'admin' });
    await expectAnswer(await send(route, { token: legacy }), 409, deviceSessionRequired);
    expect(fixture.webAuth).not.toHaveBeenCalled();
    fixture.webAuth.mockResolvedValue({ user: { ...admin, role: 'admin' } });
    await expectAnswer(await send(route), 409, deviceSessionRequired);
    expect(fixture.webAuth).toHaveBeenCalledTimes(1);
    expectNoPasskeyWork();
  });
  it.each(deviceRoutes)('$name answers 401 when the session ends between the two checks', async (route) => {
    const token = await deviceToken();
    vi.mocked(getCurrentAdminDeviceSessionId).mockRejectedValueOnce(new AdminDeviceSessionUnauthorizedError());
    await expectAnswer(await send(route, { token }), 401, unauthorized);
    expectNoPasskeyWork();
  });
  it.each(deviceRoutes)('$name answers the fixed 503 when the session store fails', async (route) => {
    const token = await deviceToken();
    vi.mocked(getCurrentAdminDeviceSessionId).mockRejectedValueOnce(new Error(failure));
    await expectAnswer(await send(route, { token }), 503, unavailable);
    expectNoPasskeyWork();
  });
  it('settles who is asking before it looks at what was sent', async () => {
    const legacy = await signMobileToken({ ...admin, role: 'admin' });
    for (const route of [routes.registerOptions, routes.registerVerify]) {
      await expectAnswer(await send(route, { body: { unexpected: true } }), 401, unauthorized);
      const req = build(route, { token: legacy, body: { unexpected: true } });
      await expectAnswer(await route.handle(req), 409, deviceSessionRequired);
      expect(req.bodyUsed).toBe(false);
    }
    const badId = { params: Promise.resolve({ id: 'not-a-uuid' }) };
    await expectAnswer(await removeRoute.DELETE(request('DELETE', '/not-a-uuid'), badId), 401, unauthorized);
    await expectAnswer(await removeRoute.DELETE(request('DELETE', '/not-a-uuid', { token: legacy }), badId), 409, deviceSessionRequired);
    expectNoPasskeyWork();
  });
  it('acts for the admin and device session the token proves, never for ids in the request', async () => {
    const otherId = '20000000-0000-4000-8000-000000000002';
    fixture.users.push({ ...fixture.users[0], id: otherId, email: 'other@isolated.invalid', name: 'Other admin' });
    await deviceToken();
    const token = await deviceToken(otherId);
    const sessionId = token.split('.')[1];
    const headers = { 'X-User-Id': adminId };

    await send(routes.list, { token, headers });
    expect(passkeys.listAdminPasskeys.mock.calls).toEqual([[otherId]]);

    const options = build(routes.registerOptions, { token, headers });
    await routes.registerOptions.handle(options);
    const [{ request: optionsRequest, ...optionsInput }] = passkeys.beginAdminPasskeyRegistration.mock.calls[0];
    expect(optionsRequest).toBe(options);
    expect(optionsInput).toStrictEqual({ userId: otherId, deviceSessionId: sessionId, currentPassword });

    const verify = build(routes.registerVerify, { token, headers });
    await routes.registerVerify.handle(verify);
    const [{ request: verifyRequest, ...verifyInput }] = passkeys.finishAdminPasskeyRegistration.mock.calls[0];
    expect(verifyRequest).toBe(verify);
    expect(verifyInput).toStrictEqual({ userId: otherId, deviceSessionId: sessionId, ...registrationBody });

    const removal = build(routes.remove, { token, headers });
    await routes.remove.handle(removal);
    const [{ request: removalRequest, ...removalInput }] = passkeys.removeAdminPasskey.mock.calls[0];
    expect(removalRequest).toBe(removal);
    expect(removalInput).toStrictEqual({ userId: otherId, passkeyId });
  });
});

describe('POST /login/options', () => {
  it('returns a challenge for the fixed relying party, whatever the caller sends', async () => {
    const plain = request('POST', '/login/options');
    await expectAnswer(await loginOptionsRoute.POST(plain), 200,
      { ok: true, challengeId, challenge, rpId: 'www.tyrerescue.uk', timeoutSeconds: 300 });
    const hostile = new Request('https://attacker.invalid/api/mobile/admin/auth/passkeys/login/options', { method: 'POST',
      headers: { 'X-Forwarded-Host': 'attacker.invalid', Origin: 'https://attacker.invalid' },
      body: JSON.stringify({ rpId: 'attacker.invalid', challenge: 'chosen-by-the-caller', userId: adminId }) });
    await expectAnswer(await loginOptionsRoute.POST(hostile), 200,
      { ok: true, challengeId, challenge, rpId: 'www.tyrerescue.uk', timeoutSeconds: 300 });
    await expectAnswer(await loginOptionsRoute.POST(request('POST', '/login/options', { body: 'not json' })), 200,
      { ok: true, challengeId, challenge, rpId: 'www.tyrerescue.uk', timeoutSeconds: 300 });
    // The body is not even read, and the module is told nothing.
    expect(hostile.bodyUsed).toBe(false);
    expect(passkeys.beginAdminPasskeyLogin.mock.calls).toEqual([[], [], []]);
    expect(fixture.webAuth).not.toHaveBeenCalled();
  });
  it('answers 503 PASSKEYS_BUSY while too many challenges are waiting', async () => {
    passkeys.beginAdminPasskeyLogin.mockRejectedValueOnce(new passkeys.AdminPasskeyError('busy'));
    await expectAnswer(await send(routes.loginOptions), 503, { ...unavailable, code: 'PASSKEYS_BUSY' });
    expect(logged).toEqual([]);
  });
  it.each(reasons.filter((reason) => reason !== 'busy'))('answers the plain 503 to a refusal it has no answer for (%s)', async (reason) => {
    passkeys.beginAdminPasskeyLogin.mockRejectedValueOnce(new passkeys.AdminPasskeyError(reason));
    await expectAnswer(await send(routes.loginOptions), 503, unavailable);
  });
});

describe('POST /login/verify', () => {
  const tokenShape = /^acs_v1\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
  const post = (body: unknown, headers?: Record<string, string>) => loginVerifyRoute.POST(request('POST', '/login/verify', { body, headers }));
  const snapshot = async (response: Response) => ({ status: response.status, headers: [...response.headers].sort(), text: await response.text() });

  it('hands the module the six assertion fields and nothing else', async () => {
    expect((await post(loginBody)).status).toBe(200);
    expect(passkeys.finishAdminPasskeyLogin.mock.calls).toEqual([[assertion]]);
    expect(Object.keys(passkeys.finishAdminPasskeyLogin.mock.calls[0][0]).sort()).toEqual(Object.keys(assertion).sort());
  });
  it('mints the device session after the passkey is verified, exactly as the password route does, with true as the third argument', async () => {
    const headers = { 'User-Agent': 'AssistedChat/1.0.44 iOS', 'X-Forwarded-For': '198.51.100.24' };
    const req = request('POST', '/login/verify', { body: loginBody, headers });
    const response = await loginVerifyRoute.POST(req);
    expect(response.status).toBe(200);

    expect(adminDeviceSessionMetadataFromRequest).toHaveBeenCalledTimes(1);
    const [metadataRequest, metadataDevice, signedIn] = vi.mocked(adminDeviceSessionMetadataFromRequest).mock.calls[0];
    expect(metadataRequest).toBe(req);
    expect(metadataDevice).toStrictEqual(device);
    expect(signedIn).toBe(true);
    expect(createAdminDeviceSession).toHaveBeenCalledTimes(1);
    const [userId, metadata, expected] = vi.mocked(createAdminDeviceSession).mock.calls[0];
    expect(userId).toBe(adminId);
    expect(metadata).toBe(vi.mocked(adminDeviceSessionMetadataFromRequest).mock.results[0].value);
    expect(metadata).toStrictEqual({ ...device, userAgent: headers['User-Agent'], ip: '198.51.100.24', passwordLogin: true });
    expect(expected).toStrictEqual({ sessionVersion: 0 });
    expect(passkeys.finishAdminPasskeyLogin.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(createAdminDeviceSession).mock.invocationCallOrder[0]);

    // "Last sign-in" in Devices & sessions is this timestamp.
    expect(fixture.sessions).toHaveLength(1);
    expect(fixture.sessions[0].lastLoginAt).toBeInstanceOf(Date);
    expect(fixture.sessions[0]).toMatchObject({ userId: adminId, ...device, firstIp: '198.51.100.24', staffSessionVersion: 0 });
  });
  it('answers 200 with a body deep-equal in shape to the password route, for a session of the same kind', async () => {
    const headers = { 'User-Agent': 'AssistedChat/1.0.44 iOS', 'X-Forwarded-For': '198.51.100.24' };
    const viaPasskey = await post(loginBody, headers);
    const viaPassword = await passwordLogin(request('POST', '/login/verify', { headers,
      body: { email: admin.email, password: 'test-password', persistentSession: true, device } }));
    const [passkeyAnswer, passwordAnswer] = [await viaPasskey.json(), await viaPassword.json()];
    minted.push(passkeyAnswer.token, passwordAnswer.token);

    expect(passkeyAnswer).toStrictEqual({ token: expect.stringMatching(tokenShape), user: { ...admin, role: 'admin' } });
    expect(passwordAnswer).toStrictEqual({ token: expect.stringMatching(tokenShape), user: passkeyAnswer.user });
    expect(Object.keys(passkeyAnswer)).toEqual(Object.keys(passwordAnswer));
    expect(Object.keys(passkeyAnswer.user)).toEqual(Object.keys(passwordAnswer.user));
    expect(passkeyAnswer.token).not.toBe(passwordAnswer.token);
    expect({ status: viaPasskey.status, headers: [...viaPasskey.headers].sort() })
      .toStrictEqual({ status: viaPassword.status, headers: [...viaPassword.headers].sort() });
    expect(viaPasskey.headers.get('Cache-Control')).toBe('private, no-store');

    // Both tokens are live device sessions, and their stored rows differ only in identity.
    const identity = { id: adminId, sub: adminId, name: admin.name, email: admin.email, role: 'admin' };
    expect(await verifyMobileToken(passkeyAnswer.token)).toStrictEqual(identity);
    expect(await verifyMobileToken(passwordAnswer.token)).toStrictEqual(identity);
    const row = (session: Session) => ({ userId: session.userId, deviceName: session.deviceName, modelName: session.modelName,
      platform: session.platform, osVersion: session.osVersion, appVersion: session.appVersion, userAgent: session.userAgent,
      firstIp: session.firstIp, lastIp: session.lastIp, lastActiveAt: session.lastActiveAt, revokedAt: session.revokedAt,
      staffSessionVersion: session.staffSessionVersion, signedIn: session.lastLoginAt instanceof Date, seen: session.lastSeenAt instanceof Date });
    expect(fixture.sessions).toHaveLength(2);
    expect(row(fixture.sessions[0])).toStrictEqual(row(fixture.sessions[1]));
    expect(row(fixture.sessions[0])).toMatchObject({ signedIn: true, seen: true, deviceName: 'Admin iPhone' });
  });
  it('passes the device labels on unchanged, and treats them as labels only', async () => {
    expect((await post({ ...assertion, persistentSession: true })).status).toBe(200);
    expect(vi.mocked(adminDeviceSessionMetadataFromRequest).mock.calls[0].slice(1)).toEqual([undefined, true]);

    const untrusted = { deviceName: 'Claimed <b>name</b>', userId: 'someone-else', passwordLogin: false, lastLoginAt: '2000-01-01T00:00:00.000Z',
      ip: '192.0.2.1', staffSessionVersion: 99 };
    for (const value of [untrusted, null, 'a string', 7, ['a', 'list']]) {
      vi.mocked(adminDeviceSessionMetadataFromRequest).mockClear();
      expect((await post({ ...loginBody, device: value })).status).toBe(200);
      expect(vi.mocked(adminDeviceSessionMetadataFromRequest).mock.calls[0].slice(1)).toStrictEqual([value, true]);
    }
    const stored = fixture.sessions[1];
    expect(stored.lastLoginAt).toBeInstanceOf(Date);
    expect(stored.lastLoginAt!.getFullYear()).toBeGreaterThan(2000);
    expect(stored).toMatchObject({ userId: adminId, deviceName: 'Claimed b name /b', firstIp: null, staffSessionVersion: 0 });
  });
  it('mints for the generation the module read alongside the credential', async () => {
    fixture.users[0].staffSessionVersion = 3;
    passkeys.finishAdminPasskeyLogin.mockResolvedValue({ user: { ...admin, staffSessionVersion: 3 } });
    expect((await post(loginBody)).status).toBe(200);
    expect(vi.mocked(createAdminDeviceSession).mock.calls[0][2]).toStrictEqual({ sessionVersion: 3 });
    expect(fixture.sessions).toHaveLength(1);
    // A password change that lands after the passkey check leaves the module's value behind.
    passkeys.finishAdminPasskeyLogin.mockResolvedValue({ user: { ...admin, staffSessionVersion: 2 } });
    await expectAnswer(await post(loginBody), 401, rejected);
    expect(fixture.sessions).toHaveLength(1);
  });
  it('never mints without a generation to check, and says only that passkeys are unavailable', async () => {
    for (const staffSessionVersion of [undefined, null, '0', 0.5, Number.NaN]) {
      passkeys.finishAdminPasskeyLogin.mockResolvedValueOnce({ user: { ...admin, staffSessionVersion: staffSessionVersion as unknown as number } });
      await expectAnswer(await post(loginBody), 503, unavailable);
    }
    expect(createAdminDeviceSession).not.toHaveBeenCalled();
    expect(fixture.sessions).toHaveLength(0);
  });
  it('answers 401 PASSKEY_CHALLENGE_EXPIRED for a challenge that is unknown, used or expired', async () => {
    passkeys.finishAdminPasskeyLogin.mockRejectedValueOnce(new passkeys.AdminPasskeyError('challenge_expired'));
    await expectAnswer(await post(loginBody), 401, { error: 'Invalid credentials', code: 'PASSKEY_CHALLENGE_EXPIRED' });
    expect(createAdminDeviceSession).not.toHaveBeenCalled();
  });
  it('answers an unverified email exactly as the password route does', async () => {
    passkeys.finishAdminPasskeyLogin.mockRejectedValueOnce(new passkeys.AdminPasskeyError('email_unverified'));
    const viaPasskey = await post(loginBody);
    fixture.users[0].emailVerified = false;
    const viaPassword = await passwordLogin(request('POST', '/login/verify', { body: { email: admin.email, password: 'test-password', persistentSession: true } }));
    expect({ status: viaPassword.status, body: await viaPassword.json() })
      .toStrictEqual({ status: 403, body: { error: 'Please verify your email before signing in' } });
    await expectAnswer(viaPasskey, 403, { error: 'Please verify your email before signing in' });
    expect(fixture.sessions).toHaveLength(0);
  });
  it('gives every other refusal one answer that cannot be told apart', async () => {
    const answers: Array<Awaited<ReturnType<typeof snapshot>>> = [];
    // Refused by the passkey check, whatever reason the module names.
    for (const reason of reasons.filter((item) => item !== 'challenge_expired' && item !== 'email_unverified')) {
      passkeys.finishAdminPasskeyLogin.mockRejectedValueOnce(new passkeys.AdminPasskeyError(reason, 600));
      answers.push(await snapshot(await post(loginBody)));
    }
    // Refused by the session mint: the account changed after its passkey was checked.
    const original = fixture.users[0];
    for (const change of [{ staffSessionVersion: 1 }, { staffSuspendedAt: new Date() }, { role: 'driver' }, { emailVerified: false }]) {
      fixture.users = [{ ...original, ...change }];
      answers.push(await snapshot(await post(loginBody)));
    }
    fixture.users = [];
    answers.push(await snapshot(await post(loginBody)));

    expect(answers).toHaveLength(12);
    expect(answers[0]).toMatchObject({ status: 401, text: JSON.stringify(rejected) });
    expect(answers[0].headers).toContainEqual(['cache-control', 'private, no-store']);
    for (const answer of answers) expect(answer).toStrictEqual(answers[0]);
    expect(fixture.sessions).toHaveLength(0);
    expect(logged).toEqual([]);
  });
  it('answers the fixed 503 when the session store fails during the mint', async () => {
    fixture.unavailable = true;
    await expectAnswer(await post(loginBody), 503, unavailable);
    expect(logged).toEqual([['error', '[admin-passkeys] login/verify unavailable:', 'Error']]);
  });

  describe('body', () => {
    const caps = { credentialId: 1024, clientDataJSON: 4096, authenticatorData: 2048, signature: 1024, userHandle: 128 };
    afterEach(() => expect(fixture.sessions.length).toBe(passkeys.finishAdminPasskeyLogin.mock.calls.length));

    it.each(Object.entries(caps))('%s is unpadded base64url of at most %i characters', async (field, cap) => {
      expect((await post({ ...loginBody, [field]: `${'A'.repeat(cap - 2)}_-` })).status).toBe(200);
      const missing: Record<string, unknown> = { ...loginBody };
      delete missing[field];
      await expectAnswer(await post(missing), 400, invalid);
      for (const value of ['A'.repeat(cap + 1), '', 'ab+c', 'ab/c', 'YWJj=', 'ab c', 'ab.c', 'abc\n', 'ab%2Dc', 'abé', 7, null, true, ['abc'], { value: 'abc' }]) {
        await expectAnswer(await post({ ...loginBody, [field]: value }), 400, invalid);
      }
      expect(passkeys.finishAdminPasskeyLogin).toHaveBeenCalledTimes(1);
    });
    it('needs a uuid challenge id', async () => {
      for (const value of ['not-a-uuid', '', `${challengeId}0`, challengeId.replaceAll('-', ''), 7, null, undefined]) {
        await expectAnswer(await post({ ...loginBody, challengeId: value }), 400, invalid);
      }
      expectNoPasskeyWork();
    });
    it('needs persistentSession to be the literal true: no other kind of session is issued here', async () => {
      for (const value of [false, 'true', 1, null, undefined, {}]) {
        await expectAnswer(await post({ ...loginBody, persistentSession: value }), 400, invalid);
      }
      expectNoPasskeyWork();
    });
    it('refuses extra keys, so the caller can name neither the account nor the relying party', async () => {
      for (const extra of [{ email: admin.email }, { userId: adminId }, { rpId: 'www.tyrerescue.uk' }, { origin: 'https://www.tyrerescue.uk' },
        { challenge }, { staffSessionVersion: 0 }]) {
        await expectAnswer(await post({ ...loginBody, ...extra }), 400, invalid);
      }
      expectNoPasskeyWork();
    });
    it('refuses anything that is not a JSON object', async () => {
      for (const body of ['not json', '', 'null', '[]', '"text"', '7', JSON.stringify([loginBody])]) {
        await expectAnswer(await post(body), 400, invalid);
      }
      await expectAnswer(await loginVerifyRoute.POST(request('POST', '/login/verify')), 400, invalid);
      expectNoPasskeyWork();
    });
  });
});

describe('GET /', () => {
  it('lists the caller\'s passkeys with the limit and the switch', async () => {
    const token = await deviceToken();
    await expectAnswer(await send(routes.list, { token }), 200, { ok: true, enabled: true, max: 5, items: [passkey, olderPasskey] });
    expect(passkeys.listAdminPasskeys.mock.calls).toEqual([[adminId]]);
    passkeys.listAdminPasskeys.mockResolvedValueOnce([]);
    await expectAnswer(await send(routes.list, { token }), 200, { ok: true, enabled: true, max: 5, items: [] });
  });
  it('sends the five listed fields only, even if a stored row carries more', async () => {
    const row = { ...passkey, credentialId: assertion.credentialId, publicKey: 'cHVibGljLWtleQ', signCount: 4, userId: adminId, staffSessionVersion: 0 };
    passkeys.listAdminPasskeys.mockResolvedValueOnce([row]);
    await expectAnswer(await send(routes.list, { token: await deviceToken() }), 200, { ok: true, enabled: true, max: 5, items: [passkey] });
  });
});

describe('POST /register/options', () => {
  const post = async (body: unknown) => registerOptionsRoute.POST(request('POST', '/register/options', { body, token: await deviceToken() }));

  it('returns the challenge with the fixed relying party and the module\'s user handle and name', async () => {
    const response = await post({ currentPassword });
    const text = await response.clone().text();
    await expectAnswer(response, 200, { ok: true, challengeId, challenge, rpId: 'www.tyrerescue.uk', userId: userHandle,
      userName: admin.email, timeoutSeconds: 300 });
    // The handle the iPhone stores is the account id, encoded once.
    expect(Buffer.from(userHandle, 'base64url').toString('utf8')).toBe(adminId);
    expect(text).not.toContain(currentPassword);
  });
  it('answers 403, not 401, to a wrong password', async () => {
    passkeys.beginAdminPasskeyRegistration.mockRejectedValueOnce(new passkeys.AdminPasskeyError('password_incorrect'));
    await expectAnswer(await post({ currentPassword }), 403, { error: 'Password is incorrect.', code: 'PASSKEY_PASSWORD_INCORRECT' });
  });
  it.each([[412, '412'], [0.2, '1'], [0, '1'], [-30, '1'], [899.1, '900'], [86_400, '900'], [undefined, '900'], [Number.NaN, '900'],
    [Number.POSITIVE_INFINITY, '900']])('answers 429 PASSKEY_PASSWORD_LOCKED with Retry-After (%s seconds left gives %s)', async (seconds, header) => {
    passkeys.beginAdminPasskeyRegistration.mockRejectedValueOnce(new passkeys.AdminPasskeyError('password_locked', seconds));
    const response = await post({ currentPassword });
    expect(response.headers.get('Retry-After')).toBe(header);
    await expectAnswer(response, 429, { error: 'Too many wrong passwords. Try again in 15 minutes.', code: 'PASSKEY_PASSWORD_LOCKED' });
  });
  it('answers 409 PASSKEY_LIMIT_REACHED at five passkeys', async () => {
    passkeys.beginAdminPasskeyRegistration.mockRejectedValueOnce(new passkeys.AdminPasskeyError('limit_reached'));
    await expectAnswer(await post({ currentPassword }), 409, limitReached);
  });
  it.each(reasons.filter((reason) => !['password_incorrect', 'password_locked', 'limit_reached'].includes(reason)))(
    'answers the plain 503 to a refusal it has no answer for (%s)', async (reason) => {
      passkeys.beginAdminPasskeyRegistration.mockRejectedValueOnce(new passkeys.AdminPasskeyError(reason));
      await expectAnswer(await post({ currentPassword }), 503, unavailable);
    });
  it('takes a password of 1 to 200 characters and no other key', async () => {
    for (const value of ['x', ' ', 'p'.repeat(200), 'pässwörd with spaces']) {
      expect((await post({ currentPassword: value })).status).toBe(200);
      expect(passkeys.beginAdminPasskeyRegistration.mock.lastCall?.[0].currentPassword).toBe(value);
    }
    passkeys.beginAdminPasskeyRegistration.mockClear();
    for (const body of [{}, { currentPassword: '' }, { currentPassword: 'p'.repeat(201) }, { currentPassword: 7 }, { currentPassword: null },
      { currentPassword: [currentPassword] }, { password: currentPassword }, { currentPassword, userId: adminId },
      { currentPassword, deviceSessionId: passkeyId }, { currentPassword, challenge }, 'not json', '', 'null', '[]', `"${currentPassword}"`]) {
      await expectAnswer(await post(body), 400, invalid);
    }
    await expectAnswer(await registerOptionsRoute.POST(request('POST', '/register/options', { token: await deviceToken() })), 400, invalid);
    expectNoPasskeyWork();
  });
});

describe('POST /register/verify', () => {
  const post = async (body: unknown) => registerVerifyRoute.POST(request('POST', '/register/verify', { body, token: await deviceToken() }));
  const caps = { credentialId: 1024, clientDataJSON: 4096, attestationObject: 8192 };

  it('returns the new passkey as the list shows it', async () => {
    await expectAnswer(await post(registrationBody), 200, { ok: true, passkey: { id: passkeyId, name: 'iPhone 15',
      createdAt: '2026-12-21T10:00:00.000Z', lastUsedAt: null, synced: true } });
    const row = { ...olderPasskey, credentialId: assertion.credentialId, publicKey: 'cHVibGljLWtleQ', userId: adminId };
    passkeys.finishAdminPasskeyRegistration.mockResolvedValueOnce(row);
    await expectAnswer(await post(registrationBody), 200, { ok: true, passkey: olderPasskey });
  });
  it.each([
    ['challenge_expired', 409, { error: 'That took too long. Please try again.', code: 'PASSKEY_CHALLENGE_EXPIRED' }],
    ['verification_failed', 400, { error: 'The passkey could not be verified.', code: 'PASSKEY_VERIFICATION_FAILED' }],
    ['already_registered', 409, { error: 'This passkey is already saved.', code: 'PASSKEY_ALREADY_REGISTERED' }],
    ['limit_reached', 409, limitReached],
  ] as const)('answers %s with %i', async (reason, status, body) => {
    passkeys.finishAdminPasskeyRegistration.mockRejectedValueOnce(new passkeys.AdminPasskeyError(reason));
    await expectAnswer(await post(registrationBody), status, body);
    expect(logged).toEqual([]);
  });
  it.each(reasons.filter((reason) => !['challenge_expired', 'verification_failed', 'already_registered', 'limit_reached'].includes(reason)))(
    'answers the plain 503 to a refusal it has no answer for (%s)', async (reason) => {
      passkeys.finishAdminPasskeyRegistration.mockRejectedValueOnce(new passkeys.AdminPasskeyError(reason));
      await expectAnswer(await post(registrationBody), 503, unavailable);
    });
  it.each(Object.entries(caps))('%s is unpadded base64url of at most %i characters', async (field, cap) => {
    expect((await post({ ...registrationBody, [field]: `${'A'.repeat(cap - 2)}_-` })).status).toBe(200);
    const missing: Record<string, unknown> = { ...registrationBody };
    delete missing[field];
    await expectAnswer(await post(missing), 400, invalid);
    for (const value of ['A'.repeat(cap + 1), '', 'ab+c', 'ab/c', 'YWJj=', 'ab c', 'ab.c', 'abc\n', 'ab%2Dc', 'abé', 7, null, true, ['abc'], { value: 'abc' }]) {
      await expectAnswer(await post({ ...registrationBody, [field]: value }), 400, invalid);
    }
    expect(passkeys.finishAdminPasskeyRegistration).toHaveBeenCalledTimes(1);
  });
  it('needs a uuid challenge id and takes no other key: the server names the passkey and its owner', async () => {
    for (const value of ['not-a-uuid', '', `${challengeId}0`, 7, null, undefined]) {
      await expectAnswer(await post({ ...registrationBody, challengeId: value }), 400, invalid);
    }
    for (const extra of [{ name: 'Chosen by the caller' }, { userId: adminId }, { deviceSessionId: passkeyId }, { rpId: 'www.tyrerescue.uk' },
      { persistentSession: true }, { synced: true }]) {
      await expectAnswer(await post({ ...registrationBody, ...extra }), 400, invalid);
    }
    for (const body of ['not json', '', 'null', '[]', '"text"']) await expectAnswer(await post(body), 400, invalid);
    expectNoPasskeyWork();
  });
});

describe('DELETE /[id]', () => {
  const remove = async (id: string) => removeRoute.DELETE(request('DELETE', `/${encodeURIComponent(id)}`, { token: await deviceToken() }),
    { params: Promise.resolve({ id }) });

  it('removes the caller\'s passkey', async () => {
    await expectAnswer(await remove(passkeyId), 200, { ok: true });
    expect(passkeys.removeAdminPasskey).toHaveBeenCalledTimes(1);
    expect(passkeys.removeAdminPasskey.mock.calls[0][0]).toMatchObject({ userId: adminId, passkeyId });
  });
  it('answers 404 for a passkey that is unknown or belongs to another admin', async () => {
    passkeys.removeAdminPasskey.mockResolvedValueOnce(false);
    await expectAnswer(await remove(passkeyId), 404, { error: 'Passkey not found' });
  });
  it('answers 400 for an id that is not a uuid, without asking the module', async () => {
    for (const id of ['not-a-uuid', '', '7', `${passkeyId}0`, passkeyId.replaceAll('-', ''), `${passkeyId}' OR '1'='1`, '../passkeys']) {
      await expectAnswer(await remove(id), 400, { error: 'Invalid passkey' });
    }
    expectNoPasskeyWork();
  });
});

describe('unexpected failures', () => {
  const cases = [
    { route: routes.loginOptions, call: passkeys.beginAdminPasskeyLogin, label: 'login/options' },
    { route: routes.loginVerify, call: passkeys.finishAdminPasskeyLogin, label: 'login/verify' },
    { route: routes.list, call: passkeys.listAdminPasskeys, label: 'list' },
    { route: routes.registerOptions, call: passkeys.beginAdminPasskeyRegistration, label: 'register/options' },
    { route: routes.registerVerify, call: passkeys.finishAdminPasskeyRegistration, label: 'register/verify' },
    { route: routes.remove, call: passkeys.removeAdminPasskey, label: 'remove' },
  ];
  class StoreError extends Error { name = 'StoreError'; }

  it.each(cases)('$route.name answers the fixed 503 and never repeats the cause', async ({ route, call, label }) => {
    const token = await deviceToken();
    call.mockRejectedValueOnce(new StoreError(`${failure}: relation "admin_passkeys" does not exist`));
    await expectAnswer(await send(route, { token }), 503, unavailable);
    call.mockRejectedValueOnce(`${failure}, thrown as a string`);
    await expectAnswer(await send(route, { token }), 503, unavailable);
    // Fixed text and the error's class name: enough to find the fault, nothing that could hold data.
    expect(logged).toEqual([['error', `[admin-passkeys] ${label} unavailable:`, 'StoreError'],
      ['error', `[admin-passkeys] ${label} unavailable:`, 'unknown error']]);
  });
  it.each([routes.list, routes.remove])('$name has no answer for a module refusal, so it too is the plain 503', async (route) => {
    const token = await deviceToken();
    const call = route === routes.list ? passkeys.listAdminPasskeys : passkeys.removeAdminPasskey;
    for (const reason of reasons) {
      call.mockRejectedValueOnce(new passkeys.AdminPasskeyError(reason));
      await expectAnswer(await send(route, { token }), 503, unavailable);
    }
  });
});
