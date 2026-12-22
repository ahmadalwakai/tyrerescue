import { z } from 'zod';
import { getMobileAdminUser } from '../../../_lib';
import { removeAdminPasskey } from '@/lib/auth/admin-passkeys';
import { AdminDeviceSessionUnauthorizedError, getCurrentAdminDeviceSessionId } from '@/lib/auth/admin-device-sessions';
import { expoDevCorsPreflight, jsonWithExpoDevCors } from '@/lib/api/dev-cors';
import { checkRateLimit, RATE_LIMITS, logSecurityRejection } from '@/lib/security';

/** Removes one of the caller's passkeys. Works with the switch off, so a passkey can always be taken away. */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const response = (body: unknown, status = 200, headers?: Record<string, string>) => jsonWithExpoDevCors(request, body,
    { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
  const user = await getMobileAdminUser(request);
  if (!user) return response({ error: 'Unauthorized' }, 401);
  // The same per-admin bucket as creating a passkey.
  const rl = await checkRateLimit(`admin-passkey-manage:${user.id}`, RATE_LIMITS.adminPasskeyManage);
  if (!rl.ok) {
    logSecurityRejection({ req: request, reason: 'rate_limited', route: '/api/mobile/admin/auth/passkeys/[id]', status: 429, routeKey: 'admin-passkey-manage' });
    return response({ ok: false, error: 'Too many attempts. Please try again shortly.', code: 'RATE_LIMITED' }, 429,
      { 'Retry-After': String(rl.retryAfterSeconds) });
  }
  try {
    const header = request.headers.get('authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    // A web cookie or an old signed token names the admin but no device.
    if (!await getCurrentAdminDeviceSessionId(token, user.id)) {
      return response({ error: 'Sign out and sign in again to manage passkeys.', code: 'DEVICE_SESSION_REQUIRED' }, 409);
    }
    const { id } = await params;
    if (!z.string().uuid().safeParse(id).success) return response({ error: 'Invalid passkey' }, 400);
    // Another admin's passkey is reported exactly like one that does not exist.
    if (!await removeAdminPasskey({ userId: user.id, passkeyId: id, request })) return response({ error: 'Passkey not found' }, 404);
    return response({ ok: true });
  } catch (error) {
    if (error instanceof AdminDeviceSessionUnauthorizedError) return response({ error: 'Unauthorized' }, 401);
    // Only the error's class name is logged: its message may quote a query.
    console.error('[admin-passkeys] remove unavailable:', error instanceof Error ? error.name : 'unknown error');
    return response({ error: 'Passkeys are unavailable. Please try again.' }, 503);
  }
}

export async function OPTIONS(request: Request) { return expoDevCorsPreflight(request); }
