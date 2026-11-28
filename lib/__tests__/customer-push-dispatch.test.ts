import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthorizedCustomerPushJob, CustomerPushJob } from '../notifications/customer-push-store';

const mocks = vi.hoisted(() => ({ claim: vi.fn(), authorize: vi.fn(), settle: vi.fn(), maintain: vi.fn(), send: vi.fn(), receipts: vi.fn(), badge: vi.fn() }));
vi.mock('../notifications/customer-push-store', () => ({ claimCustomerPushJobs: mocks.claim, authorizeCustomerPushJobs: mocks.authorize,
  settleCustomerPushJob: mocks.settle, maintainCustomerPushOutbox: mocks.maintain }));
vi.mock('../notifications/customer-push-transport', () => ({ sendCustomerExpoMessages: mocks.send, readCustomerExpoReceipts: mocks.receipts }));
vi.mock('../notifications/customer-notification-badge', () => ({ getCustomerPushBadge: mocks.badge }));
import { customerPushJobIsCurrent, dispatchCustomerPushOutbox } from '../notifications/customer-push-dispatch';

const now = Date.parse('2026-10-31T12:00:00Z');
function job(overrides: Partial<AuthorizedCustomerPushJob> = {}): AuthorizedCustomerPushJob {
  return { id: 'event-device', event_key: 'a'.repeat(64), booking_id: 'booking-a', push_token_id: 'token-a',
    recipient_user_id: 'customer-a', booking_owner_id: 'customer-a', subscription_id: null, expected_driver_id: 'driver-a', status_revision: 'revision-a',
    notification_status: 'en_route', payload: { bookingId: 'booking-a', status: 'en_route' }, state: 'pending',
    attempts: 1, receipt_attempts: 0, expires_at: new Date(now + 120_000), lease_token: 'lease-a', lease_until: new Date(now + 90_000), ticket_id: null, ticket_at: null,
    token: 'ExpoPushToken[isolated]', platform: 'ios', notification_version: 1, ref_number: 'TR-A', current_status: 'en_route', current_driver_id: 'driver-a',
    current_status_revision: 'revision-a', same_revision: true, customer_lat: 55.86, customer_lng: -4.25,
    driver_lat: 55.8601, driver_lng: -4.25, driver_location_at: new Date(now), ...overrides };
}
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); vi.setSystemTime(now); vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'true');
  mocks.claim.mockImplementation(async (state: string) => state === 'pending' ? [job()] : []);
  mocks.authorize.mockResolvedValue([job()]); mocks.badge.mockResolvedValue(3);
  mocks.send.mockImplementation(async (messages: unknown[]) => messages.map(() => ({ state: 'accepted', ticketId: 'ticket-a' })));
  mocks.receipts.mockResolvedValue([]);
  mocks.settle.mockImplementation(async (_job: CustomerPushJob, outcome: { state: string }) => outcome.state === 'accepted' ? 'receipt_pending' : outcome.state);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('customer push dispatch', () => {
  it('leaves the unmigrated database untouched when disabled', async () => {
    vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'false');
    expect((await dispatchCustomerPushOutbox()).claimed).toBe(0);
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.maintain).not.toHaveBeenCalled();
  });
  it('uses fresh unread badges and reauthorizes after obtaining them', async () => {
    const result = await dispatchCustomerPushOutbox('event-key');
    expect(result.relayAccepted).toBe(1);
    expect(mocks.authorize).toHaveBeenCalledTimes(2);
    expect(mocks.send.mock.calls[0][0][0]).toMatchObject({ badge: 3, sound: 'tyre_rescue_chime.wav', ttl: 120 });
  });
  it('omits an unavailable badge and calculates remaining TTL after the query', async () => {
    mocks.badge.mockImplementation(async () => { vi.setSystemTime(now + 20_000); throw new Error('unavailable'); });
    await dispatchCustomerPushOutbox('event-key');
    const sent = mocks.send.mock.calls[0][0][0]; expect(sent.badge).toBeUndefined(); expect(sent.ttl).toBe(100);
  });
  it('suppresses a device rebound while the badge was loading', async () => {
    mocks.authorize.mockResolvedValueOnce([job()]).mockResolvedValueOnce([]);
    const result = await dispatchCustomerPushOutbox('event-key');
    expect(result.suppressed).toBe(1); expect(mocks.send).toHaveBeenCalledWith([]);
  });
  it.each([{ current_status: 'completed' }, { same_revision: false }, { current_driver_id: 'replacement' }])('suppresses obsolete state %j', async overrides => {
    mocks.authorize.mockResolvedValue([job(overrides)]);
    expect((await dispatchCustomerPushOutbox('event-key')).suppressed).toBe(1);
    expect(mocks.send).toHaveBeenCalledWith([]);
  });
  it('validates nearby evidence against the original driver and fresh physical proximity', () => {
    const nearby = job({ notification_status: 'driver_nearby', payload: { bookingId: 'booking-a', status: 'driver_nearby', data: { driverId: 'driver-a' } } });
    expect(customerPushJobIsCurrent(nearby, now)).toBe(true);
    expect(customerPushJobIsCurrent({ ...nearby, current_driver_id: 'driver-b' }, now)).toBe(false);
    expect(customerPushJobIsCurrent({ ...nearby, driver_location_at: new Date(now - 100_000) }, now)).toBe(false);
    expect(customerPushJobIsCurrent({ ...nearby, driver_lat: 56.86 }, now)).toBe(false);
  });
  it('processes provider receipts separately without sending their messages again', async () => {
    const receipt = job({ state: 'receipt_pending', ticket_id: 'ticket-a', ticket_at: new Date(now - 300_000), expires_at: new Date(now - 1000) });
    mocks.claim.mockImplementation(async (state: string) => state === 'pending' ? [] : [receipt]); mocks.authorize.mockResolvedValue([]);
    mocks.receipts.mockResolvedValue([{ state: 'provider_accepted' }]);
    expect((await dispatchCustomerPushOutbox()).providerAccepted).toBe(1);
    expect(mocks.send).toHaveBeenCalledWith([]); expect(mocks.receipts).toHaveBeenCalledWith(['ticket-a']);
  });
});
