import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  booking: {} as Record<string, unknown>, user: null as Record<string, unknown> | null,
  selects: 0, capability: true, compare: vi.fn(), hash: vi.fn(), insert: vi.fn(), update: vi.fn(), email: vi.fn(), link: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => ++mocks.selects === 1 ? [mocks.booking] : mocks.user ? [mocks.user] : [] }) }) }),
  insert: () => ({ values: (value: unknown) => { mocks.insert(value); return { returning: async () => [{ id: 'new-customer', email: 'customer@isolated.invalid', role: 'customer', emailVerified: false }] }; } }),
  update: () => ({ set: (value: unknown) => { mocks.update(value); return { where: () => ({ returning: async () => [{ id: 'booking' }] }) }; } }),
} }));
vi.mock('bcryptjs', () => ({ default: { compare: (...args: unknown[]) => mocks.compare(...args), hash: (...args: unknown[]) => mocks.hash(...args) } }));
vi.mock('@/app/api/mobile/customer/_lib', () => ({
  buildCustomerSessionPayload: async (profile: unknown) => ({ profile, token: 'isolated-session', bookings: [] }),
  linkUnclaimedBookingsForEmail: (...args: unknown[]) => mocks.link(...args),
  sendCustomerVerification: (...args: unknown[]) => mocks.email(...args),
}));
vi.mock('@/lib/security', () => ({ checkRateLimit: async () => ({ ok: true }), getClientIp: () => 'isolated', RATE_LIMITS: { login: {} }, logSecurityRejection: vi.fn(), rateLimitedResponse: vi.fn() }));
vi.mock('@/lib/customer-booking-access', () => ({ getCustomerBookingAccessToken: () => null, verifyCustomerBookingAccessToken: async () => mocks.capability }));
import { POST } from '@/app/api/mobile/customer/auth/claim-booking/route';

function request(extra: Record<string, unknown> = {}) {
  return new Request('https://isolated.invalid/api/mobile/customer/auth/claim-booking', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refNumber: 'TYR-PAID-1', email: 'customer@isolated.invalid', name: 'Test Customer', password: 'Strong123', bookingAccessToken: 'isolated-proof', ...extra }) });
}
function existing() { mocks.user = { id: 'customer', role: 'customer', name: 'Existing Customer', email: 'customer@isolated.invalid', passwordHash: 'hash', emailVerified: false }; }
beforeEach(() => {
  vi.clearAllMocks(); mocks.selects = 0; mocks.capability = true; mocks.user = null;
  mocks.booking = { id: 'booking', refNumber: 'TYR-PAID-1', customerEmail: 'customer@isolated.invalid', status: 'paid', userId: null };
  mocks.compare.mockResolvedValue(true); mocks.hash.mockResolvedValue('new-hash');
});

describe('explicit post-payment account modes', () => {
  it('signs in with a valid legacy password without new-password or profile-name rules', async () => {
    existing(); const response = await POST(request({ mode: 'signin', password: 'legacy', name: 'A' }));
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ created: false, profile: { id: 'customer', name: 'Existing Customer' } });
    expect(mocks.compare).toHaveBeenCalledWith('legacy', 'hash'); expect(mocks.insert).not.toHaveBeenCalled(); expect(mocks.email).not.toHaveBeenCalled();
  });
  it('never creates an account when explicit sign-in finds no user', async () => {
    expect((await POST(request({ mode: 'signin' }))).status).toBe(401);
    expect(mocks.insert).not.toHaveBeenCalled(); expect(mocks.hash).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('explicit creation cannot silently sign in to an existing account', async () => {
    existing(); expect((await POST(request({ mode: 'create' }))).status).toBe(409);
    expect(mocks.compare).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it.each([{ name: 'A' }, { name: '  ' }, { password: 'weak' }])('rejects invalid new-account details %j before any database query', async extra => {
    expect((await POST(request({ mode: 'create', ...extra }))).status).toBe(400); expect(mocks.selects).toBe(0);
  });
  it('creates from corrected account name and capability without changing paid booking details', async () => {
    mocks.booking.customerName = 'A';
    expect((await POST(request({ mode: 'create', name: '  Alice Customer  ' }))).status).toBe(200);
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ name: 'Alice Customer' }));
    expect(mocks.update).toHaveBeenCalledWith({ userId: 'new-customer', updatedAt: expect.any(Date) });
    expect(mocks.email).toHaveBeenCalledTimes(1);
  });
  it.each(['create', undefined])('validates the legacy booking name when a new-account caller omits name (%s)', async mode => {
    mocks.booking.customerName = ' A ';
    expect((await POST(request({ mode, name: undefined }))).status).toBe(400);
    expect(mocks.hash).not.toHaveBeenCalled(); expect(mocks.insert).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
    mocks.selects = 0; mocks.booking.customerName = '  Alice Customer  ';
    expect((await POST(request({ mode, name: undefined }))).status).toBe(200);
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ name: 'Alice Customer' }));
  });
  it('retains original create-or-link behavior when release21 omits mode', async () => {
    expect((await POST(request())).status).toBe(200); expect(mocks.insert).toHaveBeenCalledTimes(1);
    mocks.selects = 0; existing(); expect((await POST(request())).status).toBe(200);
    expect(mocks.compare).toHaveBeenCalledTimes(1); expect(mocks.insert).toHaveBeenCalledTimes(1);
  });
  it('keeps legacy password strength validation for callers that omit mode', async () => {
    existing(); expect((await POST(request({ password: 'legacy' }))).status).toBe(400); expect(mocks.compare).not.toHaveBeenCalled();
  });
  it('does not link on a wrong password', async () => {
    existing(); mocks.compare.mockResolvedValue(false);
    expect((await POST(request({ mode: 'signin' }))).status).toBe(401); expect(mocks.update).not.toHaveBeenCalled();
  });
  it.each(['signin', 'create'])('retains capability and paid-status guards for %s', async mode => {
    if (mode === 'signin') existing(); mocks.capability = false;
    expect((await POST(request({ mode }))).status).toBe(403); expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.insert).not.toHaveBeenCalled();
    mocks.selects = 0; mocks.capability = true; mocks.booking.status = 'awaiting_payment';
    expect((await POST(request({ mode }))).status).toBe(409); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('never overwrites another account owner during sign-in', async () => {
    existing(); mocks.booking.userId = 'other-customer';
    expect((await POST(request({ mode: 'signin' }))).status).toBe(409); expect(mocks.update).not.toHaveBeenCalled();
  });
});
