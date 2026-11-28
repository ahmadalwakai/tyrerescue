// Disposable PostgreSQL only: validates the real storage SQL, never live data.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const mocks = vi.hoisted(() => ({ execute: vi.fn(), batch: vi.fn(), credentials: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { execute: mocks.execute } }));
vi.mock('@/lib/app-store/analytics', async (original) => ({
  ...await original<typeof import('../app-store/analytics')>(),
  downloadAppleReportBatch: mocks.batch, readAppleCredentials: mocks.credentials,
}));
import { acquireDownloadSync, finishDownloadSync, persistDownloadDays, readDownloadSync, readDownloadTotals } from '../app-store/store';
import { readAppStoreDownloadSummary, refreshAppStoreDownloads } from '../app-store/downloads';
import { emptyDownloadSummary } from '../app-store/types';

const pg = new PGlite(), dialect = new PgDialect();
const now = new Date('2026-10-28T12:00:00Z');
const day = (count = 4, processingDate = '2026-10-27') => ({ date: '2026-10-25', firstTimeDownloads: count, processingDate, instanceId: `i-${processingDate}` });
beforeAll(async () => {
  await pg.exec(readFileSync('scripts/app-store-downloads.sql', 'utf8'));
  mocks.execute.mockImplementation(async (query: SQL) => { const q = dialect.sqlToQuery(query); return pg.query(q.sql, q.params); });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec('TRUNCATE app_store_download_days, app_store_download_sync');
  mocks.batch.mockReset().mockResolvedValue({ days: [day()], processedInstanceIds: ['one'], hasActiveRequest: true, hasSnapshot: true, hasMore: false, incomplete: false });
  mocks.credentials.mockReturnValue({ keyId: 'synthetic', issuerId: 'synthetic', privateKey: 'not-used' });
});

