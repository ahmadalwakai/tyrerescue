import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminOpsPushInput } from '@/lib/notifications/admin-ops-push';
import { parseAssistantMode, type AssistantMode, type PhoneConfig } from '@/lib/phone/config';

const state = vi.hoisted(() => ({
  execute: null as null | ((query: unknown) => Promise<unknown>),
  sms: [] as { to: string; message: string }[],
  smsFails: false,
}));
vi.mock('@/lib/db', () => ({ db: { execute: (query: unknown) => state.execute!(query) } }));
vi.mock('@/lib/voodoo-sms', () => ({
  sendVoodooSms: async (params: { to: string; message: string }) => {
    if (state.smsFails) return { ok: false, provider: 'voodoo', error: 'Voodoo down' };
    state.sms.push(params);
    return { ok: true, provider: 'voodoo' };
  },
}));

import {
  assistantTakesUnanswered, heardSpeech, callerReach, isFromAbroad, isUkMobile, spokenName, type AssistantLinkInput, type AssistantLinkResult,
} from '@/lib/phone/assistant';
import { prepareWhatsAppLink, textLocationLink } from '@/lib/phone/assistant-link';
import { handleAnswer, handleEvent, handleInput, handleRecording, handleTranscription, sweepStuckCalls, type FlowDeps } from '@/lib/phone/flow';
import type { Ncco } from '@/lib/phone/ncco';
import { listCalls, saveAssistantProblem } from '@/lib/phone/store';
import type { CreateCallBody, VoiceApi } from '@/lib/phone/vonage-api';

let pg: PGlite;

function phoneConfig(assistant?: AssistantMode): PhoneConfig {
  return {
    applicationId: '11111111-2222-3333-4444-555555555555',
    privateKey: '-----BEGIN PRIVATE KEY-----\nunused\n-----END PRIVATE KEY-----',
    signatureSecret: 'unused-secret-0123456789',
    number: '441312877618',
    apiBase: 'https://api-eu.vonage.com',
    ringSeconds: 25,
    baseUrl: 'https://www.tyrerescue.uk',
    appBundleId: 'uk.tyrerescue.assistedchat',
    staff: [{ id: 'ahmad', label: 'Ahmad', number: '447700900123', rings: true }],
    ...(assistant ? { assistant } : {}),
  };
}

interface Harness {
  deps: FlowDeps;
  created: CreateCallBody[];
  transfers: { uuid: string; ncco: Ncco }[];
  pushes: AdminOpsPushInput[];
  links: AssistantLinkInput[];
  flush: () => Promise<void>;
}

function harness(
  assistant?: AssistantMode,
  link?: (input: AssistantLinkInput) => Promise<AssistantLinkResult>,
  transferFailures = 0,
): Harness {
  const created: CreateCallBody[] = [];
  const transfers: { uuid: string; ncco: Ncco }[] = [];
  const pushes: AdminOpsPushInput[] = [];
  const links: AssistantLinkInput[] = [];
  const pending: (() => Promise<void>)[] = [];
  let counter = 0;
  const api: VoiceApi = {
    async createCall(body) {
      created.push(body);
      counter += 1;
      const target = body.to[0];
      return `leg-${target.type === 'app' ? 'app' : target.number}-${counter}`;
    },
    async hangup() { return true; },
    async transfer(uuid, ncco) {
      transfers.push({ uuid, ncco: ncco as Ncco });
      if (transfers.length <= transferFailures) throw new Error('Vonage said no');
    },
    async fetchFile() {
      return new Response(JSON.stringify({ channels: [{ transcript: [{ sentence: 'Please call me back' }] }] }));
    },
    async ensureUser() { /* not used */ },
    async conversationName() { return null; },
  };
  return {
    deps: {
      config: phoneConfig(assistant),
      api,
      push: async (input) => { pushes.push(input); },
      defer: (task) => { pending.push(task); },
      sleep: async () => undefined,
      voip: null,
      assistantLink: async (input) => {
        links.push(input);
        return link ? link(input) : { ok: true, reused: false };
      },
    },
    created, transfers, pushes, links,
    flush: async () => { while (pending.length) await pending.shift()!(); },
  };
}

const query = (url: string) => Object.fromEntries(new URL(url).searchParams.entries());
const MOBILE = '447911123456';
const inbound = (from = MOBILE, uuid = 'caller-1') => ({ uuid, conversation_uuid: 'CON-1', from, to: '441312877618' });
const pressed = (key: string | null) => ({ dtmf: key ? { digits: key, timed_out: false } : { digits: '', timed_out: true } });
const said = (text: string | null) => ({
  speech: text === null
    ? { timeout_reason: 'start_timeout', results: [] }
    : { timeout_reason: 'end_on_silence_timeout', results: [{ confidence: '0.91', text }, { confidence: '0.4', text: 'something else' }] },
});

function inputQuery(ncco: Ncco): Record<string, string> | null {
  const input = ncco.find((step) => step.action === 'input') as { eventUrl: string[] } | undefined;
  return input ? query(input.eventUrl[0]) : null;
}

function speechOf(ncco: Ncco): Record<string, unknown> | undefined {
  return (ncco.find((step) => step.action === 'input') as { speech?: Record<string, unknown> } | undefined)?.speech;
}

async function callRow() {
  const result = await pg.query<Record<string, unknown>>('SELECT * FROM phone_calls ORDER BY started_at DESC LIMIT 1');
  return result.rows[0];
}

