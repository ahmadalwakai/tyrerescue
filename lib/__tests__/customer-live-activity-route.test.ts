import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ access: false, available: true, limited: false, booking: { id: 'booking-a', refNumber: 'TR-A', userId: 'owner', status: 'en_route' } as null | { id: string; refNumber: string; userId: string; status: string }, register: vi.fn(), revoke: vi.fn(), dispatch: vi.fn(), tasks: [] as (() => unknown)[] }));
vi.mock('next/server', () => ({ NextResponse: { json: (body: unknown, init: ResponseInit) => Response.json(body, init) }, after: (fn: () => unknown) => mocks.tasks.push(fn) }));
vi.mock('@/lib/db', () => ({ db: { select: () => ({ from() { return this; }, where() { return this; }, limit: async () => mocks.booking ? [mocks.booking] : [] }) } }));
vi.mock('@/lib/customer-booking-access', () => ({ authorizeCustomerBooking: async () => mocks.access }));
vi.mock('@/app/api/mobile/customer/_lib', () => ({ getCustomerMobileUser: async () => null }));
vi.mock('@/lib/security', () => ({ checkRateLimit: async () => ({ ok: !mocks.limited }), getClientIp: () => 'synthetic', rateLimitedResponse: () => Response.json({ error: 'Limited' }, { status: 429 }) }));
vi.mock('@/lib/live-activities/apns', () => ({ customerLiveActivitiesConfigured: () => mocks.available }));
vi.mock('@/lib/live-activities/store', () => ({ registerCustomerLiveActivity: mocks.register, revokeCustomerLiveActivity: mocks.revoke }));
vi.mock('@/lib/live-activities/dispatch', () => ({ dispatchCustomerLiveActivity: mocks.dispatch }));
import { GET, POST, DELETE } from '@/app/api/mobile/customer/live-activity/route';

const input = { refNumber: 'TR-A', activityId: 'activity-a', pushToken: 'a'.repeat(64), environment: 'production' };
const request = (body: unknown, method = 'POST') => new Request('https://example.invalid/api/mobile/customer/live-activity', { method, body: JSON.stringify(body) });
beforeEach(() => {
  vi.clearAllMocks(); mocks.tasks = []; mocks.access = false; mocks.available = true; mocks.limited = false;
  mocks.booking = { id: 'booking-a', refNumber: 'TR-A', userId: 'owner', status: 'en_route' }; mocks.register.mockResolvedValue(true);
});

describe('Live Activity registration boundary', () => {
  it('reports availability without exposing configuration or credentials', async () => {
    expect(await (await GET()).json()).toEqual({ available: true });
    mocks.available = false; expect(await (await GET()).json()).toEqual({ available: false });
  });
  it('refuses guessed references, other accounts and shared tracking links without booking authorization', async () => {
    expect((await POST(request(input))).status).toBe(403); expect(mocks.register).not.toHaveBeenCalled();
    mocks.booking = null; expect((await POST(request(input))).status).toBe(403);
  });
  it('accepts authorized owner or booking capability and schedules the initial snapshot', async () => {
    mocks.access = true; const result = await POST(request(input));
    expect(result.status).toBe(200); expect(result.headers.get('cache-control')).toContain('no-store');
    expect(mocks.register).toHaveBeenCalledWith({ bookingId: 'booking-a', ...input, account: null });
    expect(mocks.tasks).toHaveLength(1); await mocks.tasks[0](); expect(mocks.dispatch).toHaveBeenCalledWith('booking-a');
  });
  it.each(['paid', 'driver_assigned', 'completed', 'cancelled'])('refuses registration outside rescue state %s', status => {
    mocks.access = true; mocks.booking!.status = status;
    return POST(request(input)).then(result => { expect(result.status).toBe(409); expect(mocks.register).not.toHaveBeenCalled(); });
  });
  it.each([{ ...input, pushToken: 'ExpoPushToken[not-an-apns-token]' }, { ...input, environment: 'elsewhere' }, { ...input, address: 'extra-private-data' }])('validates exact native delivery input', async body => {
    mocks.access = true; expect((await POST(request(body))).status).toBe(400); expect(mocks.register).not.toHaveBeenCalled();
  });
  it('returns explicit unavailability, expired-registration and rate-limit failures', async () => {
    mocks.access = true; mocks.available = false; expect((await POST(request(input))).status).toBe(503);
    mocks.available = true; mocks.register.mockResolvedValue(false); expect((await POST(request(input))).status).toBe(409);
    mocks.limited = true; expect((await POST(request(input))).status).toBe(429);
  });
  it('allows only exact activity/token revocation after offline sign-out without granting read access', async () => {
    const body = { activityId: input.activityId, pushToken: input.pushToken };
    expect((await DELETE(request(body, 'DELETE'))).status).toBe(200);
    expect(mocks.revoke).toHaveBeenCalledWith(input.activityId, input.pushToken);
    expect((await DELETE(request({ activityId: input.activityId }, 'DELETE'))).status).toBe(400);
    expect((await DELETE(request({ ...body, bookingId: 'other' }, 'DELETE'))).status).toBe(400);
  });
});
