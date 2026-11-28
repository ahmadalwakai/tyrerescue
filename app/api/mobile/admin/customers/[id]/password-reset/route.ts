import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getMobileAdminUser } from '@/app/api/mobile/admin/_lib';
import { CustomerManagementError } from '@/lib/admin/customer-management';
import { requestCustomerPasswordReset } from '@/lib/admin/customer-identity';
import { checkRateLimit, rateLimitedResponse } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' };
const input = z.object({ expectedUpdatedAt: z.iso.datetime().nullable() }).strict();

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const admin = await getMobileAdminUser(request);
    if (!admin || admin.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    const id = z.string().uuid().safeParse((await context.params).id);
    const parsed = input.safeParse(await request.json().catch(() => null));
    if (!id.success || !parsed.success) return NextResponse.json({ error: 'Reload the customer before requesting a password reset.' }, { status: 400, headers });
    for (const key of [`customer-password-reset:admin:${admin.id}`, `customer-password-reset:customer:${id.data}`]) {
      const limit = await checkRateLimit(key, { limit: 5, windowMs: 3_600_000 });
      if (!limit.ok) return rateLimitedResponse(limit);
    }
    return NextResponse.json(await requestCustomerPasswordReset(id.data, parsed.data.expectedUpdatedAt, admin.id, request), { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof CustomerManagementError ? error.message : 'Unable to send the password reset email. Please retry.' }, { status: error instanceof CustomerManagementError ? error.status : 503, headers });
  }
}
