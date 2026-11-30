/**
 * Google Ads "conversions from clicks" import file (legacy click import).
 * Column names must match Google's template exactly.
 * https://support.google.com/google-ads/answer/7014069
 */

export interface OfflineConversionRow {
  refNumber: string;
  gclid: string;
  paidAt: Date;
  amount: number;
}

const TIME_ZONE = 'Europe/London';
const HEADER = [
  'Google Click ID',
  'Conversion Name',
  'Conversion Time',
  'Conversion Value',
  'Conversion Currency',
  'Order ID',
  'Ad User Data',
];

/** "yyyy-MM-dd HH:mm:ss" in London time; the file declares the time zone. */
export function formatConversionTime(date: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: TIME_ZONE,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * One row per paid booking. Order ID is the booking reference, the same value
 * the website tag sends as transaction_id, so Google can de-duplicate within
 * the import action. Rows with a malformed click id or value are skipped.
 */
export function buildOfflineConversionsCsv(rows: OfflineConversionRow[], conversionName: string): string {
  const lines = [`Parameters:TimeZone=${TIME_ZONE}`, HEADER.join(',')];
  for (const row of rows) {
    if (!/^[\w-]{10,255}$/.test(row.gclid)) continue;
    if (!Number.isFinite(row.amount) || row.amount <= 0 || Number.isNaN(row.paidAt.getTime())) continue;
    lines.push([
      row.gclid,
      conversionName,
      formatConversionTime(row.paidAt),
      row.amount.toFixed(2),
      'GBP',
      row.refNumber,
      'Granted',
    ].map(csvField).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
