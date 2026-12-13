// First, as the Next.js server does it: this is what gives after() a request to belong to.
import 'next/dist/server/node-environment-baseline';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { DrizzleQueryError } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { redirect } from 'next/navigation';
import { NextResponse } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as unknown,
  /** Called each time the code under test starts a SELECT: here that is the lookup for an earlier alert. */
  lookup: vi.fn(),
  webPush: vi.fn(),
  /** The alert to the staff iPhones. */
  phonePush: vi.fn(),
  email: vi.fn(),
  after: vi.fn(),
  /** Next's own after(), for the test that runs a route inside a real request. */
  realAfter: null as unknown as (typeof import('next/server'))['after'],
}));

vi.mock('@/lib/db', async () => ({
  // The real module hands out the tables too, and some of the routes loaded below take them from it.
  ...(await import('@/lib/db/schema')),
  db: new Proxy({}, {
    get: (_target, property) => {
      if (property === 'select') state.lookup();
      return (state.db as Record<PropertyKey, unknown>)[property];
    },
  }),
}));
// createAdminNotification is the real one. Only what leaves the server is replaced.
vi.mock('@/lib/notifications/send-web-push', () => ({ sendWebPushToAll: state.webPush }));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPush: state.phonePush }));
vi.mock('@/lib/email/sender', () => ({ sendWithFallback: state.email }));
vi.mock('next/server', async (importOriginal) => {
  const original = await importOriginal<typeof import('next/server')>();
  state.realAfter = original.after;
  return { ...original, after: state.after };
});

const root = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

type AlertRow = {
  type: string; title: string; body: string; entity_type: string; entity_id: string; severity: string;
  link: string | null; metadata: Record<string, unknown> | null; created_by: string | null; is_read: boolean;
};

const pg = new PGlite();
const realDb = drizzle(pg);
/** A database that cannot be reached: any use of it throws. */
const unreachable = new Proxy({}, { get: () => { throw new Error('connect ETIMEDOUT'); } });
/** A database that never answers: the lookup for an earlier alert hangs for good. */
const silent = new Proxy({}, {
  get: () => () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => new Promise(() => {}) }) }) }) }),
});
let errorLog: MockInstance<typeof console.error>;
/** Set while the database is stalled, so a test that fails half way cannot leave it stalled for the next one. */
let resumeDatabase: (() => Promise<void>) | undefined;

/**
 * The real database stops answering, as in a brown-out: every query waits in
 * line until the returned function is called.
 */
async function stallDatabase(): Promise<() => Promise<void>> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let stalled!: () => void;
  const holding = new Promise<void>((resolve) => { stalled = resolve; });
  // PGlite runs one thing at a time: while this transaction is open, every other query waits.
  const held = pg.transaction(async () => { stalled(); await released; });
  await holding;
  resumeDatabase = async () => { resumeDatabase = undefined; release(); await held; };
  return resumeDatabase;
}

/** Resolves once the alert code has asked the database whether the job was reported before. */
async function lookedUp(): Promise<void> {
  // setImmediate is never faked here, so this also works while a test holds the clock.
  while (state.lookup.mock.calls.length === 0) await new Promise((resolve) => { setImmediate(resolve); });
}

/** Resolves once the alert's browser push has been started, which is right after its row is saved. */
const pushStarted = () =>
  new Promise<void>((resolve) => { state.webPush.mockImplementation(async () => { resolve(); }); });

/**
 * Runs a route handler inside a request as Next.js sets one up, with Next's
 * own after(). `serverMayStop()` ends the request and resolves when the
 * platform would be free to freeze the function: everything handed to after()
 * has finished.
 *
 * Built from Next's own parts (16.x). If an upgrade moves them, check that
 * after() still keeps the function alive, then repair this helper.
 */
async function inRealRequest(run: () => Promise<Response>) {
  const { AfterRunner } = await import('next/dist/server/after/run-with-after');
  const { AfterContext } = await import('next/dist/server/after/after-context');
  const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
  const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external');
  type WorkStore = NonNullable<ReturnType<typeof workAsyncStorage.getStore>>;
  type WorkUnitStore = NonNullable<ReturnType<typeof workUnitAsyncStorage.getStore>>;

  const runner = new AfterRunner();
  const workStore = { afterContext: new AfterContext(runner.context) } as unknown as WorkStore;
  const workUnitStore = { type: 'request', phase: 'action' } as unknown as WorkUnitStore;
  state.after.mockImplementation(state.realAfter);
  return {
    response: workAsyncStorage.run(workStore, () => workUnitAsyncStorage.run(workUnitStore, run)),
    serverMayStop: () => runner.executeAfter(),
  };
}

/** Saved alerts, by job name: two rows saved in the same millisecond still come back in a fixed order. */
const alerts = async () =>
  (await pg.query<AlertRow>('SELECT * FROM admin_notifications ORDER BY entity_id, created_at')).rows;

const cronRequest = (url = 'https://www.tyrerescue.uk/api/cron/expire-unpaid-checkouts') =>
  new Request(url, { headers: { authorization: 'Bearer cron-secret' } });

/** A route handler as the cron routes write it, wrapped by a fresh copy of the module under test. */
async function monitored(name: string, handler: (request: Request) => Response | Promise<Response>) {
  const { withCronMonitoring } = await import('@/lib/cron/monitor');
  return withCronMonitoring(name, handler);
}

