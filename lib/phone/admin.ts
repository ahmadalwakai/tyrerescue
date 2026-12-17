import { NextResponse } from 'next/server';
import { getMobileAdminUser } from '@/app/api/mobile/admin/_lib';
import { auth } from '@/lib/auth';
import { getPhoneConfig, type PhoneConfig } from './config';

export type PhoneAdmin = { config: PhoneConfig; adminName: string; userId: string };

/** Admins only, and only once the phone system is set up. Otherwise the response to send back. */
export async function requirePhoneAdmin(): Promise<PhoneAdmin | NextResponse> {
  const session = await auth();
  if (!session || session.user.role !== 'admin') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const config = getPhoneConfig();
  if (!config) return NextResponse.json({ error: 'The phone system is not set up yet.' }, { status: 503 });
  return { config, adminName: session.user.name ?? 'Admin', userId: session.user.id };
}

const APP_HEADERS = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Authorization, Cookie' };

export function appJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: APP_HEADERS });
}

/** The Assisted Chat app: a signed-in admin, once the phone system is set up. */
export async function requirePhoneAppAdmin(request: Request): Promise<PhoneAdmin | NextResponse> {
  const user = await getMobileAdminUser(request);
  if (!user) return appJson({ error: 'Unauthorized' }, 401);
  const config = getPhoneConfig();
  if (!config) return appJson({ error: 'The phone system is not set up yet.' }, 503);
  return { config, adminName: user.name ?? 'Admin', userId: user.id };
}
