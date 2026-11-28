import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@/lib/app-store/downloads', () => ({ refreshAppStoreDownloads: state.refresh }));
import { GET } from '../../app/api/cron/app-store-downloads/route';

afterEach(() => { vi.unstubAllEnvs(); state.refresh.mockReset(); });
const request = (secret: string) => new Request('https://example.test/api/cron/app-store-downloads', {
  headers: { authorization: `Bearer ${secret}` },
});

describe('automatic App Store report synchronization', () => {
  it('rejects missing configuration and wrong credentials before contacting Apple', async () => {
    vi.stubEnv('CRON_SECRET', '');
    expect((await GET(request('undefined'))).status).toBe(401);
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    expect((await GET(request('wrong'))).status).toBe(401);
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it.each(['ready', 'pending'])('accepts authenticated %s reports without inventing a count', async (status) => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    state.refresh.mockResolvedValue({ status, checkedAt: '2026-10-28T12:00:00.000Z' });
    const response = await GET(request('fixture-cron-secret'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toEqual({ ok: true, status, checkedAt: '2026-10-28T12:00:00.000Z' });
    expect(state.refresh).toHaveBeenCalledOnce();
  });

  it.each(['unavailable', 'not_configured'])('reports %s as an unsuccessful synchronization', async (status) => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    state.refresh.mockResolvedValue({ status, checkedAt: '2026-10-28T12:00:00.000Z' });
    const response = await GET(request('fixture-cron-secret'));
    expect(response.status).toBe(503);
    expect((await response.json()).ok).toBe(false);
  });

  it('does not expose upstream error details', async () => {
    vi.stubEnv('CRON_SECRET', 'fixture-cron-secret');
    state.refresh.mockRejectedValue(new Error('secret fixture diagnostic'));
    const response = await GET(request('fixture-cron-secret'));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('secret fixture diagnostic');
  });
});