const failing = (name: string, error: unknown = new Error('boom')) =>
  monitored(name, async () => { throw error; });

beforeAll(async () => {
  // The table as production has it: the first two statements of the migration that created it.
  const [severityEnum, table] = read('drizzle/migrations/0003_slim_hiroim.sql').split('--> statement-breakpoint');
  expect(severityEnum).toContain('notification_severity');
  expect(table).toContain('CREATE TABLE "admin_notifications"');
  await pg.exec(severityEnum);
  await pg.exec(table);
}, 30_000);

beforeEach(async () => {
  await pg.exec('TRUNCATE admin_notifications');
  state.db = realDb;
  state.lookup.mockReset();
  state.webPush.mockReset().mockResolvedValue(undefined);
  state.phonePush.mockReset().mockResolvedValue({ accepted: 2, failed: 0, unavailable: false });
  state.email.mockReset().mockResolvedValue({ success: true });
  state.after.mockReset();
  vi.resetModules(); // a fresh server instance: nothing is remembered
  vi.stubEnv('NODE_ENV', 'production'); // only a production build raises alerts
  vi.stubEnv('VERCEL_ENV', undefined); // whatever machine runs the tests, they start from "not on Vercel"
  vi.stubEnv('ZEPTOMAIL_API_KEY', 'test-key'); // so "no email" is a decision, not a missing key
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  for (const id of ['@/lib/cron/failure-alert', '@/lib/payments/payment-follow-up', '@/lib/availability-sync']) {
    vi.doUnmock(id);
  }
  vi.useRealTimers();
  vi.unstubAllEnvs();
  errorLog.mockRestore();
  if (resumeDatabase) {
    // Only after a test that failed half way: its alert is let through here, not into the next test.
    await resumeDatabase();
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
});

afterAll(async () => { await pg.close(); });

describe('withCronMonitoring: a healthy run is left alone', () => {
  it('returns the response untouched, passes the same arguments, and loads no alert code', async () => {
    const alertCodeLoaded = vi.fn();
    vi.doMock('@/lib/cron/failure-alert', () => { alertCodeLoaded(); return { reportCronFailure: vi.fn() }; });
    const { withCronMonitoring } = await import('@/lib/cron/monitor');
    const ok = NextResponse.json({ expired: 2 });
    const handler = vi.fn<(request: Request, context: { params: Promise<object> }) => Promise<Response>>(async () => ok);
    const GET = withCronMonitoring('expire-unpaid-checkouts', handler);
    const request = cronRequest();
    const context = { params: Promise.resolve({}) };

    expect(await GET(request, context)).toBe(ok);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toBe(request);
    expect(handler.mock.calls[0][1]).toBe(context);
    expect(await ok.json()).toEqual({ expired: 2 });
    expect(alertCodeLoaded).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
    expect(await alerts()).toEqual([]);
  });

  it.each([401, 403, 404, 429, 499])('does not call HTTP %i a failure', async (status) => {
    const refused = NextResponse.json({ error: 'Unauthorized' }, { status });
    const GET = await monitored('expire-unpaid-checkouts', async () => refused);

    expect(await GET(new Request('https://www.tyrerescue.uk/api/cron/expire-unpaid-checkouts'))).toBe(refused);

    expect(await alerts()).toEqual([]);
    expect(state.webPush).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('does not see a job that reports its failures inside a 200 answer', async () => {
    // A known limit, pinned here so nobody takes it for covered. expire-unpaid-checkouts,
    // reconcile-payments and booking-reminders catch each item's error, count it as
    // `failed` and still answer 200. Only a throw or a 5xx answer is a failure here.
    const nothingWorked = NextResponse.json({ checked: 40, expired: 0, recovered: 0, inFlight: 0, failed: 40 });
    const GET = await monitored('expire-unpaid-checkouts', async () => nothingWorked);

    expect(await GET(cronRequest())).toBe(nothingWorked);

    expect(await alerts()).toEqual([]);
    expect(state.webPush).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('lets Next.js control-flow signals through without calling them failures', async () => {
    const GET = await monitored('expire-unpaid-checkouts', async () => redirect('/admin'));

    await expect(GET(cronRequest())).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') });

    expect(await alerts()).toEqual([]);
    expect(errorLog).not.toHaveBeenCalled();
  });
});

describe('withCronMonitoring: a failed run tells the admins', () => {
  it('still answers 500 and alerts when an error names itself as its cause', async () => {
    const error = new Error('loops back');
    error.cause = error;
    const GET = await failing('expire-unpaid-checkouts', error);

    const response = await GET(cronRequest());

    expect(response.status).toBe(500);
    expect(errorLog).toHaveBeenCalledWith('[cron/expire-unpaid-checkouts] run failed with an error', error);
    expect(await alerts()).toHaveLength(1);
  });

  it('alerts once and answers 500 when the handler throws', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T14:05:00Z'));
    const GET = await failing('expire-unpaid-checkouts', new Error('relation "bookings" does not exist'));

    const response = await GET(cronRequest());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Scheduled job failed' });
    expect(errorLog).toHaveBeenCalledWith('[cron/expire-unpaid-checkouts] run failed with an error', expect.any(Error));
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'cron.failed',
      entity_type: 'cron',
      entity_id: 'expire-unpaid-checkouts',
      severity: 'warning',
      is_read: false,
      link: '/admin/notifications',
      created_by: 'cron-monitor',
      title: 'Automatic task failed: expire-unpaid-checkouts',
      body: 'Failed at 14:05 on Sun 13 Dec: relation "bookings" does not exist. Not reported again for 6 hours, even if it keeps failing.',
      metadata: {
        job: 'expire-unpaid-checkouts',
        failedAt: '2026-12-13T14:05:00.000Z',
        httpStatus: null,
        error: 'relation "bookings" does not exist',
      },
    });
  });

  it('alerts and returns the same 5xx response, body intact', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-01T23:30:00Z')); // half past midnight in the UK
    const failed = NextResponse.json({ ok: false, error: 'Payment follow-up failed' }, { status: 500 });
    const GET = await monitored('payment-follow-up', async () => failed);

    const response = await GET(cronRequest());

    expect(response).toBe(failed);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: 'Payment follow-up failed' });
    expect(errorLog).toHaveBeenCalledWith('[cron/payment-follow-up] run failed with HTTP 500');
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      severity: 'warning',
      title: 'Automatic task failed: payment-follow-up',
      body: 'Failed at 00:30 on Thu 2 Jul (HTTP 500): Payment follow-up failed. Not reported again for 6 hours, even if it keeps failing.',
      metadata: { job: 'payment-follow-up', httpStatus: 500, error: 'Payment follow-up failed' },
    });
  });

  it('reports the status alone when a 5xx body carries no error text', async () => {
    const failed = NextResponse.json({ ok: false, reminders: { unavailable: true } }, { status: 503 });
    const GET = await monitored('admin-booking-operations', async () => failed);

    expect(await GET(cronRequest())).toBe(failed);

    expect(await failed.json()).toEqual({ ok: false, reminders: { unavailable: true } });
    const [row] = await alerts();
    expect(row.body).toMatch(/^Failed at \d\d:\d\d on \w+ \d+ \w+ \(HTTP 503\)\. Not reported again for 6 hours, even if it keeps failing\.$/);
    expect(row.metadata).toMatchObject({ httpStatus: 503, error: null });
  });

  it('calls a handler that returns nothing a failure, and hands back what it returned', async () => {
    const GET = await monitored('cleanup-locations', (async () => undefined) as unknown as () => Promise<Response>);

    expect(await GET(cronRequest())).toBeUndefined();

    expect(errorLog).toHaveBeenCalledWith('[cron/cleanup-locations] run failed with no response');
    const [row] = await alerts();
    expect(row.body).toContain(': no response was returned. Not reported again');
  });

  it('reaches the admins as a normal browser push, not an urgent one, and sends no email', async () => {
    const GET = await failing('reconcile-payments', new Error('Stripe is unreachable'));

    await GET(cronRequest());

    expect(state.webPush).toHaveBeenCalledTimes(1);
    expect(state.webPush).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Automatic task failed: reconcile-payments',
      body: expect.stringContaining('Stripe is unreachable'),
      url: '/admin/notifications',
      tag: 'cron-reconcile-payments',
      urgency: 'normal',
      requireInteraction: false,
    }));
    expect(state.email).not.toHaveBeenCalled();
    // The push is started without being awaited, so the server is asked to stay up for it.
    expect(state.after).toHaveBeenCalledTimes(1);
    expect(state.after).toHaveBeenCalledWith(expect.any(Function));

    // Control: the same notifier does send email for the types on its list.
    const { createAdminNotification } = await import('@/lib/notifications/create-admin-notification');
    await createAdminNotification({
      type: 'callback.created', title: 'Callback requested', body: 'Please call back', entityType: 'callback', entityId: 'cb-1',
    });
    await vi.waitFor(() => expect(state.email).toHaveBeenCalledTimes(1));
  });

  it('reaches the staff iPhones too, without a sound: the inbox alone is seen by nobody', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T14:05:00Z'));
    const GET = await failing('reconcile-payments', new Error('Stripe is unreachable'));

    await GET(cronRequest());

    const [row] = await alerts();
    expect(state.phonePush).toHaveBeenCalledTimes(1);
    // The saved alert keeps the error. The lock screen never gets it.
    expect(state.phonePush).toHaveBeenCalledWith({
      kind: 'cron_failed',
      title: row.title,
      body: 'Failed at 14:05 on Sun 13 Dec. Details are in Admin > Notifications.',
      silent: true,
      data: { job: 'reconcile-payments' },
    });
    expect(row.title).toBe('Automatic task failed: reconcile-payments');
    expect(row.body).toContain('Stripe is unreachable');
  });

  it('sends nothing to the phones for a healthy run or an unauthorised call', async () => {
    const healthy = await monitored('booking-reminders', async () => NextResponse.json({ ok: true }));
    const refused = await monitored('booking-reminders', async () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    expect((await healthy(cronRequest())).status).toBe(200);
    expect((await refused(cronRequest())).status).toBe(401);

    expect(state.phonePush).not.toHaveBeenCalled();
    expect(await alerts()).toEqual([]);
  });
});

