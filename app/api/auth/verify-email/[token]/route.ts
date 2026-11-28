import { NextRequest, NextResponse } from 'next/server';
import { consumeEmailVerification, hashAccountToken } from '@/lib/auth/account-recovery';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await params;

    if (!token || token.length > 256 || !await consumeEmailVerification(hashAccountToken(token))) {
      return NextResponse.json(
        { error: 'Invalid or expired verification link.' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Email verified successfully.',
    });
  } catch {
    console.error('Email verification failed');
    return NextResponse.json(
      { error: 'Failed to verify email' },
      { status: 500 }
    );
  }
}
