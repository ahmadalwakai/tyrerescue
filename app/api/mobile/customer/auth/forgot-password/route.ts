import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { db } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { sendAccountPasswordReset } from '@/lib/auth/account-recovery';
import { checkRateLimit, getClientIp, RATE_LIMITS, logSecurityRejection } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

const SUCCESS_MESSAGE = 'If an account with that email exists, we have sent a password reset link.';

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`customer-forgot-password:${ip}`, RATE_LIMITS.forgotPassword);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/customer/auth/forgot-password', status: 429, routeKey: 'customer-forgot-password' });
    // Return success shape to prevent email enumeration — attacker cannot distinguish
    // a rate-limited response from a genuine "email not found" response.
    return NextResponse.json(
      { success: true, message: SUCCESS_MESSAGE },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds), 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const body = await request.json();
    const parsed = forgotPasswordSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ success: true, message: SUCCESS_MESSAGE });
    }

    const email = parsed.data.email.trim().toLowerCase();
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    // Staff and driver addresses get the link too, as the website's form already
    // does. Answering "sent" and sending nothing left them waiting for it.
    if (!user) {
      return NextResponse.json({ success: true, message: SUCCESS_MESSAGE });
    }

    await sendAccountPasswordReset(user);

    return NextResponse.json({ success: true, message: SUCCESS_MESSAGE });
  } catch {
    console.error('[mobile-customer:forgot-password] request failed');
    return NextResponse.json({ success: true, message: SUCCESS_MESSAGE });
  }
}
