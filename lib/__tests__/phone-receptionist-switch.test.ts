import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  execute: null as null | ((query: unknown) => Promise<unknown>),
  queries: 0,
  fail: false,
  user: null as null | { id: string; name: string },
  rung: [] as (string | undefined)[],
  swept: [] as (string | undefined)[],
}));
vi.mock('@/lib/db', () => ({
  db: {
    execute: (query: unknown) => {
      state.queries += 1;
      if (state.fail) return Promise.reject(new Error('database down'));
      return state.execute!(query);
    },
  },
}));
vi.mock('@/app/api/mobile/admin/_lib', () => ({ getMobileAdminUser: async () => state.user }));
vi.mock('@/lib/auth', () => ({ auth: async () => null }));
vi.mock('@/lib/phone/store', () => ({
  ringableAppDevices: async () => [],
  phoneLineSummary: async () => ({ ringingNow: 0 }),
}));
vi.mock('@/lib/phone/voip-push', () => ({ voipPushConfigured: () => true }));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPush: async () => undefined }));
vi.mock('@/lib/phone/flow', () => ({
  ringOnTheWay: async (deps: { config: PhoneConfig }) => { state.rung.push(deps.config.assistant); },
  sweepStuckCalls: async (deps: { config: PhoneConfig }) => { state.swept.push(deps.config.assistant); return {}; },
}));
vi.mock('@/lib/phone/webhook', () => ({ productionDeps: (config: PhoneConfig) => ({ config }) }));
vi.mock('@/lib/cron/monitor', () => ({ withCronMonitoring: (_name: string, handler: unknown) => handler }));
vi.mock('@/lib/security/cron-auth', () => ({ isAuthorizedCronRequest: () => true }));

import { GET as SWEEP } from '@/app/api/cron/phone-sweep/route';
import { PUT } from '@/app/api/mobile/admin/phone/line/receptionist/route';
import { GET as STATUS } from '@/app/api/mobile/admin/phone/line/status/route';
import type { PhoneConfig } from '@/lib/phone/config';
import {
  forgetLastKnownSwitch, readReceptionistSwitch, receptionistState, setReceptionistSwitch, switchedMode, withReceptionistSwitch,
} from '@/lib/phone/receptionist-switch';
import { callCustomerOnTheWay } from '@/lib/phone/update-call';

let pg: PGlite;

const CONFIG = {
  applicationId: '11111111-2222-3333-4444-555555555555', privateKey: 'x', signatureSecret: 'y', number: '441312877618',
  apiBase: 'https://api-eu.vonage.com', ringSeconds: 25, staff: [], baseUrl: 'https://www.tyrerescue.uk',
  appBundleId: 'uk.tyrerescue.assistedchat',
} satisfies PhoneConfig;

