import { after, NextResponse } from 'next/server';
import { getMobileAdminUser } from '@/app/api/mobile/admin/_lib';
import { readAppStoreDownloadSummary, refreshAppStoreDownloads } from '@/lib/app-store/downloads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization' };

export async function GET(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
  const { summary, needsRefresh } = await readAppStoreDownloadSummary();
  if (needsRefresh) after(async () => { await refreshAppStoreDownloads(); });
  return NextResponse.json(summary, { headers });
}
