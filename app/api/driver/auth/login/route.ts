import bcrypt from 'bcryptjs';
import { db, users, drivers } from '@/lib/db';
import { eq } from 'drizzle-orm';
import { signMobileToken } from '@/lib/auth';
import { createDriverDeviceSession, DriverDeviceSessionUnauthorizedError } from '@/lib/auth/driver-device-sessions';
import { expoDevCorsPreflight, jsonWithExpoDevCors } from '@/lib/api/dev-cors';
import { checkRateLimit, getClientIp, logSecurityRejection } from '@/lib/security';

const DRIVER_LOGIN_RATE_LIMIT = { limit: 8, windowMs: 15 * 60_000 };

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = await checkRateLimit(`driver-login:${ip}`, DRIVER_LOGIN_RATE_LIMIT);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/driver/auth/login', status: 429, routeKey: 'driver-login' });
    return jsonWithExpoDevCors(
      request,
      { ok: false, error: 'Too many login attempts. Please try again shortly.', code: 'RATE_LIMITED' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds), 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const body = await request.json();
    const { email, password } = body;

    if (!email || !password) {
      return jsonWithExpoDevCors(request, { error: 'Email and password are required' }, { status: 400 });
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, String(email).toLowerCase()))
      .limit(1);

    if (!user || !user.passwordHash) {
      return jsonWithExpoDevCors(request, { error: 'Invalid credentials' }, { status: 401 });
    }

    const valid = await bcrypt.compare(String(password), user.passwordHash);
    if (!valid) {
      return jsonWithExpoDevCors(request, { error: 'Invalid credentials' }, { status: 401 });
    }

    if (user.role !== 'driver') {
      return jsonWithExpoDevCors(request, { error: 'This app is for drivers only' }, { status: 403 });
    }

    if (!user.emailVerified) {
      return jsonWithExpoDevCors(request, { error: 'Please verify your email address first' }, { status: 403 });
    }

    // A suspended driver gets the same answer as a wrong password.
    if (user.staffSuspendedAt) {
      return jsonWithExpoDevCors(request, { error: 'Invalid credentials' }, { status: 401 });
    }

    // Get driver record
    const [driver] = await db
      .select({ id: drivers.id })
      .from(drivers)
      .where(eq(drivers.userId, user.id))
      .limit(1);

    if (!driver) {
      return jsonWithExpoDevCors(
        request,
        { error: 'Driver profile not found. Contact your administrator.' },
        { status: 403 },
      );
    }

    const token = body.persistentSession === true
      ? await createDriverDeviceSession(user.id, body.device, true, { sessionVersion: user.staffSessionVersion })
      : await signMobileToken({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        driverId: driver.id,
        sessionVersion: user.staffSessionVersion,
      });

    return jsonWithExpoDevCors(request, {
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        driverId: driver.id,
      },
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof DriverDeviceSessionUnauthorizedError) {
      return jsonWithExpoDevCors(request, { error: 'Invalid credentials' }, { status: 401 });
    }
    return jsonWithExpoDevCors(request, { error: 'Login failed' }, { status: 500 });
  }
}

export async function OPTIONS(request: Request) {
  return expoDevCorsPreflight(request);
}
