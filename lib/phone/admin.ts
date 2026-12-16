import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getPhoneConfig, type PhoneConfig } from './config';

export type PhoneAdmin = { config: PhoneConfig; adminName: string };

/** Admins only, and only once the phone system is set up. Otherwise the response to send back. */
export async function requirePhoneAdmin(): Promise<PhoneAdmin | NextResponse> {
  const session = await auth();
  if (!session || session.user.role !== 'admin') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const config = getPhoneConfig();
  if (!config) return NextResponse.json({ error: 'The phone system is not set up yet.' }, { status: 503 });
  return { config, adminName: session.user.name ?? 'Admin' };
}
