import { z } from 'zod';
import { getMobileAdminUser } from '../../../../_lib';
import { ADMIN_PASSKEY_MAX_PER_USER, adminPasskeysEnabled } from '@/lib/auth/admin-passkey-config';
import { AdminPasskeyError, finishAdminPasskeyRegistration } from '@/lib/auth/admin-passkeys';
import { AdminDeviceSessionUnauthorizedError, getCurrentAdminDeviceSessionId } from '@/lib/auth/admin-device-sessions';
import { expoDevCorsPreflight, jsonWithExpoDevCors } from '@/lib/api/dev-cors';
import { checkRateLimit, RATE_LIMITS, logSecurityRejection } from '@/lib/security';

const base64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
const schema = z.object({ challengeId: z.string().uuid(), credentialId: base64url(1024), clientDataJSON: base64url(4096),
  attestationObject: base64url(8192) }).strict();

/** Finishes creating a passkey on the device session that started it. */
export async function POST(request: Request) {
  const response = (body: unknown, status = 200, headers?: Record<string, string>) => jsonWithExpoDevCors(request, body,
    { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
  if (!adminPasskeysEnabled()) return response({ error: 'Passkey sign-in is not available.', code: 'PASSKEYS_DISABLED' }, 404);
  const user = await getMobileAdminUser(request);
  if (!user) return response({ error: 'Unauthorized' }, 401);
  // The same per-admin bucket as starting a passkey and removing one.
  const rl = await checkRateLimit(`admin-passkey-manage:${user.id}`, RATE_LIMITS.adminPasskeyManage);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/admin/auth/passkeys/register/verify', status: 429, routeKey: 'admin-passkey-manage' });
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
    const { challengeId, credentialId, clientDataJSON, attestationObject } = parsed.data;
    const { id, name, createdAt, lastUsedAt, synced } = await finishAdminPasskeyRegistration(
      { userId: user.id, deviceSessionId, challengeId, credentialId, clientDataJSON, attestationObject, request });
    // Field by field, so nothing else a stored row holds can reach the app.
    return response({ ok: true, passkey: { id, name, createdAt, lastUsedAt, synced } });
  } catch (error) {
    if (error instanceof AdminDeviceSessionUnauthorizedError) return response({ error: 'Unauthorized' }, 401);
    if (error instanceof AdminPasskeyError && error.reason === 'challenge_expired') {
      return response({ error: 'That took too long. Please try again.', code: 'PASSKEY_CHALLENGE_EXPIRED' }, 409);
    }
    if (error instanceof AdminPasskeyError && error.reason === 'verification_failed') {
      return response({ error: 'The passkey could not be verified.', code: 'PASSKEY_VERIFICATION_FAILED' }, 400);
    }
    if (error instanceof AdminPasskeyError && error.reason === 'already_registered') {
      return response({ error: 'This passkey is already saved.', code: 'PASSKEY_ALREADY_REGISTERED' }, 409);
    }
    if (error instanceof AdminPasskeyError && error.reason === 'limit_reached') {
      return response({ error: `You already have ${ADMIN_PASSKEY_MAX_PER_USER} passkeys. Remove one first.`, code: 'PASSKEY_LIMIT_REACHED' }, 409);
    }
    // Only the error's class name is logged: its message may quote a query.
    console.error('[admin-passkeys] register/verify unavailable:', error instanceof Error ? error.name : 'unknown error');
    return response({ error: 'Passkeys are unavailable. Please try again.' }, 503);
  }
}

export async function OPTIONS(request: Request) { return expoDevCorsPreflight(request); }
