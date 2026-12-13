import { NextResponse } from 'next/server';
import { withCronMonitoring } from '@/lib/cron/monitor';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { runStockWatchdog } from '@/lib/stock/stock-watchdog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const headers = { 'Cache-Control': 'private, no-store' };

/**
 * Vercel Cron, once a day (08:00 UTC, see vercel.json): compares the two
 * stock counters and the day's sales, and tells the admins once when
 * something does not add up. It reads stock and never changes it.
 *
 * The run waits for its own push before it answers, so nothing is left
 * running when the function is frozen. The full result is returned either
 * way. `?dryRun=1` runs the checks without saving or notifying anything.
 */
export const GET = withCronMonitoring('stock-watchdog', async (request: Request) => {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
  }

  const dryRun = new URL(request.url).searchParams.get('dryRun') === '1';
  try {
    const result = await runStockWatchdog({ dryRun });
    // A check that could not run is a failed run, with everything it did find.
    return NextResponse.json(result, { status: result.ok ? 200 : 500, headers });
  } catch (error) {
    console.error('[cron/stock-watchdog] failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ ok: false, error: 'Stock watchdog failed' }, { status: 500, headers });
  }
});
