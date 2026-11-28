import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  enabled: true, select: vi.fn(), rows: [] as unknown[][], directions: vi.fn(), claim: vi.fn(), authorize: vi.fn(), send: vi.fn(), revoke: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: { select: state.select } }));
vi.mock('@/lib/mapbox', () => ({ getDirections: state.directions }));
vi.mock('@/lib/live-activities/apns', () => ({ customerLiveActivitiesConfigured: () => state.enabled, sendCustomerLiveActivity: state.send }));
vi.mock('@/lib/live-activities/store', () => ({ authorizeCustomerLiveActivities: state.authorize, claimCustomerLiveActivities: state.claim, revokeCustomerLiveActivity: state.revoke }));

import { dispatchCustomerLiveActivity } from '@/lib/live-activities/dispatch';

const now = Date.parse('2026-10-31T12:00:00Z');
const booking = { id: 'booking-a', status: 'en_route', driverId: 'driver-a', lat: '55.85', lng: '-4.2' };
const driver = { lat: '55.86', lng: '-4.21', at: new Date(now - 5000), name: 'Alice Driver' };
const tracking = { lat: '55.87', lng: '-4.22', at: new Date(now - 60_000) };
const subscription = { activity_id: 'activity-a', booking_id: booking.id, push_token: 'synthetic-activity-token', environment: 'production', expires_at: new Date(now + 3600_000) };
const queryRows = (first = booking, latest: { status: string; driverId: string | null } = first) => {
  state.rows = [[first], [driver], [tracking], [latest]];
};
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(now);
  state.enabled = true; state.select.mockReset(); state.claim.mockReset(); state.directions.mockReset(); state.send.mockReset(); state.revoke.mockReset();
  state.authorize.mockReset().mockImplementation(async (subscriptions) => subscriptions);
  state.select.mockImplementation(() => {
    const chain = { from: () => chain, where: () => chain, leftJoin: () => chain, limit: async () => state.rows.shift() ?? [] };
    return chain;
  });
  queryRows(); state.claim.mockResolvedValue([subscription]); state.directions.mockResolvedValue({ duration: 300 });
  state.send.mockResolvedValue({ delivered: true, expired: false }); state.revoke.mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('customer Live Activity dispatch', () => {
  it('uses the newest native-driver GPS source and sends only compact customer-safe state', async () => {
    await dispatchCustomerLiveActivity(booking.id);
    expect(state.claim).toHaveBeenCalledExactlyOnceWith(booking.id, 'en_route');
    expect(state.directions).toHaveBeenCalledExactlyOnceWith({ lat: 55.86, lng: -4.21, updatedAt: driver.at }, { lat: 55.85, lng: -4.2 });
    expect(state.send).toHaveBeenCalledExactlyOnceWith({ pushToken: subscription.push_token, environment: 'production', end: false,
      state: { status: 'en_route', driverName: 'Alice', estimatedArrivalAt: now / 1000 + 300, updatedAt: now / 1000, staleAt: now / 1000 + 90 } });
    expect(state.revoke).not.toHaveBeenCalled();
    expect(JSON.stringify(state.send.mock.calls[0][0].state)).not.toMatch(/booking-a|55\.8|4\.2|synthetic-activity-token/);
  });

  it('can use a newer booking-scoped tracking sample while rejecting stale location estimates', async () => {
    state.rows = [[booking], [driver], [{ ...tracking, at: new Date(now - 1000) }], [booking]];
    await dispatchCustomerLiveActivity(booking.id);
    expect(state.directions.mock.calls[0][0]).toMatchObject({ lat: 55.87, lng: -4.22 });
    state.send.mockClear(); state.directions.mockClear();
    state.rows = [[booking], [{ ...driver, at: new Date(now - 181_000) }], [{ ...tracking, at: new Date(now - 200_000) }], [booking]];
    await dispatchCustomerLiveActivity(booking.id);
    expect(state.directions).not.toHaveBeenCalled(); expect(state.send.mock.calls[0][0].state.estimatedArrivalAt).toBeNull();
  });

  it('does no work when disabled and avoids route/provider calls when the atomic throttle gives no subscriptions', async () => {
    state.enabled = false; await dispatchCustomerLiveActivity(booking.id); expect(state.select).not.toHaveBeenCalled();
    state.enabled = true; state.claim.mockResolvedValue([]); await dispatchCustomerLiveActivity(booking.id);
    expect(state.select).toHaveBeenCalledTimes(1); expect(state.directions).not.toHaveBeenCalled(); expect(state.send).not.toHaveBeenCalled();
  });

  it('rechecks a completed status after a pending route lookup and ends without old driver details or ETA', async () => {
    const route = deferred<{ duration: number }>(); state.directions.mockReturnValue(route.promise);
    const pending = dispatchCustomerLiveActivity(booking.id);
    await vi.waitFor(() => expect(state.directions).toHaveBeenCalled());
    vi.setSystemTime(now + 2000); state.rows = [[{ ...booking, status: 'completed' }]]; route.resolve({ duration: 300 }); await pending;
    expect(state.send.mock.calls[0][0]).toMatchObject({ end: true, state: { status: 'completed', driverName: '', estimatedArrivalAt: null, updatedAt: (now + 2000) / 1000 } });
    expect(state.revoke).toHaveBeenCalledExactlyOnceWith(subscription.activity_id, subscription.push_token);
  });

  it('drops an obsolete driver name and route when the booking was reassigned during lookup', async () => {
    queryRows(booking, { status: 'en_route', driverId: 'driver-b' });
    await dispatchCustomerLiveActivity(booking.id);
    expect(state.send.mock.calls[0][0]).toMatchObject({ end: false, state: { status: 'en_route', driverName: '', estimatedArrivalAt: null } });
  });
  it('suppresses delivery if customer access was revoked while route lookup was running', async () => {
    const route = deferred<{ duration: number }>(); state.directions.mockReturnValue(route.promise);
    const pending = dispatchCustomerLiveActivity(booking.id);
    await vi.waitFor(() => expect(state.directions).toHaveBeenCalled());
    state.authorize.mockResolvedValue([]); route.resolve({ duration: 300 }); await pending;
    expect(state.send).not.toHaveBeenCalled();
  });

  it('keeps the source timestamp and ETA baseline when an older route lookup completes late', async () => {
    const route = deferred<{ duration: number }>(); state.directions.mockReturnValue(route.promise);
    const pending = dispatchCustomerLiveActivity(booking.id);
    await vi.waitFor(() => expect(state.directions).toHaveBeenCalled());
    vi.setSystemTime(now + 60_000); route.resolve({ duration: 300 }); await pending;
    expect(state.send.mock.calls[0][0].state).toMatchObject({ updatedAt: now / 1000, estimatedArrivalAt: now / 1000 + 300, staleAt: now / 1000 + 90 });
  });

  it.each(['completed', 'cancelled', 'refunded', 'refunded_partial'])('ends %s without looking up driver coordinates', async status => {
    state.rows = [[{ ...booking, status }], [{ ...booking, status }]];
    await dispatchCustomerLiveActivity(booking.id);
    expect(state.select).toHaveBeenCalledTimes(2); expect(state.directions).not.toHaveBeenCalled();
    expect(state.send.mock.calls[0][0]).toMatchObject({ end: true, state: { status, driverName: '', estimatedArrivalAt: null } });
  });

  it('retains transiently failed end deliveries for retry but removes APNs-expired tokens independently', async () => {
    state.rows = [[{ ...booking, status: 'completed' }], [{ ...booking, status: 'completed' }]];
    state.claim.mockResolvedValue([subscription, { ...subscription, activity_id: 'activity-b', push_token: 'expired-token' }, { ...subscription, activity_id: 'activity-c', push_token: 'rejected-promise' }]);
    state.send.mockResolvedValueOnce({ delivered: false, expired: false }).mockResolvedValueOnce({ delivered: false, expired: true }).mockRejectedValueOnce(new Error('provider unavailable'));
    await dispatchCustomerLiveActivity(booking.id);
    expect(state.send).toHaveBeenCalledTimes(3); expect(state.revoke).toHaveBeenCalledExactlyOnceWith('activity-b', 'expired-token');
  });

  it('ends an expired activity and removes it only after delivery', async () => {
    state.claim.mockResolvedValue([{ ...subscription, expires_at: new Date(now - 1) }]);
    await dispatchCustomerLiveActivity(booking.id);
    expect(state.send.mock.calls[0][0].end).toBe(true);
    expect(state.revoke).toHaveBeenCalledExactlyOnceWith(subscription.activity_id, subscription.push_token);
  });

  it('contains failures without exposing tokens, credentials or coordinates in logs', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.claim.mockRejectedValueOnce(new Error('secret token, private PEM, exact coordinates'));
    await dispatchCustomerLiveActivity(booking.id);
    expect(log).toHaveBeenCalledExactlyOnceWith('[customer-live-activity] update unavailable'); expect(state.send).not.toHaveBeenCalled();
  });
});
