import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { withCronMonitoring } from '@/lib/cron/monitor';
import { customerLiveActivitiesConfigured } from '@/lib/live-activities/apns';
import { dispatchCustomerLiveActivity } from '@/lib/live-activities/dispatch';
import { dueCustomerLiveActivityBookings } from '@/lib/live-activities/store';

export const runtime = 'nodejs';
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export const GET = withCronMonitoring('customer-live-activities', async (request: Request) => {
  if (!isAuthorizedCronRequest(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!customerLiveActivitiesConfigured()) return NextResponse.json({ enabled: false });
  try {
    const ids = await dueCustomerLiveActivityBookings();
    // Bounded concurrency and per-activity throttling keep provider calls predictable.
    for (let offset = 0; offset < ids.length; offset += 4) {
      await Promise.allSettled(ids.slice(offset, offset + 4).map(dispatchCustomerLiveActivity));
    }
    return NextResponse.json({ processed: ids.length });
  } catch { return NextResponse.json({ error: 'Live Activity updates unavailable.' }, { status: 503 }); }
});
