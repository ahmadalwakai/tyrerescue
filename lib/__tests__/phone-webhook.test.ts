import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { SignJWT } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  execute: null as null | ((query: unknown) => Promise<unknown>),
  pushes: [] as unknown[],
  deferred: [] as Promise<unknown>[],
  upgraded: [] as unknown[],
}));
vi.mock('@/lib/db', () => ({ db: { execute: (query: unknown) => state.execute!(query) } }));
vi.mock('@/lib/notifications/admin-ops-push', () => ({ sendAdminOpsPush: async (input: unknown) => { state.pushes.push(input); } }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => { state.deferred.push(task()); },
}));

vi.mock('@vercel/functions', () => ({
  upgradeWebSocket: async (handler: unknown) => {
    state.upgraded.push(handler);
    return new Response(null, { status: 200, headers: { 'x-upgraded': 'yes' } });
  },
}));

import { GET as LIVE } from '@/app/api/webhooks/vonage/live/route';
import { POST } from '@/app/api/webhooks/vonage/voice/[hook]/route';
import { getPhoneConfig } from '@/lib/phone/config';
import { productionDeps } from '@/lib/phone/webhook';

const APP_ID = '11111111-2222-3333-4444-555555555555';
const SECRET = 'test-signature-secret-0123456789';
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

let pg: PGlite;
const fetchCalls: { url: string; body: unknown; auth: string | null }[] = [];
/** Vonage's conversations, by id: their names; and the status a lookup gets while Vonage is down. */
const conversationNames = new Map<string, string>();
const conversationLookup = { failWith: 0 };

async function signed(hook: string, body: unknown, secret = SECRET, search = '') {
  const raw = JSON.stringify(body);
  const token = await new SignJWT({ application_id: APP_ID, payload_hash: createHash('sha256').update(raw).digest('hex') })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().sign(new TextEncoder().encode(secret));
  return new Request(`https://www.tyrerescue.uk/api/webhooks/vonage/voice/${hook}${search}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: raw,
  });
}

const call = (request: Request, hook: string) => POST(request, { params: Promise.resolve({ hook }) });

beforeAll(async () => {
  pg = new PGlite();
  const database = drizzle(pg);
  state.execute = (q) => database.execute(q as Parameters<typeof database.execute>[0]);
  await pg.exec(readFileSync(resolve('scripts/vonage-phone-calls.sql'), 'utf8'));
  await pg.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, name text NOT NULL, role text NOT NULL DEFAULT 'admin', email_verified boolean NOT NULL DEFAULT TRUE, staff_suspended_at timestamptz);
    CREATE TABLE admin_device_sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL, revoked_at timestamptz);
    CREATE TABLE quick_bookings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admin_id uuid NOT NULL REFERENCES users (id),
      customer_name varchar(255) NOT NULL, customer_phone varchar(20) NOT NULL, location_method text,
      location_link_token varchar(64) UNIQUE, location_link_expiry timestamptz, location_link_used boolean DEFAULT FALSE,
      service_type text NOT NULL, tyre_size varchar(20), tyre_count integer DEFAULT 1, surcharge_percent numeric(5, 2) DEFAULT '0.00',
      price_breakdown jsonb, admin_adjustment_amount numeric(10, 2) DEFAULT '0.00',
      status text NOT NULL DEFAULT 'pending_location', notes text, created_at timestamptz DEFAULT NOW(),
      updated_at timestamptz DEFAULT NOW()
    );
  `);
  await pg.exec(readFileSync(resolve('scripts/vonage-phone-app.sql'), 'utf8'));
  await pg.exec(readFileSync(resolve('scripts/vonage-phone-menu.sql'), 'utf8'));
  await pg.exec(readFileSync(resolve('scripts/vonage-phone-recording.sql'), 'utf8'));
  await pg.exec(readFileSync(resolve('scripts/vonage-phone-switch.sql'), 'utf8'));
  vi.stubEnv('VONAGE_APPLICATION_ID', APP_ID);
  vi.stubEnv('VONAGE_PRIVATE_KEY', privateKey);
  vi.stubEnv('VONAGE_SIGNATURE_SECRET', SECRET);
  vi.stubEnv('VONAGE_NUMBER', '441312877618');
  vi.stubEnv('PHONE_STAFF', 'Ahmad=07700900123');
  vi.stubEnv('PHONE_RING_STAFF', 'all');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    fetchCalls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get('authorization') });
    const conversation = /\/v1\/conversations\/([^/?]+)$/.exec(new URL(String(input)).pathname);
    if (conversation && (init?.method ?? 'GET') === 'GET') {
      if (conversationLookup.failWith) return new Response(null, { status: conversationLookup.failWith });
      const name = conversationNames.get(decodeURIComponent(conversation[1]));
      return name ? new Response(JSON.stringify({ id: conversation[1], name, state: 'ACTIVE' }), { status: 200 }) : new Response('{}', { status: 404 });
    }
    return new Response(JSON.stringify({ uuid: `leg-${fetchCalls.length}` }), { status: 201 });
  });
});

