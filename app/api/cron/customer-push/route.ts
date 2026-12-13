import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { withCronMonitoring } from '@/lib/cron/monitor';
import { customerPushOutboxEnabled } from '@/lib/notifications/customer-push-policy';
import { dispatchCustomerPushOutbox } from '@/lib/notifications/customer-push-dispatch';
import { sweepCustomerNearbyNotifications } from '@/lib/notifications/customer-nearby';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export const GET = withCronMonitoring('customer-push', async (request: Request) => {
  if (!isAuthorizedCronRequest(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!customerPushOutboxEnabled()) return NextResponse.json({ enabled: false });
  try {
    let nearbyAvailable = true;
    try { await sweepCustomerNearbyNotifications(); } catch { nearbyAvailable = false; }
    const result = await dispatchCustomerPushOutbox();
    return NextResponse.json({ enabled: true, nearbyAvailable, ...result });
  } catch {
    console.error('[customer-push] outbox processing unavailable');
    return NextResponse.json({ error: 'Notification processing unavailable.' }, { status: 503 });
  }
});
