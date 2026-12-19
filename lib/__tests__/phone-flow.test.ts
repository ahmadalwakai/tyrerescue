import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminOpsPushInput } from '@/lib/notifications/admin-ops-push';
import { webhookUrl, type PhoneConfig } from '@/lib/phone/config';

const state = vi.hoisted(() => ({ execute: null as null | ((query: unknown) => Promise<unknown>) }));
vi.mock('@/lib/db', () => ({ db: { execute: (query: unknown) => state.execute!(query) } }));

import {
  appAnswering, clientCustomData, handleAnswer, handleEvent, handleInput, handleLegAnswer, handleRecording, handleTranscription, sendTestRing,
  sweepStuckCalls, transferToStaff, TransferError, transcriptText, type FlowDeps,
} from '@/lib/phone/flow';
import type { Ncco } from '@/lib/phone/ncco';
import { callRecordingUrl, listCalls, registerAppDevice, ringingCalls, voicemailRecordingUrl } from '@/lib/phone/store';
import type { VoipPayload } from '@/lib/phone/voip-push';
import { VonageApiError, type CreateCallBody, type VoiceApi } from '@/lib/phone/vonage-api';

let pg: PGlite;

const config: PhoneConfig = {
  applicationId: '11111111-2222-3333-4444-555555555555',
  privateKey: '-----BEGIN PRIVATE KEY-----\nunused\n-----END PRIVATE KEY-----',
  signatureSecret: 'unused-secret-0123456789',
  number: '441312877618',
  apiBase: 'https://api-eu.vonage.com',
  ringSeconds: 25,
  baseUrl: 'https://www.tyrerescue.uk',
  appBundleId: 'uk.tyrerescue.assistedchat',
  staff: [
    { id: 'ahmad', label: 'Ahmad', number: '447700900123', rings: true },
    { id: 'sam', label: 'Sam', number: '447700900456', rings: true },
    { id: 'lee', label: 'Lee', number: '447700900789', rings: false },
  ],
};

interface Harness {
  deps: FlowDeps;
  created: CreateCallBody[];
  hungUp: string[];
  transfers: { uuid: string; ncco: unknown }[];
  pushes: AdminOpsPushInput[];
  /** Runs what the routes would have run after responding. */
  flush: () => Promise<void>;
  /** Vonage turns down ringing these (an app user, or a number). */
  failFor: Set<string>;
  /** Ringing these times out: unclear whether Vonage rang them. */
  unclear: Set<string>;
  /** HTTP statuses the next transfers fail with, in turn. */
  transferErrors: number[];
  transferTries: number;
  /** Legs Vonage no longer has. */
  goneLegs: Set<string>;
  /** VoIP pushes sent to iPhones. */
  rings: { tokens: string[]; payload: VoipPayload }[];
  /** iPhone tokens Apple says are dead. */
  deadTokens: Set<string>;
  /** Vonage's conversations, by id: their names. */
  conversations: Map<string, string>;
  /** Asking Vonage for a conversation fails (Vonage down). */
  conversationsDown: { value: boolean };
}

function harness(): Harness {
  const created: CreateCallBody[] = [];
  const hungUp: string[] = [];
  const transfers: { uuid: string; ncco: unknown }[] = [];
  const pushes: AdminOpsPushInput[] = [];
  const pending: (() => Promise<void>)[] = [];
  const failFor = new Set<string>();
  const unclear = new Set<string>();
  const goneLegs = new Set<string>();
  const conversations = new Map<string, string>();
  const conversationsDown = { value: false };
  const rings: { tokens: string[]; payload: VoipPayload }[] = [];
  const deadTokens = new Set<string>();
  let counter = 0;
  const h = { transferErrors: [] as number[], transferTries: 0 };
  const api: VoiceApi = {
    async createCall(body) {
      const target = body.to[0];
      const key = target.type === 'app' ? 'app' : target.number;
      if (failFor.has(key)) throw new VonageApiError(400, 'create call');
      if (unclear.has(key)) throw new Error('The operation was aborted due to timeout');
      created.push(body);
      counter += 1;
      return `leg-${key}-${counter}`;
    },
    async hangup(uuid) {
      if (goneLegs.has(uuid)) return false;
      hungUp.push(uuid);
      return true;
    },
    async transfer(uuid, ncco) {
      h.transferTries += 1;
      const status = h.transferErrors.shift();
      if (status) throw new VonageApiError(status, 'transfer');
      transfers.push({ uuid, ncco });
    },
    async fetchFile() {
      return new Response(JSON.stringify({ channels: [{ transcript: [{ sentence: 'Hi, flat tyre on the M8.' }, { sentence: 'Call me back.' }] }] }));
    },
    async ensureUser() { /* not used by the flow */ },
    async conversationName(uuid) {
      if (conversationsDown.value) throw new VonageApiError(503, 'read conversation');
      return conversations.get(uuid) ?? null;
    },
  };
  return {
    deps: {
      config,
      api,
      push: async (input) => { pushes.push(input); },
      defer: (task) => { pending.push(task); },
      sleep: async () => undefined,
      voip: {
        async ring(devices, payload) {
          rings.push({ tokens: devices.map((device) => device.voipToken), payload });
          return devices.map((device) => ({
            deviceId: device.id,
            delivered: !deadTokens.has(device.voipToken),
            dead: deadTokens.has(device.voipToken),
            reason: deadTokens.has(device.voipToken) ? 'Unregistered' : null,
          }));
        },
      },
    },
    created, hungUp, transfers, pushes, failFor, unclear, goneLegs, rings, deadTokens, conversations, conversationsDown,
    get transferErrors() { return h.transferErrors; },
    get transferTries() { return h.transferTries; },
    flush: async () => { while (pending.length) await pending.shift()!(); },
  };
}

function query(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams.entries());
}

const inbound = (uuid = 'caller-1') => ({ uuid, conversation_uuid: 'CON-1', from: '447911123456', to: '441312877618' });

async function callRow(id?: string) {
  const result = await pg.query<Record<string, unknown>>(
    id ? 'SELECT * FROM phone_calls WHERE id = $1' : 'SELECT * FROM phone_calls ORDER BY started_at DESC LIMIT 1',
    id ? [id] : [],
  );
  return result.rows[0];
}

/** The key press Vonage sends from the menu: a key, or none before the wait ran out. */
const pressed = (key: string | null) => ({ dtmf: key ? { digits: key, timed_out: false } : { digits: '', timed_out: true } });

/** The menu step in some steps, as the query Vonage will call back with. */
function menuQuery(ncco: Ncco): Record<string, string> | null {
  const input = ncco.find((step) => step.action === 'input') as { eventUrl: string[] } | undefined;
  return input ? query(input.eventUrl[0]) : null;
}

/**
 * A caller rings in and goes through the menu: the key given, or no key at
 * all (asked twice, then put through). Returns the steps they end on.
 */
async function callIn(h: Harness, body: Record<string, unknown>, key: string | null = null): Promise<Ncco> {
  let ncco = await handleAnswer(h.deps, body);
  for (let menu = menuQuery(ncco); menu; menu = menuQuery(ncco)) {
    ncco = await handleInput(h.deps, menu, pressed(key));
  }
  return ncco;
}

/** Rings a new inbound call through (no key at the menu) and returns its id and the steps the caller ends on. */
async function ringInbound(h: Harness, uuid = 'caller-1', key: string | null = null) {
  const ncco = await callIn(h, inbound(uuid), key);
  await h.flush();
  const call = await callRow();
  return { ncco, callId: String(call.id) };
}

/** The event Vonage would send for one of our legs. */
async function legEvent(h: Harness, body: CreateCallBody, uuid: string, status: string, extra: Record<string, unknown> = {}) {
  await handleEvent(h.deps, query(body.event_url[0]), { uuid, status, ...extra });
}

