import { NextResponse } from 'next/server';
import { z } from 'zod';
import { hashAccountToken } from '@/lib/auth/account-recovery';
import { completeCustomerEmailChange } from '@/lib/admin/customer-identity';
import { checkRateLimit, getClientIp, rateLimitedResponse } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

// Visiting the email link never changes identity: the customer must submit it.
export async function POST(request: Request) {
  const limit = await checkRateLimit(`customer-email-confirm:${getClientIp(request)}`, { limit: 10, windowMs: 900_000 });
  if (!limit.ok) return rateLimitedResponse(limit);
  try {
    const parsed = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict().safeParse(await request.json().catch(() => null));
    if (!parsed.success || !await completeCustomerEmailChange(hashAccountToken(parsed.data.token))) {
      return NextResponse.json({ error: 'This link is invalid, expired, or no longer matches the account. Ask for a new email change request.' }, { status: 400, headers });
    }
    return NextResponse.json({ success: true, message: 'Email changed. All previous sessions and sign-in methods have been removed. Use Forgot password with your new email to set a password.' }, { headers });
  } catch {
    return NextResponse.json({ error: 'Unable to confirm this email change. The address may already be in use. Please request a new link.' }, { status: 409, headers });
  }
}
