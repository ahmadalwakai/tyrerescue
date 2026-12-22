import { z } from 'zod';
import { getMobileAdminUser } from '../../../../_lib';
import { ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS, ADMIN_PASSKEY_MAX_PER_USER, ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS, ADMIN_PASSKEY_RP_ID,
  adminPasskeysEnabled } from '@/lib/auth/admin-passkey-config';
import { AdminPasskeyError, beginAdminPasskeyRegistration } from '@/lib/auth/admin-passkeys';
import { AdminDeviceSessionUnauthorizedError, getCurrentAdminDeviceSessionId } from '@/lib/auth/admin-device-sessions';
import { expoDevCorsPreflight, jsonWithExpoDevCors } from '@/lib/api/dev-cors';
import { checkRateLimit, RATE_LIMITS, logSecurityRejection } from '@/lib/security';

const schema = z.object({ currentPassword: z.string().min(1).max(200) }).strict();

/** Starts creating a passkey: needs this device's session and the account password. */
export async function POST(request: Request) {
  const response = (body: unknown, status = 200, headers?: Record<string, string>) => jsonWithExpoDevCors(request, body,
    { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
  if (!adminPasskeysEnabled()) return response({ error: 'Passkey sign-in is not available.', code: 'PASSKEYS_DISABLED' }, 404);
  const user = await getMobileAdminUser(request);
  if (!user) return response({ error: 'Unauthorized' }, 401);
  // One bucket per admin for creating and removing, whichever device asks.
  const rl = await checkRateLimit(`admin-passkey-manage:${user.id}`, RATE_LIMITS.adminPasskeyManage);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/admin/auth/passkeys/register/options', status: 429, routeKey: 'admin-passkey-manage' });
    return response({ ok: false, error: 'Too many attempts. Please try again shortly.', code: 'RATE_LIMITED' }, 429,
      { 'Retry-After': String(rl.retryAfterSeconds) });
  }
  try {
    const header = request.headers.get('authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    // A web cookie or an old signed token names the admin but no device.
    const deviceSessionId = await getCurrentAdminDeviceSessionId(token, user.id);
    if (!deviceSessionId) return response({ error: 'Sign out and sign in again to manage passkeys.', code: 'DEVICE_SESSION_REQUIRED' }, 409);
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return response({ error: 'Invalid request' }, 400);
    const { challengeId, challenge, userId, userName } = await beginAdminPasskeyRegistration(
      { userId: user.id, deviceSessionId, currentPassword: parsed.data.currentPassword, request });
    return response({ ok: true, challengeId, challenge, rpId: ADMIN_PASSKEY_RP_ID, userId, userName,
      timeoutSeconds: ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS });
  } catch (error) {
    if (error instanceof AdminDeviceSessionUnauthorizedError) return response({ error: 'Unauthorized' }, 401);
    // 403 for a wrong password, not 401: the app replaces the text of every 401.
    if (error instanceof AdminPasskeyError && error.reason === 'password_incorrect') {
      return response({ error: 'Password is incorrect.', code: 'PASSKEY_PASSWORD_INCORRECT' }, 403);
    }
    if (error instanceof AdminPasskeyError && error.reason === 'password_locked') {
      // The lock never outlasts its window, whatever number arrives here.
      const wait = error.retryAfterSeconds;
      const seconds = typeof wait === 'number' && Number.isFinite(wait)
        ? Math.min(ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS, Math.max(1, Math.ceil(wait))) : ADMIN_PASSKEY_PASSWORD_LOCK_SECONDS;
      return response({ error: 'Too many wrong passwords. Try again in 15 minutes.', code: 'PASSKEY_PASSWORD_LOCKED' }, 429,
        { 'Retry-After': String(seconds) });
    }
    if (error instanceof AdminPasskeyError && error.reason === 'limit_reached') {
      return response({ error: `You already have ${ADMIN_PASSKEY_MAX_PER_USER} passkeys. Remove one first.`, code: 'PASSKEY_LIMIT_REACHED' }, 409);
    }
    // Only the error's class name is logged: its message may quote a query.
    console.error('[admin-passkeys] register/options unavailable:', error instanceof Error ? error.name : 'unknown error');
    return response({ error: 'Passkeys are unavailable. Please try again.' }, 503);
  }
}

export async function OPTIONS(request: Request) { return expoDevCorsPreflight(request); }