describe('one alert per job every six hours', () => {
  it('stays quiet for a job that keeps failing, on this server and on any other', async () => {
    const GET = await failing('expire-unpaid-checkouts');
    await GET(cronRequest());
    await GET(cronRequest()); // the next run, same server
    expect(await alerts()).toHaveLength(1);

    vi.resetModules(); // another server instance remembers nothing: the saved row stops the repeat
    const elsewhere = await failing('expire-unpaid-checkouts');
    expect((await elsewhere(cronRequest())).status).toBe(500);
    expect(await alerts()).toHaveLength(1);
    expect(state.webPush).toHaveBeenCalledTimes(1);
    expect(state.phonePush).toHaveBeenCalledTimes(1); // the phones are not buzzed again either
    expect(errorLog.mock.calls.filter(([message]) => String(message).includes('failure alert'))).toEqual([]);

    // Another job is counted on its own.
    await (await failing('reconcile-payments'))(cronRequest());
    expect((await alerts()).map((row) => row.entity_id)).toEqual(['expire-unpaid-checkouts', 'reconcile-payments']);
  });

  it('returns a repeated 5xx whole too, when the earlier alert is found in the database', async () => {
    const answer = () => NextResponse.json({ ok: false, error: 'Payment follow-up failed' }, { status: 500 });
    await (await monitored('payment-follow-up', async () => answer()))(cronRequest());

    vi.resetModules(); // another server instance: it reads what the job said, then asks the database
    const repeat = answer();
    const GET = await monitored('payment-follow-up', async () => repeat);

    expect(await GET(cronRequest())).toBe(repeat);
    expect(state.lookup).toHaveBeenCalledTimes(2);
    expect(await repeat.json()).toEqual({ ok: false, error: 'Payment follow-up failed' });
    expect(await alerts()).toHaveLength(1);
    expect(state.webPush).toHaveBeenCalledTimes(1);
  });

  it('answers a repeat from memory, without asking the database again', async () => {
    const GET = await failing('customer-push');
    await GET(cronRequest());

    state.db = unreachable; // any query now would throw and be logged
    expect((await GET(cronRequest())).status).toBe(500);

    expect(errorLog.mock.calls.filter(([message]) => String(message).includes('failure alert'))).toEqual([]);
    state.db = realDb;
    expect(await alerts()).toHaveLength(1);
  });

  it('alerts again once six hours have passed', async () => {
    await (await failing('expire-unpaid-checkouts'))(cronRequest());

    await pg.exec(`UPDATE admin_notifications SET created_at = now() - interval '5 hours 59 minutes'`);
    vi.resetModules();
    await (await failing('expire-unpaid-checkouts'))(cronRequest());
    expect(await alerts()).toHaveLength(1);

    await pg.exec(`UPDATE admin_notifications SET created_at = now() - interval '6 hours 1 minute'`);
    vi.resetModules();
    await (await failing('expire-unpaid-checkouts'))(cronRequest());
    expect(await alerts()).toHaveLength(2);
  });

  it('lets its own memory lapse after six hours too', async () => {
    const { reportCronFailure } = await import('@/lib/cron/failure-alert');
    const failure = { kind: 'threw', error: new Error('boom') } as const;
    const start = new Date();
    const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

    expect(await reportCronFailure('upcoming-alerts', failure, start)).toBe('sent');
    expect(await reportCronFailure('upcoming-alerts', failure, later(359))).toBe('already_alerted');
    expect(await reportCronFailure('upcoming-alerts', failure, later(361))).toBe('sent');
    expect(await alerts()).toHaveLength(2);
  });

  it('raises one alert when two runs of the same job fail at the same moment', async () => {
    const GET = await failing('customer-live-activities');

    const answers = await Promise.all([GET(cronRequest()), GET(cronRequest())]);

    expect(answers.map((response) => response.status)).toEqual([500, 500]);
    expect(await alerts()).toHaveLength(1);
    expect(state.webPush).toHaveBeenCalledTimes(1);
  });

  it('leaves a run that fails while the first alert is still being saved to that alert', async () => {
    const { reportCronFailure } = await import('@/lib/cron/failure-alert');
    const failure = { kind: 'threw', error: new Error('boom') } as const;
    const resume = await stallDatabase(); // queries now take longer than the job's schedule

    const first = reportCronFailure('admin-booking-operations', failure);
    // The next run fails a minute later. It gets its answer at once: no query of its own waits in line.
    const second = await Promise.race([
      reportCronFailure('admin-booking-operations', failure),
      new Promise<'waiting for the database'>((resolve) => { setTimeout(() => resolve('waiting for the database'), 250); }),
    ]);
    await resume();

    expect(second).toBe('already_alerted');
    expect(await first).toBe('sent');
    expect(await alerts()).toHaveLength(1);
    expect(state.webPush).toHaveBeenCalledTimes(1);
  });

  it('does not let an alert that never finishes silence its job for good', async () => {
    const { reportCronFailure } = await import('@/lib/cron/failure-alert');
    const failure = { kind: 'threw', error: new Error('boom') } as const;
    const start = new Date();
    const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

    state.db = silent;
    void reportCronFailure('customer-push', failure, start);
    await lookedUp(); // and that lookup hangs for good
    state.db = realDb;

    expect(await reportCronFailure('customer-push', failure, later(1))).toBe('already_alerted');
    expect(await alerts()).toEqual([]);
    expect(await reportCronFailure('customer-push', failure, later(6))).toBe('sent');
    expect(await alerts()).toHaveLength(1);
  });
});

