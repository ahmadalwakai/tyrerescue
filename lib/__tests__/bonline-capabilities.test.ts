import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ user: { id: 'admin-1' } as { id: string } | null }));
vi.mock('@/app/api/mobile/admin/_lib', () => ({
  getMobileAdminUser: async () => mock.user,
  unauthorizedResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
}));

import { GET } from '@/app/api/mobile/admin/phone/capabilities/route';

const secret = 'test-secret-'.repeat(6);
const request = () => new Request('https://example.test/api/mobile/admin/phone/capabilities');

beforeEach(() => {
  mock.user = { id: 'admin-1' };
  vi.stubEnv('BONLINE_WEBHOOK_SECRET', secret);
  vi.stubEnv('BONLINE_TENANT_IDS', 'private-tenant');
  vi.stubEnv('BONLINE_USER_IDS', 'private-provider-user');
  vi.stubEnv('BONLINE_ADMIN_USER_IDS', 'admin-1');
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('bOnline call assistance capabilities', () => {
  it('requires an authenticated admin and prevents caching of unauthorized responses', async () => {
    mock.user = null;
    const response = await GET(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.get('Vary')).toBe('Authorization, Cookie');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports only configured permitted caller ID, without treating it as call-control or transcript permission', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.get('Vary')).toBe('Authorization, Cookie');
    const body = await response.json();
    expect(body).toEqual({
      provider: 'bonline',
      incomingCallerId: true,
      transfer: { available: false, reason: expect.any(String) },
      transcript: { available: false, reason: expect.any(String) },
      manualTranscriptDraft: true,
    });
    const serialized = JSON.stringify(body);
    for (const privateValue of [secret, 'private-tenant', 'private-provider-user', 'admin-1']) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['', 'invalid-secret'])('disables caller ID for absent or invalid webhook configuration (%s)', async (value) => {
    vi.stubEnv('BONLINE_WEBHOOK_SECRET', value);
    const body = await (await GET(request())).json();
    expect(body).toMatchObject({
      incomingCallerId: false,
      transfer: { available: false },
      transcript: { available: false },
      manualTranscriptDraft: true,
    });
  });

  it('does not expose a configured caller feed to an admin outside its allowlist', async () => {
    mock.user = { id: 'another-admin' };
    expect(await (await GET(request())).json()).toMatchObject({ incomingCallerId: false });
  });

  it('preserves the existing unrestricted-admin policy when no allowlist is configured', async () => {
    vi.stubEnv('BONLINE_ADMIN_USER_IDS', '');
    expect(await (await GET(request())).json()).toMatchObject({ incomingCallerId: true });
  });

  it('cannot enable unsupported provider features through environment flags or request input', async () => {
    vi.stubEnv('BONLINE_TRANSFER_ENABLED', 'true');
    vi.stubEnv('BONLINE_TRANSCRIPT_ENABLED', 'true');
    const body = await (await GET(new Request(`${request().url}?transfer=true&transcript=true`))).json();
    expect(body).toMatchObject({ transfer: { available: false }, transcript: { available: false } });
    expect(fetch).not.toHaveBeenCalled();
  });
});
