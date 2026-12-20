import bcrypt from 'bcryptjs';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { db } from '@/lib/db';
import { bookings, users } from '@/lib/db/schema';
import {
  buildCustomerSessionPayload,
  linkUnclaimedBookingsForEmail,
  sendCustomerVerification,
  type CustomerMobileUser,
} from '@/app/api/mobile/customer/_lib';
import { checkRateLimit, getClientIp, RATE_LIMITS, logSecurityRejection, rateLimitedResponse } from '@/lib/security';
import { getCustomerBookingAccessToken, verifyCustomerBookingAccessToken } from '@/lib/customer-booking-access';
import { validateRecipientEmail } from '@/lib/email/validate-recipient';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const newPasswordSchema = z.string()
  .min(8, 'Password must be at least 8 characters')
  .regex(/[A-Z]/, 'Password must contain an uppercase letter')
  .regex(/[a-z]/, 'Password must contain a lowercase letter')
  .regex(/[0-9]/, 'Password must contain a number');

const claimBookingSchema = z.object({
  // Older clients omit mode and keep the original create-or-link behavior.
  mode: z.enum(['create', 'signin']).optional(),
  refNumber: z.string().min(3).max(30),
  bookingAccessToken: z.string().max(4096).optional(),
  name: z.string().max(255).optional(),
  email: z.string().email().max(255),
  phone: z.string().min(5).max(20).optional(),
  password: z.string().min(1, 'Enter your password'),
}).superRefine((data, context) => {
  // Sign-in checks the stored hash, including passwords from older account policies.
  if (data.mode === 'signin') return;
  if (data.name !== undefined && data.name.trim().length < 2) {
    context.addIssue({ code: 'custom', path: ['name'], message: 'Name must be at least 2 characters' });
  }
  const password = newPasswordSchema.safeParse(data.password);
  if (!password.success) {
    context.addIssue({ code: 'custom', path: ['password'], message: password.error.issues[0].message });
  }
});

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`login:${ip}`, RATE_LIMITS.login);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/customer/auth/claim-booking', status: 429, routeKey: 'login' });
    return rateLimitedResponse(rl);
  }

  try {
    const body = await request.json();
    const parsed = claimBookingSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid request' },
        { status: 400 },
      );
    }

    const data = parsed.data;
    const email = data.email.trim().toLowerCase();
    const refNumber = data.refNumber.trim().toUpperCase();

    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.refNumber, refNumber))
      .limit(1);

    if (!booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }

    if (booking.customerEmail.toLowerCase() !== email) {
      return NextResponse.json(
        { error: 'Use the same email address used for this booking.' },
        { status: 403 },
      );
    }

    // A phone or walk-in booking holds a placeholder address shared by many
    // bookings: it is no one's account. Those use the emailed account link.
    if (!validateRecipientEmail(booking.customerEmail).ok) {
      return NextResponse.json(
        { error: 'Use "Create my account" on your booking page, or call us on 0131 287 7618.' },
        { status: 409 },
      );
    }

    if (!['paid', 'driver_assigned', 'en_route', 'arrived', 'in_progress', 'completed'].includes(booking.status)) {
      return NextResponse.json(
        { error: 'Create an account after payment is completed.' },
        { status: 409 },
      );
    }

    const [existingUser] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1);

    const capability = data.bookingAccessToken ?? getCustomerBookingAccessToken(request, refNumber);
    const hasBookingAccess = capability
      ? await verifyCustomerBookingAccessToken(capability, booking) : false;

    let user: CustomerMobileUser;
    let created = false;

    if (existingUser) {
      if (existingUser.role !== 'customer') {
        return NextResponse.json(
          { error: 'This email is already used for a staff account.' },
          { status: 409 },
        );
      }
      if (existingUser.customerSuspendedAt) {
        return NextResponse.json({ error: 'Unable to sign in to this account. Please contact support.' }, { status: 401 });
      }

      if (data.mode === 'create') {
        return NextResponse.json(
          { error: 'Account already exists. Choose "Already have an account?" to sign in and link this booking.' },
          { status: 409 },
        );
      }

      if (!existingUser.passwordHash) {
        return NextResponse.json(
          { error: 'This account uses Google sign-in. Please sign in on the website first.' },
          { status: 409 },
        );
      }

      const validPassword = await bcrypt.compare(data.password, existingUser.passwordHash);
      if (!validPassword) {
        return NextResponse.json(
          { error: 'Account already exists. Enter the existing password to link this booking.' },
          { status: 401 },
        );
      }

      const [unchanged] = await db.select({ id: users.id }).from(users).where(and(
        eq(users.id, existingUser.id), eq(users.role, 'customer'), isNull(users.customerSuspendedAt),
        eq(users.customerSessionVersion, existingUser.customerSessionVersion),
        eq(users.passwordHash, existingUser.passwordHash), eq(users.email, existingUser.email),
      )).limit(1);
      if (!unchanged) return NextResponse.json({ error: 'Account access changed. Please sign in again.' }, { status: 401 });

      if (booking.userId && booking.userId !== existingUser.id) {
        return NextResponse.json({ error: 'This booking is already linked to another account.' }, { status: 409 });
      }
      if (!booking.userId && existingUser.emailVerified !== true && !hasBookingAccess) {
        return NextResponse.json({ error: 'Verify your email or return to the device used to book before linking this booking.' }, { status: 403 });
      }

      user = {
        id: existingUser.id,
        email: existingUser.email,
        name: existingUser.name,
        phone: existingUser.phone,
        role: existingUser.role,
        emailVerified: existingUser.emailVerified,
        customerSessionVersion: existingUser.customerSessionVersion,
      };
    } else {
      if (data.mode === 'signin') {
        return NextResponse.json({ error: 'Unable to sign in with these details. Check your password or create an account.' }, { status: 401 });
      }
      // Knowing a reference and email is not proof that a guest paid for it.
      // The checkout device receives this capability only for its own booking.
      if (!hasBookingAccess || booking.userId) {
        return NextResponse.json({ error: 'Verify your email or return to the device used to book before linking this booking.' }, { status: 403 });
      }
      const accountName = (data.name ?? booking.customerName).trim();
      if (accountName.length < 2) {
        return NextResponse.json({ error: 'Name must be at least 2 characters' }, { status: 400 });
      }
      const passwordHash = await bcrypt.hash(data.password, 12);
      const [newUser] = await db
        .insert(users)
        .values({
          name: accountName,
          email,
          passwordHash,
          phone: data.phone?.trim() || booking.customerPhone,
          role: 'customer',
          emailVerified: false,
        })
        .returning({
          id: users.id,
          email: users.email,
          name: users.name,
          phone: users.phone,
          role: users.role,
          emailVerified: users.emailVerified,
          customerSessionVersion: users.customerSessionVersion,
        });

      user = newUser;
      created = true;
      await sendCustomerVerification(newUser);
    }

    if (booking.userId && booking.userId !== user.id) {
      return NextResponse.json(
        { error: 'This booking is already linked to another account.' },
        { status: 409 },
      );
    }

    const linked = await db.update(bookings)
      .set({ userId: user.id, updatedAt: new Date() })
      .where(and(eq(bookings.id, booking.id), or(isNull(bookings.userId), eq(bookings.userId, user.id)),
        sql`EXISTS (SELECT 1 FROM ${users} WHERE ${users.id} = ${user.id}::uuid
          AND ${users.role} = 'customer' AND ${users.customerSuspendedAt} IS NULL
          AND ${users.customerSessionVersion} = ${user.customerSessionVersion ?? 0})`))
      .returning({ id: bookings.id });
    if (linked.length === 0) {
      return NextResponse.json({ error: 'This booking is already linked to another account.' }, { status: 409 });
    }
    // The helper independently checks current DB verification. A paid guest
    // capability grants this booking only, never other bookings with its email.
    if (user.emailVerified === true) await linkUnclaimedBookingsForEmail(user.id, email, user.customerSessionVersion);
    const payload = await buildCustomerSessionPayload(user);

    return NextResponse.json({
      success: true,
      created,
      message: created
        ? 'Account created. Check your email to verify it.'
        : 'Signed in and linked your booking.',
      ...payload,
    });
  } catch (error) {
    console.error('[mobile-customer:claim-booking] error:', error);
    return NextResponse.json({ error: 'Failed to create account' }, { status: 500 });
  }
}
