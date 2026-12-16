import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminOpsPushInput } from '@/lib/notifications/admin-ops-push';
import type { PhoneConfig } from '@/lib/phone/config';

const state = vi.hoisted(() => ({ execute: null as null | ((query: unknown) => Promise<unknown>) }));
vi.mock('@/lib/db', () => ({ db: { execute: (query: unknown) => state.execute!(query) } }));

import {
  handleAnswer, handleEvent, handleInput, handleLegAnswer, handleRecording, handleTranscription, transferToStaff,
  TransferError, transcriptText, type FlowDeps,
} from '@/lib/phone/flow';
import { listCalls } from '@/lib/phone/store';
import type { CreateCallBody, VoiceApi } from '@/lib/phone/vonage-api';

let pg: PGlite;

const config: PhoneConfig = {
  applicationId: '11111111-2222-3333-4444-555555555555',
  privateKey: '-----BEGIN PRIVATE KEY-----\nunused\n-----END PRIVATE KEY-----',
  signatureSecret: 'unused-secret-0123456789',
  number: '441312877618',
  apiBase: 'https://api-eu.vonage.com',
  ringSeconds: 25,
  baseUrl: 'https://www.tyrerescue.uk',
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
  failFor: Set<string>;
}

function harness(): Harness {
  const created: CreateCallBody[] = [];
  const hungUp: string[] = [];
  const transfers: { uuid: string; ncco: unknown }[] = [];
  const pushes: AdminOpsPushInput[] = [];
  const pending: (() => Promise<void>)[] = [];
  const failFor = new Set<string>();
  let counter = 0;
  const api: VoiceApi = {
    async createCall(body) {
      const target = body.to[0];
      const key = target.type === 'app' ? 'app' : target.number;
      if (failFor.has(key)) throw new Error('vonage said no');
      created.push(body);
      counter += 1;
      return `leg-${key}-${counter}`;
    },
    async hangup(uuid) { hungUp.push(uuid); },
    async transfer(uuid, ncco) { transfers.push({ uuid, ncco }); },
    async fetchFile() {
      return new Response(JSON.stringify({ channels: [{ transcript: [{ sentence: 'Hi, flat tyre on the M8.' }, { sentence: 'Call me back.' }] }] }));
    },
  };
  return {
    deps: {
      config,
      api,
      push: async (input) => { pushes.push(input); },
      defer: (task) => { pending.push(task); },
    },
    created, hungUp, transfers, pushes, failFor,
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

/** Rings a new inbound call through and returns its id and the legs we started. */
async function ringInbound(h: Harness, uuid = 'caller-1') {
  const ncco = await handleAnswer(h.deps, inbound(uuid));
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
  const migration = readFileSync(resolve('scripts/vonage-phone-calls.sql'), 'utf8');
  await pg.exec(migration);
  // The migration must be safely repeatable.
  await pg.exec(migration);
});

beforeEach(async () => {
  await pg.exec('DELETE FROM phone_call_legs; DELETE FROM phone_calls;');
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
    expect(join).toEqual([{ action: 'conversation', name: `tr-${callId}`, startOnEnter: true, endOnExit: false }]);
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
    // The panel hangs up once Lee is on; the customer stays with Lee.
    await legEvent(h, transfer, 'leg-447700900789-4', 'answered');
    await legEvent(h, h.created[0], 'leg-app-1', 'completed');
    expect(h.hungUp).not.toContain('caller-1');
    await legEvent(h, transfer, 'leg-447700900789-4', 'completed');
    expect(h.hungUp).toContain('caller-1');
  });
});

describe('a call from the panel', () => {
  const dial = (to: string, uuid = 'panel-leg-1') => ({ uuid, conversation_uuid: 'CON-9', from_user: 'office', to, custom_data: { origin: 'panel' } });

  it('rings the number from our line and tracks it', async () => {
    const h = harness();
    const ncco = await handleAnswer(h.deps, dial('07700 900999'));
    expect(ncco[0]).toMatchObject({ action: 'connect', from: '441312877618', endpoint: [{ type: 'phone', number: '447700900999' }] });
    const call = await callRow();
    expect(call).toMatchObject({ direction: 'outbound', to_number: '447700900999', status: 'ringing' });
    const callee = { event_url: [(ncco[0] as { eventUrl: string[] }).eventUrl[0]] } as CreateCallBody;
    await legEvent(h, callee, 'callee-leg', 'answered');
    expect((await callRow()).status).toBe('answered');
    await legEvent(h, callee, 'callee-leg', 'completed', { duration: '60', price: '0.027' });
    await handleEvent(h.deps, {}, { uuid: 'panel-leg-1', status: 'completed', duration: '64', price: '0.005' });
    const [item] = await listCalls('outbound');
    expect(item).toMatchObject({ status: 'completed', durationSeconds: 64 });
    expect(item.cost).toBeCloseTo(0.032);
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
