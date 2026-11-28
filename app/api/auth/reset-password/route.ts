import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { consumePasswordReset, hashAccountToken } from '@/lib/auth/account-recovery';
import { checkRateLimit, getClientIp, RATE_LIMITS, logSecurityRejection, rateLimitedResponse } from '@/lib/security';

const resetPasswordSchema = z.object({
  token: z.string().min(1, 'Token is required').max(256),
  password: z
    .string()
    .max(72, 'Password must be no more than 72 characters')
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Password must contain an uppercase letter')
    .regex(/[a-z]/, 'Password must contain a lowercase letter')
    .regex(/[0-9]/, 'Password must contain a number')
    .refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password is too long. Use fewer characters.'),
});

export async function POST(request: NextRequest) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`forgotPassword:${ip}`, RATE_LIMITS.forgotPassword);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/auth/reset-password', status: 429, routeKey: 'forgotPassword' });
    return rateLimitedResponse(rl);
  }

  try {
    const body = await request.json();

    // Validate input
    const validation = resetPasswordSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    const { token, password } = validation.data;

    const passwordHash = await bcrypt.hash(password, 12);
    if (!await consumePasswordReset(hashAccountToken(token), passwordHash)) {
      return NextResponse.json(
        { error: 'Invalid or expired reset link. Please request a new one.' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Password reset successfully. You can now sign in with your new password.',
    });
  } catch {
    console.error('Reset password failed');
    return NextResponse.json(
      { error: 'Failed to reset password' },
      { status: 500 }
    );
  }
}
