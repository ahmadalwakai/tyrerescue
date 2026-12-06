import bcrypt from 'bcryptjs';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { db } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { isStaffRole, STAFF_ACCOUNT_MESSAGE } from '@/lib/auth/staff-in-customer-apps';
import {
  buildCustomerSessionPayload,
  linkUnclaimedBookingsForEmail,
  type CustomerMobileUser,
} from '@/app/api/mobile/customer/_lib';
import {
  checkRateLimit,
  getClientIp,
  RATE_LIMITS,
  logSecurityRejection,
  rateLimitedResponse,
} from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const loginSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1),
});

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`customer-login:${ip}`, RATE_LIMITS.login);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/customer/auth/login', status: 429, routeKey: 'customer-login' });
    return rateLimitedResponse(rl);
  }

  try {
    const body = await request.json();
    const parsed = loginSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 400 });
    }

    const email = parsed.data.email.trim().toLowerCase();
    const [userRow] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1);

    const staff = isStaffRole(userRow?.role);
    if (!userRow || (userRow.role !== 'customer' && !staff) || !userRow.passwordHash || userRow.customerSuspendedAt) {
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 });
    }

    const validPassword = await bcrypt.compare(parsed.data.password, userRow.passwordHash);
    if (!validPassword) {
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 });
    }
    // Only now, with the password right, so the address alone tells nothing.
    // A wrong-password answer here sent staff to a reset that could not help.
    if (staff) {
      return NextResponse.json({ error: STAFF_ACCOUNT_MESSAGE }, { status: 403 });
    }

    const [unchanged] = await db.select({ id: users.id }).from(users).where(and(
      eq(users.id, userRow.id), eq(users.role, 'customer'), isNull(users.customerSuspendedAt),
      eq(users.customerSessionVersion, userRow.customerSessionVersion),
      eq(users.passwordHash, userRow.passwordHash), eq(users.email, userRow.email),
    )).limit(1);
    if (!unchanged) return NextResponse.json({ error: 'Account access changed. Please sign in again.' }, { status: 401 });

    const user: CustomerMobileUser = {
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      phone: userRow.phone,
      role: userRow.role,
      emailVerified: userRow.emailVerified,
      customerSessionVersion: userRow.customerSessionVersion,
    };

    await linkUnclaimedBookingsForEmail(user.id, user.email, user.customerSessionVersion);

    return NextResponse.json({
      success: true,
      ...(await buildCustomerSessionPayload(user)),
    });
  } catch (error) {
    console.error('[mobile-customer:login] error:', error);
    return NextResponse.json({ error: 'Failed to sign in' }, { status: 500 });
  }
}