describe('durable App Store aggregation and automatic refresh', () => {
  it('persists real camelCase batch fields and replaces corrections without counting twice', async () => {
    const lease = (await acquireDownloadSync(now))!;
    await persistDownloadDays([day(4)], lease.token);
    await persistDownloadDays([day(4)], lease.token);
    expect(await readDownloadTotals()).toMatchObject({ firstTimeDownloads: 4, periodStart: '2026-10-25', periodEnd: '2026-10-25', lastReportDate: '2026-10-27' });
    await persistDownloadDays([day(2, '2026-10-28')], lease.token);
    await persistDownloadDays([day(99, '2026-10-26')], lease.token);
    expect((await readDownloadTotals())?.firstTimeDownloads).toBe(2);
  });
  it('uses a shared lease and rejects stale lease writes', async () => {
    const first = await acquireDownloadSync(now);
    expect(first).not.toBeNull(); expect(await acquireDownloadSync(now)).toBeNull();
    await persistDownloadDays([day()], 'wrong-token');
    expect(await readDownloadTotals()).toBeNull();
    const replacement = (await acquireDownloadSync(new Date(now.getTime() + 6 * 60_000)))!;
    await persistDownloadDays([day()], first!.token);
    expect(await readDownloadTotals()).toBeNull();
    await persistDownloadDays([day()], replacement.token);
    expect((await readDownloadTotals())?.firstTimeDownloads).toBe(4);
  });
  it('rejects a conflicting same-processing-date partition across separate sync batches', async () => {
    const lease = (await acquireDownloadSync(now))!;
    await persistDownloadDays([day(4)], lease.token);
    await expect(persistDownloadDays([day(8)], lease.token)).rejects.toThrow('Conflicting');
    expect((await readDownloadTotals())?.firstTimeDownloads).toBe(4);
  });
  it('honors the shared refresh deadline and stores counts independently of Apple instance retention', async () => {
    const result = await refreshAppStoreDownloads(now);
    expect(result).toMatchObject({ status: 'ready', firstTimeDownloads: 4, stale: false, coverage: 'available_period' });
    expect((await readAppStoreDownloadSummary(new Date(now.getTime() + 60_000))).needsRefresh).toBe(false);
    await refreshAppStoreDownloads(new Date(now.getTime() + 60_000));
    expect(mocks.batch).toHaveBeenCalledOnce();
    mocks.batch.mockResolvedValue({ days: [], processedInstanceIds: [], hasActiveRequest: true, hasSnapshot: true, hasMore: false, incomplete: false });
    expect((await refreshAppStoreDownloads(new Date(now.getTime() + 5 * 60 * 60_000))).firstTimeDownloads).toBe(4);
  });
  it('marks a partial backfill pending, then exposes its full accumulated count only when finished', async () => {
    mocks.batch.mockResolvedValueOnce({ days: [day()], processedInstanceIds: ['one'], hasActiveRequest: true, hasSnapshot: true, hasMore: true, incomplete: false });
    expect(await refreshAppStoreDownloads(now)).toMatchObject({ status: 'pending', firstTimeDownloads: null });
    mocks.batch.mockResolvedValueOnce({ days: [{ ...day(3), date: '2026-10-26' }], processedInstanceIds: ['two'], hasActiveRequest: true, hasSnapshot: true, hasMore: false, incomplete: false });
    expect(await refreshAppStoreDownloads(new Date(now.getTime() + 16 * 60_000))).toMatchObject({ status: 'ready', firstTimeDownloads: 7 });
    expect((await readDownloadSync()).processedInstanceIds).toEqual(['one', 'two']);
  });
  it('preserves the last complete count as stale during an outage or incomplete correction', async () => {
    await refreshAppStoreDownloads(now);
    mocks.batch.mockRejectedValueOnce(new Error('private upstream detail'));
    const failure = await refreshAppStoreDownloads(new Date(now.getTime() + 5 * 60 * 60_000));
    expect(failure).toMatchObject({ status: 'ready', firstTimeDownloads: 4, stale: true });
    expect(JSON.stringify(failure)).not.toContain('private upstream');
    mocks.batch.mockResolvedValueOnce({ days: [day(99)], processedInstanceIds: [], hasActiveRequest: true, hasSnapshot: true, hasMore: false, incomplete: true });
    expect(await refreshAppStoreDownloads(new Date(now.getTime() + 6 * 60 * 60_000))).toMatchObject({ firstTimeDownloads: 4, stale: true });
  });
  it('exposes missing credentials and first-run failures without inventing zero', async () => {
    mocks.credentials.mockReturnValueOnce(null);
    expect(await readAppStoreDownloadSummary(now)).toMatchObject({ summary: { status: 'not_configured', firstTimeDownloads: null }, needsRefresh: false });
    mocks.batch.mockRejectedValueOnce(new Error('offline'));
    expect(await refreshAppStoreDownloads(now)).toMatchObject({ status: 'unavailable', firstTimeDownloads: null });
  });
  it('represents an observed zero correctly, but leaves no available report pending', async () => {
    mocks.batch.mockResolvedValueOnce({ days: [], processedInstanceIds: [], hasActiveRequest: true, hasSnapshot: true, hasMore: false, incomplete: false });
    expect(await refreshAppStoreDownloads(now)).toMatchObject({ status: 'pending', firstTimeDownloads: null });
    mocks.batch.mockResolvedValueOnce({ days: [day(0)], processedInstanceIds: ['one'], hasActiveRequest: true, hasSnapshot: true, hasMore: false, incomplete: false });
    expect(await refreshAppStoreDownloads(new Date(now.getTime() + 16 * 60_000))).toMatchObject({ status: 'ready', firstTimeDownloads: 0 });
  });
  it('does not overwrite cache state using an expired worker token', async () => {
    const lease = (await acquireDownloadSync(now))!;
    await finishDownloadSync('wrong', emptyDownloadSummary('pending', 'wrong', now), ['wrong'], new Date(now.getTime() + 60_000));
    expect((await readDownloadSync()).payload).toBeNull();
    await finishDownloadSync(lease.token, emptyDownloadSummary('pending', 'valid', now), ['one'], new Date(now.getTime() + 60_000));
    expect((await readDownloadSync()).payload?.message).toBe('valid');
    expect(await acquireDownloadSync(now)).toBeNull();
  });
});
