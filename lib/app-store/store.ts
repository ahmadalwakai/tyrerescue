import 'server-only';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { CUSTOMER_APP_STORE_ID, type AppDownloadSummary, type DownloadDay } from './types';

export interface DownloadSyncState {
  payload: AppDownloadSummary | null;
  processedInstanceIds: string[];
  nextSyncAt: string | null;
}

function parseState(row: Record<string, unknown> | undefined): DownloadSyncState {
  return {
    payload: row?.payload && typeof row.payload === 'object' ? row.payload as AppDownloadSummary : null,
    processedInstanceIds: Array.isArray(row?.processed_instance_ids) ? row.processed_instance_ids.filter((id): id is string => typeof id === 'string') : [],
    nextSyncAt: row?.next_sync_at ? new Date(row.next_sync_at as string | Date).toISOString() : null,
  };
}

export async function readDownloadSync(): Promise<DownloadSyncState> {
  const result = await db.execute(sql`SELECT payload, processed_instance_ids, next_sync_at FROM app_store_download_sync WHERE app_id = ${CUSTOMER_APP_STORE_ID}`);
  return parseState(result.rows[0]);
}

/** One shared lease keeps every open admin phone from starting an Apple crawl. */
export async function acquireDownloadSync(now = new Date()): Promise<{ token: string; state: DownloadSyncState } | null> {
  const token = randomUUID(), leaseUntil = new Date(now.getTime() + 5 * 60_000).toISOString();
  const result = await db.execute(sql`
    INSERT INTO app_store_download_sync (app_id, lease_token, lease_until)
    VALUES (${CUSTOMER_APP_STORE_ID}, ${token}, ${leaseUntil}::timestamptz)
    ON CONFLICT (app_id) DO UPDATE SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until
    WHERE (app_store_download_sync.lease_until IS NULL OR app_store_download_sync.lease_until < ${now.toISOString()}::timestamptz)
      AND (app_store_download_sync.next_sync_at IS NULL OR app_store_download_sync.next_sync_at <= ${now.toISOString()}::timestamptz)
    RETURNING payload, processed_instance_ids, next_sync_at
  `);
  return result.rows[0] ? { token, state: parseState(result.rows[0]) } : null;
}

export async function persistDownloadDays(days: DownloadDay[], token: string): Promise<void> {
  if (days.length === 0) return;
  const data = JSON.stringify(days);
  const conflict = await db.execute(sql`
    SELECT 1 FROM jsonb_to_recordset(${data}::jsonb)
      AS item(date text, "firstTimeDownloads" integer, "processingDate" text, "instanceId" text)
    JOIN app_store_download_days saved ON saved.app_id = ${CUSTOMER_APP_STORE_ID} AND saved.report_date = item.date::date
    WHERE saved.processing_date = item."processingDate"::date AND saved.first_time_downloads <> item."firstTimeDownloads"
      AND EXISTS (SELECT 1 FROM app_store_download_sync WHERE app_id = ${CUSTOMER_APP_STORE_ID} AND lease_token = ${token})
    LIMIT 1
  `);
  if (conflict.rows.length) throw new Error('Conflicting App Store report partitions');
  // A crash after the UPSERT is safe: replay replaces the same date, never adds it.
  await db.execute(sql`
    INSERT INTO app_store_download_days (app_id, report_date, first_time_downloads, processing_date, instance_id)
    SELECT ${CUSTOMER_APP_STORE_ID}, item.date::date, item."firstTimeDownloads", item."processingDate"::date, item."instanceId"
    FROM jsonb_to_recordset(${data}::jsonb) AS item(date text, "firstTimeDownloads" integer, "processingDate" text, "instanceId" text)
    WHERE EXISTS (SELECT 1 FROM app_store_download_sync WHERE app_id = ${CUSTOMER_APP_STORE_ID} AND lease_token = ${token})
    ON CONFLICT (app_id, report_date) DO UPDATE SET
      first_time_downloads = EXCLUDED.first_time_downloads,
      processing_date = EXCLUDED.processing_date,
      instance_id = EXCLUDED.instance_id,
      updated_at = NOW()
    WHERE EXCLUDED.processing_date >= app_store_download_days.processing_date
  `);
}

export async function readDownloadTotals(): Promise<{ firstTimeDownloads: number; periodStart: string; periodEnd: string; lastReportDate: string } | null> {
  const result = await db.execute(sql`
    SELECT COUNT(*)::int AS days, SUM(first_time_downloads)::bigint AS total,
      MIN(report_date)::text AS start, MAX(report_date)::text AS end, MAX(processing_date)::text AS processed
    FROM app_store_download_days WHERE app_id = ${CUSTOMER_APP_STORE_ID}
  `);
  const row = result.rows[0];
  if (!row || !Number(row.days)) return null;
  const count = Number(row.total);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid stored App Store total');
  return { firstTimeDownloads: count, periodStart: String(row.start), periodEnd: String(row.end), lastReportDate: String(row.processed) };
}

export async function finishDownloadSync(token: string, payload: AppDownloadSummary, instanceIds: string[], nextSyncAt: Date): Promise<void> {
  await db.execute(sql`
    UPDATE app_store_download_sync SET payload = ${JSON.stringify(payload)}::jsonb,
      processed_instance_ids = ${JSON.stringify([...new Set(instanceIds)])}::jsonb,
      next_sync_at = ${nextSyncAt.toISOString()}::timestamptz,
      lease_token = NULL, lease_until = NULL, updated_at = NOW()
    WHERE app_id = ${CUSTOMER_APP_STORE_ID} AND lease_token = ${token}
  `);
}
