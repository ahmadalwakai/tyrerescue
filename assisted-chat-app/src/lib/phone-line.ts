import { AppState } from 'react-native';
import { TrPhone } from '../../modules/tr-phone';
import { readAdminDeviceMetadata } from './admin-device-metadata';
import { isCentralAdminApiBaseUrl } from './api';

/**
 * The phone line on this iPhone: the website rings it like a real call.
 *
 * While an admin is signed in to the Tyre Rescue service, the native side
 * keeps their session (to answer even when the app was closed) and the
 * website keeps this iPhone's VoIP token (to ring it). Signing out removes
 * both, so the iPhone stops ringing. An iPhone without the microphone does
 * not ring: the admin would answer and the customer would hear nothing.
 */

export const PHONE_LINE_DEVICE_PATH = '/api/mobile/admin/phone/line/device';
const REQUEST_TIMEOUT_MS = 10_000;

interface LineSession {
  token: string;
  apiBaseUrl: string;
}

let current: LineSession | null = null;
/** The session, token and VoIP token last registered, so nothing is sent twice. */
let registeredKey: string | null = null;
/** Taken off the line for want of the microphone, so that is not sent twice either. */
let removedKey: string | null = null;
/** Registrations run one at a time; signing out waits for the one under way. */
let queue: Promise<void> = Promise.resolve();
let listening = false;

export function phoneLineAvailable(): boolean {
  return TrPhone !== null;
}

async function send(session: LineSession, method: 'POST' | 'DELETE', body: Record<string, unknown>): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${session.apiBaseUrl}${PHONE_LINE_DEVICE_PATH}`, {
      method,
      headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function register(): Promise<void> {
  queue = queue.then(registerNow, registerNow);
  return queue;
}

async function registerNow(): Promise<void> {
  const session = current;
  const voipToken = (await TrPhone?.getVoipToken().catch(() => null)) ?? null;
  if (!TrPhone || !session || !voipToken || current !== session) return;
  const key = `${session.apiBaseUrl}|${session.token}|${voipToken}`;
  if (registeredKey === key) return;
  // Asks once; after that iOS answers at once with what the admin chose.
  const microphone = await TrPhone.requestMicrophone().catch(() => false);
  if (current !== session) return;
  if (!microphone) {
    registeredKey = null;
    if (removedKey !== key) {
      removedKey = key;
      await send(session, 'DELETE', { voipToken });
    }
    return;
  }
  removedKey = null;
  registeredKey = key;
  const metadata = readAdminDeviceMetadata();
  const ok = await send(session, 'POST', {
    voipToken,
    environment: TrPhone.pushEnvironment(),
    deviceName: metadata.deviceName,
    appVersion: metadata.appVersion,
  });
  // Not set up on the website yet, or offline: try again next time the app opens.
  if (!ok && registeredKey === key) registeredKey = null;
}

function listen(): void {
  if (listening || !TrPhone) return;
  listening = true;
  TrPhone.addListener('onVoipToken', () => {
    registeredKey = null;
    void register();
  });
  AppState.addEventListener('change', (state) => {
    if (state === 'active') void register();
  });
}

/** Follows the signed-in admin: called whenever the session changes. */
export function syncPhoneLineSession(session: LineSession | null): void {
  if (!TrPhone) return;
  const apiBaseUrl = session?.apiBaseUrl.replace(/\/+$/, '') ?? '';
  if (!session || !session.token || !isCentralAdminApiBaseUrl(apiBaseUrl)) {
    current = null;
    registeredKey = null;
    TrPhone.clearCredentials();
    return;
  }
  const next = { token: session.token, apiBaseUrl };
  if (current?.token !== next.token || current.apiBaseUrl !== next.apiBaseUrl) {
    current = next;
    TrPhone.setCredentials(next.apiBaseUrl, next.token);
  }
  listen();
  void register();
}

/** Signing out: this iPhone stops ringing for calls. */
export async function forgetPhoneLineDevice(): Promise<void> {
  if (!TrPhone) return;
  const session = current;
  current = null;
  registeredKey = null;
  removedKey = null;
  TrPhone.clearCredentials();
  // A registration already on its way must not land after the removal.
  await queue.catch(() => undefined);
  const voipToken = await TrPhone.getVoipToken().catch(() => null);
  if (session && voipToken) await send(session, 'DELETE', { voipToken });
}
