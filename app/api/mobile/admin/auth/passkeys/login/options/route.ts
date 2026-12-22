import { ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS, ADMIN_PASSKEY_RP_ID, adminPasskeysEnabled } from '@/lib/auth/admin-passkey-config';
import { AdminPasskeyError, beginAdminPasskeyLogin } from '@/lib/auth/admin-passkeys';
import { expoDevCorsPreflight, jsonWithExpoDevCors } from '@/lib/api/dev-cors';
import { checkRateLimit, getClientIp, RATE_LIMITS, logSecurityRejection } from '@/lib/security';

/** Public: hands out a single-use sign-in challenge. Nothing the caller sends is read. */
export async function POST(request: Request) {
  const response = (body: unknown, status = 200, headers?: Record<string, string>) => jsonWithExpoDevCors(request, body,
    { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
  // The switch comes first: while it is off, nothing is counted and nothing is stored.
  if (!adminPasskeysEnabled()) return response({ error: 'Passkey sign-in is not available.', code: 'PASSKEYS_DISABLED' }, 404);
  const rl = await checkRateLimit(`admin-passkey-options:${getClientIp(request)}`, RATE_LIMITS.adminPasskeyOptions);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/admin/auth/passkeys/login/options', status: 429, routeKey: 'admin-passkey-options' });
    return response({ ok: false, error: 'Too many attempts. Please try again shortly.', code: 'RATE_LIMITED' }, 429,
      { 'Retry-After': String(rl.retryAfterSeconds) });
  }
  try {
    const { challengeId, challenge } = await beginAdminPasskeyLogin();
    // The relying party id is the fixed one, never taken from the request's host.
    return response({ ok: true, challengeId, challenge, rpId: ADMIN_PASSKEY_RP_ID, timeoutSeconds: ADMIN_PASSKEY_CHALLENGE_TTL_SECONDS });
  } catch (error) {
    if (error instanceof AdminPasskeyError && error.reason === 'busy') {
      return response({ error: 'Passkeys are unavailable. Please try again.', code: 'PASSKEYS_BUSY' }, 503);
    }
    // Only the error's class name is logged: its message may quote a query.
    console.error('[admin-passkeys] login/options unavailable:', error instanceof Error ? error.name : 'unknown error');
    return response({ error: 'Passkeys are unavailable. Please try again.' }, 503);
  }
}

export async function OPTIONS(request: Request) { return expoDevCorsPreflight(request); }
