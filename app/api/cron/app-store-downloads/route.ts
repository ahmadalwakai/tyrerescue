import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/security/cron-auth';
import { withCronMonitoring } from '@/lib/cron/monitor';
import { refreshAppStoreDownloads } from '@/lib/app-store/downloads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const headers = { 'Cache-Control': 'private, no-store' };

export const GET = withCronMonitoring('app-store-downloads', async (request: Request) => {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
  }
  try {
    const report = await refreshAppStoreDownloads();
    const ok = report.status === 'ready' || report.status === 'pending';
    return NextResponse.json({ ok, status: report.status, checkedAt: report.checkedAt }, {
      status: ok ? 200 : 503, headers,
    });
  } catch {
    return NextResponse.json({ error: 'App Store reports could not be refreshed.' }, { status: 503, headers });
  }
});
