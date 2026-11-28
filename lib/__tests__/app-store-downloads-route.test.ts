import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ user: { id: 'admin' } as { id: string } | null, read: vi.fn(), refresh: vi.fn(), after: vi.fn() }));
vi.mock('@/app/api/mobile/admin/_lib', () => ({ getMobileAdminUser: async () => state.user }));
vi.mock('@/lib/app-store/downloads', () => ({ readAppStoreDownloadSummary: state.read, refreshAppStoreDownloads: state.refresh }));
vi.mock('next/server', async (original) => ({ ...await original<typeof import('next/server')>(), after: state.after }));
import { GET } from '@/app/api/mobile/admin/app-downloads/route';
import { emptyDownloadSummary } from '../app-store/types';

beforeEach(() => { state.user = { id: 'admin' }; state.read.mockReset(); state.refresh.mockReset(); state.after.mockReset(); });
describe('mobile download summary authorization and responsiveness', () => {
  it('denies unauthenticated calls before reading aggregates or contacting Apple', async () => {
    state.user = null;
    const response = await GET(new Request('https://example.test/api/mobile/admin/app-downloads'));
    expect(response.status).toBe(401); expect(response.headers.get('cache-control')).toContain('no-store');
    expect(state.read).not.toHaveBeenCalled(); expect(state.after).not.toHaveBeenCalled();
  });
  it('returns cached state promptly and refreshes after the response only when due', async () => {
    const summary = emptyDownloadSummary('pending', 'Preparing');
    state.read.mockResolvedValue({ summary, needsRefresh: true });
    const response = await GET(new Request('https://example.test/api/mobile/admin/app-downloads'));
    expect(await response.json()).toEqual(summary); expect(response.headers.get('cache-control')).toContain('no-store');
    expect(state.refresh).not.toHaveBeenCalled(); expect(state.after).toHaveBeenCalledOnce();
    await state.after.mock.calls[0][0](); expect(state.refresh).toHaveBeenCalledOnce();
    state.after.mockClear(); state.read.mockResolvedValue({ summary, needsRefresh: false });
    await GET(new Request('https://example.test/api/mobile/admin/app-downloads'));
    expect(state.after).not.toHaveBeenCalled();
  });
});