describe('a broken alert never makes the run worse', () => {
  it('still returns the handler response when the database cannot be reached', async () => {
    state.db = unreachable;
    const failed = NextResponse.json({ error: 'Internal error' }, { status: 500 });
    const GET = await monitored('demand-pricing', async () => failed);

    expect(await GET(cronRequest())).toBe(failed);
    expect(errorLog).toHaveBeenCalledWith('[cron/demand-pricing] failure alert not sent', expect.any(Error));

    const thrown = await (await failing('demand-pricing'))(cronRequest());
    expect(thrown.status).toBe(500);
    expect(await thrown.json()).toEqual({ error: 'Scheduled job failed' });
  });

  it('tries again on the next run when the alert could not be saved', async () => {
    state.db = new Proxy(realDb as object, {
      get: (target, property) =>
        property === 'insert' ? () => { throw new Error('insert refused'); } : Reflect.get(target, property),
    });
    const GET = await failing('release-reservations');

    expect((await GET(cronRequest())).status).toBe(500);
    expect(await alerts()).toEqual([]);
    expect(state.webPush).not.toHaveBeenCalled();
    expect(state.phonePush).not.toHaveBeenCalled(); // nothing on record, nothing on the phones

    state.db = realDb; // the database is back for the next run
    expect((await GET(cronRequest())).status).toBe(500);
    expect(await alerts()).toHaveLength(1);
    expect(state.webPush).toHaveBeenCalledTimes(1);
    expect(state.phonePush).toHaveBeenCalledTimes(1);
  });

  it('keeps the saved alert and does not repeat it when the phone alert breaks', async () => {
    state.phonePush.mockRejectedValue(new Error('relay down'));
    const GET = await failing('booking-reminders');

    expect((await GET(cronRequest())).status).toBe(500);
    expect((await GET(cronRequest())).status).toBe(500); // the next run, same server

    vi.resetModules(); // and on another server instance
    expect((await (await failing('booking-reminders'))(cronRequest())).status).toBe(500);

    expect(await alerts()).toHaveLength(1);
    expect(state.phonePush).toHaveBeenCalledTimes(1);
  });

  it('still returns the response when the push or the keep-alive request fails', async () => {
    state.webPush.mockRejectedValue(new Error('push service down'));
    state.after.mockImplementation(() => { throw new Error('`after` was called outside a request scope'); });
    const GET = await failing('booking-reminders');

    expect((await GET(cronRequest())).status).toBe(500);

    expect(await alerts()).toHaveLength(1);
  });

  it('still returns the response when the alert code cannot be loaded', async () => {
    vi.doMock('@/lib/cron/failure-alert', () => { throw new Error('chunk missing'); });
    const failed = NextResponse.json({ error: 'Auto-plan failed' }, { status: 500 });
    const GET = await monitored('auto-plan-routes', async () => failed);

    expect(await GET(cronRequest())).toBe(failed);

    expect(errorLog).toHaveBeenCalledWith('[cron/auto-plan-routes] failure alert not sent', expect.anything());
  });

  it('stops waiting for a hung alert and answers anyway', async () => {
    const { CRON_ALERT_TIMEOUT_MS } = await import('@/lib/cron/monitor');
    await import('@/lib/cron/failure-alert'); // loaded before the clock is taken over
    state.db = silent;
    const failed = NextResponse.json({ error: 'Internal error' }, { status: 500 });
    const GET = await monitored('upcoming-alerts', async () => failed);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    let answered: Response | undefined;
    const pending = GET(cronRequest()).then((response) => { answered = response; });
    await vi.advanceTimersByTimeAsync(CRON_ALERT_TIMEOUT_MS - 1);
    expect(answered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pending;

    expect(answered).toBe(failed);
    expect(errorLog).toHaveBeenCalledWith('[cron/upcoming-alerts] failure alert is slow: answered without waiting for it');
    // A run that fails close to its time limit must not be held up for long by its own alert.
    expect(CRON_ALERT_TIMEOUT_MS).toBeLessThanOrEqual(3_000);
  });

  it('gets a slow alert saved behind the response, with the platform asked beforehand to stay up for it', async () => {
    const { CRON_ALERT_TIMEOUT_MS } = await import('@/lib/cron/monitor');
    await import('@/lib/cron/failure-alert'); // loaded before the clock is taken over
    const failed = NextResponse.json({ error: 'Internal error' }, { status: 500 });
    const GET = await monitored('upcoming-alerts', async () => failed);
    const pushed = pushStarted();
    const resume = await stallDatabase();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const pending = GET(cronRequest());
    await lookedUp(); // the alert is now waiting for the database
    await vi.advanceTimersByTimeAsync(CRON_ALERT_TIMEOUT_MS);
    expect(await pending).toBe(failed);
    expect(await failed.json()).toEqual({ error: 'Internal error' }); // sent on its way, whole

    // Asked while the request was still open. Asking once the response has gone is too late.
    expect(state.after).toHaveBeenCalledTimes(1);
    let mayStop = false;
    const keptUp = (state.after.mock.calls[0][0] as () => Promise<unknown>)().then(() => { mayStop = true; });

    await resume(); // the database answers again, after the response has gone
    await pushed;
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    // What the job said was read before the response left: by now its body is gone.
    expect(rows[0].body).toContain('(HTTP 500): Internal error.');
    expect(mayStop).toBe(false); // a little longer, for the browser push that has only just started
    await vi.runAllTimersAsync();
    await keptUp;
    expect(mayStop).toBe(true);
    expect(state.after).toHaveBeenCalledTimes(1);
  });

  it('is kept alive for a slow alert by Next.js itself: the real after(), inside a real request', async () => {
    const { CRON_ALERT_TIMEOUT_MS } = await import('@/lib/cron/monitor');
    await import('@/lib/cron/failure-alert'); // loaded before the clock is taken over
    const GET = await failing('reconcile-payments', new Error('Stripe is unreachable'));
    const pushed = pushStarted();
    const resume = await stallDatabase();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const { response, serverMayStop } = await inRealRequest(() => GET(cronRequest()));
    await vi.advanceTimersByTimeAsync(CRON_ALERT_TIMEOUT_MS);
    expect((await response).status).toBe(500); // answered, with its alert still waiting for the database

    let stopped = false;
    const stopping = serverMayStop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).toBe(false); // a minute on, the function is still up: the alert is not saved yet

    await resume();
    await pushed;
    expect(await alerts()).toHaveLength(1);
    await vi.runAllTimersAsync();
    await stopping;
    expect(stopped).toBe(true);
    expect(errorLog.mock.calls.filter(([message]) => String(message).includes('after()'))).toEqual([]);
  });

  it('keeps the function up until the alert has gone to the phones', async () => {
    let phonesAnswer: () => void = () => undefined;
    state.phonePush.mockReturnValue(new Promise((resolve) => {
      phonesAnswer = () => resolve({ accepted: 2, failed: 0, unavailable: false });
    }));
    const { CRON_ALERT_TIMEOUT_MS } = await import('@/lib/cron/monitor');
    await import('@/lib/cron/failure-alert'); // loaded before the clock is taken over
    const GET = await failing('reconcile-payments', new Error('Stripe is unreachable'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const { response, serverMayStop } = await inRealRequest(() => GET(cronRequest()));
    await vi.waitFor(() => expect(state.phonePush).toHaveBeenCalledTimes(1)); // saved, and now on its way to the phones
    await vi.advanceTimersByTimeAsync(CRON_ALERT_TIMEOUT_MS);
    expect((await response).status).toBe(500); // the run is answered without waiting for the relay

    let stopped = false;
    const stopping = serverMayStop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).toBe(false); // the relay has not answered: the function must still be up

    phonesAnswer();
    await vi.runAllTimersAsync();
    await stopping;
    expect(stopped).toBe(true);
    expect(await alerts()).toHaveLength(1);
  });

  it('raises no alert from a preview deployment, where nothing is scheduled', async () => {
    const alertCodeLoaded = vi.fn();
    vi.doMock('@/lib/cron/failure-alert', () => { alertCodeLoaded(); return { reportCronFailure: vi.fn() }; });
    const GET = await failing('expire-unpaid-checkouts');

    // A preview is a production build, and it can share the live database.
    vi.stubEnv('VERCEL_ENV', 'preview');
    expect((await GET(cronRequest())).status).toBe(500);

    // The failure is still logged; only the alert is held back.
    expect(errorLog.mock.calls.map(([message]) => message)).toEqual(['[cron/expire-unpaid-checkouts] run failed with an error']);
    expect(alertCodeLoaded).not.toHaveBeenCalled();
    expect(state.after).not.toHaveBeenCalled();
    expect(await alerts()).toEqual([]);
  });

  it('alerts from the live deployment, and from a production build that is not on Vercel at all', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    await (await failing('expire-unpaid-checkouts'))(cronRequest());
    vi.stubEnv('VERCEL_ENV', undefined);
    await (await failing('reconcile-payments'))(cronRequest());

    expect((await alerts()).map((row) => row.entity_id)).toEqual(['expire-unpaid-checkouts', 'reconcile-payments']);
  });

  it('raises no alert outside the deployed site: not from a test run, not from a local dev server', async () => {
    const alertCodeLoaded = vi.fn();
    vi.doMock('@/lib/cron/failure-alert', () => { alertCodeLoaded(); return { reportCronFailure: vi.fn() }; });
    const GET = await failing('expire-unpaid-checkouts');

    vi.unstubAllEnvs(); // back to what the test runner sets
    expect(process.env.NODE_ENV).toBe('test');
    expect((await GET(cronRequest())).status).toBe(500);
    vi.stubEnv('NODE_ENV', 'development');
    expect((await GET(cronRequest())).status).toBe(500);

    // The failure is still logged; only the alert is held back.
    expect(errorLog.mock.calls.map(([message]) => message)).toEqual([
      '[cron/expire-unpaid-checkouts] run failed with an error',
      '[cron/expire-unpaid-checkouts] run failed with an error',
    ]);
    expect(alertCodeLoaded).not.toHaveBeenCalled();
    expect(await alerts()).toEqual([]);
  });
});