beforeEach(async () => {
  await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls;');
  fetchCalls.length = 0;
  conversationNames.clear();
  conversationLookup.failWith = 0;
  state.pushes.length = 0;
  state.deferred.length = 0;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await pg.close();
});

describe('Vonage voice webhooks', () => {
  const answer = { uuid: 'caller-1', conversation_uuid: 'CON-1', from: '447911123456', to: '441312877618' };

  /** A caller rings in, hears the menu and presses a key, as Vonage would send it. */
  /** The app's switch (PHONE_ASSISTANT on, so it decides); null: never set. */
  async function receptionistSwitch(value: 'on' | 'off' | null) {
    vi.stubEnv('PHONE_ASSISTANT', 'on');
    await pg.exec('DELETE FROM phone_settings;');
    if (value) await pg.query(`INSERT INTO phone_settings (key, value, updated_by_name) VALUES ('receptionist', $1, 'Ahmad')`, [value]);
  }

  async function switchBack() {
    vi.stubEnv('PHONE_ASSISTANT', '');
    await pg.exec('DELETE FROM phone_settings;');
  }

  async function callAndPress(key: string) {
    const menu = await (await call(await signed('answer', answer), 'answer')).json() as Record<string, unknown>[];
    const input = new URL((menu.find((step) => step.action === 'input') as { eventUrl: string[] }).eventUrl[0]);
    const response = await call(await signed('input', { uuid: 'caller-1', dtmf: { digits: key, timed_out: false } }, SECRET, input.search), 'input');
    await Promise.all(state.deferred);
    return { menu, response };
  }

  it('answers a signed call with the menu, then rings the panel and staff through the EU API', async () => {
    const { menu, response } = await callAndPress('1');
    expect(menu[0]).toMatchObject({ action: 'talk', text: expect.stringContaining('Calls may be recorded') });
    expect(menu[1]).toMatchObject({ action: 'talk', bargeIn: true });
    expect(menu[2]).toMatchObject({ action: 'input', type: ['dtmf'] });
    expect(response.status).toBe(200);
    const ncco = await response.json();
    expect(ncco[1]).toMatchObject({ action: 'conversation', startOnEnter: false });
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls.every((item) => item.url === 'https://api-eu.vonage.com/v1/calls')).toBe(true);
    expect(fetchCalls.every((item) => item.auth?.startsWith('Bearer ey'))).toBe(true);
    // Both legs ring at once, so the order they reach Vonage in is not fixed.
    expect(fetchCalls.map((item) => (item.body as { to: unknown[] }).to[0])).toEqual(expect.arrayContaining([
      { type: 'app', user: 'office' },
      { type: 'phone', number: '447700900123' },
    ]));
  });

  it('acts on the call, leg and staff in a webhook url only as we signed them', async () => {
    await callAndPress('3');
    const panel = fetchCalls.find((item) => (item.body as { to: { type: string }[] }).to[0].type === 'app')!;
    const legAnswer = new URL((panel.body as { answer_url: string[] }).answer_url[0]);
    expect(legAnswer.searchParams.get('sig')).toBeTruthy();
    // Pointed at Ahmad's mobile slot instead of the panel's: refused, and the call stays ringing.
    const moved = new URLSearchParams(legAnswer.search);
    moved.set('slot', 'mobile:ahmad');
    expect((await call(await signed('leg-answer', { uuid: 'leg-1' }, SECRET, `?${moved}`), 'leg-answer')).status).toBe(401);
    expect((await pg.query('SELECT status FROM phone_calls')).rows[0]).toEqual({ status: 'ringing' });
    const ok = await call(await signed('leg-answer', { uuid: 'leg-1' }, SECRET, legAnswer.search), 'leg-answer');
    expect(ok.status).toBe(200);
    const [join] = await ok.json();
    expect(join).toMatchObject({ action: 'conversation', startOnEnter: true, record: true });
    // Let the "stop the other legs" step finish inside this test.
    await Promise.all(state.deferred);

    // The call's recording comes back on the link we signed; filed as a voicemail instead, it is refused.
    const recording = new URL(join.eventUrl[0]);
    expect(recording.pathname).toBe('/api/webhooks/vonage/voice/recording');
    const file = { recording_url: 'https://api-eu.vonage.com/v1/files/call-rec', start_time: '2026-12-18T01:00:00Z', end_time: '2026-12-18T01:00:50Z' };
    const asVoicemail = new URLSearchParams(recording.search);
    asVoicemail.delete('kind');
    expect((await call(await signed('recording', file, SECRET, `?${asVoicemail}`), 'recording')).status).toBe(401);
    expect((await call(await signed('recording', file, SECRET, recording.search), 'recording')).status).toBeLessThan(300);
    expect((await pg.query('SELECT call_recording_url, call_recording_seconds, voicemail_recording_url FROM phone_calls')).rows[0]).toEqual({
      call_recording_url: 'https://api-eu.vonage.com/v1/files/call-rec', call_recording_seconds: 50, voicemail_recording_url: null,
    });
  });

  it('takes a menu key only for the call and step we signed', async () => {
    const menu = await (await call(await signed('answer', answer), 'answer')).json() as { eventUrl?: string[] }[];
    const input = new URL(menu[2].eventUrl![0]);
    expect(input.searchParams.get('mode')).toBe('menu');
    // Skipping straight to "put through" by changing the step: refused, and nothing rings.
    const skipped = new URLSearchParams(input.search);
    skipped.set('mode', 'menu-again');
    const body = { uuid: 'caller-1', dtmf: { digits: '', timed_out: true } };
    expect((await call(await signed('input', body, SECRET, `?${skipped}`), 'input')).status).toBe(401);
    await Promise.all(state.deferred);
    expect(fetchCalls).toHaveLength(0);
    expect((await pg.query('SELECT rang_at FROM phone_calls')).rows[0]).toEqual({ rang_at: null });
  });

  it('tells a caller at the menu to try again, rather than hang up on them, when the server fails', async () => {
    const menu = await (await call(await signed('answer', answer), 'answer')).json() as { eventUrl?: string[] }[];
    const input = new URL(menu[2].eventUrl![0]);
    const working = state.execute;
    state.execute = async () => { throw new Error('database unreachable'); };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await call(await signed('input', { uuid: 'caller-1', dtmf: { digits: '1', timed_out: false } }, SECRET, input.search), 'input');
      expect(response.status).toBe(200);
      expect(JSON.stringify(await response.json())).toContain('Sorry, we cannot take your call right now');
    } finally {
      state.execute = working;
      errors.mockRestore();
    }
    expect(fetchCalls).toHaveLength(0);
  });

  it('with the switch on, takes key 4 to the virtual assistant, which files a booking for the location link', async () => {
    await pg.exec("DELETE FROM quick_bookings; DELETE FROM users; INSERT INTO users (id, name) VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'Ahmad')");
    vi.stubEnv('VOODOO_SMS_ENABLED', 'false');
    await receptionistSwitch('on');
    try {
      const { menu, response } = await callAndPress('4');
      expect(JSON.stringify(menu)).toContain('To talk to our virtual assistant, press 4.');
      const start = await response.json() as Record<string, unknown>[];
      expect(start[0]).toMatchObject({ action: 'talk', text: expect.stringContaining('virtual assistant') });
      // Nothing rang.
      expect(fetchCalls).toHaveLength(0);
      const problem = new URL((start[1] as { eventUrl: string[] }).eventUrl[0]);
      expect(problem.searchParams.get('mode')).toBe('assistant-problem');
      const heard = (text: string) => ({ uuid: 'caller-1', speech: { timeout_reason: 'end_on_silence_timeout', results: [{ text, confidence: '0.9' }] } });
      // A step changed to skip the first question: refused.
      const skipped = new URLSearchParams(problem.search);
      skipped.set('mode', 'assistant-name');
      expect((await call(await signed('input', heard('Sam'), SECRET, `?${skipped}`), 'input')).status).toBe(401);

      const asked = await (await call(await signed('input', heard('flat tyre on the M8'), SECRET, problem.search), 'input')).json() as { eventUrl?: string[] }[];
      const name = new URL(asked[1].eventUrl![0]);
      const goodbye = await (await call(await signed('input', heard("it's Sam"), SECRET, name.search), 'input')).json() as { text: string }[];
      expect(goodbye[0].text).toMatch(/^Thank you, Sam\. I'm texting you a link now/);
      await Promise.all(state.deferred);
      const { rows } = await pg.query<Record<string, unknown>>('SELECT customer_name, customer_phone, status, service_type FROM quick_bookings');
      expect(rows).toEqual([{ customer_name: 'Sam', customer_phone: '07911123456', status: 'pending_location', service_type: 'fit' }]);
      // Texts are switched off here: staff are told to call back.
      expect((await pg.query('SELECT voicemail_transcript, department, rang_at FROM phone_calls')).rows[0]).toEqual({
        voicemail_transcript: 'Virtual assistant: "flat tyre on the M8". Name: Sam. Text not sent: call them back.',
        department: null,
        rang_at: null,
      });
    } finally {
      vi.stubEnv('VOODOO_SMS_ENABLED', '');
      await switchBack();
    }
  });

  it('takes a message instead when the server fails while the virtual assistant is asking', async () => {
    await receptionistSwitch('on');
    const { response } = await callAndPress('4');
    await switchBack();
    const problem = new URL(((await response.json() as Record<string, unknown>[])[1] as { eventUrl: string[] }).eventUrl[0]);
    const working = state.execute;
    state.execute = async () => { throw new Error('database unreachable'); };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const failed = await call(await signed('input', { uuid: 'caller-1', speech: { results: [{ text: 'puncture' }] } }, SECRET, problem.search), 'input');
      expect(failed.status).toBe(200);
      expect((await failed.json() as { action: string }[]).map((step) => step.action)).toContain('record');
    } finally {
      state.execute = working;
      errors.mockRestore();
    }
  });

  it('reads the iPhone join request in the shape Vonage sends it (data as a JSON string)', async () => {
    await callAndPress('1');
    const callId = String((await pg.query<{ id: string }>('SELECT id FROM phone_calls')).rows[0].id);
    const join = { uuid: 'app-leg-1', conversation_uuid: 'CON-app', from_user: 'staff-aaaaaaaa-0000-4000-8000-000000000001', custom_data: JSON.stringify({ join: callId }) };
    const response = await call(await signed('answer', join), 'answer');
    expect(response.status).toBe(200);
    expect((await response.json())[0]).toMatchObject({ action: 'conversation', name: `tr-${callId}`, startOnEnter: true });
    await Promise.all(state.deferred);
    expect((await pg.query('SELECT status FROM phone_calls WHERE id = $1', [callId])).rows[0]).toEqual({ status: 'answered' });
  });

  it('refuses anything not signed by Vonage, and rings nobody', async () => {
    const unsigned = new Request('https://www.tyrerescue.uk/api/webhooks/vonage/voice/answer', {
      method: 'POST', body: JSON.stringify(answer),
    });
    expect((await call(unsigned, 'answer')).status).toBe(503);
    expect((await call(await signed('answer', answer, 'wrong-secret-0123456789abcdef'), 'answer')).status).toBe(401);
    const tampered = await signed('answer', answer);
    const forged = new Request(tampered.url, {
      method: 'POST', headers: tampered.headers, body: JSON.stringify({ ...answer, from: '449098790000' }),
    });
    expect((await call(forged, 'answer')).status).toBe(401);
    expect(fetchCalls).toHaveLength(0);
    expect((await pg.query('SELECT count(*)::int AS n FROM phone_calls')).rows[0]).toEqual({ n: 0 });
  });

  it('has no other hooks', async () => {
    expect((await call(await signed('nope', {}), 'nope')).status).toBe(404);
  });

  it('is switched off without its settings', async () => {
    vi.stubEnv('VONAGE_SIGNATURE_SECRET', '');
    expect((await call(await signed('answer', answer), 'answer')).status).toBe(503);
    vi.stubEnv('VONAGE_SIGNATURE_SECRET', SECRET);
  });

  it('asks Vonage to send a recording again when saving it failed, rather than lose it', async () => {
    await callAndPress('3');
    const panel = fetchCalls.find((item) => (item.body as { to: { type: string }[] }).to[0].type === 'app')!;
    const legAnswer = new URL((panel.body as { answer_url: string[] }).answer_url[0]);
    const [join] = await (await call(await signed('leg-answer', { uuid: 'leg-1' }, SECRET, legAnswer.search), 'leg-answer')).json();
    await Promise.all(state.deferred);
    const recording = new URL(join.eventUrl[0]).search;
    const file = { recording_url: 'https://api-eu.vonage.com/v1/files/retry', start_time: '2026-12-18T01:00:00Z', end_time: '2026-12-18T01:00:30Z' };
    // As when the code is live before its columns are: the save fails.
    await pg.exec('ALTER TABLE phone_calls RENAME COLUMN call_recording_url TO call_recording_url_missing');
    try {
      expect((await call(await signed('recording', file, SECRET, recording), 'recording')).status).toBe(503);
    } finally {
      await pg.exec('ALTER TABLE phone_calls RENAME COLUMN call_recording_url_missing TO call_recording_url');
    }
    // Vonage's one retry lands.
    expect((await call(await signed('recording', file, SECRET, recording), 'recording')).status).toBe(204);
    expect((await pg.query('SELECT call_recording_url FROM phone_calls')).rows[0]).toEqual({ call_recording_url: 'https://api-eu.vonage.com/v1/files/retry' });
  });

  it('files a taken call\u2019s recording that Vonage sends to the event webhook, asking Vonage whose it is', async () => {
    await callAndPress('3');
    const panel = fetchCalls.find((item) => (item.body as { to: { type: string }[] }).to[0].type === 'app')!;
    const legAnswer = new URL((panel.body as { answer_url: string[] }).answer_url[0]);
    await call(await signed('leg-answer', { uuid: 'leg-1' }, SECRET, legAnswer.search), 'leg-answer');
    await Promise.all(state.deferred);
    const { id } = (await pg.query<{ id: string }>('SELECT id FROM phone_calls')).rows[0];
    conversationNames.set('CON-named', `tr-${id}`);
    fetchCalls.length = 0;
    // As it came on 18 Dec 2026: to the application's event webhook, with no query of ours.
    const file = {
      recording_url: 'https://api-eu.nexmo.com/v1/files/live', recording_uuid: 'rec-1', conversation_uuid: 'CON-named',
      start_time: '2026-12-18T01:52:58Z', end_time: '2026-12-18T01:53:08Z', size: 42465,
    };
    // Vonage down: 503, so Vonage sends it again; nothing saved yet.
    conversationLookup.failWith = 500;
    expect((await call(await signed('event', file), 'event')).status).toBe(503);
    expect((await pg.query('SELECT call_recording_url FROM phone_calls')).rows[0]).toEqual({ call_recording_url: null });
    conversationLookup.failWith = 0;
    expect((await call(await signed('event', file), 'event')).status).toBe(204);
    expect(fetchCalls.at(-1)).toMatchObject({ url: 'https://api-eu.vonage.com/v1/conversations/CON-named', body: null });
    expect(fetchCalls.at(-1)!.auth?.startsWith('Bearer ey')).toBe(true);
    expect((await pg.query('SELECT call_recording_url, call_recording_seconds, voicemail_recording_url FROM phone_calls')).rows[0]).toEqual({
      call_recording_url: 'https://api-eu.nexmo.com/v1/files/live', call_recording_seconds: 10, voicemail_recording_url: null,
    });
    // Unsigned or signed with another secret: refused as before.
    expect((await call(await signed('event', file, 'wrong-secret'), 'event')).status).toBe(401);
  });

  it('takes a recording for a conversation that is not ours without filing it', async () => {
    const file = { recording_url: 'https://api-eu.nexmo.com/v1/files/x', conversation_uuid: 'CON-unknown', start_time: '2026-12-18T01:00:00Z', end_time: '2026-12-18T01:00:10Z' };
    expect((await call(await signed('event', file), 'event')).status).toBe(204);
    expect((await pg.query('SELECT count(*)::int AS n FROM phone_calls')).rows[0]).toEqual({ n: 0 });
  });

  it("with the app's switch on, the receptionist answers whatever was pressed, and nothing rings", async () => {
    await receptionistSwitch('on');
    try {
      for (const [key, department] of [['1', 'emergency'], ['2', 'garage'], ['3', 'enquiry'], ['4', null], ['', null], ['9', null]] as const) {
        await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls;');
        fetchCalls.length = 0;
        const { menu, response } = await callAndPress(key);
        expect(JSON.stringify(menu)).toContain('press 4');
        expect(JSON.stringify(await response.json())).toMatch(/virtual assistant|receptionist/i);
        expect(fetchCalls).toHaveLength(0);
        expect((await pg.query('SELECT status, department, rang_at FROM phone_calls')).rows[0]).toEqual({ status: 'voicemail', department, rang_at: null });
      }
    } finally {
      await switchBack();
    }
  });

  it("with the app's switch off or never set, the team's phones ring, an unanswered call goes to voicemail, and 4 and 9 do nothing", async () => {
    // 'flip': off when the caller pressed 1, switched on while their call rang: the receptionist takes it then.
    for (const value of ['off', null, 'flip'] as const) {
      await receptionistSwitch(value === 'flip' ? 'off' : value);
      try {
        await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls;');
        fetchCalls.length = 0;
        const { menu } = await callAndPress('1');
        expect(JSON.stringify(menu)).not.toContain('press 4');
        if (value === 'flip') await pg.query(`INSERT INTO phone_settings (key, value) VALUES ('receptionist', 'on') ON CONFLICT (key) DO UPDATE SET value = 'on'`);
        const legs = fetchCalls.filter((item) => item.url.endsWith('/v1/calls') && (item.body as { event_url?: string[] }).event_url);
        expect(legs).toHaveLength(2);
        for (const leg of legs) {
          const body = leg.body as { event_url: string[]; to: { type: string; number?: string }[] };
          const uuid = `leg-${fetchCalls.indexOf(leg) + 1}`;
          await call(await signed('event', { uuid, status: 'unanswered' }, SECRET, new URL(body.event_url[0]).search), 'event');
        }
        await Promise.all(state.deferred);
        const said = JSON.stringify(fetchCalls.filter((item) => item.url.includes('/v1/calls/caller-1')).map((item) => item.body));
        if (value === 'flip') {
          expect(said).toMatch(/virtual assistant|receptionist/i);
        } else {
          expect(said).toContain('record');
          expect(said).not.toMatch(/virtual assistant|receptionist/i);
        }

        // 4 and 9 are not on the menu while it is off: the menu once more, nothing rings.
        for (const key of ['4', '9']) {
          await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls;');
          if (value === 'flip') await pg.exec(`UPDATE phone_settings SET value = 'off'`);
          fetchCalls.length = 0;
          const pressed = JSON.stringify(await (await callAndPress(key)).response.json());
          expect(pressed).toContain('Sorry, we did not catch that.');
          expect(pressed).not.toMatch(/virtual assistant|receptionist|press 4/i);
          expect(fetchCalls).toHaveLength(0);
        }
      } finally {
        await switchBack();
      }
    }
  });

  it("reads the app's switch again when a call's ringing stops, from PHONE_ASSISTANT, not from the deps it came with", async () => {
    vi.stubEnv('PHONE_ASSISTANT', 'on');
    try {
      await pg.exec(`DELETE FROM phone_settings; INSERT INTO phone_settings (key, value) VALUES ('receptionist', 'off');`);
      const deps = productionDeps({ ...getPhoneConfig()!, assistant: 'on' });
      expect((await deps.currentConfig!()).assistant).toBe('test');
      await pg.exec(`UPDATE phone_settings SET value = 'on';`);
      // Made while it was off: still switched on again now.
      const offDeps = productionDeps({ ...getPhoneConfig()!, assistant: 'test' });
      expect((await offDeps.currentConfig!()).assistant).toBe('on');
    } finally {
      vi.stubEnv('PHONE_ASSISTANT', '');
      await pg.exec('DELETE FROM phone_settings;');
    }
  });

  it('takes events with no reply body', async () => {
    const response = await call(await signed('event', { uuid: 'unknown-leg', status: 'ringing' }), 'event');
    expect(response.status).toBe(204);
  });
});

