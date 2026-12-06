import { generateKeyPairSync, createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { downloadAppleReportBatch, latestDownloadDays, parseDownloadInstance, readAppleCredentials } from '../app-store/analytics';

const appId = '6782555222';
const header = 'Date\tApp Apple Identifier\tDownload Type\tCounts\tApp Name';
const row = (date: string, count: number | string, type = 'First-time Download', app = appId) => `${date}\t${app}\t${type}\t${count}\t"Tyre\tRescue"`;
const tsv = (...rows: string[]) => [header, ...rows, ''].join('\r\n');
const credentials = { keyId: 'SYNTHETIC', issuerId: 'synthetic-issuer', privateKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey };

describe('Apple first-time download report interpretation', () => {
  it('counts first downloads across all segments and excludes redownloads, updates, restores, and other apps', () => {
    const days = parseDownloadInstance([
      tsv(row('2026-10-23', 3), row('2026-10-23', 20, 'Redownload'), row('2026-10-23', 80, 'Auto-update'), row('2026-10-23', 7, 'Restore')),
      tsv(row('2026-10-23', 2, 'First-time download'), row('2026-10-24', 3, 'Manual update'), row('2026-10-24', 999, 'First-time Download', 'another-app')),
    ], '2026-10-25', 'one');
    expect(days).toEqual([
      { date: '2026-10-23', firstTimeDownloads: 5, processingDate: '2026-10-25', instanceId: 'one' },
      { date: '2026-10-24', firstTimeDownloads: 0, processingDate: '2026-10-25', instanceId: 'one' },
    ]);
  });
  it('replaces a whole date with its latest processing date, including a downward correction', () => {
    const old = parseDownloadInstance([tsv(row('2026-10-23', 10))], '2026-10-24', 'old');
    const corrected = parseDownloadInstance([tsv(row('2026-10-23', 7))], '2026-10-25', 'new');
    expect(latestDownloadDays([...corrected, ...old, ...corrected])).toEqual(corrected);
    expect(() => latestDownloadDays([...corrected, { ...corrected[0], firstTimeDownloads: 99 }])).toThrow('Conflicting');
  });
  it('reads the 12-column layout Apple actually delivers (live report shape, 6 Dec 2026)', () => {
    const live = [
      'Date\tApp Name\tApp Apple Identifier\tDownload Type\tApp Version\tDevice\tPlatform Version\tSource Type\tPage Type\tPre-Order\tTerritory\tCounts',
      '2026-11-29\tTyre Rescue\t6782555222\tFirst-time download\t1.0.7\tiPhone\tiOS 26.6\tWeb referrer\tProduct page\t\tGB\t2',
      '2026-11-29\tTyre Rescue\t6782555222\tAuto-update\t1.0.7\tiPhone\tiOS 18.7\tWeb referrer\tProduct page\t\tGB\t4',
      '2026-11-30\tTyre Rescue\t6782555222\tManual update\t1.0.7\tiPhone\tiOS 27.2\tApp Store search\tNo page\t\tGB\t1',
      '',
    ].join('\n');
    expect(parseDownloadInstance([live], '2026-12-01', 'live')).toEqual([
      { date: '2026-11-29', firstTimeDownloads: 2, processingDate: '2026-12-01', instanceId: 'live' },
      { date: '2026-11-30', firstTimeDownloads: 0, processingDate: '2026-12-01', instanceId: 'live' },
    ]);
  });
  it('stops on an unrecognised download type instead of counting it as zero', () => {
    expect(() => parseDownloadInstance([tsv(row('2026-10-23', 4, 'New download'))], '2026-10-25', 'renamed')).toThrow('Unknown download type');
    expect(parseDownloadInstance([tsv(row('2026-10-23', 4, 'New download', 'another-app'))], '2026-10-25', 'other')).toEqual([]);
  });
  it('does not invent zero from empty/header-only data and rejects malformed fields', () => {
    expect(parseDownloadInstance([tsv()], '2026-10-25', 'empty')).toEqual([]);
    for (const input of ['wrong\theader', tsv(row('2026-02-30', 3)), tsv(row('2026-10-23', -1)), tsv(row('2026-10-23', '2.5')), tsv(row('2026-10-23', 'NaN'))]) {
      expect(() => parseDownloadInstance([input], '2026-10-25', 'bad')).toThrow();
    }
  });
  it('reads only server credential names and supports escaped PEM newlines', () => {
    vi.stubEnv('APP_STORE_CONNECT_KEY_ID', '');
    expect(readAppleCredentials()).toBeNull();
    vi.stubEnv('APP_STORE_CONNECT_KEY_ID', 'key'); vi.stubEnv('APP_STORE_CONNECT_ISSUER_ID', 'issuer');
    vi.stubEnv('APP_STORE_CONNECT_PRIVATE_KEY', 'line1\\nline2');
    expect(readAppleCredentials()?.privateKey).toBe('line1\nline2');
    vi.unstubAllEnvs();
  });
});

describe('Apple report API pagination and segment integrity', () => {
  function fixture() {
    const calls: Array<{ url: string; authorized: boolean }> = [];
    const downloads = [gzipSync(tsv(row('2026-10-23', 3))), gzipSync(tsv(row('2026-10-23', 2)))];
    const pages: Record<string, unknown> = {
      '/v1/apps/6782555222/analyticsReportRequests?limit=200': { data: [{ id: 'ongoing', attributes: { accessType: 'ONGOING' } }], links: { next: 'https://api.appstoreconnect.apple.com/requests-page-two' } },
      '/requests-page-two': { data: [{ id: 'snapshot', attributes: { accessType: 'ONE_TIME_SNAPSHOT' } }] },
      '/v1/analyticsReportRequests/ongoing/reports?limit=200': { data: [{ id: 'standard', attributes: { name: 'App Downloads Standard' } }, { id: 'detailed', attributes: { name: 'App Downloads Detailed' } }] },
      '/v1/analyticsReportRequests/snapshot/reports?limit=200': { data: [{ id: 'standard', attributes: { name: 'App Downloads Standard' } }] },
      '/v1/analyticsReports/standard/instances?filter%5Bgranularity%5D=DAILY&limit=200': { data: [{ id: 'one', attributes: { processingDate: '2026-10-25', granularity: 'DAILY' } }, { id: 'monthly', attributes: { processingDate: '2026-10-25', granularity: 'MONTHLY' } }] },
      '/v1/analyticsReportInstances/one/segments?limit=200': { data: downloads.map((download, index) => ({ id: `segment-${index}`, attributes: { url: `https://reporting.s3.amazonaws.com/${index}.gz`, sizeInBytes: download.length, checksum: createHash('md5').update(download).digest('hex') } })) },
    };
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url: url.toString(), authorized: new Headers(init?.headers).has('Authorization') });
      if (url.hostname === 'reporting.s3.amazonaws.com') return new Response(new Uint8Array(downloads[Number(url.pathname[1])]) as BodyInit);
      const page = pages[url.pathname + url.search];
      if (!page) throw new Error(`Unexpected test request ${url.pathname}`);
      return Response.json(page);
    });
    return { calls, pages, fetcher };
  }
  it('follows pages, selects standard DAILY report, combines segments, and never sends the API JWT to downloads', async () => {
    const f = fixture();
    const batch = await downloadAppleReportBatch(credentials, new Set(), f.fetcher);
    expect(batch.days[0].firstTimeDownloads).toBe(5);
    expect(batch.processedInstanceIds).toEqual(['one']);
    expect(batch).toMatchObject({ hasSnapshot: true, hasActiveRequest: true, hasMore: false, incomplete: false });
    expect(f.calls.filter((call) => call.url.includes('amazonaws')).every((call) => !call.authorized)).toBe(true);
    expect(f.calls.filter((call) => call.url.includes('api.appstoreconnect')).every((call) => call.authorized)).toBe(true);
  });
  it('does not download already persisted instances on each polling request', async () => {
    const f = fixture();
    expect((await downloadAppleReportBatch(credentials, new Set(['one']), f.fetcher)).days).toEqual([]);
    expect(f.calls.some((call) => call.url.includes('/segments'))).toBe(false);
  });
  it('marks reports with no segments as incomplete, not zero or processed', async () => {
    const f = fixture(); f.pages['/v1/analyticsReportInstances/one/segments?limit=200'] = { data: [] };
    const result = await downloadAppleReportBatch(credentials, new Set(), f.fetcher);
    expect(result).toMatchObject({ days: [], processedInstanceIds: [], incomplete: true });
  });
  it('consumes validated header-only reports without inventing a zero date or leaving the import pending forever', async () => {
    const f = fixture(), empty = gzipSync(tsv());
    f.pages['/v1/analyticsReportInstances/one/segments?limit=200'] = { data: [{ id: 'empty-segment', attributes: {
      url: 'https://reporting.s3.amazonaws.com/empty.gz', sizeInBytes: empty.length, checksum: createHash('md5').update(empty).digest('hex'),
    } }] };
    const fetcher: typeof fetch = async (input, init) => String(input).includes('/empty.gz')
      ? new Response(new Uint8Array(empty) as BodyInit) : f.fetcher(input, init);
    const result = await downloadAppleReportBatch(credentials, new Set(), fetcher);
    expect(result).toMatchObject({ days: [], processedInstanceIds: ['one'], incomplete: false, hasMore: false });
  });
  it('fails loudly when Apple lists reports but none has the download report name', async () => {
    const f = fixture();
    const renamed = { data: [{ id: 'standard', attributes: { name: 'App Store Downloads' } }] };
    f.pages['/v1/analyticsReportRequests/ongoing/reports?limit=200'] = renamed;
    f.pages['/v1/analyticsReportRequests/snapshot/reports?limit=200'] = renamed;
    await expect(downloadAppleReportBatch(credentials, new Set(), f.fetcher)).rejects.toThrow('Download report not found');
  });
  it('also accepts the name Apple used in 2024, in any letter case', async () => {
    const f = fixture();
    f.pages['/v1/analyticsReportRequests/ongoing/reports?limit=200'] = { data: [{ id: 'standard', attributes: { name: 'App Store Downloads Standard' } }] };
    f.pages['/v1/analyticsReportRequests/snapshot/reports?limit=200'] = { data: [{ id: 'standard', attributes: { name: 'APP DOWNLOADS STANDARD' } }] };
    expect((await downloadAppleReportBatch(credentials, new Set(), f.fetcher)).days[0].firstTimeDownloads).toBe(5);
  });
  it('treats a request whose reports are not listed yet as pending, not as a renamed report', async () => {
    const f = fixture();
    f.pages['/v1/analyticsReportRequests/ongoing/reports?limit=200'] = { data: [] };
    f.pages['/v1/analyticsReportRequests/snapshot/reports?limit=200'] = { data: [] };
    expect(await downloadAppleReportBatch(credentials, new Set(), f.fetcher)).toMatchObject({ days: [], processedInstanceIds: [], hasMore: false });
  });
  it('rejects foreign pagination origins before sending a credential', async () => {
    const f = fixture(); f.pages['/requests-page-two'] = { data: [], links: { next: 'https://untrusted.example/steal' } };
    await expect(downloadAppleReportBatch(credentials, new Set(), f.fetcher)).rejects.toThrow('pagination');
    expect(f.calls.some((call) => call.url.includes('untrusted'))).toBe(false);
  });
  it('imports newer data even when more than 35 older instances are still missing segments', async () => {
    const f = fixture();
    const older = Array.from({ length: 36 }, (_, i) => ({ id: `waiting-${i}`, attributes: { processingDate: '2026-10-01', granularity: 'DAILY' } }));
    for (const item of older) f.pages[`/v1/analyticsReportInstances/${item.id}/segments?limit=200`] = { data: [] };
    f.pages['/v1/analyticsReports/standard/instances?filter%5Bgranularity%5D=DAILY&limit=200'] = {
      data: [...older, { id: 'one', attributes: { processingDate: '2026-10-25', granularity: 'DAILY' } }],
    };
    const result = await downloadAppleReportBatch(credentials, new Set(), f.fetcher);
    expect(result.days[0].firstTimeDownloads).toBe(5);
    expect(result.processedInstanceIds).toEqual(['one']);
    expect(result).toMatchObject({ hasMore: true, incomplete: true });
    expect(f.calls.find((call) => call.url.includes('/segments'))?.url).toContain('/one/segments');
  });
});
