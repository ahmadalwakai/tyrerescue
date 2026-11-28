import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ enabled: true, tokens: [{ id: 'device-a', token: 'ExponentPushToken[synthetic]' }], after: vi.fn(), dispatch: vi.fn(), selectCount: 0 }));
vi.mock('next/server', () => ({ after: state.after }));
vi.mock('@/lib/live-activities/apns', () => ({ customerLiveActivitiesConfigured: () => state.enabled }));
vi.mock('@/lib/live-activities/dispatch', () => ({ dispatchCustomerLiveActivity: state.dispatch }));
vi.mock('@/lib/db', () => ({ db: {
  select: () => {
    const rows = ++state.selectCount === 1 ? [{ id: 'booking-a', refNumber: 'TR-A', userId: 'owner-a' }] : state.tokens;
    const query = { from() { return this; }, leftJoin() { return this; }, where() { return this; }, limit: async () => rows,
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(rows).then(resolve) };
    return query;
  },
} }));
import { notifyCustomerBookingStatus } from '@/lib/notifications/customer-push';

beforeEach(() => {
  vi.clearAllMocks(); state.enabled = true; state.selectCount = 0;
  state.tokens = [{ id: 'device-a', token: 'ExponentPushToken[synthetic]' }];
  state.after.mockImplementation(() => undefined);
  vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'false');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [{ status: 'ok', id: 'ticket-1' }] }) }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('Live Activity integration preserves ordinary booking notifications', () => {
  it('queues an immediate update even without an Expo token', async () => {
    state.tokens = [];
    await notifyCustomerBookingStatus({ bookingId: 'booking-a', status: 'arrived' });
    expect(state.after).toHaveBeenCalledOnce();
    await state.after.mock.calls[0][0]();
    expect(state.dispatch).toHaveBeenCalledWith('booking-a');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('still sends the standard push if post-response scheduling is unavailable', async () => {
    state.after.mockImplementation(() => { throw new Error('No request context'); });
    expect(await notifyCustomerBookingStatus({ bookingId: 'booking-a', status: 'arrived' })).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    const messages = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
    expect(messages[0].title).toBe('Driver arrived');
  });
  it('leaves ordinary notification behavior unchanged when not configured', async () => {
    state.enabled = false;
    expect(await notifyCustomerBookingStatus({ bookingId: 'booking-a', status: 'completed' })).toBe(true);
    expect(state.after).not.toHaveBeenCalled(); expect(fetch).toHaveBeenCalledOnce();
  });
  it('does not put chat content into a Live Activity', async () => {
    expect(await notifyCustomerBookingStatus({ bookingId: 'booking-a', status: 'message', body: 'Private message' })).toBe(true);
    expect(state.after).not.toHaveBeenCalled(); expect(state.dispatch).not.toHaveBeenCalled();
  });
  it.each([{ data: [{ status: 'error', details: { error: 'InvalidCredentials' } }] }, {}, { data: [{ status: 'ok' }] }])('does not call an HTTP-200 failure successful: %j', async response => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => response } as Response);
    expect(await notifyCustomerBookingStatus({ bookingId: 'booking-a', status: 'arrived' })).toBe(false);
  });
  it('preserves partial relay acceptance when stale-device cleanup is unavailable', async () => {
    state.tokens = [{ id: 'device-a', token: 'ExpoPushToken[synthetic_a]' }, { id: 'device-b', token: 'ExpoPushToken[synthetic_b]' }];
    // This fixture has no update method: cleanup fails without changing acceptance.
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ data: [
      { status: 'ok', id: 'accepted-a' }, { status: 'error', details: { error: 'DeviceNotRegistered' } },
    ] }) } as Response);
    expect(await notifyCustomerBookingStatus({ bookingId: 'booking-a', status: 'arrived' })).toBe(true);
  });
});