function put(body: unknown) {
  return PUT(new Request('https://www.tyrerescue.uk/api/mobile/admin/phone/line/receptionist', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

beforeAll(async () => {
  pg = new PGlite();
  const database = drizzle(pg);
  state.execute = (q) => database.execute(q as Parameters<typeof database.execute>[0]);
  await pg.exec(readFileSync(resolve('scripts/vonage-phone-switch.sql'), 'utf8'));
  // Repeatable: running it twice changes nothing.
  await pg.exec(readFileSync(resolve('scripts/vonage-phone-switch.sql'), 'utf8'));
  vi.stubEnv('VONAGE_APPLICATION_ID', CONFIG.applicationId);
  vi.stubEnv('VONAGE_PRIVATE_KEY', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----');
  vi.stubEnv('VONAGE_SIGNATURE_SECRET', 'test-signature-secret-0123456789');
  vi.stubEnv('VONAGE_NUMBER', '441312877618');
});

beforeEach(async () => {
  await pg.exec('DELETE FROM phone_settings');
  state.queries = 0;
  state.fail = false;
  state.user = { id: 'user-1', name: 'Ahmad' };
  state.rung.length = 0;
  state.swept.length = 0;
  vi.stubEnv('PHONE_ASSISTANT', 'on');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await pg.close();
});

describe('the AI receptionist switch', () => {
  it('decides only while PHONE_ASSISTANT is on: only an explicit on answers every call, never set is off', () => {
    expect(switchedMode('on', null)).toBe('test');
    expect(switchedMode('on', 'on')).toBe('on');
    expect(switchedMode('on', 'off')).toBe('test');
    expect(switchedMode('test', 'on')).toBe('test');
    expect(switchedMode('off', 'on')).toBe('off');
    expect(switchedMode('test', 'off')).toBe('test');
  });

  it('saves who switched it and when, and reads it back', async () => {
    expect(await readReceptionistSwitch()).toEqual({ value: null, changedAt: null, changedBy: null });
    const off = await setReceptionistSwitch(false, { userId: 'user-1', name: '  Ahmad  ' });
    expect(off).toMatchObject({ value: 'off', changedBy: 'Ahmad' });
    expect(Date.parse(off.changedAt!)).toBeGreaterThan(Date.now() - 60_000);
    expect(await readReceptionistSwitch()).toEqual(off);
    const on = await setReceptionistSwitch(true, { userId: 'user-2', name: 'Abdullah' });
    expect(on).toMatchObject({ value: 'on', changedBy: 'Abdullah' });
    expect((await pg.query('SELECT count(*)::int AS n FROM phone_settings')).rows).toEqual([{ n: 1 }]);
    await expect(pg.exec(`UPDATE phone_settings SET value = 'maybe' WHERE key = 'receptionist'`)).rejects.toThrow();
  });

  it('applies to a call: never changed is off, then off and on, and PHONE_ASSISTANT below on left alone without a lookup', async () => {
    const on = { ...CONFIG, assistant: 'on' as const };
    expect((await withReceptionistSwitch(on)).assistant).toBe('test');
    await setReceptionistSwitch(false, { userId: 'user-1', name: 'Ahmad' });
    expect((await withReceptionistSwitch(on)).assistant).toBe('test');
    await setReceptionistSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    expect((await withReceptionistSwitch(on)).assistant).toBe('on');

    await setReceptionistSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    state.queries = 0;
    expect((await withReceptionistSwitch({ ...CONFIG, assistant: 'test' })).assistant).toBe('test');
    expect((await withReceptionistSwitch({ ...CONFIG, assistant: 'off' })).assistant).toBe('off');
    expect(await withReceptionistSwitch(CONFIG)).toBe(CONFIG);
    expect(state.queries).toBe(0);
  });

  it('through a database error: the switch as last known here, or else off (the team answers)', async () => {
    const on = { ...CONFIG, assistant: 'on' as const };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    forgetLastKnownSwitch();
    state.fail = true;
    expect((await withReceptionistSwitch(on)).assistant).toBe('test');
    state.fail = false;
    await setReceptionistSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    state.fail = true;
    expect((await withReceptionistSwitch(on)).assistant).toBe('on');
    state.fail = false;
    await setReceptionistSwitch(false, { userId: 'user-1', name: 'Ahmad' });
    state.fail = true;
    expect((await withReceptionistSwitch(on)).assistant).toBe('test');
    state.fail = false;
    await setReceptionistSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    await pg.exec(`UPDATE phone_settings SET value = 'off'`);
    expect((await withReceptionistSwitch(on)).assistant).toBe('test');
    state.fail = true;
    expect((await withReceptionistSwitch(on)).assistant).toBe('test');
    errors.mockRestore();
  });

  it('tells the app whether it may decide, what is on, and when it cannot tell', () => {
    const on = { ...CONFIG, assistant: 'on' as const };
    expect(receptionistState(on, { value: null, changedAt: null, changedBy: null })).toEqual({ available: true, on: false, changedAt: null, changedBy: null });
    expect(receptionistState(on, { value: 'off', changedAt: '2026-12-19T02:30:00.000Z', changedBy: 'Ahmad' }))
      .toEqual({ available: true, on: false, changedAt: '2026-12-19T02:30:00.000Z', changedBy: 'Ahmad' });
    expect(receptionistState({ ...CONFIG, assistant: 'test' }, { value: 'on', changedAt: null, changedBy: null })).toMatchObject({ available: false, on: false });
    expect(receptionistState(on, null)).toMatchObject({ on: false, unknown: true });
  });
});

describe('beyond a call', () => {
  const booking = { id: '00000000-0000-0000-0000-000000000001', ref: 'TR-1', customerName: 'Sam', customerPhone: '07911123456' };

  it('rings a customer about their fitter, and sweeps stuck calls, with the switch applied', async () => {
    await setReceptionistSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    await callCustomerOnTheWay(booking as never);
    await SWEEP(new Request('https://www.tyrerescue.uk/api/cron/phone-sweep'));
    await setReceptionistSwitch(false, { userId: 'user-1', name: 'Ahmad' });
    await callCustomerOnTheWay(booking as never);
    await SWEEP(new Request('https://www.tyrerescue.uk/api/cron/phone-sweep'));
    expect(state.rung).toEqual(['on', 'test']);
    expect(state.swept).toEqual(['on', 'test']);
  });
});

describe('the app routes', () => {
  it('switches it for a signed-in admin, and says what is now on', async () => {
    const off = await put({ on: false });
    expect(off.status).toBe(200);
    expect(off.headers.get('cache-control')).toContain('no-store');
    expect(await off.json()).toMatchObject({ receptionist: { available: true, on: false, changedBy: 'Ahmad' } });
    expect(await readReceptionistSwitch()).toMatchObject({ value: 'off', changedBy: 'Ahmad' });

    const status = await STATUS(new Request('https://www.tyrerescue.uk/api/mobile/admin/phone/line/status'));
    expect(await status.json()).toMatchObject({ receptionist: { available: true, on: false, changedBy: 'Ahmad' } });

    const on = await put({ on: true });
    expect(await on.json()).toMatchObject({ receptionist: { available: true, on: true } });
  });

  it('refuses anyone not signed in, a body that does not say on or off, and changing it when the server has it off', async () => {
    state.user = null;
    expect((await put({ on: false })).status).toBe(401);
    state.user = { id: 'user-1', name: 'Ahmad' };
    for (const body of [{}, { on: 'off' }, { on: 0 }, 'not json', null]) expect((await put(body)).status).toBe(400);
    vi.stubEnv('PHONE_ASSISTANT', 'test');
    const refused = await put({ on: true });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ receptionist: { available: false, on: false } });
    expect(await readReceptionistSwitch()).toEqual({ value: null, changedAt: null, changedBy: null });
  });

  it('shows the app an unknown switch rather than a guess, and a failed save as an error', async () => {
    state.fail = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const status = await STATUS(new Request('https://www.tyrerescue.uk/api/mobile/admin/phone/line/status'));
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ receptionist: { available: true, on: false, unknown: true } });
    const saved = await put({ on: false });
    expect(saved.status).toBe(500);
    expect(await saved.json()).toEqual({ error: 'Could not save the switch. Try again.' });
    errors.mockRestore();
  });
});
