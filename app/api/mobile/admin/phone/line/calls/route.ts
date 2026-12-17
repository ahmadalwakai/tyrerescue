import { NextResponse } from 'next/server';
import { appJson, requirePhoneAppAdmin } from '@/lib/phone/admin';
import { activeAnsweredCalls, listCalls, ringingCalls, type CallFilter } from '@/lib/phone/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FILTERS = new Set<CallFilter>(['all', 'missed', 'voicemail', 'answered', 'outbound']);

/** The phone line's call log for the app, plus what is ringing and in progress now. */
export async function GET(request: Request) {
  const admin = await requirePhoneAppAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const value = new URL(request.url).searchParams.get('filter') as CallFilter | null;
  const filter = value && FILTERS.has(value) ? value : 'all';
  const [calls, ringing, active] = await Promise.all([listCalls(filter, 40), ringingCalls(), activeAnsweredCalls()]);
  return appJson({ calls, ringing, active });
}
