import { NextRequest, NextResponse } from 'next/server';
import { getOutboundUrl } from '@/lib/config/site';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { issueAccountRecoveryToken } from '@/lib/auth/account-recovery';
import { eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { createNotificationAndSend } from '@/lib/email/resend';
import { welcome, verifyEmail } from '@/lib/email/templates';
import { checkRateLimit, getClientIp, RATE_LIMITS, logSecurityRejection, rateLimitedResponse } from '@/lib/security';
import { BOT_CHECK_MESSAGE, failsBotCheck } from '@/lib/security/bot-check';
import { isHoneypotFilled } from '@/lib/security/honeypot';
import { looksMachineMadeName, MACHINE_NAME_MESSAGE } from '@/lib/security/signup-abuse';

const registerSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters'),
  email: z.string().email('Invalid email address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Password must contain an uppercase letter')
    .regex(/[a-z]/, 'Password must contain a lowercase letter')
    .regex(/[0-9]/, 'Password must contain a number'),
  phone: z.string().optional(),
});

export async function POST(request: NextRequest) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`register:${ip}`, RATE_LIMITS.register);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/auth/register', status: 429, routeKey: 'register' });
    return rateLimitedResponse(rl);
  }

  try {
    const body = await request.json();

    // A bot that fills every field also fills the hidden one. Answer as if it
    // had worked, so there is nothing to learn from the reply.
    if (isHoneypotFilled(body)) {
      logSecurityRejection({ req: request, reason: 'honeypot', route: '/api/auth/register', status: 200, routeKey: 'register' });
      return NextResponse.json({
        success: true,
        message: 'Account created successfully. Please check your email to verify your account.',
      });
    }

    // Invisible browser check. This form is only ever sent from our own web
    // page, so a request without that page's proof is not a person.
    if (await failsBotCheck('/api/auth/register')) {
      logSecurityRejection({ req: request, reason: 'bot_check', route: '/api/auth/register', status: 403, routeKey: 'register' });
      return NextResponse.json({ error: BOT_CHECK_MESSAGE }, { status: 403 });
    }

    // Validate input
    const validation = registerSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    const { name, email, password, phone } = validation.data;

    if (looksMachineMadeName(name)) {
      logSecurityRejection({ req: request, reason: 'invalid_input', route: '/api/auth/register', status: 400, routeKey: 'register' });
      return NextResponse.json({ error: MACHINE_NAME_MESSAGE }, { status: 400 });
    }

    // Check if email already exists
    const [existingUser] = await db
      .select()
      .from(users)
      .where(eq(users.email, email.toLowerCase()))
      .limit(1);

    if (existingUser) {
      // Return same success response to prevent email enumeration
      return NextResponse.json({
        success: true,
        message: 'Account created successfully. Please check your email to verify your account.',
      });
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, 12);

    // Create user
    const [newUser] = await db
      .insert(users)
      .values({
        name,
        email: email.toLowerCase(),
        passwordHash,
        phone: phone || null,
        role: 'customer',
        emailVerified: false,
      })
      .returning({ id: users.id, name: users.name, email: users.email });

    // Generate email verification token
    const verifyToken = uuidv4();
    const tokenHash = require('crypto').createHash('sha256').update(verifyToken).digest('hex');

    const tokenOwner = await issueAccountRecoveryToken('verification', newUser.id, newUser.email, tokenHash);
    if (!tokenOwner) return NextResponse.json({ success: true, message: 'Please sign in to manage email verification.' });

    const siteUrl = getOutboundUrl();
    const verifyUrl = `${siteUrl}/verify-email/${verifyToken}`;

    // Send welcome email
    try {
      const welcomeEmail = welcome({
        name: newUser.name || 'Customer',
        verifyUrl,
      });

      await createNotificationAndSend({
        to: newUser.email,
        subject: welcomeEmail.subject,
        html: welcomeEmail.html,
        type: 'welcome',
        userId: newUser.id,
      });
    } catch (emailError) {
      console.error('Failed to send welcome email:', emailError);
    }

    // Send verification email
    try {
      const verifyEmailContent = verifyEmail({
        name: newUser.name || 'Customer',
        verifyUrl,
      });

      await createNotificationAndSend({
        to: newUser.email,
        subject: verifyEmailContent.subject,
        html: verifyEmailContent.html,
        type: 'verify-email',
        userId: newUser.id,
      });
    } catch (emailError) {
      console.error('Failed to send verification email:', emailError);
    }

    return NextResponse.json({
      success: true,
      message: 'Account created successfully. Please check your email to verify your account.',
    });
  } catch (error) {
    console.error('Registration error:', error);
    return NextResponse.json(
      { error: 'Failed to create account' },
      { status: 500 }
    );
  }
}
