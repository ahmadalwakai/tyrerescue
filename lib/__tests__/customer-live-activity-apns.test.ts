// Synthetic EC signing key and an in-memory HTTP/2 peer; never contacts Apple.
import { generateKeyPairSync } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ status: 200, body: '', mode: 'response' as 'response' | 'connection-error' | 'request-error' | 'timeout',
  connect: vi.fn(), calls: [] as { host: string; headers: Record<string, string>; payload: string; destroyed: boolean; client: EventEmitter; stream: EventEmitter }[] }));
vi.mock('node:http2', async () => {
  const { EventEmitter } = await import('node:events');
  return { connect: state.connect.mockImplementation((host: string) => {
    const record = { host, headers: {} as Record<string, string>, payload: '', destroyed: false, client: new EventEmitter(), stream: new EventEmitter() };
    state.calls.push(record);
    const stream = Object.assign(record.stream, { setEncoding: vi.fn(), end(payload: string) {
      record.payload = payload;
      queueMicrotask(() => {
        if (state.mode === 'timeout') return;
        if (state.mode === 'connection-error') { record.client.emit('error', new Error('synthetic transport details')); return; }
        if (state.mode === 'request-error') { record.stream.emit('error', new Error('synthetic request details')); return; }
        record.stream.emit('response', { ':status': state.status });
        if (state.body) record.stream.emit('data', state.body);
        record.stream.emit('end');
      });
    } });
    return Object.assign(record.client, { request(headers: Record<string, string>) { record.headers = headers; return stream; },
      destroy() { record.destroyed = true; } });
  }) };
});

import { customerLiveActivitiesConfigured, sendCustomerLiveActivity } from '@/lib/live-activities/apns';
import type { CustomerLiveActivityState } from '@/lib/live-activities/state';

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pushToken = 'a1'.repeat(32);
const content: CustomerLiveActivityState = { status: 'en_route', driverName: 'Alice', estimatedArrivalAt: 1793448600, updatedAt: 1793448300, staleAt: 1793448390 };

beforeEach(() => {
  state.status = 200; state.body = ''; state.mode = 'response'; state.calls = []; state.connect.mockClear();
  vi.stubEnv('CUSTOMER_LIVE_ACTIVITIES_ENABLED', 'true'); vi.stubEnv('CUSTOMER_APNS_KEY_ID', 'SYNTHETICKEY');
  vi.stubEnv('CUSTOMER_APNS_TEAM_ID', 'SYNTHETICTEAM'); vi.stubEnv('CUSTOMER_APNS_PRIVATE_KEY', privateKey.replace(/\n/g, '\\n'));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('ActivityKit APNs delivery', () => {
  it('signs an ES256 provider JWT and sends an update to the activity token with the app topic', async () => {
    expect(await sendCustomerLiveActivity({ pushToken, environment: 'production', state: content })).toEqual({ delivered: true, expired: false });
    const sent = state.calls[0];
    expect(sent.host).toBe('https://api.push.apple.com');
    expect(sent.headers).toMatchObject({ ':method': 'POST', ':path': `/3/device/${pushToken}`,
      'apns-topic': 'uk.tyrerescue.customer.push-type.liveactivity', 'apns-push-type': 'liveactivity',
      'apns-priority': '5', 'apns-expiration': String(content.staleAt), 'content-type': 'application/json' });
    const token = sent.headers.authorization.replace(/^bearer /, '');
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'ES256', kid: 'SYNTHETICKEY' });
    const { payload } = await jwtVerify(token, keys.publicKey, { algorithms: ['ES256'], issuer: 'SYNTHETICTEAM' });
    expect(payload.iat).toBeTypeOf('number');
    expect(JSON.parse(sent.payload)).toEqual({ aps: { timestamp: content.updatedAt, event: 'update', 'content-state': content, 'stale-date': content.staleAt } });
    expect(sent.payload).not.toContain(pushToken); expect(sent.payload).not.toContain('PRIVATE KEY'); expect(sent.destroyed).toBe(true);
  });

  it('uses the sandbox gateway and urgent end payload with a dismissal time', async () => {
    const finished = { ...content, status: 'completed', driverName: '', estimatedArrivalAt: null };
    await sendCustomerLiveActivity({ pushToken, environment: 'sandbox', state: finished, end: true });
    expect(state.calls[0].host).toBe('https://api.sandbox.push.apple.com');
    expect(state.calls[0].headers['apns-priority']).toBe('10');
    expect(JSON.parse(state.calls[0].payload)).toEqual({ aps: { timestamp: finished.updatedAt, event: 'end', 'content-state': finished, 'dismissal-date': finished.updatedAt + 60 } });
  });

  it('is disabled unless the feature and all signing settings are present', async () => {
    for (const name of ['CUSTOMER_LIVE_ACTIVITIES_ENABLED', 'CUSTOMER_APNS_KEY_ID', 'CUSTOMER_APNS_TEAM_ID', 'CUSTOMER_APNS_PRIVATE_KEY']) {
      const previous = process.env[name]; vi.stubEnv(name, '');
      expect(customerLiveActivitiesConfigured()).toBe(false);
      expect(await sendCustomerLiveActivity({ pushToken, environment: 'production', state: content })).toEqual({ delivered: false, expired: false });
      vi.stubEnv(name, previous);
    }
    expect(state.connect).not.toHaveBeenCalled();
  });

  it.each(['ExpoPushToken[synthetic]', 'aa', 'zz'.repeat(32)])('rejects a non-ActivityKit token without contacting APNs: %s', async token => {
    expect(await sendCustomerLiveActivity({ pushToken: token, environment: 'production', state: content })).toEqual({ delivered: false, expired: true });
    expect(state.connect).not.toHaveBeenCalled();
  });

  it.each([[410, 'Unregistered'], [400, 'BadDeviceToken'], [400, 'DeviceTokenNotForTopic']] as const)('expires unusable tokens after HTTP %s %s', async (status, reason) => {
    state.status = status; state.body = JSON.stringify({ reason });
    expect(await sendCustomerLiveActivity({ pushToken, environment: 'production', state: content })).toEqual({ delivered: false, expired: true });
  });

  it.each([[429, 'TooManyRequests'], [500, 'InternalServerError'], [503, 'ServiceUnavailable'], [403, 'ExpiredProviderToken']] as const)('keeps tokens on retryable/provider HTTP %s %s', async (status, reason) => {
    state.status = status; state.body = JSON.stringify({ reason });
    expect(await sendCustomerLiveActivity({ pushToken, environment: 'production', state: content })).toEqual({ delivered: false, expired: false });
  });

  it.each(['connection-error', 'request-error'] as const)('handles %s without leaking provider tokens or transport details to logs', async mode => {
    state.mode = mode;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await sendCustomerLiveActivity({ pushToken, environment: 'production', state: content })).toEqual({ delivered: false, expired: false });
    expect(error).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(state.calls[0].destroyed).toBe(true);
  });

  it('bounds a stalled APNs request and destroys the HTTP/2 session', async () => {
    vi.useFakeTimers(); state.mode = 'timeout';
    const pending = sendCustomerLiveActivity({ pushToken, environment: 'production', state: content });
    await vi.waitFor(() => expect(state.calls).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(6000);
    expect(await pending).toEqual({ delivered: false, expired: false });
    expect(state.calls[0].destroyed).toBe(true);
  });
});
