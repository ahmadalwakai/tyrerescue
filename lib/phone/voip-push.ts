import { connect, type ClientHttp2Session } from 'node:http2';
import { importPKCS8, SignJWT } from 'jose';
import type { Department } from './ncco';
import type { AppDevice } from './store';

/**
 * Rings the Assisted Chat iPhones: a VoIP push straight to Apple (APNs). iOS
 * wakes the app, even when it is closed, and the app shows the call on the
 * full-screen call screen (CallKit). We send these ourselves with the team's
 * APNs key, so Vonage needs no push certificate of its own.
 */

export interface VoipPayload {
  /** "call": a customer is ringing. "test": the test button, nobody to talk to. */
  kind: 'call' | 'test';
  callId: string;
  /** What the call screen shows, e.g. "07911 123456". */
  caller: string;
  callerNumber: string | null;
  ringSeconds: number;
  /** What the caller pressed at the menu; the app shows it on the wheel. */
  department: Department | null;
}

export interface VoipResult {
  deviceId: string;
  delivered: boolean;
  /** Apple will never deliver to this token again. */
  dead: boolean;
  reason: string | null;
}

export interface VoipPusher {
  ring(devices: AppDevice[], payload: VoipPayload): Promise<VoipResult[]>;
}

interface ApnsKey {
  keyId: string;
  teamId: string;
  pem: string;
}

/** PHONE_APNS_* if set, else the customer app's key (an APNs key serves every app of the team). */
function apnsKey(env: NodeJS.ProcessEnv): ApnsKey | null {
  const pick = (prefix: string): ApnsKey | null => {
    const keyId = env[`${prefix}_KEY_ID`]?.trim();
    const teamId = env[`${prefix}_TEAM_ID`]?.trim();
    const pem = env[`${prefix}_PRIVATE_KEY`]?.replace(/\\n/g, '\n').trim();
    return keyId && teamId && pem ? { keyId, teamId, pem } : null;
  };
  return pick('PHONE_APNS') ?? pick('CUSTOMER_APNS');
}

export function voipPushConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return apnsKey(env) !== null;
}

const DEAD_REASONS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered', 'ExpiredToken']);
const TOKEN_PATTERN = /^[a-f0-9]{64,200}$/i;

let cachedJwt: { fingerprint: string; token: string; expiresAt: number } | null = null;

async function providerToken(key: ApnsKey): Promise<string> {
  const fingerprint = `${key.keyId}:${key.teamId}:${key.pem.length}`;
  if (cachedJwt?.fingerprint === fingerprint && cachedJwt.expiresAt > Date.now()) return cachedJwt.token;
  const signingKey = await importPKCS8(key.pem, 'ES256');
  const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: key.keyId })
    .setIssuer(key.teamId).setIssuedAt().sign(signingKey);
  // Apple accepts a provider token for an hour; renew well before.
  cachedJwt = { fingerprint, token, expiresAt: Date.now() + 40 * 60_000 };
  return token;
}

function send(session: ClientHttp2Session, headers: Record<string, string>, body: string): Promise<{ status: number; reason: string | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status: number, reason: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, reason });
    };
    const timer = setTimeout(() => finish(0, 'timeout'), 6000);
    const request = session.request({ ':method': 'POST', ...headers });
    let status = 0;
    let text = '';
    request.setEncoding('utf8');
    request.on('response', (responseHeaders) => { status = Number(responseHeaders[':status']); });
    request.on('data', (chunk: string) => { if (text.length < 2048) text += chunk; });
    request.on('error', () => finish(0, 'network'));
    request.on('end', () => {
      let reason: string | null = null;
      try { reason = (JSON.parse(text) as { reason?: string }).reason ?? null; } catch { reason = null; }
      finish(status, reason);
    });
    request.end(body);
  });
}

export function apnsVoipPusher(bundleId: string, env: NodeJS.ProcessEnv = process.env): VoipPusher | null {
  const key = apnsKey(env);
  if (!key) return null;
  return {
    async ring(devices, payload) {
      if (devices.length === 0) return [];
      const token = await providerToken(key);
      const nowSeconds = Math.floor(Date.now() / 1000);
      const body = JSON.stringify({
        trPhone: { v: 1, ...payload, sentAt: new Date().toISOString() },
      });
      const sessions = new Map<string, ClientHttp2Session>();
      const sessionFor = (environment: AppDevice['environment']) => {
        const host = environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
        let session = sessions.get(host);
        if (!session) {
          session = connect(host);
          session.on('error', () => undefined);
          sessions.set(host, session);
        }
        return session;
      };
      try {
        return await Promise.all(devices.map(async (device): Promise<VoipResult> => {
          if (!TOKEN_PATTERN.test(device.voipToken)) return { deviceId: device.id, delivered: false, dead: true, reason: 'BadDeviceToken' };
          const result = await send(sessionFor(device.environment), {
            ':path': `/3/device/${device.voipToken}`,
            authorization: `bearer ${token}`,
            'apns-topic': `${bundleId}.voip`,
            'apns-push-type': 'voip',
            'apns-priority': '10',
            // A ring that arrives after the caller stopped waiting is useless: Apple drops it.
            'apns-expiration': String(nowSeconds + payload.ringSeconds),
            'content-type': 'application/json',
          }, body);
          return {
            deviceId: device.id,
            delivered: result.status === 200,
            dead: result.status === 410 || (result.reason !== null && DEAD_REASONS.has(result.reason)),
            reason: result.status === 200 ? null : (result.reason ?? `HTTP ${result.status}`),
          };
        }));
      } finally {
        for (const session of sessions.values()) session.close();
      }
    },
  };
}