describe('what the alert may say', () => {
  async function alertBodyFor(name: string, error: unknown): Promise<string> {
    await (await failing(name, error))(cronRequest());
    const rows = await alerts();
    return rows[rows.length - 1].body;
  }

  it('names the cause of a database error without the query or its values', async () => {
    const body = await alertBodyFor('booking-reminders', new DrizzleQueryError(
      'select "id" from "bookings" where "customer_email" = $1',
      ['jane@example.com'],
      new Error('connection terminated unexpectedly'),
    ));

    expect(body).toContain(': Database query failed: connection terminated unexpectedly. Not reported again');
    expect(body).not.toContain('jane@example.com');
    expect(body).not.toContain('select');
  });

  it('hides credentials', async () => {
    const body = await alertBodyFor('reconcile-payments', new Error(
      'connect failed: postgres://neon_owner:s3cretPassw0rd@ep-cool.eu-west-2.aws.neon.tech/neondb, '
      + 'Authorization: Bearer abcDEF123456789, key sk_live_51AbCdEfGh1234567890, '
      + 'https://api.example.com/v1?token=tok_abc123',
    ));

    expect(body).toContain('postgres://[hidden]@ep-cool.eu-west-2.aws.neon.tech/neondb');
    expect(body).toContain('Bearer [hidden]');
    expect(body).toContain('token=[hidden]');
    for (const secret of ['neon_owner', 's3cretPassw0rd', 'abcDEF123456789', 'sk_live_51AbCdEfGh1234567890', 'tok_abc123']) {
      expect(body).not.toContain(secret);
    }
  });

  it('keeps a long, multi-line error to one short line', async () => {
    const body = await alertBodyFor('stale-assignments', new Error(`first line\r\n\tsecond line\u0000 ${'x'.repeat(2000)}`));

    expect(body).toContain(': first line second line xxx');
    expect(body).toMatch(/x… Not reported again for 6 hours, even if it keeps failing\.$/);
    expect(body).not.toMatch(/[\r\n\t\u0000]/);
    expect(body.length).toBeLessThan(320);
  });

  it('still saves the alert when the error text holds half a character', async () => {
    // Half an emoji is not valid text: the database refuses it and the alert would be lost.
    await (await failing('cleanup-locations', new Error('disk \ud83d full')))(cronRequest());
    // Only the start of a very long text is looked at, and that cut can split an emoji.
    await (await failing('demand-pricing', new Error(`x${' '.repeat(1998)}\u{1f600}tail`)))(cronRequest());

    const rows = await alerts();
    expect(rows.map((row) => row.entity_id)).toEqual(['cleanup-locations', 'demand-pricing']);
    expect(rows[0].body).toContain(': disk full. Not reported again');
    expect(rows[0].metadata).toMatchObject({ error: 'disk full' });
    expect(rows[1].body).toContain(': x. Not reported again');
  });

  it('does not copy a query out of a 5xx body, and never reads a body that is not JSON', async () => {
    const leaky = NextResponse.json(
      { error: 'Failed query: select * from "users" where "email" = $1\nparams: jane@example.com' },
      { status: 500 },
    );
    await (await monitored('daily-stock-buy-report', async () => leaky))(cronRequest());
    const page = new Response('<h1>Bad gateway</h1>', { status: 502, headers: { 'content-type': 'text/html' } });
    await (await monitored('app-store-downloads', async () => page))(cronRequest());

    const rows = await alerts();
    const bodyOf = (job: string) => rows.find((row) => row.entity_id === job)?.body;
    expect(bodyOf('daily-stock-buy-report')).toContain('(HTTP 500): Database query failed. Not reported again');
    expect(bodyOf('daily-stock-buy-report')).not.toContain('jane@example.com');
    expect(bodyOf('app-store-downloads')).toContain('(HTTP 502). Not reported again');
    expect(page.bodyUsed).toBe(false);
    expect(await page.text()).toBe('<h1>Bad gateway</h1>');
  });
});

