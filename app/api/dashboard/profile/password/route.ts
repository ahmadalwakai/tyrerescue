import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { db } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { isStaffRole, replaceStaffPassword } from '@/lib/auth/staff-access';

const passwordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
});

export async function POST(request: Request) {
  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json();
  const parsed = passwordSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const [user] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, session.user.id))
    .limit(1);

  if (!user) {
    return NextResponse.json({ error: 'User not found' }, { status: 404 });
  }

  if (!user.passwordHash) {
    return NextResponse.json({ error: 'Account uses Google sign-in. Password cannot be changed here.' }, { status: 400 });
  }

  const isValid = await bcrypt.compare(parsed.data.currentPassword, user.passwordHash);
  if (!isValid) {
    return NextResponse.json({ error: 'Current password is incorrect' }, { status: 400 });
  }

  const hash = await bcrypt.hash(parsed.data.newPassword, 12);

  // Staff: store it and end every session (this browser included) in one
  // step, so a stolen device or forgotten browser cannot stay signed in.
  if (isStaffRole(session.user.role)) {
    const changed = await replaceStaffPassword({ userId: session.user.id, role: session.user.role,
      previousHash: user.passwordHash, newHash: hash });
    if (!changed) {
      return NextResponse.json({ error: 'Your password was changed elsewhere. Please sign in again.' }, { status: 409 });
    }
    return NextResponse.json({ success: true, signInAgain: true });
  }

  await db
    .update(users)
    .set({ passwordHash: hash, updatedAt: new Date() })
    .where(eq(users.id, session.user.id));

  return NextResponse.json({ success: true });
}
