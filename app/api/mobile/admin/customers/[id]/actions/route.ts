import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getMobileAdminUser } from '@/app/api/mobile/admin/_lib';
import { CustomerManagementError } from '@/lib/admin/customer-management';
import { customerSecurityActionSchema, executeCustomerSecurityAction } from '@/lib/admin/customer-security-actions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Authorization, Cookie' };
const idSchema = z.string().uuid();

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const admin = await getMobileAdminUser(request);
    if (!admin || admin.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    const id = idSchema.safeParse((await context.params).id);
    if (!id.success) return NextResponse.json({ error: 'Invalid customer id.' }, { status: 400, headers });
    const input = customerSecurityActionSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return NextResponse.json({ error: input.error.issues[0]?.message ?? 'Invalid customer action.' }, { status: 400, headers });
    return NextResponse.json(await executeCustomerSecurityAction(id.data, input.data, admin.id, request), { headers });
  } catch (error) {
    return error instanceof CustomerManagementError
      ? NextResponse.json({ error: error.message }, { status: error.status, headers })
      : NextResponse.json({ error: 'Unable to update customer access. Please retry.' }, { status: 503, headers });
  }
}
