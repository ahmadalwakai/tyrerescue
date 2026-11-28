import { NextResponse } from 'next/server';
import { getMobileAdminUser } from '@/app/api/mobile/admin/_lib';
import { readRegisteredCustomerSummary } from '@/lib/admin/customer-summary';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Authorization, Cookie' };

export async function GET(request: Request) {
  try {
    const user = await getMobileAdminUser(request);
    if (!user || user.role !== 'admin') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    }
    return NextResponse.json(await readRegisteredCustomerSummary(), { headers });
  } catch {
    return NextResponse.json(
      { error: 'Unable to load registered customer counts. Please retry.' },
      { status: 503, headers },
    );
  }
}
