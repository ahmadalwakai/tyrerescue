import 'server-only';
import { and, desc, eq, gt } from 'drizzle-orm';
import { db } from '@/lib/db';
import { adminNotifications } from '@/lib/db/schema';
import { sendAdminOpsPush } from '@/lib/notifications/admin-ops-push';
import { createAdminNotification } from '@/lib/notifications/create-admin-notification';
import { NOTIFICATION_TYPES } from '@/lib/notifications/types';

const ALERT_WINDOW_HOURS = 6;

/** One alert per job in this window, however often the job keeps failing. */
export const CRON_ALERT_WINDOW_MS = ALERT_WINDOW_HOURS * 60 * 60 * 1000;

const MAX_DETAIL_LENGTH = 200;
/** No more of an error's text than this is ever looked at. */
const MAX_SCANNED_LENGTH = 2_000;
const MAX_RESPONSE_BYTES = 4096;

export type CronRunFailure =
  | { kind: 'threw'; error: unknown }
  | { kind: 'response'; response: unknown };

/** `already_alerted`: an alert for the job is on record, or another failed run is raising it right now. */
export type CronAlertOutcome = 'sent' | 'already_alerted' | 'not_sent';

/**
 * When this server instance last knew of an alert for each job. A job that
 * fails every minute is then answered from memory. The admin_notifications
 * row stays the record that every other instance checks.
 */
const lastAlertAt = new Map<string, number>();

/**
 * Jobs whose alert this instance is looking up or saving right now, and since
 * when. Two failed runs of one job that overlap (or that follow each other
 * while the database is slow) would otherwise both find no earlier alert and
 * both save one. The later run leaves it to the first.
 *
 * This holds within one server instance. Two instances can still each raise
 * an alert for the same job in the same moment.
 */
const alertUnderWay = new Map<string, { since: number }>();

/** An alert still under way after this long is taken for lost, so a stuck one cannot silence its job for good. */
const ALERT_UNDER_WAY_MAX_MS = 5 * 60 * 1000;