/** A caller reaches the menu and presses a key; returns the steps they then hear. */
async function pressAtMenu(h: Harness, key: string | null, from = MOBILE): Promise<Ncco> {
  const menu = await handleAnswer(h.deps, inbound(from));
  return handleInput(h.deps, inputQuery(menu)!, pressed(key));
}

/** Through the assistant (the app's switch on): key 4, what happened, then the name. Returns each step's reply. */
async function throughAssistant(h: Harness, problem: string | null, name: string | null) {
  const start = await pressAtMenu(h, '4');
  const afterProblem = await handleInput(h.deps, inputQuery(start)!, said(problem));
  const goodbye = await handleInput(h.deps, inputQuery(afterProblem)!, said(name));
  await h.flush();
  return { start, afterProblem, goodbye };
}

beforeAll(async () => {
  pg = new PGlite();
  const database = drizzle(pg);
  state.execute = (q) => database.execute(q as Parameters<typeof database.execute>[0]);
  await pg.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, name text NOT NULL, role text NOT NULL, email_verified boolean NOT NULL DEFAULT TRUE, staff_suspended_at timestamptz);
    CREATE TABLE admin_device_sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL, revoked_at timestamptz);
    CREATE TABLE quick_bookings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      admin_id uuid NOT NULL REFERENCES users (id),
      customer_name varchar(255) NOT NULL,
      customer_phone varchar(20) NOT NULL,
      location_method text,
      location_link_token varchar(64) UNIQUE,
      location_link_expiry timestamptz,
      location_link_used boolean DEFAULT FALSE,
      service_type text NOT NULL,
      tyre_size varchar(20),
      tyre_count integer DEFAULT 1,
      surcharge_percent numeric(5, 2) DEFAULT '0.00',
      price_breakdown jsonb,
      admin_adjustment_amount numeric(10, 2) DEFAULT '0.00',
      status text NOT NULL DEFAULT 'pending_location',
      notes text,
      created_at timestamptz DEFAULT NOW(),
      updated_at timestamptz DEFAULT NOW()
    );
  `);
  for (const file of ['vonage-phone-calls.sql', 'vonage-phone-app.sql', 'vonage-phone-menu.sql', 'vonage-phone-recording.sql']) {
    await pg.exec(readFileSync(resolve('scripts', file), 'utf8'));
  }
});

beforeEach(async () => {
  state.sms = [];
  state.smsFails = false;
  await pg.exec('DELETE FROM quick_bookings; DELETE FROM phone_call_legs; DELETE FROM phone_calls; DELETE FROM phone_app_devices; DELETE FROM admin_device_sessions; DELETE FROM users;');
});

afterAll(async () => {
  await pg.close();
});

describe('what the assistant makes of what it heard', () => {
  it('takes the most likely words, on one line and without quote marks', () => {
    expect(heardSpeech(said('  my tyre is   "flat"\non the M8 '))).toBe("my tyre is 'flat' on the M8");
    expect(heardSpeech(said(null))).toBeNull();
    expect(heardSpeech({})).toBeNull();
    expect(heardSpeech({ speech: { error: 'ERR' } })).toBeNull();
    expect(heardSpeech(said('x'.repeat(500)))!.length).toBe(200);
  });

  it('finds a name in what was said', () => {
    expect(spokenName("my name's sam smith")).toBe('Sam Smith');
    expect(spokenName('Yeah, hi, it is Ahmad')).toBe('Ahmad');
    expect(spokenName("I'm Mary-Jane O'Neil")).toBe("Mary-jane O'neil");
    expect(spokenName('this is John Paul George Ringo')).toBe('John Paul George');
    expect(spokenName('no')).toBeNull();
    expect(spokenName('um')).toBeNull();
    expect(spokenName('07911 123456')).toBeNull();
    expect(spokenName("I don't know")).toBeNull();
    expect(spokenName("It's a flat tyre")).toBeNull();
    expect(spokenName('my car')).toBeNull();
    expect(spokenName('Van Dijk')).toBe('Van Dijk');
    expect(spokenName(null)).toBeNull();
  });

  it('texts only UK mobiles', () => {
    expect(isUkMobile('447911123456')).toBe(true);
    expect(isUkMobile('07700900123')).toBe(true);
    expect(isUkMobile('+44 7400 123456')).toBe(true);
    expect(isUkMobile('441312877618')).toBe(false);
    expect(isUkMobile('447012345678')).toBe(false);
    expect(isUkMobile('447612345678')).toBe(false);
    expect(isUkMobile('33612345678')).toBe(false);
    expect(isUkMobile(null)).toBe(false);
  });

  it('is in test mode unless PHONE_ASSISTANT says off or on', () => {
    expect(parseAssistantMode(undefined)).toBe('test');
    expect(parseAssistantMode(' ON ')).toBe('on');
    expect(parseAssistantMode('off')).toBe('off');
    expect(parseAssistantMode('yes')).toBe('test');
    for (const off of ['false', '0', 'no', 'Disabled']) expect(parseAssistantMode(off)).toBe('off');
  });

  it('sorts a caller by how the team can reach them afterwards', () => {
    expect(callerReach('447911123456')).toBe('mobile');
    expect(callerReach('07911123456')).toBe('mobile');
    expect(callerReach('12025550123')).toBe('abroad');
    expect(callerReach('441312000000')).toBe('landline');
    expect(callerReach('Unknown')).toBe('withheld');
    expect(callerReach(null)).toBe('withheld');
    expect(callerReach('')).toBe('withheld');
  });

  it('tells a number from abroad from a UK, withheld or local one', () => {
    expect(isFromAbroad('12025550123')).toBe(true);
    expect(isFromAbroad('+33612345678')).toBe(true);
    expect(isFromAbroad('4915112345678')).toBe(true);
    expect(isFromAbroad('447911123456')).toBe(false);
    expect(isFromAbroad('441312000000')).toBe(false);
    expect(isFromAbroad('07911123456')).toBe(false);
    expect(isFromAbroad(null)).toBe(false);
    expect(isFromAbroad('')).toBe(false);
    expect(isFromAbroad('Unknown')).toBe(false);
    expect(isFromAbroad('anonymous')).toBe(false);
    expect(isFromAbroad('1234')).toBe(false);
  });

  it('takes an unanswered call only when on, from a UK mobile, whatever was pressed', () => {
    const on = phoneConfig('on');
    expect(assistantTakesUnanswered(on, { from: MOBILE, department: 'emergency' })).toBe(true);
    expect(assistantTakesUnanswered(on, { from: MOBILE, department: 'garage' })).toBe(true);
    expect(assistantTakesUnanswered(on, { from: MOBILE, department: 'enquiry' })).toBe(true);
    expect(assistantTakesUnanswered(on, { from: MOBILE, department: null })).toBe(true);
    expect(assistantTakesUnanswered(on, { from: null, department: 'garage' })).toBe(false);
    // From abroad (a visitor): an emergency only, and never in test mode.
    expect(assistantTakesUnanswered(on, { from: '12025550123', department: 'emergency' })).toBe(true);
    expect(assistantTakesUnanswered(on, { from: '4915112345678', department: 'emergency' })).toBe(true);
    expect(assistantTakesUnanswered(on, { from: '12025550123', department: 'garage' })).toBe(false);
    expect(assistantTakesUnanswered(on, { from: '12025550123', department: 'enquiry' })).toBe(false);
    expect(assistantTakesUnanswered(phoneConfig('test'), { from: '12025550123', department: 'emergency' })).toBe(false);
    expect(assistantTakesUnanswered(on, { from: 'Unknown', department: 'emergency' })).toBe(false);
    expect(assistantTakesUnanswered(on, { from: '441312000000', department: 'emergency' })).toBe(false);
    expect(assistantTakesUnanswered(phoneConfig('test'), { from: MOBILE, department: 'emergency' })).toBe(false);
    expect(assistantTakesUnanswered(phoneConfig(), { from: MOBILE, department: 'emergency' })).toBe(false);
  });
});

describe('key 4, with the switch on', () => {
  it('goes straight to the assistant, which asks, files the answers and texts the link', async () => {
    const h = harness('on');
    const { start, afterProblem, goodbye } = await throughAssistant(h, 'flat tyre on the M8 near junction 15', "it's Sam Smith");

    // Nothing rang: the call went straight to the assistant, with no section (4).
    expect(h.created).toHaveLength(0);
    expect(String(start[0].text)).toContain("I'm Tyre Rescue's virtual assistant");
    expect(start.map((step) => step.action)).toEqual(['talk', 'input']);
    expect(start[1]).toMatchObject({ type: ['speech'] });
    expect(speechOf(start)).toMatchObject({ language: 'en-GB', maxDuration: 30 });
    expect(inputQuery(start)).toMatchObject({ mode: 'assistant-problem' });

    expect(afterProblem[0]).toMatchObject({ text: 'Thanks. And what is your name?' });
    expect(inputQuery(afterProblem)).toMatchObject({ mode: 'assistant-name' });
    expect(goodbye).toHaveLength(1);
    expect(String(goodbye[0].text)).toMatch(/^Thank you, Sam Smith\. I'm texting you a link now\./);
    // It never says a price or a time.
    expect(JSON.stringify([start, afterProblem, goodbye])).not.toMatch(/£|pound|minute|price is/i);

    expect(h.links).toEqual([{
      callId: expect.any(String), phone: MOBILE, name: 'Sam Smith',
      notes: 'Virtual assistant: "flat tyre on the M8 near junction 15". Name: Sam Smith.',
      tyreSize: null, tyreCount: null,
    }]);
    const row = await callRow();
    expect(row).toMatchObject({
      status: 'voicemail', department: null, voicemail_transcript_status: 'assistant-sent',
      voicemail_transcript: 'Virtual assistant: "flat tyre on the M8 near junction 15". Name: Sam Smith. Location link texted.',
    });
    expect(h.pushes).toEqual([{
      kind: 'phone_voicemail',
      title: 'Virtual assistant: 07911 123456',
      body: '"flat tyre on the M8 near junction 15". Name: Sam Smith. Location link texted.',
      data: { callId: String(row.id) },
    }]);

    // The caller hangs up: the apps show it with what the assistant kept.
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '48' });
    const [item] = await listCalls('all');
    expect(item).toMatchObject({ status: 'voicemail', hasVoicemail: false, department: null, durationSeconds: 48 });
    expect(item.transcript).toContain('Location link texted.');
    // Taken by the assistant: not a missed call.
    expect(await listCalls('missed')).toEqual([]);
  });

  it('asks once more after silence, then takes a message instead', async () => {
    const h = harness('on');
    const start = await pressAtMenu(h, '9');
    const again = await handleInput(h.deps, inputQuery(start)!, said(null));
    expect(again[0]).toMatchObject({ text: "Sorry, I didn't catch that. What's happened with your tyre?" });
    expect(inputQuery(again)).toMatchObject({ mode: 'assistant-problem-again' });
    const voicemail = await handleInput(h.deps, inputQuery(again)!, said(null));
    expect(voicemail.map((step) => step.action)).toContain('record');
    await h.flush();
    expect(h.links).toHaveLength(0);
    expect(h.pushes).toHaveLength(0);

    // The message is kept as any voicemail, transcript and all.
    const row = await callRow();
    await handleRecording(h.deps, { call: String(row.id) }, {
      recording_url: 'https://api-eu-3.vonage.com/v1/files/rec-1', start_time: '2026-12-18T02:00:00Z', end_time: '2026-12-18T02:00:12Z',
    });
    expect(await callRow()).toMatchObject({ voicemail_recording_url: 'https://api-eu-3.vonage.com/v1/files/rec-1', voicemail_transcript: null });
  });

  it('still texts the link when no name was caught', async () => {
    const h = harness('on');
    const { goodbye } = await throughAssistant(h, 'I need a new tyre', null);
    expect(String(goodbye[0].text)).toMatch(/^Thank you\. I'm texting you a link now\./);
    expect(h.links).toEqual([expect.objectContaining({ name: null, notes: 'Virtual assistant: "I need a new tyre".' })]);
  });

  it('texts once, however often Vonage repeats the last answer', async () => {
    const h = harness('on');
    const start = await pressAtMenu(h, '9');
    const named = await handleInput(h.deps, inputQuery(start)!, said('puncture'));
    const first = await handleInput(h.deps, inputQuery(named)!, said('Sam'));
    const repeat = await handleInput(h.deps, inputQuery(named)!, said('Sam'));
    await h.flush();
    expect(first).toHaveLength(1);
    // The repeat gets the same goodbye, not silence.
    expect(repeat).toEqual(first);
    expect(h.links).toHaveLength(1);
    expect(h.pushes).toHaveLength(1);
    // A late repeat of the first answer changes nothing either, heard or silent.
    expect(await handleInput(h.deps, inputQuery(start)!, said('something else'))).toEqual([]);
    expect(await handleInput(h.deps, inputQuery(start)!, said(null))).toEqual([]);
    expect(await saveAssistantProblem(String((await callRow()).id), 'something else')).toBeNull();
    expect((await callRow()).voicemail_transcript).toBe('Virtual assistant: "puncture". Name: Sam. Location link texted.');
  });

  it('still texts the link when the caller hangs up after saying what happened, and only once', async () => {
    const h = harness('on');
    const start = await pressAtMenu(h, '9');
    const named = await handleInput(h.deps, inputQuery(start)!, said('flat tyre at Asda'));
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '20' });
    await h.flush();
    expect(h.links).toEqual([expect.objectContaining({ name: null, notes: 'Virtual assistant: "flat tyre at Asda".' })]);
    expect(h.pushes).toHaveLength(1);
    // The name question's webhook arriving late changes nothing.
    expect(await handleInput(h.deps, inputQuery(named)!, said('Sam'))).toEqual([]);
    await h.flush();
    expect(h.links).toHaveLength(1);
    expect((await callRow()).voicemail_transcript).toBe('Virtual assistant: "flat tyre at Asda". Location link texted.');
  });

  it('texts the link when the hang-up reaches us before what the caller said, with no missed-call alert', async () => {
    const h = harness('on');
    const start = await pressAtMenu(h, '4');
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '15' });
    expect(await handleInput(h.deps, inputQuery(start)!, said('blowout on the A82'))).toEqual([]);
    await h.flush();
    expect(h.links).toEqual([expect.objectContaining({ name: null, notes: 'Virtual assistant: "blowout on the A82".' })]);
    expect(h.pushes).toHaveLength(1);
  });

  it('gives the same step again when Vonage repeats a webhook, and texts once', async () => {
    const h = harness('on');
    const menu = await handleAnswer(h.deps, inbound());
    const start = await handleInput(h.deps, inputQuery(menu)!, pressed('9'));
    // The key press again (our first reply was slow): the same first question.
    expect(await handleInput(h.deps, inputQuery(menu)!, pressed('9'))).toEqual(start);
    const named = await handleInput(h.deps, inputQuery(start)!, said('flat tyre'));
    const goodbye = await handleInput(h.deps, inputQuery(named)!, said('Sam'));
    expect(await handleInput(h.deps, inputQuery(named)!, said('Sam'))).toEqual(goodbye);
    // Too late for the first question: it has moved on.
    expect(await handleInput(h.deps, inputQuery(menu)!, pressed('9'))).toEqual([]);
    await h.flush();
    expect(h.links).toHaveLength(1);
    expect(h.pushes).toHaveLength(1);
  });

  it('texts nothing when the caller hangs up before saying anything, and says so as a missed call; nor after a voicemail', async () => {
    const h = harness('on');
    const slept: number[] = [];
    h.deps.sleep = async (ms) => { slept.push(ms); };
    await pressAtMenu(h, '2');
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '5' });
    await h.flush();
    // It waits first for a last answer or a voicemail, which say it themselves.
    expect(slept).toEqual([15_000]);
    expect(h.links).toHaveLength(0);
    expect(h.pushes).toEqual([expect.objectContaining({
      kind: 'phone_missed', body: '07911 123456 (Garage appointment) hung up before the AI receptionist could take any details.',
    })]);
    // Still a missed call in the list: nothing was taken down.
    expect(await listCalls('missed')).toHaveLength(1);

    // A voicemail left (the receptionist could not start): the voicemail alert says it, not this.
    await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls');
    const v = harness('on');
    await pressAtMenu(v, '1');
    const callId = String((await callRow()).id);
    await handleEvent(v.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '30' });
    await handleRecording(v.deps, { call: callId }, {
      recording_url: 'https://api-eu-3.vonage.com/v1/files/rec-9', start_time: '2026-12-19T18:00:00Z', end_time: '2026-12-19T18:00:12Z',
    });
    await v.flush();
    expect(v.pushes.map((push) => push.body).join(' ')).not.toContain('hung up before the AI receptionist');
  });

  it('says when the text did not go, so staff call back', async () => {
    for (const link of [
      async () => ({ ok: false, reused: false, error: 'Voodoo down' }),
      async () => { throw new Error('database down'); },
    ]) {
      await pg.exec('DELETE FROM phone_calls');
      const h = harness('on', link);
      await throughAssistant(h, 'blowout', 'Lee');
      expect((await callRow()).voicemail_transcript).toBe('Virtual assistant: "blowout". Name: Lee. Text not sent: call them back.');
      expect(h.pushes[0].body).toBe('"blowout". Name: Lee. Text not sent: call them back.');
    }
  });

  it('takes a message from a landline or a withheld number, which no text reaches, when only the scripted assistant is there', async () => {
    for (const from of ['441312000000', 'Unknown']) {
      await pg.exec('DELETE FROM phone_calls');
      const h = harness('on');
      const steps = await pressAtMenu(h, '4', from);
      expect(steps.map((step) => step.action)).toContain('record');
      expect(h.created).toHaveLength(0);
      expect(await callRow()).toMatchObject({ status: 'voicemail', department: null, rang_at: null });
    }
  });

  it('is just a key not on the menu when the switch is off, and the hidden 9 is gone', async () => {
    for (const [mode, key] of [[undefined, '4'], [undefined, '9'], ['test', '4'], ['off', '4'], ['on', '9']] as const) {
      await pg.exec('DELETE FROM phone_calls');
      const h = harness(mode);
      const again = await pressAtMenu(h, key);
      if (mode === 'on') {
        // On, 9 is just no section: the receptionist still answers.
        expect(String(again[0].text)).toContain('virtual assistant');
        expect(await callRow()).toMatchObject({ status: 'voicemail', department: null });
        continue;
      }
      expect(String(again[0].text)).toMatch(/^Sorry, we did not catch that\./);
      expect(String(again[0].text)).not.toContain('press 4');
      expect(inputQuery(again)).toMatchObject({ mode: 'menu-again' });
      expect(await callRow()).toMatchObject({ status: 'ringing', department: null });
    }
  });

  it('does nothing for a caller already put through', async () => {
    // Off: 1 rang everyone; then switched on, a stale 4 arrives: the caller keeps waiting, nothing new rings.
    const h = harness();
    const menu = await handleAnswer(h.deps, inbound());
    await handleInput(h.deps, inputQuery(menu)!, pressed('1'));
    await h.flush();
    const rung = h.created.length;
    expect(rung).toBeGreaterThan(0);
    h.deps.config = { ...h.deps.config, assistant: 'on' };
    const stale = await handleInput(h.deps, inputQuery(menu)!, pressed('4'));
    expect(JSON.stringify(stale)).not.toMatch(/virtual assistant|receptionist/i);
    expect(stale.map((step) => step.action)).toContain('conversation');
    await h.flush();
    expect(h.created).toHaveLength(rung);
    expect(await callRow()).toMatchObject({ status: 'ringing', department: 'emergency' });
    // Nor does an answer to the assistant for a call that is not with it.
    const callId = String((await callRow()).id);
    expect(await handleInput(h.deps, { call: callId, mode: 'assistant-problem' }, said(null))).toEqual([]);
    expect(await handleInput(h.deps, { call: callId, mode: 'assistant-problem' }, said('flat tyre'))).toEqual([]);
    expect((await callRow()).voicemail_transcript).toBeNull();
  });
});

/** Off when the caller pressed (the team rang), switched on in the app by the time the ringing stopped. */
function onWhileRinging(transferFailures = 0): Harness {
  const h = harness('test', undefined, transferFailures);
  h.deps.currentConfig = async () => ({ ...h.deps.config, assistant: 'on' });
  return h;
}

describe('a caller nobody answered', () => {
  async function unanswered(h: Harness, key: string, from = MOBILE) {
    const menu = await handleAnswer(h.deps, inbound(from));
    await handleInput(h.deps, inputQuery(menu)!, pressed(key));
    await h.flush();
    for (const body of h.created) {
      const uuid = `leg-${body.to[0].type === 'app' ? 'app' : (body.to[0] as { number: string }).number}`;
      await handleEvent(h.deps, query(body.event_url[0]), { uuid, status: 'unanswered' });
    }
  }

  it("decides with the app's switch as it is when the ringing stops, not as it was when the caller pressed", async () => {
    const off = harness('test');
    await unanswered(off, '1');
    expect(off.transfers).toHaveLength(1);
    expect(JSON.stringify(off.transfers[0].ncco)).not.toContain('virtual assistant');
    expect(off.transfers[0].ncco.some((step) => step.action === 'record')).toBe(true);
    expect(off.pushes[0]).toMatchObject({ body: expect.stringContaining('sent to voicemail') });

    await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls');
    const h = onWhileRinging();
    await unanswered(h, '1');
    expect(h.created.length).toBeGreaterThan(0);
    expect(JSON.stringify(h.transfers[0].ncco)).toContain('virtual assistant');
  });

  it('goes to the assistant when it was switched on while it rang, for an emergency from a mobile', async () => {
    const h = onWhileRinging();
    await unanswered(h, '1');
    expect(h.transfers).toHaveLength(1);
    const steps = h.transfers[0].ncco;
    expect(String(steps[0].text)).toContain('virtual assistant');
    expect(inputQuery(steps)).toMatchObject({ mode: 'assistant-problem' });
    expect(h.pushes).toEqual([expect.objectContaining({
      kind: 'phone_missed', body: '07911 123456 (Emergency mobile fitting): nobody answered, the virtual assistant is taking it.',
    })]);

    const afterProblem = await handleInput(h.deps, inputQuery(steps)!, said('flat tyre'));
    await handleInput(h.deps, inputQuery(afterProblem)!, said('Sam'));
    await h.flush();
    expect(h.links).toHaveLength(1);
  });

  it('goes to the assistant for the garage and enquiries too when it was switched on while it rang', async () => {
    for (const [key, section] of [['2', 'Garage appointment'], ['3', 'General enquiry']] as const) {
      await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls');
      const h = onWhileRinging();
      await unanswered(h, key);
      expect(h.transfers).toHaveLength(1);
      expect(h.transfers[0].ncco.map((step) => step.action)).not.toContain('record');
      expect(inputQuery(h.transfers[0].ncco)).toMatchObject({ mode: 'assistant-problem' });
      expect(h.pushes[0].body).toMatch(new RegExp(`\\(${section}\\): nobody answered, the virtual assistant is taking it\\.$`));
    }
  });

  it('still goes to voicemail when off, and from a landline', async () => {
    for (const [mode, key, from] of [['test', '1', MOBILE], ['test', '2', MOBILE], ['on', '1', '441312000000'], ['on', '2', '441312000000']] as const) {
      await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls');
      const h = mode === 'on' ? onWhileRinging() : harness(mode);
      await unanswered(h, key, from);
      expect(h.transfers).toHaveLength(1);
      expect(h.transfers[0].ncco.map((step) => step.action)).toContain('record');
      expect(h.pushes[0].body).toMatch(/nobody answered, sent to voicemail\.$/);
    }
  });
});

describe('when something fails', () => {
  async function unansweredEmergency(h: Harness) {
    const menu = await handleAnswer(h.deps, inbound());
    await handleInput(h.deps, inputQuery(menu)!, pressed('1'));
    await h.flush();
    for (const body of h.created) {
      const uuid = `leg-${body.to[0].type === 'app' ? 'app' : (body.to[0] as { number: string }).number}`;
      await handleEvent(h.deps, query(body.event_url[0]), { uuid, status: 'unanswered' });
    }
  }

  it('tries plain voicemail last when Vonage will not take the assistant', async () => {
    const h = onWhileRinging(2);
    await unansweredEmergency(h);
    expect(h.transfers).toHaveLength(3);
    expect(inputQuery(h.transfers[0].ncco)).toMatchObject({ mode: 'assistant-problem' });
    expect(inputQuery(h.transfers[1].ncco)).toMatchObject({ mode: 'assistant-problem' });
    expect(h.transfers[2].ncco.map((step) => step.action)).toContain('record');
    expect(h.pushes[0].body).toMatch(/nobody answered, sent to voicemail\.$/);
  });

  it('has the sweep text a caller whose hang-up never finished the assistant', async () => {
    const h = harness('on');
    const start = await pressAtMenu(h, '4');
    await handleInput(h.deps, inputQuery(start)!, said('puncture at Tesco'));
    // The hang-up was saved but its webhook failed before texting.
    await pg.exec("UPDATE phone_calls SET ended_at = clock_timestamp() - interval '10 seconds'");
    expect((await sweepStuckCalls(h.deps)).assistantTexts).toBe(0);
    // Hours later is too late to text.
    await pg.exec("UPDATE phone_calls SET ended_at = clock_timestamp() - interval '2 hours'");
    expect((await sweepStuckCalls(h.deps)).assistantTexts).toBe(0);
    await pg.exec("UPDATE phone_calls SET ended_at = clock_timestamp() - interval '2 minutes'");
    expect((await sweepStuckCalls(h.deps)).assistantTexts).toBe(1);
    expect((await sweepStuckCalls(h.deps)).assistantTexts).toBe(0);
    expect(h.links).toEqual([expect.objectContaining({ name: null, notes: 'Virtual assistant: "puncture at Tesco".' })]);
    expect(h.pushes).toHaveLength(1);
    expect((await callRow()).voicemail_transcript).toBe('Virtual assistant: "puncture at Tesco". Location link texted.');
  });

  it('keeps a voicemail left after the assistant (a server error) with its transcript, and texts nothing', async () => {
    const h = harness('on');
    const start = await pressAtMenu(h, '4');
    await handleInput(h.deps, inputQuery(start)!, said('flat tyre'));
    const callId = String((await callRow()).id);
    // The name step failed and the caller was taken to voicemail instead.
    await handleRecording(h.deps, { call: callId }, {
      recording_url: 'https://api-eu-3.vonage.com/v1/files/rec-2', start_time: '2026-12-18T03:00:00Z', end_time: '2026-12-18T03:00:09Z',
    });
    await handleEvent(h.deps, {}, { uuid: 'caller-1', status: 'completed', duration: '40' });
    await handleTranscription(h.deps, { call: callId }, { status: 'transcribed', transcription_url: 'https://api-eu-3.vonage.com/v1/files/tr-2' });
    await h.flush();
    expect(h.links).toHaveLength(0);
    expect(await callRow()).toMatchObject({
      voicemail_recording_url: 'https://api-eu-3.vonage.com/v1/files/rec-2',
      voicemail_transcript: 'Virtual assistant: "flat tyre". Voicemail: "Please call me back"',
    });
  });
});

describe('the store', () => {
  it('never writes over a real voicemail', async () => {
    await pg.query(`INSERT INTO phone_calls (id, direction, status, caller_leg_uuid, from_number, voicemail_recording_url, voicemail_transcript)
      VALUES ('11111111-0000-4000-8000-000000000001', 'inbound', 'voicemail', 'leg-x', $1, 'https://api-eu.vonage.com/v1/files/a', 'Call me')`, [MOBILE]);
    expect(await saveAssistantProblem('11111111-0000-4000-8000-000000000001', 'flat')).toBeNull();
    expect((await callRow()).voicemail_transcript).toBe('Call me');
  });
});

describe('the location link', () => {
  const ADMIN_A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const ADMIN_B = 'bbbbbbbb-0000-4000-8000-000000000002';
  const input = (over: Partial<AssistantLinkInput> = {}): AssistantLinkInput => ({
    callId: 'c', phone: MOBILE, name: 'Sam Smith', notes: 'Virtual assistant: "flat tyre". Name: Sam Smith.', ...over,
  });

  async function admins(withIphone: string | null) {
    await pg.query(`INSERT INTO users (id, name, role) VALUES ($1, 'A', 'admin'), ($2, 'B', 'admin'), ('cccccccc-0000-4000-8000-000000000003', 'C', 'customer')`, [ADMIN_A, ADMIN_B]);
    if (withIphone) {
      await pg.query(`INSERT INTO phone_app_devices (user_id, voip_token, environment) VALUES ($1, $2, 'production')`, [withIphone, 'f'.repeat(64)]);
    }
    // An admin not yet verified, and one whose app sign-in was revoked: never filed under.
    await pg.query(`INSERT INTO users (id, name, role, email_verified) VALUES ('dddddddd-0000-4000-8000-000000000004', 'D', 'admin', FALSE),
      ('eeeeeeee-0000-4000-8000-000000000005', 'E', 'admin', TRUE)`);
    await pg.query(`INSERT INTO admin_device_sessions (id, user_id, revoked_at) VALUES ('ffffffff-0000-4000-8000-000000000006', 'eeeeeeee-0000-4000-8000-000000000005', now())`);
    await pg.query(`INSERT INTO phone_app_devices (user_id, voip_token, environment, updated_at) VALUES
      ('dddddddd-0000-4000-8000-000000000004', $1, 'production', now() + interval '2 hours')`, ['d'.repeat(64)]);
    await pg.query(`INSERT INTO phone_app_devices (user_id, device_session_id, voip_token, environment, updated_at) VALUES
      ('eeeeeeee-0000-4000-8000-000000000005', 'ffffffff-0000-4000-8000-000000000006', $1, 'production', now() + interval '3 hours')`, ['9'.repeat(64)]);
    // A suspended admin with the iPhone used most recently: never filed under.
    await pg.query(`INSERT INTO users (id, name, role, staff_suspended_at) VALUES ('abababab-0000-4000-8000-000000000007', 'S', 'admin', now())`);
    await pg.query(`INSERT INTO phone_app_devices (user_id, voip_token, environment, updated_at)
      VALUES ('abababab-0000-4000-8000-000000000007', $1, 'production', now() + interval '4 hours')`, ['a'.repeat(64)]);
    // A customer with the app on their phone, used last of all: never filed under.
    await pg.query(`INSERT INTO phone_app_devices (user_id, voip_token, environment, updated_at)
      VALUES ('cccccccc-0000-4000-8000-000000000003', $1, 'production', now() + interval '1 hour')`, ['e'.repeat(64)]);
  }

  it('makes a quick booking waiting for the location, filed under the admin with the iPhone, and texts it', async () => {
    await admins(ADMIN_B);
    const result = await textLocationLink(input());
    expect(result).toEqual({ ok: true, reused: false });
    const { rows } = await pg.query<Record<string, unknown>>('SELECT * FROM quick_bookings');
    expect(rows).toHaveLength(1);
    const [booking] = rows;
    expect(booking).toMatchObject({
      admin_id: ADMIN_B, customer_name: 'Sam Smith', customer_phone: '07911123456', location_method: 'link',
      service_type: 'fit', tyre_count: 1, status: 'pending_location', location_link_used: false,
      notes: 'Phone call. Virtual assistant: "flat tyre". Name: Sam Smith.',
    });
    expect(booking.price_breakdown).toMatchObject({ bookingType: 'emergency', scheduledAt: null, workspaceSourceApp: expect.any(String) });
    expect(String(booking.location_link_token)).toMatch(/^[0-9a-f]{64}$/);
    const hours = (new Date(booking.location_link_expiry as string).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(1.9);
    expect(hours).toBeLessThanOrEqual(2);

    expect(state.sms).toEqual([{
      to: '07911123456',
      message: expect.stringMatching(new RegExp(`^Hi Sam, Tyre Rescue here\\. .*/locate/${booking.location_link_token} \\(valid 2hrs\\)$`)),
    }]);
  });

  it('sends an open link again rather than making a second booking', async () => {
    await admins(null);
    await textLocationLink(input());
    const again = await textLocationLink(input({ phone: MOBILE, name: null }));
    expect(again).toEqual({ ok: true, reused: true });
    const { rows } = await pg.query<Record<string, unknown>>('SELECT location_link_token FROM quick_bookings');
    expect(rows).toHaveLength(1);
    expect(state.sms).toHaveLength(2);
    expect(state.sms[1].message).toContain(`/locate/${rows[0].location_link_token}`);
    // The name from the first call is used.
    expect(state.sms[1].message).toMatch(/^Hi Sam,/);
  });

  it('makes the same link for a WhatsApp chat, UK or abroad, sent in the chat (no text message)', async () => {
    await admins(ADMIN_B);
    const uk = await prepareWhatsAppLink({ contact: MOBILE, name: 'Sam Smith', notes: 'AI receptionist: flat on the M8', tyreSize: '205/55 R16', tyreCount: 2 });
    expect(uk).toMatchObject({ ok: true, reused: false });
    const abroad = await prepareWhatsAppLink({ contact: '33612345678', name: null, notes: 'AI receptionist: puncture' });
    expect(abroad).toMatchObject({ ok: true, reused: false });
    const { rows } = await pg.query<Record<string, unknown>>('SELECT * FROM quick_bookings ORDER BY created_at');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      admin_id: ADMIN_B, customer_name: 'Sam Smith', customer_phone: '07911123456', status: 'pending_location',
      tyre_count: 2, notes: 'WhatsApp. AI receptionist: flat on the M8',
    });
    expect(String(rows[0].tyre_size)).toContain('205');
    expect(rows[1]).toMatchObject({ customer_name: 'Customer', customer_phone: '+33612345678', notes: 'WhatsApp. AI receptionist: puncture' });
    expect(uk.ok && uk.message).toMatch(new RegExp(`^Hi Sam, Tyre Rescue here\\. .*/locate/${rows[0].location_link_token} \\(valid 2hrs\\)$`));
    expect(abroad.ok && abroad.message).toMatch(/^Hi there,/);
    expect(state.sms).toEqual([]);
    // Asked again in the same chat (or after a call from the same mobile): the open link again.
    expect(await prepareWhatsAppLink({ contact: MOBILE, name: null, notes: 'AI receptionist: again' })).toMatchObject({ ok: true, reused: true });
    expect(await textLocationLink(input())).toEqual({ ok: true, reused: true });
    expect((await pg.query('SELECT 1 FROM quick_bookings')).rows).toHaveLength(2);
  });

  it('turns down a WhatsApp contact that is not a phone number', async () => {
    await admins(null);
    expect(await prepareWhatsAppLink({ contact: '1234', name: null, notes: 'x' })).toEqual({ ok: false, error: 'Not a phone number' });
  });

  it('never sends again a link staff made for the number, and keeps a reused one good for two hours', async () => {
    await admins(null);
    await pg.query(`INSERT INTO quick_bookings (admin_id, customer_name, customer_phone, location_link_token, location_link_expiry, service_type, notes)
      VALUES ($1, 'Jo', '07911 123456', $2, now() + interval '90 minutes', 'repair', 'Kerbside job')`, [ADMIN_A, 'b'.repeat(64)]);
    await textLocationLink(input({ name: null }));
    expect(state.sms[0].message).not.toContain('b'.repeat(64));
    expect(state.sms[0].message).toMatch(/^Hi there,/);
    await pg.exec("UPDATE quick_bookings SET location_link_expiry = now() + interval '5 minutes' WHERE service_type = 'fit'");
    // The caller rings again and gives a name this time: the same link, now with their name.
    expect(await textLocationLink(input({ name: 'Sam Smith' }))).toEqual({ ok: true, reused: true });
    expect(state.sms[1].message).toMatch(/^Hi Sam,/);
    const { rows } = await pg.query<Record<string, unknown>>("SELECT customer_name, location_link_expiry FROM quick_bookings WHERE service_type = 'fit'");
    expect(rows).toHaveLength(1);
    expect(rows[0].customer_name).toBe('Sam Smith');
    expect(new Date(rows[0].location_link_expiry as string).getTime() - Date.now()).toBeGreaterThan(1.9 * 3_600_000);
  });

  it('makes a new one once the old link was used, has run out, or belongs to someone else', async () => {
    await admins(null);
    await textLocationLink(input());
    await pg.exec("UPDATE quick_bookings SET location_link_used = TRUE");
    await textLocationLink(input());
    await pg.exec("UPDATE quick_bookings SET location_link_expiry = now() - interval '1 minute' WHERE location_link_used = FALSE");
    await textLocationLink(input());
    await textLocationLink(input({ phone: '447911999999' }));
    expect((await pg.query('SELECT id FROM quick_bookings')).rows).toHaveLength(4);
  });

  it('says hi there with no name, and stores a placeholder the apps know', async () => {
    await admins(ADMIN_A);
    await textLocationLink(input({ name: null }));
    expect((await pg.query<Record<string, unknown>>('SELECT customer_name FROM quick_bookings')).rows[0].customer_name).toBe('Customer');
    expect(state.sms[0].message).toMatch(/^Hi there,/);
  });

  it('reports a text that did not go, and needs an admin to file the booking under', async () => {
    await admins(null);
    state.smsFails = true;
    expect(await textLocationLink(input())).toEqual({ ok: false, reused: false, error: 'Voodoo down' });
    await pg.exec('DELETE FROM quick_bookings; DELETE FROM users');
    state.smsFails = false;
    expect(await textLocationLink(input())).toMatchObject({ ok: false });
    expect(state.sms).toHaveLength(0);
  });
});
