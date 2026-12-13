import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { withCronMonitoring } from '@/lib/cron/monitor';
import { processBookingEscalations } from '@/lib/admin/booking-ownership';
import { processScheduledDriverReminders } from '@/lib/admin/scheduled-driver-reminders';
import { processUnacceptedAssignments } from '@/lib/admin/unaccepted-assignments';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export const GET = withCronMonitoring('admin-booking-operations', async (request: Request) => {
  if (!isAuthorizedCronRequest(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const now = new Date();
  const [escalations, reminders, unaccepted] = await Promise.allSettled([
    processBookingEscalations(now), processScheduledDriverReminders(now), processUnacceptedAssignments(now),
  ]);
  const failed = escalations.status === 'rejected' || reminders.status === 'rejected'
    || unaccepted.status === 'rejected';
  if (failed) console.error('[admin-booking-operations] notification processing unavailable');
  return NextResponse.json({
    ok: !failed,
    escalations: escalations.status === 'fulfilled' ? escalations.value : { unavailable: true },
    reminders: reminders.status === 'fulfilled' ? reminders.value : { unavailable: true },
    unaccepted: unaccepted.status === 'fulfilled' ? unaccepted.value : { unavailable: true },
  }, { status: failed ? 503 : 200 });
});
