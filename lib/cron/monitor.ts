import { unstable_rethrow } from 'next/navigation';
import { NextResponse } from 'next/server';
import type { CronRunFailure } from '@/lib/cron/failure-alert';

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
 */

/** A failed run waits this long for its alert to be saved, then answers anyway. */
export const CRON_ALERT_TIMEOUT_MS = 8_000;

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
      unstable_rethrow(error);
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
 * Cannot throw and cannot hang: whatever happens to the alert, the job's own
 * response still goes back. The alert code is only loaded once a job has
 * failed, so a healthy run pays nothing for it.
 */
async function alertAdmins(name: string, failure: CronRunFailure): Promise<void> {
  // Only the deployed site raises alerts. A test or a local dev server that
  // makes a job fail must not tell the admins, whatever database it points at.
  if (process.env.NODE_ENV !== 'production') return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const alert = import('@/lib/cron/failure-alert')
      .then(({ reportCronFailure }) => reportCronFailure(name, failure))
      .catch((error: unknown) => {
        console.error(`[cron/${name}] failure alert not sent`, error);
        return 'not_sent' as const;
      });
    const timeout = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), CRON_ALERT_TIMEOUT_MS);
    });
    if ((await Promise.race([alert, timeout])) === 'timed_out') {
      console.error(`[cron/${name}] failure alert timed out`);
    }
  } catch (error) {
    console.error(`[cron/${name}] failure alert not sent`, error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
