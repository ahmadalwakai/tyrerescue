import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getMobileAdminUser } from '@/app/api/mobile/admin/_lib';
import { CustomerManagementError } from '@/lib/admin/customer-management';
import { requestCustomerEmailChange } from '@/lib/admin/customer-identity';
import { checkRateLimit, rateLimitedResponse } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' };
const input = z.object({ email: z.string().trim().toLowerCase().email().max(255), expectedUpdatedAt: z.iso.datetime().nullable() }).strict();

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const admin = await getMobileAdminUser(request);
    if (!admin || admin.role !== 'admin') return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    const id = z.string().uuid().safeParse((await context.params).id);
    const parsed = input.safeParse(await request.json().catch(() => null));
    if (!id.success || !parsed.success) return NextResponse.json({ error: 'Enter a valid new email and reload the current account details.' }, { status: 400, headers });
    for (const key of [`customer-email-change:admin:${admin.id}`, `customer-email-change:customer:${id.data}`]) {
      const limit = await checkRateLimit(key, { limit: 5, windowMs: 3_600_000 });
      if (!limit.ok) return rateLimitedResponse(limit);
    }
    return NextResponse.json(await requestCustomerEmailChange(id.data, parsed.data.email, parsed.data.expectedUpdatedAt, admin.id, request), { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof CustomerManagementError ? error.message : 'Unable to request the email change. Reload the customer and retry.' }, { status: error instanceof CustomerManagementError ? error.status : 503, headers });
  }
}
