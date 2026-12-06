import bcrypt from 'bcryptjs';
import { db, users } from '@/lib/db';
import { eq } from 'drizzle-orm';
import { signMobileToken } from '@/lib/auth';
import { AdminDeviceSessionUnauthorizedError, adminDeviceSessionMetadataFromRequest, createAdminDeviceSession } from '@/lib/auth/admin-device-sessions';
import { expoDevCorsPreflight, jsonWithExpoDevCors } from '@/lib/api/dev-cors';
import { checkRateLimit, getClientIp, RATE_LIMITS, logSecurityRejection } from '@/lib/security';

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`admin-login:${ip}`, RATE_LIMITS.login);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/admin/auth/login', status: 429, routeKey: 'admin-login' });
    return jsonWithExpoDevCors(
      request,
      { ok: false, error: 'Too many login attempts. Please try again shortly.', code: 'RATE_LIMITED' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds), 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const body = await request.json();
    const email = String(body?.email || '').toLowerCase().trim();
    const password = String(body?.password || '');

    if (!email || !password) {
      return jsonWithExpoDevCors(request, { error: 'Email and password are required' }, { status: 400 });
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    if (!user || !user.passwordHash) {
      return jsonWithExpoDevCors(request, { error: 'Invalid credentials' }, { status: 401 });
    }

    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      return jsonWithExpoDevCors(request, { error: 'Invalid credentials' }, { status: 401 });
    }

    if (user.role !== 'admin') {
      return jsonWithExpoDevCors(request, { error: 'This app is for administrators only' }, { status: 403 });
    }

    if (!user.emailVerified) {
      return jsonWithExpoDevCors(request, { error: 'Please verify your email before signing in' }, { status: 403 });
    }

    // A suspended administrator gets the same answer as a wrong password.
    if (user.staffSuspendedAt) {
      return jsonWithExpoDevCors(request, { error: 'Invalid credentials' }, { status: 401 });
    }

    const token = body?.persistentSession === true ? await createAdminDeviceSession(user.id,
      adminDeviceSessionMetadataFromRequest(request, body?.device, true), { sessionVersion: user.staffSessionVersion }) : await signMobileToken({
      id: user.id,
      email: user.email,
      name: user.name,
      role: 'admin',
      sessionVersion: user.staffSessionVersion,
    });

    return jsonWithExpoDevCors(request, {
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: 'admin',
      },
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AdminDeviceSessionUnauthorizedError) {
      return jsonWithExpoDevCors(request, { error: 'Invalid credentials' }, { status: 401 });
    }
    return jsonWithExpoDevCors(request, { error: 'Login failed' }, { status: 500 });
  }
}

export async function OPTIONS(request: Request) {
  return expoDevCorsPreflight(request);
}
