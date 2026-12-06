import 'server-only';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { importPKCS8, SignJWT } from 'jose';
import { CUSTOMER_APP_STORE_ID, type DownloadDay } from './types';

const API_ORIGIN = 'https://api.appstoreconnect.apple.com';
const MAX_SEGMENT_BYTES = 20 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 80 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
// Apple's names for the report. The live API returned 'App Downloads Standard' on 2 and 6 Dec 2026;
// in 2024 it was 'App Store Downloads Standard'. Apple says report values are not case sensitive.
// 'App Downloads Detailed' carries the same downloads split further and has no daily files.
const DOWNLOAD_REPORT_NAMES = new Set(['app downloads standard', 'app store downloads standard']);
const isDownloadReport = (name: unknown) => typeof name === 'string' && DOWNLOAD_REPORT_NAMES.has(name.trim().toLowerCase());
// Download Type values seen in live reports on 6 Dec 2026, normalised by downloadType().
// An unrecognised value stops the import instead of silently counting it as zero.
const FIRST_TIME_DOWNLOAD = 'first time download';
const OTHER_DOWNLOAD_TYPES = new Set(['redownload', 'auto update', 'manual update', 'restore']);
const downloadType = (value: string) => value.trim().toLowerCase().replace(/[\s_-]+/g, ' ');

export interface AppleCredentials { keyId: string; issuerId: string; privateKey: string }
export function readAppleCredentials(): AppleCredentials | null {
  const keyId = process.env.APP_STORE_CONNECT_KEY_ID?.trim();
  const issuerId = process.env.APP_STORE_CONNECT_ISSUER_ID?.trim();
  const privateKey = process.env.APP_STORE_CONNECT_PRIVATE_KEY?.replace(/\\n/g, '\n').trim();
  return keyId && issuerId && privateKey ? { keyId, issuerId, privateKey } : null;
}

export class AppleReportError extends Error {
  constructor(public readonly reason: 'access' | 'transport' | 'invalid_report' | 'limit', message: string) {
    super(message); this.name = 'AppleReportError';
  }
}

export function validDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

/** Apple delivers tab-separated data. Quoted tabs/newlines must not shift columns. */
function parseTsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], value = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { value += '"'; i++; }
      else if (quoted || value.length === 0) quoted = !quoted;
      else value += char;
    } else if (!quoted && (char === '\t' || char === '\n')) {
      row.push(value.replace(/\r$/, '')); value = '';
      if (char === '\n') { if (row.some(Boolean)) rows.push(row); row = []; }
    } else value += char;
  }
  if (quoted) throw new AppleReportError('invalid_report', 'Incomplete report text');
  if (value || row.length) { row.push(value.replace(/\r$/, '')); if (row.some(Boolean)) rows.push(row); }
  return rows;
}

/** Sum all segments of ONE instance before choosing the latest date partition. */
export function parseDownloadInstance(segments: string[], processingDate: string, instanceId: string): DownloadDay[] {
  if (!validDate(processingDate)) throw new AppleReportError('invalid_report', 'Invalid processing date');
  const days = new Map<string, number>();
  for (const segment of segments) {
    const [header, ...rows] = parseTsv(segment.replace(/^\uFEFF/, ''));
    if (!header) throw new AppleReportError('invalid_report', 'Empty report segment');
    const columns = ['Date', 'App Apple Identifier', 'Download Type', 'Counts'].map((name) => header.indexOf(name));
    if (columns.some((index) => index < 0)) throw new AppleReportError('invalid_report', 'Unexpected report columns');
    for (const row of rows) {
      if (row.length !== header.length) throw new AppleReportError('invalid_report', 'Incomplete report row');
      if (row[columns[1]] !== CUSTOMER_APP_STORE_ID) continue;
      const date = row[columns[0]], countText = row[columns[3]];
      if (!validDate(date) || date > processingDate || !/^\d+$/.test(countText)) throw new AppleReportError('invalid_report', 'Invalid report value');
      const count = Number(countText);
      if (!Number.isSafeInteger(count)) throw new AppleReportError('invalid_report', 'Invalid report count');
      // Apple writes 'First-time download'; its documentation capitalises it differently.
      const type = downloadType(row[columns[2]]);
      if (type !== FIRST_TIME_DOWNLOAD && !OTHER_DOWNLOAD_TYPES.has(type)) throw new AppleReportError('invalid_report', 'Unknown download type');
      // Presence of other download types establishes a real zero first-time count.
      if (!days.has(date)) days.set(date, 0);
      if (type === FIRST_TIME_DOWNLOAD) {
        const total = days.get(date)! + count;
        if (!Number.isSafeInteger(total)) throw new AppleReportError('invalid_report', 'Invalid report total');
        days.set(date, total);
      }
    }
  }
  return Array.from(days, ([date, firstTimeDownloads]) => ({ date, firstTimeDownloads, processingDate, instanceId }));
}

