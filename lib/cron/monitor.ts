import { unstable_rethrow } from 'next/navigation';
import { after, NextResponse } from 'next/server';
import type { CronAlertOutcome, CronRunFailure } from '@/lib/cron/failure-alert';

/**
 * Scheduled jobs (vercel.json "crons") used to fail without anyone being told.
 *
 * A route wrapped here answers as before: its own response goes back untouched,
 * and a run that throws still answers 500. What is new: a run that throws or
 * answers 5xx is logged with the job's name, and the admins get one
 * notification, at most once per job every six hours (failure-alert.ts).
 *
 * Authorisation stays inside each handler. An unauthorised call gets its 401
 * back and is not a failure.
 *
 * What this cannot see:
 * - a job that catches its own errors and answers 200. expire-unpaid-checkouts,
 *   reconcile-payments and booking-reminders count failed items and still
 *   answer 200, so they raise nothing even when every item fails;
 * - a run the platform stops for taking too long: nothing here runs after that;
 * - a CRON_SECRET that does not match: the schedule itself then gets 401 from
 *   every job, and a 401 is never a failure;
 * - a database that cannot be used: the alert is saved there and the phones are
 *   read from there, so nothing is sent.
 */

/**
 * A failed run waits this long for its alert to be saved, then answers anyway.
 * A slower alert carries on behind the response (keepServerUpFor).
 *
 * Kept short because the wait counts against the run's own time limit: a run
 * that fails in its last seconds could be stopped by the platform while it
 * waits, and then neither its answer nor its alert gets out.
 */
export const CRON_ALERT_TIMEOUT_MS = 3_000;

/** createAdminNotification starts its browser push without waiting for it. This long is allowed for it. */
const PUSH_GRACE_MS = 3_000;

type CronRouteHandler<Args extends unknown[]> = (...args: Args) => Response | Promise<Response>;

/**
 * `export const GET = withCronMonitoring('job-name', async (request: Request) => { ... })`
 *
 * The name must be unique per job: it is what the admins read, and alerts are
 * counted per name.
 */
export function withCronMonitoring<Args extends unknown[]>(
  name: string,
  handler: CronRouteHandler<Args>,
): (...args: Args) => Promise<Response> {
  return async function monitoredCronRoute(...args: Args): Promise<Response> {
    let response: Response;
    try {
      response = await handler(...args);
    } catch (error) {
      // redirect(), notFound() and the like throw to steer the request. They are not failures.
      try {
        unstable_rethrow(error);
      } catch (steer) {
        // It follows error.cause without a guard, so a cause that loops back
        // overflows the stack. That is still a failed job: log it and alert.
        if (!(steer instanceof RangeError) || steer === error) throw steer;
      }
      // Next.js no longer sees this error, so the stack has to be logged here.
      console.error(`[cron/${name}] run failed with an error`, error);
      await alertAdmins(name, { kind: 'threw', error });
      return NextResponse.json({ error: 'Scheduled job failed' }, { status: 500 });
    }

    const status = (response as { status?: unknown } | null | undefined)?.status;
    if (typeof status === 'number' && status < 500) return response;

    console.error(`[cron/${name}] run failed with ${typeof status === 'number' ? `HTTP ${status}` : 'no response'}`);
    await alertAdmins(name, { kind: 'response', response });
    return response;
  };
}

/**
 * Only the live site raises alerts. A test or a local dev server that makes a
 * job fail must not tell the admins, whatever database it points at. Nor must
 * a Vercel preview deployment: it is a production build and may share the live
 * database, but Vercel schedules nothing on it, so a job that fails there was
 * called by a person or a crawler, not by the schedule.
 *
 * VERCEL_ENV is "production", "preview" or "development" on Vercel. Where it
 * is missing the site is taken for live: better an alert too many than a
 * monitor that is switched off without anyone knowing.
 */
function raisesAlerts(): boolean {
  if (process.env.NODE_ENV !== 'production') return false;
  const deployment = process.env.VERCEL_ENV;
  return !deployment || deployment === 'production';
}

/**
 * Cannot throw and cannot hang: whatever happens to the alert, the job's own
 * response still goes back. The alert code is only loaded once a job has
 * failed, so a healthy run pays nothing for it.
 */
async function alertAdmins(name: string, failure: CronRunFailure): Promise<void> {
  if (!raisesAlerts()) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const alert = import('@/lib/cron/failure-alert')
      .then(({ reportCronFailure }) => reportCronFailure(name, failure))
      .catch((error: unknown): CronAlertOutcome => {
        console.error(`[cron/${name}] failure alert not sent`, error);
        return 'not_sent';
      });
    keepServerUpFor(alert);
    const timeout = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), CRON_ALERT_TIMEOUT_MS);
    });
    if ((await Promise.race([alert, timeout])) === 'timed_out') {
      console.error(`[cron/${name}] failure alert is slow: answered without waiting for it`);
    }
  } catch (error) {
    console.error(`[cron/${name}] failure alert not sent`, error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * A serverless instance can be frozen the moment its response has gone. Ask
 * the platform to stay up until the alert is saved, and then a little longer
 * for the browser push that starts with it.
 *
 * Asked here, before the wait, because it only counts while the request is
 * still open: a slow alert finishes after the response has gone. Outside a
 * request (tests, scripts) `after` is not available and the alert just runs on.
 */
function keepServerUpFor(alert: Promise<CronAlertOutcome>): void {
  try {
    after(() => alert.then((outcome) => (outcome === 'sent' ? pause(PUSH_GRACE_MS) : undefined)));
  } catch {
    // Not in a request scope.
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