describe('the scheduled routes themselves', () => {
  it('payment follow-up: 401 without the secret and no alert, then an alert when the run fails', async () => {
    vi.stubEnv('CRON_SECRET', 'cron-secret');
    vi.doMock('@/lib/payments/payment-follow-up', () => ({
      runPaymentFollowUp: vi.fn().mockRejectedValue(new Error('database offline')),
    }));
    const { GET } = await import('@/app/api/cron/payment-follow-up/route');
    const url = 'https://www.tyrerescue.uk/api/cron/payment-follow-up';

    expect((await GET(new Request(url))).status).toBe(401);
    expect((await GET(new Request(url, { headers: { authorization: 'Bearer wrong-secret' } }))).status).toBe(401);
    expect(await alerts()).toEqual([]);

    const response = await GET(cronRequest(url));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: 'Payment follow-up failed' });
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Automatic task failed: payment-follow-up');
    expect(rows[0].body).toContain('(HTTP 500): Payment follow-up failed.');
  });

  it('availability sync: the scheduled GET alerts, and POST is as it was', async () => {
    vi.stubEnv('CRON_SECRET', 'cron-secret');
    vi.doMock('@/lib/availability-sync', () => ({
      syncAvailabilitySlots: vi.fn().mockRejectedValue(new Error('database offline')),
    }));
    const { GET, POST } = await import('@/app/api/availability/sync/route');
    const url = 'https://www.tyrerescue.uk/api/availability/sync';
    const call = (method: 'GET' | 'POST') => new Request(url, { method, headers: { authorization: 'Bearer cron-secret' } });

    const posted = await POST(call('POST'));
    expect(posted.status).toBe(500);
    expect(await posted.json()).toEqual({ ok: false, error: 'Failed to sync availability.' });
    expect((await GET(new Request(url))).status).toBe(401);
    expect(await alerts()).toEqual([]);

    const scheduled = await GET(call('GET'));
    expect(scheduled.status).toBe(500);
    expect(await scheduled.json()).toEqual({ ok: false, error: 'Failed to sync availability.' });
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Automatic task failed: availability-sync');
    expect(rows[0].body).toContain('(HTTP 500): Failed to sync availability.');
  });

  it('availability sync with no secret configured: quiet on a preview, reported on the live site', async () => {
    // The one scheduled route that answers 5xx before it knows who is calling.
    vi.stubEnv('CRON_SECRET', '');
    const { GET } = await import('@/app/api/availability/sync/route');
    const anyone = () => new Request('https://www.tyrerescue.uk/api/availability/sync');

    vi.stubEnv('VERCEL_ENV', 'preview');
    const onPreview = await GET(anyone());
    expect(onPreview.status).toBe(500);
    expect(await onPreview.json()).toEqual({ error: 'Availability sync is not configured.' });
    expect(await alerts()).toEqual([]);
    expect(state.webPush).not.toHaveBeenCalled();

    // On the live site the hourly run gets this same answer, so the job really is down, and
    // this is the only sign that the secret is missing: the other jobs answer 401, which is
    // never a failure. Whoever sets it off, it is one alert in six hours.
    vi.stubEnv('VERCEL_ENV', 'production');
    expect((await GET(anyone())).status).toBe(500);
    expect((await GET(anyone())).status).toBe(500);
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Automatic task failed: availability-sync');
    expect(rows[0].body).toContain('(HTTP 500): Availability sync is not configured.');
  });
});

