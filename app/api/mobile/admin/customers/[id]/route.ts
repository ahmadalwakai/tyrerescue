import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getMobileAdminUser } from '@/app/api/mobile/admin/_lib';
import { CustomerManagementError, customerProfilePatchSchema, readManagedCustomer, updateManagedCustomer } from '@/lib/admin/customer-management';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Authorization, Cookie' };
const idSchema = z.string().uuid();
type Context = { params: Promise<{ id: string }> };

function failure(error: unknown, message: string) {
  return error instanceof CustomerManagementError
    ? NextResponse.json({ error: error.message }, { status: error.status, headers })
    : NextResponse.json({ error: message }, { status: 503, headers });
}

export async function GET(request: Request, context: Context) {
  try {
    const admin = await getMobileAdminUser(request);
    if (!admin || admin.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    const id = idSchema.safeParse((await context.params).id);
    if (!id.success) return NextResponse.json({ error: 'Invalid customer id.' }, { status: 400, headers });
    return NextResponse.json(await readManagedCustomer(id.data), { headers });
  } catch (error) {
    return failure(error, 'Unable to load this customer. Please retry.');
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    const admin = await getMobileAdminUser(request);
    if (!admin || admin.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    const id = idSchema.safeParse((await context.params).id);
    if (!id.success) return NextResponse.json({ error: 'Invalid customer id.' }, { status: 400, headers });
    const parsed = customerProfilePatchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid customer details.' }, { status: 400, headers });
    return NextResponse.json(await updateManagedCustomer(id.data, parsed.data, admin.id, request), { headers });
  } catch (error) {
    return failure(error, 'Unable to save this customer. Please retry.');
  }
}