/** Text that must never reach a notification or a phone's lock screen. */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // user:password@ inside a URL, such as a database connection string.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[hidden]@'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [hidden]'],
  // Stripe keys and webhook secrets.
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g, '[hidden]'],
  [/\bwhsec_[A-Za-z0-9]{8,}/g, '[hidden]'],
  [/\b(api[_-]?key|access[_-]?token|token|secret|password|passwd|pwd|signature|key)=[^\s&"']+/gi, '$1=[hidden]'],
];

/**
 * Tell the admins that a scheduled job failed: one warning notification, at
 * most once per job every six hours. Never throws; the caller's response does
 * not depend on the outcome.
 */
export async function reportCronFailure(
  name: string,
  failure: CronRunFailure,
  now: Date = new Date(),
): Promise<CronAlertOutcome> {
  let mine: { since: number } | undefined;
  try {
    const windowStart = now.getTime() - CRON_ALERT_WINDOW_MS;
    const remembered = lastAlertAt.get(name);
    if (remembered !== undefined && remembered > windowStart) return 'already_alerted';

    const underWay = alertUnderWay.get(name);
    if (underWay && now.getTime() - underWay.since < ALERT_UNDER_WAY_MAX_MS) return 'already_alerted';
    mine = { since: now.getTime() };
    alertUnderWay.set(name, mine);

    // Read first: when the database is slow the response is sent before the
    // lookup returns, and its body cannot be read any more after that.
    const { detail, httpStatus } = await describeFailure(failure);

    // There is no table for cron state: the earlier notification is the record.
    const [earlier] = await db
      .select({ createdAt: adminNotifications.createdAt })
      .from(adminNotifications)
      .where(
        and(
          eq(adminNotifications.type, NOTIFICATION_TYPES.CRON_FAILED),
          eq(adminNotifications.entityId, name),
          gt(adminNotifications.createdAt, new Date(windowStart)),
        ),
      )
      .orderBy(desc(adminNotifications.createdAt))
      .limit(1);
    if (earlier) {
      lastAlertAt.set(name, new Date(earlier.createdAt).getTime());
      return 'already_alerted';
    }

    const time = now.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
    const day = now.toLocaleDateString('en-GB', {
      timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short',
    });
    const happened = `Failed at ${time} on ${day}${httpStatus === null ? '' : ` (HTTP ${httpStatus})`}`
      + (detail ? `: ${detail}` : '');

    const title = `Automatic task failed: ${name}`;
    const body = `${happened}${/[.!?…]$/.test(happened) ? '' : '.'} Not reported again for ${ALERT_WINDOW_HOURS} hours, even if it keeps failing.`;

    // Warning, not critical: it reaches the admins' browsers as a normal push
    // and never rings like an emergency booking.
    const saved = await createAdminNotification({
      type: NOTIFICATION_TYPES.CRON_FAILED,
      title,
      body,
      entityType: 'cron',
      entityId: name,
      severity: 'warning',
      link: '/admin/notifications',
      createdBy: 'cron-monitor',
      metadata: { job: name, failedAt: now.toISOString(), httpStatus, error: detail || null },
    });
    if (!saved) return 'not_sent';

    lastAlertAt.set(name, now.getTime());
    // The admin inbox is rarely opened and no browser has push turned on, so
    // the row alone is seen by nobody. The staff iPhones are what gets read.
    // No sound: a job can fail at any hour, and this can wait until morning.
    // Waited for, so the platform stays up until it has gone (see monitor.ts).
    // The phone shows this on its lock screen, so it gets no error text: the
    // saved notification, behind a login, keeps the detail.
    const phoneBody = `Failed at ${time} on ${day}${httpStatus === null ? '' : ` (HTTP ${httpStatus})`}. Details are in Admin > Notifications.`;
    await sendAdminOpsPush({ kind: 'cron_failed', title, body: phoneBody, silent: true, data: { job: name } });
    return 'sent';
  } catch (error) {
    console.error(`[cron/${name}] failure alert not sent`, error);
    return 'not_sent';
  } finally {
    // Only this run's own mark: a later run may have taken over from one that was stuck.
    if (mine && alertUnderWay.get(name) === mine) alertUnderWay.delete(name);
  }
}

async function describeFailure(failure: CronRunFailure): Promise<{ detail: string; httpStatus: number | null }> {
  if (failure.kind === 'threw') return { detail: safeDetail(errorMessage(failure.error)), httpStatus: null };
  const status = (failure.response as { status?: unknown } | null | undefined)?.status;
  if (typeof status !== 'number') return { detail: 'no response was returned', httpStatus: null };
  return { detail: safeDetail(await responseMessage(failure.response)), httpStatus: status };
}

/** What went wrong, with the causes behind it: "fetch failed: getaddrinfo ENOTFOUND host". */
function errorMessage(error: unknown, depth = 0): string {
  if (typeof error === 'string') return error;
  if (typeof error !== 'object' || error === null) return '';
  const { message, name, cause } = error as { message?: unknown; name?: unknown; cause?: unknown };
  const own = hideQuery(typeof message === 'string' && message ? message : typeof name === 'string' ? name : '');
  const deeper = depth < 2 ? errorMessage(cause, depth + 1) : '';
  if (!deeper || own.includes(deeper)) return own;
  return own ? `${own}: ${deeper}` : deeper;
}

/**
 * Drizzle's message is the whole SQL text and its parameters, which can hold
 * customer details. The cause says what actually went wrong.
 */
function hideQuery(message: string): string {
  return message.replace(/Failed query:[\s\S]*/, 'Database query failed');
}

/** The handler's own `error` text from a JSON body, when it gave one. */
async function responseMessage(response: unknown): Promise<string> {
  if (!(response instanceof Response) || response.bodyUsed) return '';
  // Only a JSON body is read: it is small and it ends.
  if (!/\bjson\b/i.test(response.headers.get('content-type') ?? '')) return '';
  try {
    const parsed: unknown = JSON.parse(await readBodyStart(response));
    if (typeof parsed === 'object' && parsed !== null) {
      const { error, message } = parsed as Record<string, unknown>;
      if (typeof error === 'string') return error;
      if (typeof message === 'string') return message;
    }
  } catch {
    // Unreadable or not JSON: the status code alone is reported.
  }
  return '';
}

/** Read from a copy, so the response itself is still sent whole. */
async function readBodyStart(response: Response): Promise<string> {
  const reader = response.clone().body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (bytes < MAX_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return text;
}

/**
 * A control character, or half of a character pair (cut text can end in one).
 * Postgres refuses a NUL in text and half a pair in JSON, and the alert would be lost.
 */
function cannotBeStored(character: string): boolean {
  return character < ' ' || character === '\u007f'
    || (character.length === 1 && character >= '\ud800' && character <= '\udfff');
}

/** One line, no query text, no secrets, nothing the database refuses, and short. */
function safeDetail(message: string): string {
  let text = [...hideQuery(message).slice(0, MAX_SCANNED_LENGTH)]
    .map((character) => (cannotBeStored(character) ? ' ' : character))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  // Counted in whole characters, so an emoji is never cut in half.
  const characters = [...text];
  if (characters.length <= MAX_DETAIL_LENGTH) return text;
  return `${characters.slice(0, MAX_DETAIL_LENGTH - 1).join('').trimEnd()}…`;
}