describe('every scheduled job in vercel.json is monitored', () => {
  const routeFile = (cronPath: string) => `app${cronPath}/route.ts`;
  // Being added on another branch, which does not have the wrapper yet. It is let
  // off by name only while its route file is not here. Once that branch is merged
  // the file exists, and this test fails until the route is wrapped like the rest.
  const ADDED_ON_ANOTHER_BRANCH = '/api/cron/stock-watchdog';

  const scheduled = ((JSON.parse(read('vercel.json')).crons ?? []) as Array<{ path: string }>)
    .map((cron) => cron.path.split('?')[0])
    .filter((cronPath) => cronPath !== ADDED_ON_ANOTHER_BRANCH || existsSync(path.join(root, routeFile(cronPath))));
  /** /api/cron/expire-unpaid-checkouts -> expire-unpaid-checkouts, /api/availability/sync -> availability-sync */
  const jobName = (cronPath: string) => cronPath.replace(/^\/api\/(cron\/)?/, '').replace(/\//g, '-');

  it('reads the schedule', () => {
    expect(scheduled.length).toBeGreaterThan(0);
    expect(new Set(scheduled.map(jobName)).size).toBe(scheduled.length);
  });

  it.each(scheduled)('%s exports GET through withCronMonitoring', (cronPath) => {
    const file = routeFile(cronPath);
    expect(existsSync(path.join(root, file)), `vercel.json schedules ${cronPath}, but ${file} does not exist`).toBe(true);
    const source = read(file);
    expect(source, `${file} must import the wrapper`).toContain("from '@/lib/cron/monitor'");
    // Vercel Cron calls GET. A job that is not wrapped fails without telling anyone.
    const wrapped = /^export const GET = withCronMonitoring\(\s*['"]([^'"]+)['"]/m.exec(source);
    expect(wrapped, `${file} must have: export const GET = withCronMonitoring('${jobName(cronPath)}', handler)`).not.toBeNull();
    // Alerts are counted per name, so each job needs its own: the one its path gives.
    expect(wrapped?.[1], `${file} must name its job after its path`).toBe(jobName(cronPath));
  });

  // Each wrapped route is loaded and called for real, not only read as text.
  it.each(scheduled)('%s still turns away a call without the secret, and raises nothing for it', async (cronPath) => {
    vi.stubEnv('CRON_SECRET', 'cron-secret');
    // As in CI: nothing here can reach a real database or Stripe, even by mistake.
    vi.stubEnv('DATABASE_URL', 'postgres://ci:ci@127.0.0.1:1/blocked');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_ci_blocked');
    const routeModule = `@/app${cronPath}/route`;
    const route = (await import(/* @vite-ignore */ routeModule)) as { GET: (request: Request) => Promise<Response> };
    const url = `https://www.tyrerescue.uk${cronPath}`;

    const noSecret = await route.GET(new Request(url));
    const wrongSecret = await route.GET(new Request(url, { headers: { authorization: 'Bearer wrong-secret' } }));

    expect([noSecret.status, wrongSecret.status]).toEqual([401, 401]);
    expect(await alerts()).toEqual([]);
    expect(state.webPush).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  }, 30_000);
});
