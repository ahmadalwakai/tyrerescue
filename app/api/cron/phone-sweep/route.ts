import { NextResponse } from 'next/server';
import { withCronMonitoring } from '@/lib/cron/monitor';
import { getPhoneConfig } from '@/lib/phone/config';
import { sweepStuckCalls } from '@/lib/phone/flow';
import { withReceptionistSwitch } from '@/lib/phone/receptionist-switch';
import { productionDeps } from '@/lib/phone/webhook';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Every minute: a caller left ringing, stuck in voicemail or alone on an
 * answered call (a lost webhook, a failed Vonage request) is put right.
 */
export const GET = withCronMonitoring('phone-sweep', async (request: Request) => {
  if (!isAuthorizedCronRequest(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const config = getPhoneConfig();
  if (!config) return NextResponse.json({ ok: true, skipped: 'phone system not set up' });
  const result = await sweepStuckCalls(productionDeps(await withReceptionistSwitch(config)));
  return NextResponse.json({ ok: true, ...result });
});
