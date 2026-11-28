import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), nearby: vi.fn() }));
vi.mock('../notifications/customer-push-dispatch', () => ({ dispatchCustomerPushOutbox: mocks.dispatch }));
vi.mock('../notifications/customer-nearby', () => ({ sweepCustomerNearbyNotifications: mocks.nearby }));
import { GET } from '../../app/api/cron/customer-push/route';
const request = (auth?: string) => new Request('https://isolated.invalid/api/cron/customer-push', { headers: auth ? { Authorization: auth } : {} });
beforeEach(() => { vi.resetAllMocks(); vi.stubEnv('CRON_SECRET', 'isolated-cron-secret'); vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'true'); mocks.dispatch.mockResolvedValue({ claimed: 2, relayAccepted: 1 }); });
afterEach(() => vi.unstubAllEnvs());
describe('customer notification cron boundary', () => {
  it('requires a configured matching credential', async () => {
    expect((await GET(request())).status).toBe(401); expect((await GET(request('Bearer wrong'))).status).toBe(401);
    vi.stubEnv('CRON_SECRET', ''); expect((await GET(request('Bearer undefined'))).status).toBe(401);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it('does not access the new queue before rollout is enabled', async () => {
    vi.stubEnv('CUSTOMER_PUSH_OUTBOX_ENABLED', 'false');
    expect(await (await GET(request('Bearer isolated-cron-secret'))).json()).toEqual({ enabled: false });
    expect(mocks.nearby).not.toHaveBeenCalled(); expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it('returns aggregate acceptance only, and a nearby outage does not stop retries', async () => {
    mocks.nearby.mockRejectedValue(new Error('Unavailable'));
    expect(await (await GET(request('Bearer isolated-cron-secret'))).json()).toEqual({ enabled: true, nearbyAvailable: false, claimed: 2, relayAccepted: 1 });
  });
  it('reports worker failure without exposing provider details', async () => {
    mocks.dispatch.mockRejectedValue(new Error('private provider detail'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await GET(request('Bearer isolated-cron-secret')); expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private'); spy.mockRestore();
  });
});
