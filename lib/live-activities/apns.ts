import { connect } from 'node:http2';
import { importPKCS8, SignJWT } from 'jose';
import { customerLiveActivityPayload, type CustomerLiveActivityState } from './state';

export function customerLiveActivitiesConfigured() {
  return process.env.CUSTOMER_LIVE_ACTIVITIES_ENABLED === 'true'
    && Boolean(process.env.CUSTOMER_APNS_KEY_ID && process.env.CUSTOMER_APNS_TEAM_ID && process.env.CUSTOMER_APNS_PRIVATE_KEY);
}

let cached: { fingerprint: string; token: string; expiresAt: number } | null = null;
async function authorizationToken() {
  const keyId = process.env.CUSTOMER_APNS_KEY_ID!;
  const teamId = process.env.CUSTOMER_APNS_TEAM_ID!;
  const pem = process.env.CUSTOMER_APNS_PRIVATE_KEY!.replace(/\\n/g, '\n');
  const fingerprint = `${keyId}:${teamId}:${pem}`;
  if (cached?.fingerprint === fingerprint && cached.expiresAt > Date.now()) return cached.token;
  const key = await importPKCS8(pem, 'ES256');
  const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: keyId }).setIssuer(teamId).setIssuedAt().sign(key);
  cached = { fingerprint, token, expiresAt: Date.now() + 45 * 60_000 };
  return token;
}

/** ActivityKit uses its per-activity APNs token, not the Expo notification token. */
export async function sendCustomerLiveActivity(input: {
  pushToken: string; environment: 'production' | 'sandbox'; state: CustomerLiveActivityState; end?: boolean;
}): Promise<{ delivered: boolean; expired: boolean }> {
  if (!customerLiveActivitiesConfigured()) return { delivered: false, expired: false };
  if (!/^[a-f0-9]{64,512}$/i.test(input.pushToken)) return { delivered: false, expired: true };
  const token = await authorizationToken();
  const topic = 'uk.tyrerescue.customer.push-type.liveactivity';
  const host = input.environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  return new Promise((resolve) => {
    const client = connect(host);
    let settled = false;
    const finish = (delivered: boolean, expired = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      resolve({ delivered, expired });
    };
    const timer = setTimeout(() => finish(false), 6000);
    client.on('error', () => finish(false));
    const request = client.request({
      ':method': 'POST', ':path': `/3/device/${input.pushToken}`,
      authorization: `bearer ${token}`, 'apns-topic': topic, 'apns-push-type': 'liveactivity',
      'apns-priority': input.end ? '10' : '5', 'apns-expiration': String(input.state.staleAt),
      'content-type': 'application/json',
    });
    let status = 0;
    let body = '';
    request.setEncoding('utf8');
    request.on('response', headers => { status = Number(headers[':status']); });
    request.on('data', chunk => { if (body.length < 2048) body += chunk; });
    request.on('error', () => finish(false));
    request.on('end', () => {
      let reason = '';
      try { reason = JSON.parse(body).reason ?? ''; } catch { /* Non-JSON provider failure. */ }
      finish(status === 200, status === 410 || ['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered'].includes(reason));
    });
    request.end(JSON.stringify(customerLiveActivityPayload(input.state, input.end)));
  });
}
