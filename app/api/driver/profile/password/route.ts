import { NextResponse } from 'next/server';
import { requireDriverMobile, hashPassword, verifyPassword } from '@/lib/auth';
import { db, users } from '@/lib/db';
import { eq } from 'drizzle-orm';
import { driverDeviceSessionIdFromToken } from '@/lib/auth/driver-device-sessions';
import { replaceStaffPassword } from '@/lib/auth/staff-access';

export async function POST(request: Request) {
  try {
    const { user } = await requireDriverMobile(request);
    const session = { user };
    const { currentPassword, newPassword } = await request.json();

    // Validate inputs
    if (!currentPassword || typeof currentPassword !== 'string') {
      return NextResponse.json(
        { error: 'Current password is required' },
        { status: 400 }
      );
    }

    if (!newPassword || typeof newPassword !== 'string') {
      return NextResponse.json(
        { error: 'New password is required' },
        { status: 400 }
      );
    }

    if (newPassword.length < 8) {
      return NextResponse.json(
        { error: 'New password must be at least 8 characters' },
        { status: 400 }
      );
    }

    // Get current user's password hash
    const [dbUser] = await db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, session.user.id))
      .limit(1);

    if (!dbUser) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    if (!dbUser.passwordHash) {
      return NextResponse.json(
        { error: 'Account uses Google sign-in. Password cannot be changed here.' },
        { status: 400 }
      );
    }

    // Verify current password
    const isValidPassword = await verifyPassword(currentPassword, dbUser.passwordHash);
    if (!isValidPassword) {
      return NextResponse.json(
        { error: 'Current password is incorrect' },
        { status: 400 }
      );
    }

    // Hash new password
    const newPasswordHash = await hashPassword(newPassword);

    // Store it and sign every other device and browser out in one step. The
    // app's own device session (already verified above) stays signed in.
    const authorization = request.headers.get('authorization');
    const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    const keepDriverSessionId = bearer ? driverDeviceSessionIdFromToken(bearer) : null;
    const changed = await replaceStaffPassword({ userId: session.user.id, role: 'driver',
      previousHash: dbUser.passwordHash, newHash: newPasswordHash, keepDriverSessionId });
    if (!changed) {
      return NextResponse.json(
        { error: 'Your password was changed elsewhere. Please sign in again.' },
        { status: 409 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Password changed successfully',
      signInAgain: !keepDriverSessionId,
    });
  } catch (error) {
    console.error('Error changing password:', error);
    if (error instanceof Error && error.message.includes('Forbidden')) {
      return NextResponse.json(
        { error: 'Driver access required' },
        { status: 403 }
      );
    }
    return NextResponse.json(
      { error: 'Failed to change password' },
      { status: 500 }
    );
  }
}
