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

import { PUT } from '@/app/api/mobile/admin/phone/line/whatsapp-receptionist/route';
import { GET as STATUS } from '@/app/api/mobile/admin/phone/line/status/route';
import { setReceptionistSwitch, readReceptionistSwitch } from '@/lib/phone/receptionist-switch';
import {
  readWhatsAppSwitch, setWhatsAppSwitch, switchedWhatsAppMode, whatsAppReceptionistState, whatsAppSwitchedMode,
} from '@/lib/phone/whatsapp-switch';

let pg: PGlite;

function put(body: unknown) {
  return PUT(new Request('https://www.tyrerescue.uk/api/mobile/admin/phone/line/whatsapp-receptionist', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

beforeAll(async () => {
  pg = new PGlite();
  const database = drizzle(pg);
  state.execute = (q) => database.execute(q as Parameters<typeof database.execute>[0]);
  await pg.exec(readFileSync(resolve('scripts/vonage-phone-switch.sql'), 'utf8'));
  vi.stubEnv('VONAGE_APPLICATION_ID', '11111111-2222-3333-4444-555555555555');
  vi.stubEnv('VONAGE_PRIVATE_KEY', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----');
  vi.stubEnv('VONAGE_SIGNATURE_SECRET', 'test-signature-secret-0123456789');
  vi.stubEnv('VONAGE_NUMBER', '441312877618');
});

beforeEach(async () => {
  await pg.exec('DELETE FROM phone_settings');
  state.queries = 0;
  state.fail = false;
  state.user = { id: 'user-1', name: 'Ahmad' };
  vi.stubEnv('WHATSAPP_RECEPTIONIST', 'on');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await pg.close();
});

describe('the WhatsApp receptionist switch', () => {
  it('can only turn it off: never set keeps what WHATSAPP_RECEPTIONIST says, and off there stays off', () => {
    expect(whatsAppSwitchedMode('on', null)).toBe('on');
    expect(whatsAppSwitchedMode('on', 'on')).toBe('on');
    expect(whatsAppSwitchedMode('on', 'off')).toBe('off');
    expect(whatsAppSwitchedMode('test', null)).toBe('test');
    expect(whatsAppSwitchedMode('test', 'on')).toBe('test');
    expect(whatsAppSwitchedMode('test', 'off')).toBe('off');
    expect(whatsAppSwitchedMode('off', 'on')).toBe('off');
    expect(whatsAppSwitchedMode('off', null)).toBe('off');
  });

  it('saves who switched it and when, in its own row next to the calls switch', async () => {
    expect(await readWhatsAppSwitch()).toEqual({ value: null, changedAt: null, changedBy: null });
    await setReceptionistSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    const off = await setWhatsAppSwitch(false, { userId: 'user-2', name: '  Abdullah  ' });
    expect(off).toMatchObject({ value: 'off', changedBy: 'Abdullah' });
    expect(Date.parse(off.changedAt!)).toBeGreaterThan(Date.now() - 60_000);
    expect(await readWhatsAppSwitch()).toEqual(off);
    // The calls switch is untouched by it.
    expect(await readReceptionistSwitch()).toMatchObject({ value: 'on', changedBy: 'Ahmad' });
    const on = await setWhatsAppSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    expect(on).toMatchObject({ value: 'on', changedBy: 'Ahmad' });
    expect((await pg.query(`SELECT key, value FROM phone_settings ORDER BY key`)).rows).toEqual([
      { key: 'receptionist', value: 'on' }, { key: 'whatsapp_receptionist', value: 'on' },
    ]);
  });

  it('applies to each message, and looks nothing up while the server has it off', async () => {
    expect(await switchedWhatsAppMode('on')).toBe('on');
    await setWhatsAppSwitch(false, { userId: 'user-1', name: 'Ahmad' });
    expect(await switchedWhatsAppMode('on')).toBe('off');
    expect(await switchedWhatsAppMode('test')).toBe('off');
    await setWhatsAppSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    expect(await switchedWhatsAppMode('on')).toBe('on');
    expect(await switchedWhatsAppMode('test')).toBe('test');
    state.queries = 0;
    expect(await switchedWhatsAppMode('off')).toBe('off');
    expect(state.queries).toBe(0);
  });

  it('through a database error it stays quiet, whatever was read before, and logs only the kind of error', async () => {
    const errors: unknown[][] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args); });
    // Never set, on, and off before the error: a switch turned off elsewhere must not let a reply through.
    state.fail = true;
    expect(await switchedWhatsAppMode('on')).toBe('off');
    state.fail = false;
    await setWhatsAppSwitch(true, { userId: 'user-1', name: 'Ahmad' });
    expect(await switchedWhatsAppMode('on')).toBe('on');
    state.fail = true;
    expect(await switchedWhatsAppMode('on')).toBe('off');
    expect(await switchedWhatsAppMode('test')).toBe('off');
    state.fail = false;
    expect(await switchedWhatsAppMode('on')).toBe('on');
    expect(JSON.stringify(errors)).not.toContain('database down');
    expect(errors[0]).toEqual(['[whatsapp] receptionist switch unreadable', 'Error']);
    spy.mockRestore();
  });

  it('tells the app whether it may decide, whether it is on, test-only, and when it cannot tell', () => {
    expect(whatsAppReceptionistState('on', { value: null, changedAt: null, changedBy: null }))
      .toEqual({ available: true, on: true, testOnly: false, changedAt: null, changedBy: null });
    expect(whatsAppReceptionistState('on', { value: 'off', changedAt: '2026-12-20T15:00:00.000Z', changedBy: 'Abdullah' }))
      .toEqual({ available: true, on: false, testOnly: false, changedAt: '2026-12-20T15:00:00.000Z', changedBy: 'Abdullah' });
    expect(whatsAppReceptionistState('test', { value: null, changedAt: null, changedBy: null })).toMatchObject({ available: true, on: true, testOnly: true });
    expect(whatsAppReceptionistState('off', { value: 'on', changedAt: null, changedBy: null })).toMatchObject({ available: false, on: false });
    expect(whatsAppReceptionistState('on', null)).toMatchObject({ on: false, unknown: true });
  });
});

describe('the app routes', () => {
  it('switches it for a signed-in admin, and Phone line status shows it beside the calls switch', async () => {
    const off = await put({ on: false });
    expect(off.status).toBe(200);
    expect(off.headers.get('cache-control')).toContain('no-store');
    expect(await off.json()).toMatchObject({ whatsappReceptionist: { available: true, on: false, changedBy: 'Ahmad' } });
    expect(await readWhatsAppSwitch()).toMatchObject({ value: 'off', changedBy: 'Ahmad' });

    const status = await STATUS(new Request('https://www.tyrerescue.uk/api/mobile/admin/phone/line/status'));
    expect(await status.json()).toMatchObject({
      whatsappReceptionist: { available: true, on: false, changedBy: 'Ahmad' },
      receptionist: { on: false },
    });

    const on = await put({ on: true });
    expect(await on.json()).toMatchObject({ whatsappReceptionist: { available: true, on: true } });
  });

  it('refuses anyone not signed in, a body that does not say on or off, and changing it when the server has it off', async () => {
    state.user = null;
    expect((await put({ on: false })).status).toBe(401);
    state.user = { id: 'user-1', name: 'Ahmad' };
    for (const body of [{}, { on: 'off' }, { on: 0 }, 'not json', null]) expect((await put(body)).status).toBe(400);
    vi.stubEnv('WHATSAPP_RECEPTIONIST', 'off');
    const refused = await put({ on: true });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ whatsappReceptionist: { available: false, on: false } });
    expect(await readWhatsAppSwitch()).toMatchObject({ value: null });
  });

  it('says it cannot tell when the switch cannot be read, rather than guessing', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    state.fail = true;
    const status = await STATUS(new Request('https://www.tyrerescue.uk/api/mobile/admin/phone/line/status'));
    expect(await status.json()).toMatchObject({ whatsappReceptionist: { on: false, unknown: true } });
    expect((await put({ on: false })).status).toBe(500);
    errors.mockRestore();
  });
});
