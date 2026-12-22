import { getMobileAdminUser } from '../../_lib';
import { ADMIN_PASSKEY_MAX_PER_USER, adminPasskeysEnabled } from '@/lib/auth/admin-passkey-config';
import { listAdminPasskeys } from '@/lib/auth/admin-passkeys';
import { AdminDeviceSessionUnauthorizedError, getCurrentAdminDeviceSessionId } from '@/lib/auth/admin-device-sessions';
import { expoDevCorsPreflight, jsonWithExpoDevCors } from '@/lib/api/dev-cors';

/** Lists the caller's passkeys. Works with the switch off, and reports it as `enabled`. */
export async function GET(request: Request) {
  const response = (body: unknown, status = 200) => jsonWithExpoDevCors(request, body,
    { status, headers: { 'Cache-Control': 'private, no-store' } });
  const user = await getMobileAdminUser(request);
  if (!user) return response({ error: 'Unauthorized' }, 401);
  try {
    const header = request.headers.get('authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    // A web cookie or an old signed token names the admin but no device.
    if (!await getCurrentAdminDeviceSessionId(token, user.id)) {
      return response({ error: 'Sign out and sign in again to manage passkeys.', code: 'DEVICE_SESSION_REQUIRED' }, 409);
    }
    const items = await listAdminPasskeys(user.id);
    // Field by field, so nothing else a stored row holds can reach the app.
    return response({ ok: true, enabled: adminPasskeysEnabled(), max: ADMIN_PASSKEY_MAX_PER_USER,
      items: items.map(({ id, name, createdAt, lastUsedAt, synced }) => ({ id, name, createdAt, lastUsedAt, synced })) });
  } catch (error) {
    if (error instanceof AdminDeviceSessionUnauthorizedError) return response({ error: 'Unauthorized' }, 401);
    // Only the error's class name is logged: its message may quote a query.
    console.error('[admin-passkeys] list unavailable:', error instanceof Error ? error.name : 'unknown error');
    return response({ error: 'Passkeys are unavailable. Please try again.' }, 503);
  }
}

export async function OPTIONS(request: Request) { return expoDevCorsPreflight(request); }
