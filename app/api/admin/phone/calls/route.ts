import { NextResponse } from 'next/server';
import { requirePhoneAdmin } from '@/lib/phone/admin';
import { getPhoneConfig } from '@/lib/phone/config';
import { sweepLater } from '@/lib/phone/webhook';
import { activeAnsweredCalls, listCalls, ringingCalls, type CallFilter } from '@/lib/phone/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FILTERS = new Set<CallFilter>(['all', 'missed', 'voicemail', 'answered', 'outbound']);

/** The call log, plus the calls ringing and in progress right now. */
export async function GET(request: Request) {
  const admin = await requirePhoneAdmin();
  if (admin instanceof NextResponse) return admin;
  const value = new URL(request.url).searchParams.get('filter') as CallFilter | null;
  const filter = value && FILTERS.has(value) ? value : 'all';
  const [calls, ringing, active] = await Promise.all([listCalls(filter, 60), ringingCalls(), activeAnsweredCalls()]);
  // While someone watches the panel, stuck calls are put right within seconds, not the minute the cron takes.
  const config = getPhoneConfig();
  if (config) sweepLater(config);
  return NextResponse.json({ calls, ringing, active }, { headers: { 'Cache-Control': 'no-store' } });
}