describe('the live receptionist socket', () => {
  const answer = { uuid: 'caller-1', conversation_uuid: 'CON-1', from: '447911123456', to: '441312877618' };

  beforeEach(() => {
    state.upgraded.length = 0;
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-anthropic');
    vi.stubEnv('DEEPGRAM_API_KEY', 'test-deepgram');
    vi.stubEnv('ELEVENLABS_API_KEY', 'test-elevenlabs');
  });

  afterEach(async () => {
    for (const key of ['ANTHROPIC_API_KEY', 'DEEPGRAM_API_KEY', 'ELEVENLABS_API_KEY', 'PHONE_AI_LIVE', 'PHONE_ASSISTANT']) vi.stubEnv(key, '');
    await pg.exec('DELETE FROM phone_settings;');
  });

  /** The switch on, and key 4: Vonage is told to open the live socket. */
  async function liveStart() {
    vi.stubEnv('PHONE_ASSISTANT', 'on');
    await pg.exec(`DELETE FROM phone_settings; INSERT INTO phone_settings (key, value) VALUES ('receptionist', 'on');`);
    const menu = await (await call(await signed('answer', answer), 'answer')).json() as Record<string, unknown>[];
    const input = new URL((menu.find((step) => step.action === 'input') as { eventUrl: string[] }).eventUrl[0]);
    const response = await call(await signed('input', { uuid: 'caller-1', dtmf: { digits: '4', timed_out: false } }, SECRET, input.search), 'input');
    const [connect] = await response.json() as { action: string; eventUrl: string[]; endpoint: { uri: string }[] }[];
    return connect;
  }

  async function token(secret = SECRET, claims: Record<string, unknown> = { application_id: APP_ID }) {
    return new SignJWT(claims).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().sign(new TextEncoder().encode(secret));
  }

  async function open(uri: string, headers: Record<string, string> = {}) {
    const url = uri.replace(/^wss:/, 'https:');
    return LIVE(new Request(url, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${await token()}`, ...headers } }));
  }

  it('opens only on the URL we signed, with a token Vonage signed, for a caller waiting for it', async () => {
    const connect = await liveStart();
    expect(connect.action).toBe('connect');
    const uri = connect.endpoint[0].uri;
    expect((await open(uri, { Upgrade: '' })).status).toBe(426);
    expect((await open(uri.replace(/sig=[^&]+/, 'sig=forged'))).status).toBe(401);
    expect((await open(uri.replace(/&sig=[^&]+/, ''))).status).toBe(401);
    expect((await open(uri, { Authorization: '' })).status).toBe(401);
    expect((await open(uri, { Authorization: `Bearer ${await token('another-secret-0123456789')}` })).status).toBe(401);
    expect((await open(uri, { Authorization: `Bearer ${await token(SECRET, { application_id: 'someone-else' })}` })).status).toBe(401);
    expect(state.upgraded).toHaveLength(0);
    const ok = await open(uri);
    expect(ok.headers.get('x-upgraded')).toBe('yes');
    expect(state.upgraded).toHaveLength(1);
    // Once the conversation is under way, a second socket for the same call is refused.
    await pg.query(`UPDATE phone_calls SET voicemail_transcript = 'AI receptionist call.', voicemail_transcript_status = 'assistant'`);
    expect((await open(uri)).status).toBe(409);
    await pg.query('UPDATE phone_calls SET ended_at = now()');
    expect((await open(uri)).status).toBe(409);
  });

  it('is off without its keys, or when switched off', async () => {
    const connect = await liveStart();
    vi.stubEnv('PHONE_AI_LIVE', 'off');
    expect((await open(connect.endpoint[0].uri)).status).toBe(503);
    vi.stubEnv('PHONE_AI_LIVE', '');
    vi.stubEnv('ELEVENLABS_API_KEY', '');
    expect((await open(connect.endpoint[0].uri)).status).toBe(503);
  });

  it("answers the socket's failure with the turn-based receptionist", async () => {
    const connect = await liveStart();
    const event = new URL(connect.eventUrl[0]);
    expect(event.searchParams.get('kind')).toBe('live');
    const response = await call(await signed('event', { uuid: 'socket-1', status: 'failed' }, SECRET, event.search), 'event');
    expect(response.status).toBe(200);
    const next = await response.json() as { action: string; text?: string }[];
    expect(next[0]).toMatchObject({ action: 'talk', text: expect.stringContaining('AI receptionist') });
    expect(next[1]).toMatchObject({ action: 'input' });
    // Other news about the socket: nothing to do, and no stray missed call.
    const started = await call(await signed('event', { uuid: 'socket-1', status: 'started', from: '441312877618' }, SECRET, event.search), 'event');
    expect(started.status).toBe(204);
    expect((await pg.query('SELECT count(*)::int AS n FROM phone_calls')).rows[0]).toEqual({ n: 1 });
  });

  it('when our side fails (it cannot read who is calling): voicemail, whether the socket never opened or closed', async () => {
    const connect = await liveStart();
    const event = new URL(connect.eventUrl[0]);
    await pg.exec('ALTER TABLE phone_calls RENAME TO phone_calls_away');
    try {
      const response = await call(await signed('event', { uuid: 'socket-1', status: 'failed' }, SECRET, event.search), 'event');
      expect(response.status).toBe(200);
      const next = await response.json() as { action: string }[];
      expect(next.some((step) => step.action === 'record')).toBe(true);
      expect(next.some((step) => step.action === 'input')).toBe(false);
      const closed = await call(await signed('event', { uuid: 'socket-1', status: 'disconnected' }, SECRET, event.search), 'event');
      expect(closed.status).toBe(200);
      const after = await closed.json() as { action: string }[];
      expect(after.some((step) => step.action === 'record')).toBe(true);
    } finally {
      await pg.exec('ALTER TABLE phone_calls_away RENAME TO phone_calls');
    }
  });
});