beforeAll(async () => {
  pg = new PGlite();
  const database = drizzle(pg);
  state.execute = (q) => database.execute(q as Parameters<typeof database.execute>[0]);
  await pg.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, name text NOT NULL, role text NOT NULL, email_verified boolean NOT NULL DEFAULT TRUE, staff_suspended_at timestamptz);
    CREATE TABLE admin_device_sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL, revoked_at timestamptz);
  `);
  const migration = readFileSync(resolve('scripts/vonage-phone-calls.sql'), 'utf8');
  const appMigration = readFileSync(resolve('scripts/vonage-phone-app.sql'), 'utf8');
  const menuMigration = readFileSync(resolve('scripts/vonage-phone-menu.sql'), 'utf8');
  // Every migration must be safely repeatable.
  await pg.exec(migration);
  await pg.exec(migration);
  await pg.exec(appMigration);
  await pg.exec(appMigration);
  await pg.exec(menuMigration);
  await pg.exec(menuMigration);
  const recordingMigration = readFileSync(resolve('scripts/vonage-phone-recording.sql'), 'utf8');
  await pg.exec(recordingMigration);
  await pg.exec(recordingMigration);
});

beforeEach(async () => {
  await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls; DELETE FROM phone_app_devices; DELETE FROM admin_device_sessions; DELETE FROM users;');
});

const ADMIN_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ADMIN_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const CUSTOMER = 'cccccccc-0000-4000-8000-000000000003';
const AHMAD_SIGN_IN = 'dddddddd-0000-4000-8000-000000000004';
const token = (char: string) => char.repeat(64);

/** Ahmad and Sam are admins with Assisted Chat on an iPhone; a customer has a token too. */
async function iphones() {
  await pg.query(`INSERT INTO users (id, name, role) VALUES ($1, 'Ahmad', 'admin'), ($2, 'Sam', 'admin'), ($3, 'Customer', 'customer')`, [ADMIN_A, ADMIN_B, CUSTOMER]);
  await pg.query('INSERT INTO admin_device_sessions (id, user_id) VALUES ($1, $2)', [AHMAD_SIGN_IN, ADMIN_A]);
  // Ahmad signed in with a device session; Sam with an older sign-in.
  await registerAppDevice({ userId: ADMIN_A, deviceSessionId: AHMAD_SIGN_IN, voipToken: token('a'), environment: 'production', deviceName: 'Ahmad iPhone', appVersion: '1.0.34' });
  await registerAppDevice({ userId: ADMIN_B, deviceSessionId: null, voipToken: token('b'), environment: 'production', deviceName: 'Sam iPhone', appVersion: '1.0.34' });
  await registerAppDevice({ userId: CUSTOMER, deviceSessionId: null, voipToken: token('c'), environment: 'production', deviceName: null, appVersion: null });
}

/** What Vonage sends when an admin's iPhone calls in to join a waiting caller: the app's data as a JSON string. */
const appJoin = (userId: string, callId: string, uuid: string) => ({
  uuid, conversation_uuid: `CON-${uuid}`, from_user: `staff-${userId}`, custom_data: JSON.stringify({ join: callId }),
});

afterAll(async () => {
  await pg.close();
});

describe('an inbound call', () => {
  it('waits in its own conversation while the panel and the ringing staff are rung', async () => {
    const h = harness();
    const { ncco, callId } = await ringInbound(h);
    expect(ncco[1]).toMatchObject({ action: 'conversation', name: `tr-${callId}`, startOnEnter: false });
    expect(JSON.stringify(ncco)).toContain('/audio/phone-ringback.mp3');
    expect(h.created).toHaveLength(3);
    const [panel, ahmad, sam] = h.created;
    expect(panel.to).toEqual([{ type: 'app', user: 'office' }]);
    expect(panel.answer_url?.[0]).toContain(`leg-answer?call=${callId}&slot=panel`);
    expect(panel.ringing_timer).toBe(25);
    expect(ahmad.to).toEqual([{ type: 'phone', number: '447700900123' }]);
    expect(ahmad.from).toEqual({ type: 'phone', number: '441312877618' });
    expect(JSON.stringify(ahmad.ncco)).toContain('0 7 9 1 1, 1 2 3 4 5 6. Press 1 to answer.');
    expect(sam.to).toEqual([{ type: 'phone', number: '447700900456' }]);
    // Lee is on the staff list but does not ring.
    expect(JSON.stringify(h.created)).not.toContain('447700900789');
  });

  it('does not ring everyone twice when Vonage repeats the answer webhook', async () => {
    const h = harness();
    await ringInbound(h);
    await handleAnswer(h.deps, inbound());
    await h.flush();
    expect(h.created).toHaveLength(3);
  });

  it('goes to whoever answers first; the rest stop ringing and cannot take it', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    const join = await handleLegAnswer(h.deps, { call: callId, slot: 'panel' });
    // Whoever takes the call starts its recording, reported back for this call.
    expect(join).toEqual([{
      action: 'conversation', name: `tr-${callId}`, startOnEnter: true, endOnExit: false, record: true, eventUrl: [webhookUrl(config, 'recording', { call: callId, kind: 'call' })], eventMethod: 'POST',
    }]);
    await h.flush();
    expect(h.hungUp.sort()).toEqual(['leg-447700900123-2', 'leg-447700900456-3']);
    // Ahmad pressed 1 a moment too late.
    const late = await handleInput(h.deps, { call: callId, staff: 'ahmad', mode: 'ring' }, { dtmf: { digits: '1' } });
    expect(JSON.stringify(late)).toContain('already been answered');
    const row = await callRow(callId);
    expect(row.status).toBe('answered');
    expect(row.answered_by).toBe('Office (panel)');
  });

  it('lets a mobile take it with 1, and never on silence or another key', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    expect(await handleInput(h.deps, { call: callId, staff: 'sam', mode: 'ring' }, { dtmf: { digits: '', timed_out: true } })).toEqual([]);
    expect(await handleInput(h.deps, { call: callId, staff: 'sam', mode: 'ring' }, { dtmf: { digits: '2' } })).toEqual([]);
    expect(await handleInput(h.deps, { call: callId, staff: 'nobody', mode: 'ring' }, { dtmf: { digits: '1' } })).toEqual([]);
    const join = await handleInput(h.deps, { call: callId, staff: 'ahmad', mode: 'ring' }, { dtmf: { digits: '1' } });
    expect(join[0]).toMatchObject({ action: 'conversation', startOnEnter: true });
    expect((await callRow(callId)).answered_by).toBe('Ahmad');
    expect(JSON.stringify(await handleLegAnswer(h.deps, { call: callId, slot: 'panel' }))).toContain('already been answered');
  });

  it('goes to voicemail once, when every leg has ended unanswered', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    const [panel, ahmad, sam] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'ringing');
    await legEvent(h, panel, 'leg-app-1', 'timeout');
    await legEvent(h, ahmad, 'leg-447700900123-2', 'busy');
    expect(h.transfers).toHaveLength(0);
    await legEvent(h, sam, 'leg-447700900456-3', 'unanswered');
    // A repeated final event changes nothing.
    await legEvent(h, sam, 'leg-447700900456-3', 'completed', { duration: '0', price: '0' });
    expect(h.transfers).toHaveLength(1);
    expect(h.transfers[0].uuid).toBe('caller-1');
    expect(JSON.stringify(h.transfers[0].ncco)).toContain('"action":"record"');
    expect(h.pushes).toEqual([expect.objectContaining({ kind: 'phone_missed', body: '07911 123456: nobody answered, sent to voicemail.' })]);
    expect((await callRow(callId)).status).toBe('voicemail');

    await handleRecording(h.deps, { call: callId }, {
      recording_url: 'https://api-eu-3.vonage.com/v1/files/rec-1',
      start_time: '2026-12-16T12:00:00Z', end_time: '2026-12-16T12:00:21Z',
    });
    await handleTranscription(h.deps, { call: callId }, { status: 'transcribed', transcription_url: 'https://api-eu-3.vonage.com/v1/files/tr-1' });
    expect(h.pushes[1]).toMatchObject({ kind: 'phone_voicemail', title: 'Voicemail from 07911 123456', body: '"Hi, flat tyre on the M8. Call me back."' });

    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '40', price: '0.0035' });
    const [item] = await listCalls('voicemail');
    expect(item).toMatchObject({ status: 'voicemail', hasVoicemail: true, voicemailSeconds: 21, transcript: 'Hi, flat tyre on the M8. Call me back.', durationSeconds: 40 });
    expect(item.cost).toBeCloseTo(0.0035);
    expect((await listCalls('missed')).map((call) => call.id)).toEqual([callId]);
  });

  it('goes straight to voicemail when Vonage will not ring anyone', async () => {
    const h = harness();
    h.failFor.add('app');
    h.failFor.add('447700900123');
    h.failFor.add('447700900456');
    const { callId } = await ringInbound(h);
    expect(h.transfers).toHaveLength(1);
    expect(h.pushes).toHaveLength(1);
    expect((await callRow(callId)).status).toBe('voicemail');
  });

  it('is a missed call when the caller hangs up while it rings, and stops the ringing', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    const [panel] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'ringing');
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '9' });
    expect(h.hungUp).toContain('leg-app-1');
    expect(h.transfers).toHaveLength(0);
    expect(h.pushes).toEqual([expect.objectContaining({ kind: 'phone_missed' })]);
    expect(h.pushes[0].body).toMatch(/^07911 123456 hung up after \d+s, before anyone answered\.$/);
    expect((await callRow(callId)).status).toBe('missed');
    // A repeat of the caller's final event sends nothing more.
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '9' });
    expect(h.pushes).toHaveLength(1);
  });

  it('ends the caller when the last of ours hangs up, and records the call', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    const [panel, ahmad, sam] = h.created;
    await handleLegAnswer(h.deps, { call: callId, slot: 'panel' });
    await h.flush();
    await legEvent(h, panel, 'leg-app-1', 'answered');
    await legEvent(h, ahmad, 'leg-447700900123-2', 'cancelled');
    await legEvent(h, sam, 'leg-447700900456-3', 'cancelled');
    expect(h.hungUp).not.toContain('caller-1');
    await legEvent(h, panel, 'leg-app-1', 'completed', { duration: '95', price: '0.0078' });
    expect(h.hungUp).toContain('caller-1');
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '101', price: '0.0081' });
    const [item] = await listCalls('answered');
    expect(item).toMatchObject({ id: callId, status: 'completed', answeredBy: 'Office (panel)', durationSeconds: 101 });
    expect(item.cost).toBeCloseTo(0.0159);
    expect(h.pushes).toHaveLength(0);
  });

  it('hangs up a leg that only starts ringing after the call was taken', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    const [, ahmad] = h.created;
    await handleLegAnswer(h.deps, { call: callId, slot: 'panel' });
    await legEvent(h, ahmad, 'leg-447700900123-2', 'ringing');
    expect(h.hungUp).toContain('leg-447700900123-2');
  });

  it('passes an answered call to a staff mobile, who joins on 1', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    await expect(transferToStaff(h.deps, callId, 'lee')).rejects.toBeInstanceOf(TransferError);
    await handleLegAnswer(h.deps, { call: callId, slot: 'panel' });
    await h.flush();
    await expect(transferToStaff(h.deps, callId, 'nobody')).rejects.toBeInstanceOf(TransferError);
    await transferToStaff(h.deps, callId, 'lee');
    const transfer = h.created.at(-1)!;
    expect(transfer.to).toEqual([{ type: 'phone', number: '447700900789' }]);
    expect(JSON.stringify(transfer.ncco)).toContain('A call is being passed to you');
    const join = await handleInput(h.deps, query((transfer.ncco![1] as { eventUrl: string[] }).eventUrl[0]), { dtmf: { digits: '1' } });
    expect(join[0]).toMatchObject({ action: 'conversation', name: `tr-${callId}` });
    // Already recording from when the panel took it: Lee joining starts no second recording.
    expect(join[0]).not.toHaveProperty('record');
    expect(join[0]).not.toHaveProperty('eventUrl');
    // The panel hangs up once Lee is on; the customer stays with Lee.
    await legEvent(h, transfer, 'leg-447700900789-4', 'answered');
    await legEvent(h, h.created[0], 'leg-app-1', 'completed');
    expect(h.hungUp).not.toContain('caller-1');
    await legEvent(h, transfer, 'leg-447700900789-4', 'completed');
    expect(h.hungUp).toContain('caller-1');
  });
});

describe('the menu', () => {
  it('plays before anything rings, and the key says which department', async () => {
    const h = harness();
    const menu = await handleAnswer(h.deps, inbound());
    const callId = String((await callRow()).id);
    // The greeting and the recording notice first, in full: a key cannot cut them short.
    expect(menu[0]).toEqual({
      action: 'talk',
      text: 'Thanks for calling Tyre Rescue. Calls may be recorded for training and monitoring purposes.',
      language: 'en-GB',
      style: 0,
    });
    expect(menu[1]).toMatchObject({ action: 'talk', bargeIn: true });
    expect(String(menu[1].text)).toBe('For emergency mobile tyre fitting, press 1. '
      + 'To book an appointment at our garage, press 2. For general enquiries, press 3.');
    expect(menu[2]).toMatchObject({ action: 'input', type: ['dtmf'], dtmf: { maxDigits: 1, timeOut: 5 } });
    expect(menu).toHaveLength(3);
    expect(menuQuery(menu)).toMatchObject({ call: callId, mode: 'menu' });
    await h.flush();
    expect(h.created).toHaveLength(0);
    // Nobody is rung, so the panel shows nothing ringing yet.
    expect(await ringingCalls()).toEqual([]);

    const wait = await handleInput(h.deps, menuQuery(menu)!, pressed('1'));
    expect(wait[0]).toMatchObject({ action: 'talk', text: 'Connecting you to our emergency team now.' });
    expect(wait[1]).toMatchObject({ action: 'conversation', name: `tr-${callId}`, startOnEnter: false });
    await h.flush();
    expect(h.created).toHaveLength(3);
    expect(JSON.stringify(h.created[1].ncco)).toContain('Tyre Rescue emergency call from 0 7 9 1 1, 1 2 3 4 5 6. Press 1 to answer.');
    expect(await callRow(callId)).toMatchObject({ department: 'emergency', status: 'ringing' });
    expect((await callRow(callId)).rang_at).not.toBeNull();
    expect(await ringingCalls()).toEqual([expect.objectContaining({ id: callId, department: 'emergency' })]);
    expect((await listCalls('all'))[0]).toMatchObject({ id: callId, department: 'emergency' });
  });

  it('puts 2 through to the garage and 3 as an enquiry', async () => {
    const h = harness();
    expect((await callIn(h, inbound('garage-1'), '2'))[0]).toMatchObject({ text: 'Connecting you to the garage now.' });
    expect((await callIn(h, inbound('enquiry-1'), '3'))[0]).toMatchObject({ text: 'Connecting you now.' });
    await h.flush();
    expect(JSON.stringify(h.created[1].ncco)).toContain('Tyre Rescue garage booking call from');
    expect(JSON.stringify(h.created[4].ncco)).toContain('"Tyre Rescue call from');
    expect((await listCalls('all')).map((call) => call.department).sort()).toEqual(['enquiry', 'garage']);
  });

  it('asks once more after no key or a key not on the menu, then puts the caller through anyway', async () => {
    const h = harness();
    const menu = await handleAnswer(h.deps, inbound());
    // 9 is the assistant's hidden key: 7 is on no menu.
    const again = await handleInput(h.deps, menuQuery(menu)!, pressed('7'));
    expect(String(again[0].text)).toMatch(/^Sorry, we did not catch that\. For emergency mobile tyre fitting, press 1\./);
    // The notice was said once, at the start; the second menu is the menu alone.
    expect(JSON.stringify(again)).not.toContain('may be recorded');
    expect(again.map((step) => step.action)).toEqual(['talk', 'input']);
    expect(menuQuery(again)).toMatchObject({ mode: 'menu-again' });
    await h.flush();
    expect(h.created).toHaveLength(0);
    // Still nothing: put through to everyone, with no department.
    const wait = await handleInput(h.deps, menuQuery(again)!, pressed(null));
    expect(wait[0]).toMatchObject({ text: 'Connecting you now.' });
    await h.flush();
    expect(h.created).toHaveLength(3);
    expect(await callRow()).toMatchObject({ department: null, status: 'ringing' });
  });

  it('takes a key on the second time round', async () => {
    const h = harness();
    const menu = await handleAnswer(h.deps, inbound());
    const again = await handleInput(h.deps, menuQuery(menu)!, pressed(null));
    await handleInput(h.deps, menuQuery(again)!, pressed('2'));
    await h.flush();
    expect(await callRow()).toMatchObject({ department: 'garage' });
    expect(h.created).toHaveLength(3);
  });

  it('rings once however often Vonage repeats the key press or the answer webhook', async () => {
    const h = harness();
    const menu = await handleAnswer(h.deps, inbound());
    await handleInput(h.deps, menuQuery(menu)!, pressed('2'));
    const repeat = await handleInput(h.deps, menuQuery(menu)!, pressed('2'));
    expect(repeat[0]).toMatchObject({ text: 'Connecting you to the garage now.' });
    // A repeated answer webhook after the choice keeps them waiting, not back at the menu.
    const answerAgain = await handleAnswer(h.deps, inbound());
    expect(answerAgain[1]).toMatchObject({ action: 'conversation' });
    await h.flush();
    expect(h.created).toHaveLength(3);
  });

  it('is a missed call, with nothing rung, when the caller hangs up at the menu', async () => {
    const h = harness();
    const menu = await handleAnswer(h.deps, inbound());
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '6' });
    expect(h.pushes).toEqual([expect.objectContaining({ kind: 'phone_missed', body: '07911 123456 hung up at the menu, before choosing.' })]);
    expect(await callRow()).toMatchObject({ status: 'missed', rang_at: null });
    // A key press that arrives after they hung up rings nobody.
    expect(await handleInput(h.deps, menuQuery(menu)!, pressed('1'))).toEqual([]);
    await h.flush();
    expect(h.created).toHaveLength(0);
    expect((await listCalls('missed')).length).toBe(1);
  });

  it('tells the iPhones and the alerts what the caller pressed', async () => {
    const h = harness();
    await iphones();
    await ringInbound(h, 'caller-1', '1');
    expect(h.rings.map((ring) => ring.payload.department)).toEqual(['emergency']);
    const [panel, ahmad, sam] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'timeout');
    await legEvent(h, ahmad, 'leg-447700900123-2', 'timeout');
    await legEvent(h, sam, 'leg-447700900456-3', 'timeout');
    expect(h.pushes).toEqual([expect.objectContaining({
      kind: 'phone_missed', body: '07911 123456 (Emergency mobile fitting): nobody answered, sent to voicemail.',
    })]);
    const callId = String((await callRow()).id);
    await handleTranscription(h.deps, { call: callId }, { status: 'transcribed', transcription_url: 'https://api-eu-3.vonage.com/v1/files/tr-1' });
    expect(h.pushes[1]).toMatchObject({
      kind: 'phone_voicemail', title: 'Voicemail from 07911 123456', body: 'Emergency mobile fitting: "Hi, flat tyre on the M8. Call me back."',
    });
  });

  it('cannot be taken while the caller is still at the menu', async () => {
    const h = harness();
    await iphones();
    const menu = await handleAnswer(h.deps, inbound());
    const callId = String((await callRow()).id);
    expect(JSON.stringify(await handleLegAnswer(h.deps, { call: callId, slot: 'panel' }))).toContain('already been answered');
    expect(await appAnswering(callId, ADMIN_A)).toBe(false);
    expect(JSON.stringify(await handleAnswer(h.deps, appJoin(ADMIN_A, callId, 'app-early')))).toContain('or it has ended');
    expect(await callRow(callId)).toMatchObject({ status: 'ringing', answered_by: null });
    // The caller then chooses and is put through as usual.
    expect((await handleInput(h.deps, menuQuery(menu)!, pressed('3')))[1]).toMatchObject({ action: 'conversation' });
  });

  it('does not count a caller who hung up at the menu as calling again and again', async () => {
    const h = harness();
    await iphones();
    for (const uuid of ['quit-1', 'quit-2', 'quit-3', 'quit-4', 'quit-5']) {
      await handleAnswer(h.deps, inbound(uuid));
      await handleEvent(h.deps, {}, { uuid, status: 'completed', duration: '4' });
    }
    await ringInbound(h, 'caller-6', '1');
    // Everyone rings: the panel, the iPhones and both staff mobiles.
    expect(h.created).toHaveLength(3);
    expect(h.rings).toHaveLength(1);
  });

  it('counts the ring time from when the phones started, not from the menu', async () => {
    const h = harness();
    const { callId } = await ringInbound(h, 'caller-1', '1');
    // A slow caller: 40 s at the menu, ringing for 10 s so far.
    await pg.query(`UPDATE phone_calls SET started_at = now() - interval '50 seconds', rang_at = now() - interval '10 seconds' WHERE id = $1`, [callId]);
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 0, callersEnded: 0, closed: 0, assistantTexts: 0 });
    expect(h.transfers).toHaveLength(0);
  });

  it('is left alone by the sweep while the caller listens, and goes to voicemail if stuck there', async () => {
    const h = harness();
    await handleAnswer(h.deps, inbound());
    // 90 s: past the ring time plus grace, but not past the menu's own limit.
    await pg.query(`UPDATE phone_calls SET started_at = now() - interval '90 seconds'`);
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 0, callersEnded: 0, closed: 0, assistantTexts: 0 });
    await pg.query(`UPDATE phone_calls SET started_at = now() - interval '3 minutes'`);
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 1, callersEnded: 0, closed: 0, assistantTexts: 0 });
    expect(h.transfers.map((item) => item.uuid)).toEqual(['caller-1']);
  });
});

describe('the menu migration', () => {
  it('marks calls from before the menu as rung, keeps working for the old code, and can run again', async () => {
    const db = new PGlite();
    try {
      await db.exec(readFileSync(resolve('scripts/vonage-phone-calls.sql'), 'utf8'));
      const oldInsert = (uuid: string) => db.query(
        `INSERT INTO phone_calls (direction, caller_leg_uuid, from_number, started_at) VALUES ('inbound', $1, '447911123456', now() - interval '1 day')`, [uuid],
      );
      await oldInsert('before-1');
      const menu = readFileSync(resolve('scripts/vonage-phone-menu.sql'), 'utf8');
      await db.exec(menu);
      const [before] = (await db.query<Record<string, unknown>>(`SELECT started_at, rang_at, department FROM phone_calls`)).rows;
      expect(before.rang_at).toEqual(before.started_at);
      expect(before.department).toBeNull();
      // The old code, still serving calls until the new code is live: its calls count as rung at once.
      await oldInsert('during-1');
      expect((await db.query(`SELECT rang_at FROM phone_calls WHERE caller_leg_uuid = 'during-1'`)).rows[0]).not.toEqual({ rang_at: null });
      // The new code: a caller at the menu. Running the migration again leaves it at the menu.
      await db.query(`INSERT INTO phone_calls (direction, caller_leg_uuid, rang_at) VALUES ('inbound', 'menu-1', NULL)`);
      await db.exec(menu);
      expect((await db.query(`SELECT rang_at FROM phone_calls WHERE caller_leg_uuid = 'menu-1'`)).rows[0]).toEqual({ rang_at: null });
      await expect(db.query(`UPDATE phone_calls SET department = 'sales'`)).rejects.toThrow();
    } finally {
      await db.close();
    }
  });
});

describe('when something goes wrong', () => {
  const ahmadEvent = (callId: string) => query(webhookUrl(config, 'event', { call: callId, slot: 'mobile:ahmad', kind: 'mobile', staff: 'ahmad' }));

  it('still joins whoever answered when Vonage repeats their webhook', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    const first = await handleInput(h.deps, { call: callId, staff: 'ahmad', mode: 'ring' }, { dtmf: { digits: '1' } });
    const retry = await handleInput(h.deps, { call: callId, staff: 'ahmad', mode: 'ring' }, { dtmf: { digits: '1' } });
    expect(retry).toEqual(first);
    expect(first[0]).toMatchObject({ action: 'conversation', startOnEnter: true });
    expect(JSON.stringify(await handleInput(h.deps, { call: callId, staff: 'sam', mode: 'ring' }, { dtmf: { digits: '1' } })))
      .toContain('already been answered');
    expect((await callRow(callId)).answered_by).toBe('Ahmad');
  });

  it('keeps the customer with a mobile whose ringing looked failed but went through', async () => {
    const h = harness();
    h.unclear.add('447700900123');
    const { callId } = await ringInbound(h);
    // Ringing Ahmad timed out and nothing came back for his leg, so it was given up on...
    expect(h.created).toHaveLength(2);
    expect(h.transfers).toHaveLength(0);
    // ...but his phone did ring, and he takes the call.
    const join = await handleInput(h.deps, { call: callId, staff: 'ahmad', mode: 'ring' }, { dtmf: { digits: '1' } });
    expect(join[0]).toMatchObject({ action: 'conversation', startOnEnter: true });
    await h.flush();
    const [panel, sam] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'cancelled');
    await legEvent(h, sam, 'leg-447700900456-2', 'cancelled');
    expect(h.hungUp).not.toContain('caller-1');
    expect(h.transfers).toHaveLength(0);
  });

  it('waits for a leg it had given up on once Vonage reports on it', async () => {
    const h = harness();
    h.unclear.add('447700900123');
    const { callId } = await ringInbound(h);
    await handleEvent(h.deps, ahmadEvent(callId), { uuid: 'late-ahmad', status: 'ringing' });
    const [panel, sam] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'timeout');
    await legEvent(h, sam, 'leg-447700900456-2', 'timeout');
    expect(h.transfers).toHaveLength(0);
    await handleEvent(h.deps, ahmadEvent(callId), { uuid: 'late-ahmad', status: 'timeout' });
    expect(h.transfers.map((item) => item.uuid)).toEqual(['caller-1']);
  });

  it('ends the call rather than leave the caller ringing when Vonage will not move them to voicemail', async () => {
    const h = harness();
    h.transferErrors.push(503, 429, 503);
    await ringInbound(h);
    const [panel, ahmad, sam] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'timeout');
    await legEvent(h, ahmad, 'leg-447700900123-2', 'timeout');
    await legEvent(h, sam, 'leg-447700900456-3', 'timeout');
    expect(h.transferTries).toBe(3);
    expect(h.hungUp).toEqual(['caller-1']);
    expect(h.pushes).toEqual([expect.objectContaining({ kind: 'phone_missed', body: '07911 123456: nobody answered.' })]);
  });

  it('does not retry voicemail for a caller who has already gone', async () => {
    const h = harness();
    h.transferErrors.push(404);
    await ringInbound(h);
    const [panel, ahmad, sam] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'timeout');
    await legEvent(h, ahmad, 'leg-447700900123-2', 'timeout');
    await legEvent(h, sam, 'leg-447700900456-3', 'timeout');
    expect(h.transferTries).toBe(1);
    expect(h.hungUp).toEqual([]);
  });

  it('never rings the phone that is calling, and drops our own number calling back in', async () => {
    const h = harness();
    // A staff mobile diverting to this line shows our number: ringing everyone again would loop.
    expect(await handleAnswer(h.deps, { ...inbound('loop-1'), from: '441312877618' })).toEqual([]);
    await h.flush();
    expect(h.created).toHaveLength(0);
    expect(await callRow()).toBeUndefined();
    await callIn(h, { ...inbound('staff-1'), from: '447700900123' });
    await h.flush();
    expect(h.created.map((body) => body.to[0])).toEqual([
      { type: 'app', user: 'office' },
      { type: 'phone', number: '447700900456' },
    ]);
  });

  it('rings only the panel for a number calling again and again', async () => {
    const h = harness();
    // A customer calling back up to four times in two minutes still rings everyone.
    for (const uuid of ['again-1', 'again-2', 'again-3', 'again-4']) await callIn(h, inbound(uuid));
    await h.flush();
    expect(h.created).toHaveLength(12);
    await callIn(h, inbound('again-5'));
    await h.flush();
    expect(h.created.slice(12).map((body) => body.to[0])).toEqual([{ type: 'app', user: 'office' }]);
  });

  it('rings nobody for a caller who hung up before the call was saved', async () => {
    const h = harness();
    await handleEvent(h.deps, {}, {
      uuid: 'quick-1', status: 'completed', direction: 'inbound', from: '447911123456', to: '441312877618', conversation_uuid: 'CON-q',
    });
    expect(h.pushes).toEqual([expect.objectContaining({ kind: 'phone_missed', body: '07911 123456 hung up before anyone could answer.' })]);
    expect(await handleAnswer(h.deps, inbound('quick-1'))).toEqual([]);
    await h.flush();
    expect(h.created).toHaveLength(0);
    expect(await callRow()).toMatchObject({ status: 'missed', caller_leg_uuid: 'quick-1' });
  });

  it('sends one voicemail alert however often Vonage repeats the transcript', async () => {
    const h = harness();
    h.failFor.add('app');
    h.failFor.add('447700900123');
    h.failFor.add('447700900456');
    const { callId } = await ringInbound(h);
    const transcript = { status: 'transcribed', transcription_url: 'https://api-eu-3.vonage.com/v1/files/tr-1' };
    await handleTranscription(h.deps, { call: callId }, transcript);
    await handleTranscription(h.deps, { call: callId }, transcript);
    expect(h.pushes.filter((push) => push.kind === 'phone_voicemail')).toHaveLength(1);
  });
});

describe('the sweep', () => {
  it('moves a caller left ringing to voicemail when the ring legs never reported back', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    await pg.query(`UPDATE phone_calls SET started_at = now() - interval '2 minutes', rang_at = now() - interval '2 minutes' WHERE id = $1`, [callId]);
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 1, callersEnded: 0, closed: 0, assistantTexts: 0 });
    expect(h.transfers.map((item) => item.uuid)).toEqual(['caller-1']);
    expect(h.hungUp.sort()).toEqual(['leg-447700900123-2', 'leg-447700900456-3', 'leg-app-1'].sort());
    expect((await callRow(callId)).status).toBe('voicemail');
    // Nothing left to do the second time round.
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 0, callersEnded: 0, closed: 0, assistantTexts: 0 });
  });

  it('leaves a call alone while it is still ringing normally', async () => {
    const h = harness();
    await ringInbound(h);
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 0, callersEnded: 0, closed: 0, assistantTexts: 0 });
    expect(h.transfers).toHaveLength(0);
  });

  it('ends a caller stuck in voicemail, or left alone on an answered call', async () => {
    const h = harness();
    const stuck = await ringInbound(h, 'caller-a');
    await pg.query(`UPDATE phone_calls SET status = 'voicemail', voicemail_at = now() - interval '10 minutes' WHERE id = $1`, [stuck.callId]);
    const alone = await ringInbound(h, 'caller-b');
    await handleLegAnswer(h.deps, { call: alone.callId, slot: 'panel' });
    await pg.query(`UPDATE phone_call_legs SET status = 'completed', ended_at = now() - interval '2 minutes' WHERE call_id = $1`, [alone.callId]);
    // The voicemail caller had in fact gone; their last event never reached us.
    h.goneLegs.add('caller-a');
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 0, callersEnded: 2, closed: 0, assistantTexts: 0 });
    expect(h.hungUp).toContain('caller-b');
    expect((await callRow(stuck.callId)).ended_at).not.toBeNull();
  });

  it('keeps a caller on while one of ours is still on the call', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    await handleLegAnswer(h.deps, { call: callId, slot: 'panel' });
    await pg.query(`UPDATE phone_calls SET answered_at = now() - interval '10 minutes' WHERE id = $1`, [callId]);
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 0, callersEnded: 0, closed: 0, assistantTexts: 0 });
    expect(h.hungUp).not.toContain('caller-1');
  });

  it('closes calls still open after hours', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    await handleLegAnswer(h.deps, { call: callId, slot: 'panel' });
    await pg.query(`UPDATE phone_calls SET started_at = now() - interval '5 hours' WHERE id = $1`, [callId]);
    expect(await sweepStuckCalls(h.deps)).toEqual({ sentToVoicemail: 0, callersEnded: 0, closed: 1, assistantTexts: 0 });
    expect((await callRow(callId)).status).toBe('completed');
  });
});

describe('the Assisted Chat iPhones', () => {
  it('ring for admins only, and the call goes to whoever answers first', async () => {
    const h = harness();
    await iphones();
    const { callId } = await ringInbound(h);
    expect(h.rings).toHaveLength(1);
    expect(h.rings[0].tokens.sort()).toEqual([token('a'), token('b')]);
    expect(h.rings[0].payload).toMatchObject({ kind: 'call', callId, caller: '07911 123456', callerNumber: '447911123456', ringSeconds: 25 });

    const join = await handleAnswer(h.deps, appJoin(ADMIN_A, callId, 'app-leg-a'));
    expect(join).toEqual([{
      action: 'conversation', name: `tr-${callId}`, startOnEnter: true, endOnExit: false, record: true, eventUrl: [webhookUrl(config, 'recording', { call: callId, kind: 'call' })], eventMethod: 'POST',
    }]);
    expect(await callRow(callId)).toMatchObject({ status: 'answered', answered_by: 'Ahmad' });
    await h.flush();
    // The panel and the staff SIMs stop ringing.
    expect(h.hungUp.sort()).toEqual(['leg-447700900123-2', 'leg-447700900456-3', 'leg-app-1'].sort());
    // Vonage repeats Ahmad's webhook: he still joins. Sam is too late.
    expect(await handleAnswer(h.deps, appJoin(ADMIN_A, callId, 'app-leg-a'))).toEqual(join);
    expect(JSON.stringify(await handleAnswer(h.deps, appJoin(ADMIN_B, callId, 'app-leg-b')))).toContain('already been answered, or it has ended');

    // A minute later Ahmad hangs up on his iPhone: the customer's leg ends too.
    await pg.query(`UPDATE phone_calls SET answered_at = answered_at - interval '1 minute' WHERE id = $1`, [callId]);
    await handleEvent(h.deps, {}, { uuid: 'app-leg-a', status: 'completed', duration: '61', price: '0.005' });
    expect(h.hungUp).toContain('caller-1');
    expect(h.transfers).toHaveLength(0);
  });

  it('join whether Vonage sends the app data as a JSON string or as an object', async () => {
    expect(clientCustomData('{"join":"abc"}')).toEqual({ join: 'abc' });
    expect(clientCustomData({ join: 'abc' })).toEqual({ join: 'abc' });
    for (const junk of ['', 'join=abc', '{not json', '[1,2]', 42, null, undefined, ['x']]) expect(clientCustomData(junk)).toEqual({});
    const h = harness();
    await iphones();
    const { callId } = await ringInbound(h);
    const join = await handleAnswer(h.deps, { ...appJoin(ADMIN_A, callId, 'app-leg-a'), custom_data: { join: callId } });
    expect(join[0]).toMatchObject({ action: 'conversation', name: `tr-${callId}` });
    expect(await callRow(callId)).toMatchObject({ status: 'answered', answered_by: 'Ahmad' });
  });

  it('join the call they pressed Answer on even when the app data goes missing', async () => {
    const h = harness();
    await iphones();
    const { callId } = await ringInbound(h);
    expect(await appAnswering(callId, ADMIN_A)).toBe(true);
    const bare = { uuid: 'app-leg-a', conversation_uuid: 'CON-a', from_user: `staff-${ADMIN_A}` };
    const join = await handleAnswer(h.deps, bare);
    expect(join[0]).toMatchObject({ action: 'conversation', name: `tr-${callId}`, startOnEnter: true });
    expect(await callRow(callId)).toMatchObject({ status: 'answered', answered_by: 'Ahmad' });
    // Vonage repeats that webhook: the same leg joins again.
    expect(await handleAnswer(h.deps, bare)).toEqual(join);
    // Sam never pressed Answer: a bare call from his iPhone dials nobody and joins nothing.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(JSON.stringify(await handleAnswer(h.deps, { uuid: 'app-leg-b', from_user: `staff-${ADMIN_B}` }))).toContain('cannot be called from here');
    warn.mockRestore();
    expect((await callRow(callId)).answered_by).toBe('Ahmad');
  });

  it('dial out from the iPhone as before: a number is never taken for a join', async () => {
    const h = harness();
    await iphones();
    const { callId } = await ringInbound(h);
    await appAnswering(callId, ADMIN_A);
    const ncco = await handleAnswer(h.deps, { uuid: 'app-out', conversation_uuid: 'CON-o', from_user: `staff-${ADMIN_A}`, to: '07700 900999' });
    expect(ncco[0]).toMatchObject({ action: 'record' });
    expect(ncco[1]).toMatchObject({ action: 'connect', endpoint: [{ type: 'phone', number: '447700900999' }] });
    expect((await callRow(callId)).status).toBe('ringing');
  });

  it('refuses a call from the iPhone of an admin who is suspended or no longer an admin', async () => {
    const h = harness();
    await iphones();
    const { callId } = await ringInbound(h);
    await pg.query('UPDATE users SET staff_suspended_at = now() WHERE id = $1', [ADMIN_A]);
    const dial = await handleAnswer(h.deps, { uuid: 'app-out-x', conversation_uuid: 'CON-x', from_user: `staff-${ADMIN_A}`, to: '07700 900999' });
    expect(JSON.stringify(dial)).toContain('cannot be called from here');
    expect(JSON.stringify(dial)).not.toContain('"connect"');
    const join = await handleAnswer(h.deps, appJoin(ADMIN_A, callId, 'app-leg-x'));
    expect(JSON.stringify(join)).not.toContain('"conversation"');
    expect((await callRow(callId)).status).toBe('ringing');
    await pg.query(`UPDATE users SET role = 'customer' WHERE id = $1`, [ADMIN_B]);
    const other = await handleAnswer(h.deps, { uuid: 'app-out-y', conversation_uuid: 'CON-y', from_user: `staff-${ADMIN_B}`, to: '07700 900999' });
    expect(JSON.stringify(other)).not.toContain('"connect"');
    // Reactivated: the line works again.
    await pg.query('UPDATE users SET staff_suspended_at = NULL WHERE id = $1', [ADMIN_A]);
    const again = await handleAnswer(h.deps, { uuid: 'app-out-z', conversation_uuid: 'CON-z', from_user: `staff-${ADMIN_A}`, to: '07700 900999' });
    expect(again[1]).toMatchObject({ action: 'connect' });
  });

  it('keep the customer ringing until the ring time is up, then voicemail', async () => {
    const h = harness();
    await iphones();
    let release: () => void = () => undefined;
    h.deps.sleep = () => new Promise((resolve) => { release = resolve; });
    await callIn(h, inbound());
    const ringing = h.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [panel, ahmad, sam] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'timeout');
    await legEvent(h, ahmad, 'leg-447700900123-2', 'timeout');
    await legEvent(h, sam, 'leg-447700900456-3', 'timeout');
    // Every leg Vonage rang is over, but the iPhones are still ringing.
    expect(h.transfers).toHaveLength(0);
    release();
    await ringing;
    expect(h.transfers.map((item) => item.uuid)).toEqual(['caller-1']);
  });

  it('stop ringing an iPhone Apple says is gone', async () => {
    const h = harness();
    await iphones();
    h.deadTokens.add(token('b'));
    await ringInbound(h, 'caller-x');
    await ringInbound(h, 'caller-y');
    expect(h.rings.map((ring) => ring.tokens.length)).toEqual([2, 1]);
  });

  it('answering after the call went to voicemail does not join it', async () => {
    const h = harness();
    await iphones();
    h.failFor.add('app');
    h.failFor.add('447700900123');
    h.failFor.add('447700900456');
    const { callId } = await ringInbound(h);
    expect((await callRow(callId)).status).toBe('voicemail');
    expect(JSON.stringify(await handleAnswer(h.deps, appJoin(ADMIN_A, callId, 'app-late')))).toContain('or it has ended');
  });

  it('dial out from our number as the admin', async () => {
    const h = harness();
    await iphones();
    const ncco = await handleAnswer(h.deps, { uuid: 'app-out', conversation_uuid: 'CON-o', from_user: `staff-${ADMIN_A}`, to: '07700 900999' });
    // Recorded, as a call from the panel is.
    expect(ncco[0]).toMatchObject({ action: 'record', eventUrl: [expect.stringContaining('kind=call')] });
    expect(ncco[1]).toMatchObject({ action: 'connect', from: '441312877618', endpoint: [{ type: 'phone', number: '447700900999' }] });
    expect(await callRow()).toMatchObject({ direction: 'outbound', to_number: '447700900999' });
  });

  it('test ring goes to that admin only, with nobody on the line', async () => {
    const h = harness();
    await iphones();
    expect(await sendTestRing(h.deps, ADMIN_B)).toEqual({ devices: 1, delivered: 1, reasons: [] });
    expect(h.rings[0]).toMatchObject({ tokens: [token('b')], payload: { kind: 'test', caller: 'Tyre Rescue test call' } });
    expect(await callRow()).toBeUndefined();
  });

  it('never rings a suspended admin, and rings them again once reactivated', async () => {
    const h = harness();
    await iphones();
    await pg.query('UPDATE users SET staff_suspended_at = now() WHERE id = $1', [ADMIN_A]);
    await ringInbound(h, 'caller-x');
    expect(h.rings[0].tokens).toEqual([token('b')]);
    await pg.query('UPDATE users SET staff_suspended_at = NULL WHERE id = $1', [ADMIN_A]);
    await ringInbound(h, 'caller-y');
    expect([...h.rings[1].tokens].sort()).toEqual([token('a'), token('b')]);
  });

  it('stop ringing once that sign-in is revoked, or the admin is no longer an admin', async () => {
    const h = harness();
    await iphones();
    await pg.query('UPDATE admin_device_sessions SET revoked_at = now() WHERE id = $1', [AHMAD_SIGN_IN]);
    await ringInbound(h, 'caller-x');
    expect(h.rings[0].tokens).toEqual([token('b')]);
    await pg.query(`UPDATE users SET role = 'customer' WHERE id = $1`, [ADMIN_B]);
    await ringInbound(h, 'caller-y');
    expect(h.rings).toHaveLength(1);
    // A revoked sign-in cannot register the iPhone again.
    expect(await registerAppDevice({ userId: ADMIN_A, deviceSessionId: AHMAD_SIGN_IN, voipToken: token('a'), environment: 'production', deviceName: null, appVersion: null })).toBe(false);
  });

  /** Rings a call and holds the iPhones' ring time open until `release()`; legs are created. */
  async function ringHeld(h: Harness, onWait: (ms: number) => Promise<void> = async () => undefined) {
    let release: () => void = () => undefined;
    let held = false;
    h.deps.sleep = (ms) => {
      if (!held) {
        held = true;
        return new Promise<void>((resolve) => { release = resolve; });
      }
      return onWait(ms);
    };
    await callIn(h, inbound());
    const ringing = h.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const callId = String((await callRow()).id);
    const [panel, ahmad, sam] = h.created;
    await legEvent(h, panel, 'leg-app-1', 'timeout');
    await legEvent(h, ahmad, 'leg-447700900123-2', 'timeout');
    await legEvent(h, sam, 'leg-447700900456-3', 'timeout');
    return { callId, finish: async () => { release(); await ringing; } };
  }

  it('wait for an admin who pressed Answer near the end of the ring time', async () => {
    const h = harness();
    await iphones();
    let joined = false;
    let callId = '';
    const held = await ringHeld(h, async (ms) => {
      // The ring time is up; a second later Ahmad's iPhone joins.
      if (ms === 1000 && !joined) {
        joined = true;
        await handleAnswer(h.deps, appJoin(ADMIN_A, callId, 'app-leg-a'));
      }
    });
    callId = held.callId;
    expect(await appAnswering(callId, ADMIN_A)).toBe(true);
    await held.finish();
    expect(joined).toBe(true);
    expect(await callRow(callId)).toMatchObject({ status: 'answered', answered_by: 'Ahmad' });
    expect(h.transfers).toHaveLength(0);
  });

  it('go to voicemail when the admin who pressed Answer never joins', async () => {
    const h = harness();
    await iphones();
    let graceWaits = 0;
    const held = await ringHeld(h, async (ms) => { if (ms === 1000) graceWaits += 1; });
    await appAnswering(held.callId, ADMIN_A);
    // While the answer is joining, the other legs ending does not start voicemail.
    expect(h.transfers).toHaveLength(0);
    await held.finish();
    expect(graceWaits).toBe(15);
    expect(h.transfers.map((item) => item.uuid)).toEqual(['caller-1']);
    expect((await callRow(held.callId)).status).toBe('voicemail');
    // Too late now: the iPhone is told at once.
    expect(await appAnswering(held.callId, ADMIN_B)).toBe(false);
  });

  it('send the customer to voicemail when the iPhone that took it drops at once', async () => {
    const h = harness();
    await iphones();
    const { callId } = await ringInbound(h);
    await handleAnswer(h.deps, appJoin(ADMIN_A, callId, 'app-leg-a'));
    await h.flush();
    await handleEvent(h.deps, {}, { uuid: 'app-leg-a', status: 'failed' });
    expect(h.hungUp).not.toContain('caller-1');
    expect(h.transfers.map((item) => item.uuid)).toEqual(['caller-1']);
    expect(await callRow(callId)).toMatchObject({ status: 'voicemail', answered_by: null });
  });

  it('do not ring for a number calling again and again', async () => {
    const h = harness();
    await iphones();
    for (const uuid of ['caller-1', 'caller-2', 'caller-3']) await ringInbound(h, uuid);
    // The third call in two minutes still rings: a customer calling back is not spam.
    expect(h.rings).toHaveLength(3);
    await ringInbound(h, 'caller-4');
    await ringInbound(h, 'caller-5');
    expect(h.rings).toHaveLength(4);
  });

  it('are not rung without an Apple push key', async () => {
    const h = harness();
    await iphones();
    h.deps.voip = null;
    await ringInbound(h);
    expect(h.rings).toHaveLength(0);
    expect(h.created).toHaveLength(3);
  });
});

describe('a call from the panel', () => {
  const dial = (to: string, uuid = 'panel-leg-1') => ({ uuid, conversation_uuid: 'CON-9', from_user: 'office', to, custom_data: { origin: 'panel' } });

  it('rings the number from our line and tracks it', async () => {
    const h = harness();
    const ncco = await handleAnswer(h.deps, dial('07700 900999'));
    const call = await callRow();
    const callId = String(call.id);
    // Recorded from the start; the customer hears the notice when they answer, and we hear a ringing tone till then.
    expect(ncco[0]).toEqual({ action: 'record', format: 'mp3', eventUrl: [webhookUrl(config, 'recording', { call: callId, kind: 'call' })], eventMethod: 'POST' });
    expect(ncco[1]).toMatchObject({ action: 'connect', from: '441312877618', endpoint: [{ type: 'phone', number: '447700900999' }] });
    expect((ncco[1] as { endpoint: { onAnswer: unknown }[] }).endpoint[0].onAnswer).toEqual({
      url: 'https://www.tyrerescue.uk/phone/recording-notice.json',
      ringbackTone: 'https://www.tyrerescue.uk/audio/phone-ringback.mp3',
    });
    expect(call).toMatchObject({ direction: 'outbound', to_number: '447700900999', status: 'ringing' });
    const callee = { event_url: [(ncco[1] as { eventUrl: string[] }).eventUrl[0]] } as CreateCallBody;
    await legEvent(h, callee, 'callee-leg', 'answered');
    expect((await callRow()).status).toBe('answered');
    await legEvent(h, callee, 'callee-leg', 'completed', { duration: '60', price: '0.027' });
    await handleEvent(h.deps, {}, { uuid: 'panel-leg-1', status: 'completed', duration: '64', price: '0.005' });
    await handleRecording(h.deps, query(String((ncco[0] as { eventUrl: string[] }).eventUrl[0])), {
      recording_url: 'https://api-eu-3.vonage.com/v1/files/out-rec', start_time: '2026-12-18T01:00:00Z', end_time: '2026-12-18T01:01:04Z',
    });
    const [item] = await listCalls('outbound');
    expect(item).toMatchObject({ status: 'completed', durationSeconds: 64, hasRecording: true, recordingSeconds: 64, hasVoicemail: false });
    expect(item.cost).toBeCloseTo(0.032);
    expect(await callRecordingUrl(callId)).toBe('https://api-eu-3.vonage.com/v1/files/out-rec');
    expect(h.pushes).toHaveLength(0);
  });

  it('is "no answer" when nobody picks up', async () => {
    const h = harness();
    await handleAnswer(h.deps, dial('07700900999'));
    await handleEvent(h.deps, {}, { uuid: 'panel-leg-1', status: 'completed' });
    expect((await callRow()).status).toBe('failed');
    expect(h.pushes).toHaveLength(0);
  });

  it('refuses premium, personal and foreign numbers', async () => {
    const h = harness();
    for (const to of ['09098790000', '07012345678', '+33612345678', 'nonsense']) {
      expect(JSON.stringify(await handleAnswer(h.deps, dial(to)))).toContain('cannot be called from here');
    }
    expect(await callRow()).toBeUndefined();
  });
});

describe('transcripts', () => {
  it('joins the sentences and ignores anything else', () => {
    expect(transcriptText({ channels: [{ transcript: [{ sentence: ' One. ' }, { sentence: 'Two.' }] }] })).toBe('One. Two.');
    expect(transcriptText({ channels: [{ transcript: [] }] })).toBeNull();
    expect(transcriptText(null)).toBeNull();
    expect(transcriptText({ channels: 'x' })).toBeNull();
  });
});

describe('call recordings', () => {
  const rec = (name: string, seconds: number) => ({
    recording_url: `https://api-eu-3.vonage.com/v1/files/${name}`,
    start_time: '2026-12-18T01:00:00Z',
    end_time: new Date(Date.parse('2026-12-18T01:00:00Z') + seconds * 1000).toISOString(),
  });

  async function answeredCall(h: Harness) {
    const { callId } = await ringInbound(h);
    const [join] = await handleLegAnswer(h.deps, { call: callId, slot: 'panel' });
    await h.flush();
    return { callId, recordingQuery: query((join as { eventUrl: string[] }).eventUrl[0]) };
  }

  it('keeps the recording of an answered call apart from voicemail, ready to play', async () => {
    const h = harness();
    const { callId, recordingQuery } = await answeredCall(h);
    expect(recordingQuery).toMatchObject({ call: callId, kind: 'call' });
    await handleRecording(h.deps, recordingQuery, rec('call-1', 95));
    const [item] = await listCalls('answered');
    expect(item).toMatchObject({ id: callId, hasRecording: true, recordingSeconds: 95, hasVoicemail: false, voicemailSeconds: null });
    expect(await callRecordingUrl(callId)).toBe('https://api-eu-3.vonage.com/v1/files/call-1');
    expect(await voicemailRecordingUrl(callId)).toBeNull();
    // Not a voicemail: no voicemail alert, and the voicemail list stays empty.
    expect(h.pushes.filter((push) => push.kind === 'phone_voicemail')).toHaveLength(0);
    expect(await listCalls('voicemail')).toEqual([]);
  });

  it('files a voicemail as a voicemail, as before', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    await handleRecording(h.deps, { call: callId }, rec('vm-1', 12));
    expect(await voicemailRecordingUrl(callId)).toBe('https://api-eu-3.vonage.com/v1/files/vm-1');
    expect(await callRecordingUrl(callId)).toBeNull();
    expect((await listCalls('all'))[0]).toMatchObject({ hasVoicemail: true, hasRecording: false, recordingSeconds: null });
  });

  it('keeps the longer recording should one call report two', async () => {
    const h = harness();
    const { callId, recordingQuery } = await answeredCall(h);
    await handleRecording(h.deps, recordingQuery, rec('long', 120));
    await handleRecording(h.deps, recordingQuery, rec('short', 30));
    expect(await callRecordingUrl(callId)).toBe('https://api-eu-3.vonage.com/v1/files/long');
    await handleRecording(h.deps, recordingQuery, rec('longer', 121));
    expect(await callRecordingUrl(callId)).toBe('https://api-eu-3.vonage.com/v1/files/longer');
    expect((await listCalls('answered'))[0].recordingSeconds).toBe(121);
  });

  it('offers nothing to play once Vonage has deleted it, after 30 days', async () => {
    const h = harness();
    const { callId, recordingQuery } = await answeredCall(h);
    await handleRecording(h.deps, recordingQuery, rec('old', 40));
    await pg.query(`UPDATE phone_calls SET call_recording_at = clock_timestamp() - interval '29 days 23 hours' WHERE id = $1`, [callId]);
    expect(await callRecordingUrl(callId)).not.toBeNull();
    await pg.query(`UPDATE phone_calls SET call_recording_at = clock_timestamp() - interval '30 days 1 minute' WHERE id = $1`, [callId]);
    expect(await callRecordingUrl(callId)).toBeNull();
    expect((await listCalls('answered'))[0]).toMatchObject({ hasRecording: false, recordingSeconds: null });
  });

  it('offers no recording of a call nobody answered (only its ringing)', async () => {
    const h = harness();
    const ncco = await handleAnswer(h.deps, { uuid: 'panel-leg-9', conversation_uuid: 'CON-10', from_user: 'office', to: '07700 900999' });
    const callId = String((await callRow()).id);
    await handleRecording(h.deps, query((ncco[0] as { eventUrl: string[] }).eventUrl[0]), rec('ringing-only', 30));
    expect(await callRecordingUrl(callId)).toBeNull();
    expect((await listCalls('outbound'))[0]).toMatchObject({ hasRecording: false });
  });

  it('still ends the call when the taker hangs up, should their call states come on the recording link', async () => {
    const h = harness();
    const { callId } = await ringInbound(h);
    const [panel, ahmad, sam] = h.created;
    const [join] = await handleLegAnswer(h.deps, { call: callId, slot: 'panel' });
    await h.flush();
    const recordingQuery = query((join as { eventUrl: string[] }).eventUrl[0]);
    await legEvent(h, panel, 'leg-app-1', 'answered');
    await legEvent(h, ahmad, 'leg-447700900123-2', 'cancelled');
    await legEvent(h, sam, 'leg-447700900456-3', 'cancelled');
    await handleRecording(h.deps, recordingQuery, { uuid: 'leg-app-1', status: 'completed', duration: '95', price: '0.0078' });
    expect(h.hungUp).toContain('caller-1');
    expect(await callRecordingUrl(callId)).toBeNull();
  });

  it('takes no call state on the recording link for a leg that is not ours', async () => {
    const h = harness();
    const { callId, recordingQuery } = await answeredCall(h);
    const before = await listCalls('all');
    const stopped = [...h.hungUp];
    await handleRecording(h.deps, recordingQuery, { uuid: 'stranger', status: 'completed', from: '447911000111', to: '441312877618' });
    expect(await listCalls('all')).toEqual(before);
    expect(h.hungUp).toEqual(stopped);
    expect(h.hungUp).not.toContain('caller-1');
    expect(await callRecordingUrl(callId)).toBeNull();
  });

  it('ignores a recording for a call we do not have', async () => {
    const h = harness();
    await handleRecording(h.deps, { call: '00000000-0000-4000-8000-000000000000', kind: 'call' }, rec('stray', 10));
    expect(await listCalls('all')).toEqual([]);
  });

  // Live, 18 Dec 2026: Vonage sent a taken call's recording to the application's
  // event webhook (no query of ours), naming only the conversation.
  const fromVonage = (name: string, seconds: number, conversation = 'CON-named-1') => ({
    ...rec(name, seconds), recording_uuid: `rec-${name}`, conversation_uuid: conversation, size: 42465,
  });

  it('files a taken call\u2019s recording that comes to the event webhook, by its conversation\u2019s name', async () => {
    const h = harness();
    const { callId } = await answeredCall(h);
    h.conversations.set('CON-named-1', `tr-${callId}`);
    await handleEvent(h.deps, {}, fromVonage('live', 26));
    expect(await callRecordingUrl(callId)).toBe('https://api-eu-3.vonage.com/v1/files/live');
    expect((await listCalls('answered'))[0]).toMatchObject({ id: callId, hasRecording: true, recordingSeconds: 26, hasVoicemail: false });
    // Not a voicemail, and nothing else about the call changes.
    expect(await voicemailRecordingUrl(callId)).toBeNull();
    expect(h.pushes.filter((push) => push.kind === 'phone_voicemail')).toHaveLength(0);
    expect(h.hungUp).not.toContain('caller-1');
  });

  it('also files it when it comes on a leg\u2019s own event link', async () => {
    const h = harness();
    const { callId } = await answeredCall(h);
    h.conversations.set('CON-named-1', `tr-${callId}`);
    await handleEvent(h.deps, query(h.created[0].event_url[0]), fromVonage('leg-link', 40));
    expect(await callRecordingUrl(callId)).toBe('https://api-eu-3.vonage.com/v1/files/leg-link');
  });

  it('files nothing for a conversation that is not one of our calls', async () => {
    const h = harness();
    const { callId } = await answeredCall(h);
    // Unknown to Vonage, named otherwise, or named after a call we do not have.
    await handleEvent(h.deps, {}, fromVonage('unknown', 20, 'CON-gone'));
    h.conversations.set('CON-other', 'some-other-room');
    await handleEvent(h.deps, {}, fromVonage('other', 20, 'CON-other'));
    h.conversations.set('CON-stray', 'tr-00000000-0000-4000-8000-000000000000');
    await handleEvent(h.deps, {}, fromVonage('stray', 20, 'CON-stray'));
    // No conversation named, or a file that is not Vonage's.
    h.conversations.set('CON-named-1', `tr-${callId}`);
    await handleEvent(h.deps, {}, { ...fromVonage('no-conversation', 20), conversation_uuid: undefined });
    await handleEvent(h.deps, {}, { ...fromVonage('elsewhere', 20), recording_url: 'https://files.example.com/v1/files/x' });
    expect(await callRecordingUrl(callId)).toBeNull();
  });

  it('lets the event webhook fail when Vonage cannot say whose recording it is, so it is sent again', async () => {
    const h = harness();
    const { callId } = await answeredCall(h);
    h.conversations.set('CON-named-1', `tr-${callId}`);
    h.conversationsDown.value = true;
    await expect(handleEvent(h.deps, {}, fromVonage('retry', 30))).rejects.toThrow();
    expect(await callRecordingUrl(callId)).toBeNull();
    h.conversationsDown.value = false;
    await handleEvent(h.deps, {}, fromVonage('retry', 30));
    expect(await callRecordingUrl(callId)).toBe('https://api-eu-3.vonage.com/v1/files/retry');
  });
});