/** Apple says newer processing dates replace whole event-date partitions. */
export function latestDownloadDays(days: DownloadDay[]): DownloadDay[] {
  const latest = new Map<string, DownloadDay>();
  for (const day of days) {
    const previous = latest.get(day.date);
    if (!previous || day.processingDate > previous.processingDate) latest.set(day.date, day);
    else if (day.processingDate === previous.processingDate && day.firstTimeDownloads !== previous.firstTimeDownloads) {
      throw new AppleReportError('invalid_report', 'Conflicting report partitions');
    }
  }
  return [...latest.values()].sort((a, b) => a.date.localeCompare(b.date));
}

type Resource = { id: string; attributes?: Record<string, unknown> };
type ApiPage = { data: Resource[]; links?: { next?: string | null } };
export interface AppleReportBatch { days: DownloadDay[]; processedInstanceIds: string[]; hasActiveRequest: boolean; hasSnapshot: boolean; hasMore: boolean; incomplete: boolean }

export async function downloadAppleReportBatch(
  credentials: AppleCredentials,
  alreadyProcessed: ReadonlySet<string> = new Set(),
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<AppleReportBatch> {
  const deadline = Date.now() + 45_000;
  const requestSignal = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new AppleReportError('limit', 'Report time limit');
    return AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining));
  };
  const privateKey = await importPKCS8(credentials.privateKey, 'ES256');
  const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: credentials.keyId, typ: 'JWT' })
    .setIssuer(credentials.issuerId).setAudience('appstoreconnect-v1').setIssuedAt(Math.floor(now.getTime() / 1000))
    .setExpirationTime(Math.floor(now.getTime() / 1000) + 10 * 60).sign(privateKey);
  let requests = 0;
  async function list(path: string): Promise<Resource[]> {
    const resources: Resource[] = [], visited = new Set<string>();
    let next: string | null = new URL(path, API_ORIGIN).toString();
    while (next) {
      const url = new URL(next);
      if (url.origin !== API_ORIGIN || url.username || url.password || visited.has(next)) throw new AppleReportError('invalid_report', 'Invalid report pagination');
      visited.add(next);
      if (++requests > 250 || visited.size > 30) throw new AppleReportError('limit', 'Report request limit');
      const response = await fetcher(url, { headers: { Authorization: `Bearer ${token}` }, signal: requestSignal(), cache: 'no-store', redirect: 'error' });
      if (!response.ok) throw new AppleReportError(response.status === 401 || response.status === 403 ? 'access' : 'transport', 'Apple report request failed');
      const page = await response.json() as ApiPage;
      if (!Array.isArray(page.data) || page.data.some((item) => typeof item?.id !== 'string')) throw new AppleReportError('invalid_report', 'Invalid report response');
      resources.push(...page.data);
      next = page.links?.next ?? null;
    }
    return [...new Map(resources.map((resource) => [resource.id, resource])).values()];
  }
  const reportRequests = await list(`/v1/apps/${CUSTOMER_APP_STORE_ID}/analyticsReportRequests?limit=200`);
  const hasActiveRequest = reportRequests.some((request) => request.attributes?.accessType === 'ONGOING' && request.attributes.stoppedDueToInactivity !== true);
  const hasSnapshot = reportRequests.some((request) => request.attributes?.accessType === 'ONE_TIME_SNAPSHOT');
  const reportIds = new Set<string>();
  let listedReports = 0;
  for (const request of reportRequests) {
    const reports = await list(`/v1/analyticsReportRequests/${encodeURIComponent(request.id)}/reports?limit=200`);
    listedReports += reports.length;
    for (const report of reports) if (isDownloadReport(report.attributes?.name)) reportIds.add(report.id);
  }
  // Apple listing reports without ours means the name changed. Saying so keeps the
  // last count marked stale; finding nothing would freeze it while it looked current.
  if (listedReports > 0 && reportIds.size === 0) throw new AppleReportError('invalid_report', 'Download report not found');
  const instances = new Map<string, Resource>();
  for (const reportId of reportIds) {
    const listInstances = await list(`/v1/analyticsReports/${encodeURIComponent(reportId)}/instances?filter%5Bgranularity%5D=DAILY&limit=200`);
    for (const instance of listInstances) {
      if (instance.attributes?.granularity === 'DAILY' && !alreadyProcessed.has(instance.id)) instances.set(instance.id, instance);
    }
  }
  // New reports must not be starved behind older instances still generating.
  const ordered = [...instances.values()].sort((a, b) => String(b.attributes?.processingDate).localeCompare(String(a.attributes?.processingDate)));
  const days: DownloadDay[] = [], processedInstanceIds: string[] = [];
  let examined = 0, incomplete = false;
  // Bound each sync; following syncs continue from durable processed IDs.
  for (const instance of ordered) {
    if (processedInstanceIds.length >= 35) break;
    if (deadline - Date.now() < REQUEST_TIMEOUT_MS) break;
    examined++;
    const processingDate = instance.attributes?.processingDate;
    if (!validDate(processingDate)) throw new AppleReportError('invalid_report', 'Invalid processing date');
    const segments = await list(`/v1/analyticsReportInstances/${encodeURIComponent(instance.id)}/segments?limit=200`);
    if (segments.length === 0) { incomplete = true; continue; } // Still generating is not a zero.
    const textSegments: string[] = [];
    for (const segment of segments) {
      const attributes = segment.attributes ?? {};
      if (typeof attributes.url !== 'string') throw new AppleReportError('invalid_report', 'Missing report download');
      const url = new URL(attributes.url);
      const allowedHost = /(?:^|\.)(?:amazonaws\.com|apple\.com|mzstatic\.com)$/.test(url.hostname);
      if (url.protocol !== 'https:' || !allowedHost || url.username || url.password) throw new AppleReportError('invalid_report', 'Invalid report download');
      const response = await fetcher(url, { signal: requestSignal(), cache: 'no-store', redirect: 'error' });
      if (!response.ok || !response.body) throw new AppleReportError('transport', 'Report download failed');
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
      try {
        for (;;) {
          const result = await reader.read(); if (result.done) break;
          bytes += result.value.byteLength;
          if (bytes > MAX_SEGMENT_BYTES) throw new AppleReportError('limit', 'Report is too large');
          chunks.push(result.value);
        }
      } finally { await reader.cancel(); }
      const compressed = Buffer.concat(chunks);
      if (typeof attributes.sizeInBytes === 'number' && attributes.sizeInBytes !== compressed.length) throw new AppleReportError('invalid_report', 'Incomplete report download');
      if (typeof attributes.checksum === 'string' && /^[a-f0-9]{32}$/i.test(attributes.checksum)
        && createHash('md5').update(compressed).digest('hex') !== attributes.checksum.toLowerCase()) throw new AppleReportError('invalid_report', 'Report checksum failed');
      textSegments.push(gunzipSync(compressed, { maxOutputLength: MAX_EXPANDED_BYTES }).toString('utf8'));
    }
    const parsed = parseDownloadInstance(textSegments, processingDate, instance.id);
    // A valid header-only report establishes no dated partition. Consume the
    // instance without inventing a date/zero or erasing a previously seen day.
    // Published totals therefore describe available reported days, not all time.
    days.push(...parsed);
    processedInstanceIds.push(instance.id);
  }
  return { days: latestDownloadDays(days), processedInstanceIds, hasActiveRequest, hasSnapshot, hasMore: ordered.length > examined || incomplete, incomplete };
}
