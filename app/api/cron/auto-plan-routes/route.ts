import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { runNightlyAutoPlan } from '@/lib/routes/auto-plan';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Every evening (18:00 UTC, see vercel.json): when an admin has switched automatic
// planning on, drafts tomorrow's routes and tells the admins. Off by default.
export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    return NextResponse.json(await runNightlyAutoPlan());
  } catch (error) {
    console.error('[cron/auto-plan-routes]', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Auto-plan failed' }, { status: 500 });
  }
}
