import { z } from 'zod';
import { adminPasskeysEnabled } from '@/lib/auth/admin-passkey-config';
import { AdminPasskeyError, finishAdminPasskeyLogin } from '@/lib/auth/admin-passkeys';
import { AdminDeviceSessionUnauthorizedError, adminDeviceSessionMetadataFromRequest, createAdminDeviceSession } from '@/lib/auth/admin-device-sessions';
import { expoDevCorsPreflight, jsonWithExpoDevCors } from '@/lib/api/dev-cors';
import { checkRateLimit, getClientIp, RATE_LIMITS, logSecurityRejection } from '@/lib/security';

const base64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
// Only a device session is ever issued here, so persistentSession must be true.
// `device` is a set of untrusted labels: it is handed on as it came and
// cleaned where the password sign-in cleans it.
const schema = z.object({ challengeId: z.string().uuid(), credentialId: base64url(1024), clientDataJSON: base64url(4096),
  authenticatorData: base64url(2048), signature: base64url(1024), userHandle: base64url(128),
  persistentSession: z.literal(true), device: z.unknown().optional() }).strict();

/** Public: a verified passkey gets the same device session as a password sign-in. */
export async function POST(request: Request) {
  const response = (body: unknown, status = 200, headers?: Record<string, string>) => jsonWithExpoDevCors(request, body,
    { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
  if (!adminPasskeysEnabled()) return response({ error: 'Passkey sign-in is not available.', code: 'PASSKEYS_DISABLED' }, 404);
  const rl = await checkRateLimit(`admin-passkey-login:${getClientIp(request)}`, RATE_LIMITS.adminPasskeyLogin);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/admin/auth/passkeys/login/verify', status: 429, routeKey: 'admin-passkey-login' });
    return response({ ok: false, error: 'Too many attempts. Please try again shortly.', code: 'RATE_LIMITED' }, 429,
      { 'Retry-After': String(rl.retryAfterSeconds) });
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return response({ error: 'Invalid request' }, 400);
  const { challengeId, credentialId, clientDataJSON, authenticatorData, signature, userHandle, device } = parsed.data;
  try {
    const { user } = await finishAdminPasskeyLogin({ challengeId, credentialId, clientDataJSON, authenticatorData, signature, userHandle });
    // createAdminDeviceSession skips its generation check when it is given none,
    // so a missing value has to stop the sign-in, not quietly drop that check.
    if (!Number.isSafeInteger(user.staffSessionVersion)) throw new TypeError('Missing staff session generation');
    // Minted exactly as the password route does. `true` records "Last sign-in".
    const token = await createAdminDeviceSession(user.id,
      adminDeviceSessionMetadataFromRequest(request, device, true),
      { sessionVersion: user.staffSessionVersion });
    return response({ token, user: { id: user.id, name: user.name, email: user.email, role: 'admin' } });
  } catch (error) {
    if (error instanceof AdminPasskeyError && error.reason === 'challenge_expired') {
      return response({ error: 'Invalid credentials', code: 'PASSKEY_CHALLENGE_EXPIRED' }, 401);
    }
    if (error instanceof AdminPasskeyError && error.reason === 'email_unverified') {
      return response({ error: 'Please verify your email before signing in' }, 403);
    }
    // Every other refusal, and a session the account can no longer be given,
    // gets one answer: the caller must not learn which check failed.
    if (error instanceof AdminPasskeyError || error instanceof AdminDeviceSessionUnauthorizedError) {
      return response({ error: 'Invalid credentials', code: 'PASSKEY_REJECTED' }, 401);
    }
    // Only the error's class name is logged: its message may quote a query.
    console.error('[admin-passkeys] login/verify unavailable:', error instanceof Error ? error.name : 'unknown error');
    return response({ error: 'Passkeys are unavailable. Please try again.' }, 503);
  }
}

export async function OPTIONS(request: Request) { return expoDevCorsPreflight(request); }
