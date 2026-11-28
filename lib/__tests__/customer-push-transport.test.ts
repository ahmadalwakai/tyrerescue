import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCustomerPushReceipt, parseCustomerPushTicket, readCustomerExpoReceipts, sendCustomerExpoMessages } from '../notifications/customer-push-transport';
import type { CustomerExpoMessage } from '../notifications/customer-push-policy';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const message = { to: 'ExpoPushToken[synthetic]', title: 'Booking update', body: 'Test', data: {} } as CustomerExpoMessage;
const reply = (data: unknown) => Response.json({ data });

describe('customer Expo transport outcomes', () => {
  it.each([null, {}, { status: 'ok' }, { status: 'ok', id: '<token>' }, { status: 'unknown', id: 'id' }])('never accepts malformed ticket %j', ticket => {
    expect(parseCustomerPushTicket(ticket).state).toBe('retry');
  });
  it('retains only allowlisted error codes', () => {
    expect(parseCustomerPushTicket({ status: 'error', details: { error: 'DeviceNotRegistered' } })).toEqual({ state: 'rejected', code: 'DeviceNotRegistered' });
    expect(parseCustomerPushTicket({ status: 'error', details: { error: 'ExpoPushToken[secret]' } })).toEqual({ state: 'retry', code: 'ProviderError' });
  });
  it('preserves partial acceptance and missing positions', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply([{ status: 'ok', id: 'ticket-a' }, { status: 'error', details: { error: 'InvalidCredentials' } }])));
    expect(await sendCustomerExpoMessages([message, message, message])).toEqual([
      { state: 'accepted', ticketId: 'ticket-a' }, { state: 'rejected', code: 'InvalidCredentials' }, { state: 'retry', code: 'MalformedTicket' },
    ]);
  });
  it('batches 201 devices into 100/100/1 without changing recipient order', async () => {
    const batches: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const messages = JSON.parse(init.body); batches.push(messages.length);
      return reply(messages.map((item: { data: { id: number } }) => ({ status: 'ok', id: `ticket-${item.data.id}` })));
    }));
    const outcomes = await sendCustomerExpoMessages(Array.from({ length: 201 }, (_, id) => ({ ...message, data: { id } })));
    expect(batches).toEqual([100, 100, 1]); expect(outcomes[200]).toEqual({ state: 'accepted', ticketId: 'ticket-200' });
  });
  it.each([429, 500, 503])('retries transient HTTP %d', async status => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    expect(await sendCustomerExpoMessages([message])).toEqual([{ state: 'retry', code: `HTTP_${status}` }]);
  });
  it('rejects invalid credentials and accepts optional access-token authentication', async () => {
    vi.stubEnv('EXPO_ACCESS_TOKEN', 'isolated-test-credential');
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 401 })); vi.stubGlobal('fetch', fetcher);
    expect(await sendCustomerExpoMessages([message])).toEqual([{ state: 'rejected', code: 'HTTP_401' }]);
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer isolated-test-credential');
  });
  it('records network uncertainty without an immediate duplicate send', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('hidden token details')); vi.stubGlobal('fetch', fetcher);
    expect(await sendCustomerExpoMessages([message])).toEqual([{ state: 'retry', code: 'TransportError' }]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('distinguishes missing receipts from provider acceptance and permanent rejection', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ a: { status: 'ok' }, b: { status: 'error', details: { error: 'DeviceNotRegistered' } } })));
    expect(await readCustomerExpoReceipts(['a', 'b', 'c'])).toEqual([{ state: 'provider_accepted' }, { state: 'rejected', code: 'DeviceNotRegistered' }, { state: 'pending' }]);
    expect(parseCustomerPushReceipt({ status: 'ok' }).state).not.toBe('delivered');
  });
});
