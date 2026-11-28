import { NextResponse } from 'next/server';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { getBonlineCallCapabilities } from '@/lib/bonline/capabilities';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Authorization, Cookie' };

export async function GET(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) {
    const response = unauthorizedResponse();
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  }
  return NextResponse.json(getBonlineCallCapabilities(user.id), { headers });
}
