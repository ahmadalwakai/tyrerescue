export const CUSTOMER_APP_STORE_ID = '6782555222';

export interface AppDownloadSummary {
  appId: typeof CUSTOMER_APP_STORE_ID;
  metric: 'first_time_downloads';
  status: 'ready' | 'pending' | 'not_configured' | 'unavailable';
  firstTimeDownloads: number | null;
  periodStart: string | null;
  periodEnd: string | null;
  checkedAt: string;
  lastReportDate: string | null;
  message: string;
  stale: boolean;
  coverage: 'available_period' | 'all_time';
}

export interface DownloadDay {
  date: string;
  firstTimeDownloads: number;
  processingDate: string;
  instanceId: string;
}

export function emptyDownloadSummary(status: AppDownloadSummary['status'], message: string, now = new Date()): AppDownloadSummary {
  return { appId: CUSTOMER_APP_STORE_ID, metric: 'first_time_downloads', status, firstTimeDownloads: null,
    periodStart: null, periodEnd: null, checkedAt: now.toISOString(), lastReportDate: null, message, stale: false, coverage: 'available_period' };
}
