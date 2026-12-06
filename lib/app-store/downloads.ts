import 'server-only';
import { AppleReportError, downloadAppleReportBatch, readAppleCredentials } from './analytics';
import { acquireDownloadSync, finishDownloadSync, persistDownloadDays, readDownloadSync, readDownloadTotals } from './store';
import { emptyDownloadSummary, type AppDownloadSummary } from './types';

const REFRESH_MS = 4 * 60 * 60_000;
const RETRY_MS = 15 * 60_000;
const APPLE_DELAY = 'Apple reports can take up to two days to become complete. Counts exclude redownloads and updates.';

/** Fast path for a phone: read only our durable aggregate, never crawl Apple. */
export async function readAppStoreDownloadSummary(now = new Date()): Promise<{ summary: AppDownloadSummary; needsRefresh: boolean }> {
  if (!readAppleCredentials()) return { summary: emptyDownloadSummary('not_configured', 'App Store download reporting is not connected yet.', now), needsRefresh: false };
  try {
    const current = await readDownloadSync();
    const needsRefresh = !current.nextSyncAt || Date.parse(current.nextSyncAt) <= now.getTime();
    return {
      summary: current.payload
        ? { ...current.payload, stale: current.payload.stale || (needsRefresh && current.payload.status === 'ready') }
        : emptyDownloadSummary('pending', 'Apple is preparing download reports. Initial reports usually take one to two days.', now),
      needsRefresh,
    };
  } catch {
    return { summary: emptyDownloadSummary('unavailable', 'App Store download reporting is temporarily unavailable.', now), needsRefresh: false };
  }
}

/** Called by the mobile read endpoint and the authenticated maintenance cron.
 * Durable cache + lease means polling phones do not repeatedly call Apple. */
export async function refreshAppStoreDownloads(now = new Date()): Promise<AppDownloadSummary> {
  const credentials = readAppleCredentials();
  if (!credentials) return emptyDownloadSummary('not_configured', 'App Store download reporting is not connected yet.', now);
  let cached: AppDownloadSummary | null = null;
  try {
    const current = await readDownloadSync();
    cached = current.payload;
    if (cached && current.nextSyncAt && Date.parse(current.nextSyncAt) > now.getTime()) return cached;
    const lease = await acquireDownloadSync(now);
    if (!lease) return cached
      ? { ...cached, stale: true, message: 'Refreshing App Store reports. The last available count is shown.' }
      : emptyDownloadSummary('pending', 'App Store download reporting is being refreshed.', now);
    cached = lease.state.payload;
    let payload: AppDownloadSummary;
    let processed = lease.state.processedInstanceIds;
    let interval = REFRESH_MS;
    try {
      const batch = await downloadAppleReportBatch(credentials, new Set(processed), fetch, now);
      await persistDownloadDays(batch.days, lease.token);
      const totals = await readDownloadTotals();
      processed = [...new Set([...processed, ...batch.processedInstanceIds])];
      payload = batch.hasMore || batch.incomplete
        ? cached?.status === 'ready'
          ? { ...cached, checkedAt: now.toISOString(), stale: true, message: 'App Store reports are still being imported. The last complete count is shown.' }
          : emptyDownloadSummary('pending', 'App Store download reports are still being imported. A complete count is not available yet.', now)
        : totals ? {
        ...emptyDownloadSummary('ready', APPLE_DELAY, now), ...totals,
        stale: !batch.hasActiveRequest,
        message: !batch.hasActiveRequest
          ? 'The last available report is shown. Ongoing App Store reporting needs to be enabled.'
          : batch.hasMore ? `Historical reports are still being imported. ${APPLE_DELAY}` : APPLE_DELAY,
      } : emptyDownloadSummary('pending', batch.hasActiveRequest
        ? 'Apple is preparing download reports. Initial reports usually take one to two days.'
        : 'App Store download reports need to be enabled in App Store Connect.', now);
      if (!totals || batch.hasMore || batch.incomplete || !batch.hasActiveRequest) interval = RETRY_MS;
    } catch (error) {
      interval = RETRY_MS;
      // The admin only sees "stale"; the reason belongs in the server log.
      console.error('[app-store-downloads] refresh failed:', error instanceof AppleReportError
        ? `${error.reason}: ${error.message}` : error instanceof Error ? error.message : 'unknown error');
      const message = error instanceof AppleReportError && error.reason === 'access'
        ? 'App Store reporting access is unavailable. Check the reporting key permissions.'
        : 'App Store download reports could not be refreshed. Automatic retry is scheduled.';
      payload = cached?.status === 'ready'
        ? { ...cached, checkedAt: now.toISOString(), stale: true, message }
        : emptyDownloadSummary('unavailable', message, now);
    }
    await finishDownloadSync(lease.token, payload, processed, new Date(now.getTime() + interval));
    return payload;
  } catch {
    // Missing storage/outages must never masquerade as zero downloads.
    return cached?.status === 'ready'
      ? { ...cached, stale: true, message: 'The last available App Store count is shown. Reporting is temporarily unavailable.' }
      : emptyDownloadSummary('unavailable', 'App Store download reporting is temporarily unavailable.', now);
  }
}
