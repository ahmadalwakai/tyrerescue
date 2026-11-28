import { NextResponse } from 'next/server';
import { getMobileAdminUser } from '@/app/api/mobile/admin/_lib';
import { customerListQuerySchema, listManagedCustomers } from '@/lib/admin/customer-management';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Authorization, Cookie' };

export async function GET(request: Request) {
  try {
    const admin = await getMobileAdminUser(request);
    if (!admin || admin.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    const params = new URL(request.url).searchParams;
    const parsed = customerListQuerySchema.safeParse({
      search: params.get('search') ?? undefined,
      verification: params.get('verification') ?? undefined,
      status: params.get('status') ?? undefined,
      page: params.get('page') ?? undefined,
      perPage: params.get('perPage') ?? undefined,
    });
    if (!parsed.success) return NextResponse.json({ error: 'Invalid customer search or page.' }, { status: 400, headers });
    return NextResponse.json(await listManagedCustomers(parsed.data), { headers });
  } catch {
    return NextResponse.json({ error: 'Unable to load customers. Please retry.' }, { status: 503, headers });
  }
}
