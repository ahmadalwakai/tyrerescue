import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { registerAppDevice, removeAppDevice } from '@/lib/phone/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TOKEN = /^[a-f0-9]{64,200}$/i;

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

const text = (value: unknown, max: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);

/** This iPhone rings for calls to the phone line, for the admin signed in on it. */
export async function POST(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const body = await readBody(request);
  const voipToken = typeof body.voipToken === 'string' ? body.voipToken.trim().toLowerCase() : '';
  if (!TOKEN.test(voipToken)) return appJson({ error: 'voipToken must be the hex PushKit token.' }, 400);
  if (body.environment !== 'production' && body.environment !== 'sandbox') {
    return appJson({ error: 'environment must be production or sandbox.' }, 400);
  }
  await registerAppDevice({
    userId: admin.userId, voipToken, environment: body.environment,
    deviceName: text(body.deviceName, 80), appVersion: text(body.appVersion, 32),
  });
  return appJson({ ok: true });
}

/** Signed out on this iPhone: it stops ringing. */
export async function DELETE(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const body = await readBody(request);
  const voipToken = typeof body.voipToken === 'string' ? body.voipToken.trim().toLowerCase() : '';
  if (!TOKEN.test(voipToken)) return appJson({ error: 'voipToken must be the hex PushKit token.' }, 400);
  return appJson({ ok: true, removed: await removeAppDevice(admin.userId, voipToken) });
}
