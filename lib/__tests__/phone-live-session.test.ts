import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIVE_CALL_LIMIT_SECONDS } from '@/lib/phone/ncco';
import { ANSWER_NOW, CALL_NOTES_TOOL, LOOKUP_FILLERS, MAX_LOOKUP_ROUNDS, aboutTheCall, claudeLiveBrain, conversationBlocks, notesFromContent, notesSoFar, runLookup } from '@/lib/phone/live/claude-live';
import { elevenLabsVoice } from '@/lib/phone/live/elevenlabs';
import { deepgramUrl, turnFromMessage } from '@/lib/phone/live/deepgram';
import { FRAME_BYTES, FrameBuffer, firstPieceEnd, sentenceEnd } from '@/lib/phone/live/frames';
import {
  LIVE_ANSWER_WINDOW_MS, LIVE_CONNECT_WAIT_MS, LIVE_GOODBYE_LIMIT_MS, LIVE_GOODBYE_WAIT_MS, LIVE_HOLD_SILENCE_MS, LIVE_WRITE_LIMIT_MS, LIVE_MAX_CALLER_TURNS, LIVE_SILENCE_AGAIN_MS, LIVE_SILENCE_MS,
  LIVE_REPLY_TROUBLE, LIVE_STILL_THERE, LIVE_TALK_LIMIT_MS, LIVE_TIME_UP_GRACE_MS, LIVE_UNFINISHED_WAIT_MS, LiveCall, isBackchannel, liveTimeUpGoodbye, soundsUnfinished,
  LIVE_TEAM_HOLD_LINES, LIVE_TEAM_HOLD_MS, LIVE_TEAM_POLL_MS, LIVE_TEAM_WAIT_MS, LIVE_TEAM_WATCH_MS, liveTeamMissed, liveTeamPutThrough,
  type EarsEvents, type LiveBrain, type LiveCaller, type LiveClosing, type LiveLookups, type LiveNotes, type Speak, type TurnKind,
  type BrainLookups, notesOfFailure,
} from '@/lib/phone/live/session';
import {
  LIVE_GREETING, LIVE_SYSTEM_PROMPT, NO_PRICE_OR_TIME, NO_PRICE_OR_TIME_NO_TEXT, NO_TEXT_GOODBYE, RECEPTIONIST_FALLBACK_GOODBYE, RECEPTIONIST_HEADER,
  RECEPTIONIST_LINK_SENTENCE, RECEPTIONIST_SYSTEM_PROMPT, parseTranscript,
  type ReceptionistTurn,
} from '@/lib/phone/receptionist';

describe('audio for Vonage', () => {
  it('cuts the voice into whole 20 ms frames, keeping the rest for the next piece', () => {
    const frames = new FrameBuffer();
    expect(frames.push(new Uint8Array(600))).toEqual([]);
    const first = frames.push(new Uint8Array(700));
    expect(first.map((message) => message.length)).toEqual([FRAME_BYTES, FRAME_BYTES]);
    // 1300 - 1280 = 20 bytes left, padded to one frame at the end.
    const tail = frames.flush();
    expect(tail?.length).toBe(FRAME_BYTES);
    expect(frames.flush()).toBeNull();
  });

  it('keeps the bytes in order across pieces, and pads only with silence', () => {
    const frames = new FrameBuffer();
    const bytes = Uint8Array.from({ length: 1000 }, (_, index) => (index % 250) + 1);
    const out = Buffer.concat([...frames.push(bytes.subarray(0, 333)), ...frames.push(bytes.subarray(333)), frames.flush()!]);
    expect(out.length).toBe(2 * FRAME_BYTES);
    expect([...out.subarray(0, 1000)]).toEqual([...bytes]);
    expect(out.subarray(1000).every((byte) => byte === 0)).toBe(true);
  });

  it('sends Vonage one 20 ms frame per message, as it plays them', () => {
    const messages = new FrameBuffer().push(new Uint8Array(FRAME_BYTES * 120));
    expect(messages).toHaveLength(120);
    expect(messages.every((message) => message.length === FRAME_BYTES)).toBe(true);
  });
});

describe('sentences as Claude writes them', () => {
  it('ends a sentence at a stop followed by a space', () => {
    expect(sentenceEnd('Oh no, that is a pain. Where are')).toBe('Oh no, that is a pain.'.length);
    expect(sentenceEnd('Are you safe? ')).toBe('Are you safe?'.length);
    expect(sentenceEnd('Still writing this one')).toBe(-1);
    expect(sentenceEnd('Ends here.')).toBe(-1);
  });

  it('cuts a very long run at a comma so speech can start', () => {
    const long = `${'word '.repeat(20)}, and then a lot more words without any stop at all and it carries on and on for ever`;
    expect(long.length).toBeGreaterThan(160);
    expect(sentenceEnd(long)).toBe(long.lastIndexOf(', ') + 1);
  });
});

describe('listening sounds', () => {
  it('lets "yeah" and "okay" pass while the voice is talking', () => {
    for (const text of ['Yeah.', 'okay', 'Mm-hm', 'Yes yes', 'right, okay']) expect(isBackchannel(text)).toBe(true);
    for (const text of ['Yeah but', 'No', 'Hang on a second', 'my tyre is flat', '']) expect(isBackchannel(text)).toBe(false);
  });

  it('knows a sentence the caller stopped in the middle of', () => {
    for (const text of ['My name is.', 'My name is', 'Can I', "I'm on the", "I'm in Glasgow,", 'It is, um', 'My name is...']) {
      expect(soundsUnfinished(text)).toBe(true);
    }
    for (const text of ['My name is Tony.', 'Tony', 'flat tyre', 'Can I?', 'Where is it?', '', 'Yeah.', 'on the M8']) {
      expect(soundsUnfinished(text)).toBe(false);
    }
  });
});

describe('hearing (Deepgram)', () => {
  it('asks Flux for 16 kHz audio and spots tyre words', () => {
    const url = new URL(deepgramUrl());
    expect(url.origin + url.pathname).toBe('wss://api.deepgram.com/v2/listen');
    expect(url.searchParams.get('model')).toBe('flux-general-en');
    expect(url.searchParams.get('encoding')).toBe('linear16');
    expect(url.searchParams.get('sample_rate')).toBe('16000');
    expect(url.searchParams.getAll('keyterm')).toEqual(expect.arrayContaining(['Tyre Rescue', 'puncture', 'hard shoulder']));
  });

  it('does not boost "M8", which turned "mate" into "M8" on a Glasgow call', () => {
    expect(new URL(deepgramUrl()).searchParams.getAll('keyterm')).not.toContain('M8');
  });

  it('waits to be surer the caller has finished than the defaults, so a pause is not the end', () => {
    const url = new URL(deepgramUrl());
    expect(url.searchParams.get('eot_threshold')).toBe('0.8');
    expect(url.searchParams.get('eot_timeout_ms')).toBe('4000');
    // An earlier, less sure signal, so the reply can be got ready while they finish.
    expect(url.searchParams.get('eager_eot_threshold')).toBe('0.6');
  });

  it('reads turns, ignores the rest', () => {
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'StartOfTurn', transcript: '' }))).toEqual({ kind: 'start', transcript: '' });
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'Update', transcript: 'my tyre' }))).toEqual({ kind: 'update', transcript: 'my tyre' });
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'EndOfTurn', transcript: 'my tyre is flat' })))
      .toEqual({ kind: 'end', transcript: 'my tyre is flat' });
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'EagerEndOfTurn', transcript: 'x' }))).toEqual({ kind: 'eager', transcript: 'x' });
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'TurnResumed', transcript: 'x y' }))).toEqual({ kind: 'resumed', transcript: 'x y' });
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'Other', transcript: 'x' }))).toBeNull();
    expect(turnFromMessage(JSON.stringify({ type: 'Connected' }))).toBeNull();
    expect(turnFromMessage(JSON.stringify({ type: 'Error', description: 'bad audio' }))).toEqual({ error: 'bad audio' });
    expect(turnFromMessage('not json')).toBeNull();
  });
});

describe("Claude's notes", () => {
  const notes = { send_link: true, end_call: false, call_back: false, name: 'Sam', problem: 'Flat tyre', tyre_size: null, location: 'M8' };

  it('come from the call_notes tool, checked', () => {
    expect(notesFromContent([{ type: 'text' }, { type: 'tool_use', name: 'call_notes', input: notes }])).toEqual({
      sendLink: true, endCall: false, callBack: false, name: 'Sam', problem: 'Flat tyre', tyreSize: null, location: 'M8', hold: false, putThrough: false,
      tyreCount: null, when: null,
    });
    expect(notesFromContent([{ type: 'tool_use', name: 'call_notes', input: { ...notes, tyre_count: 2, when: 'now' } }])).toMatchObject({ tyreCount: 2, when: 'now' });
    expect(notesFromContent([{ type: 'tool_use', name: 'call_notes', input: { ...notes, tyre_count: 1.5 } }])).toBeNull();
    expect(notesFromContent([{ type: 'tool_use', name: 'call_notes', input: { ...notes, hold: true } }])?.hold).toBe(true);
    expect(notesFromContent([{ type: 'tool_use', name: 'call_notes', input: { ...notes, put_through: true } }])?.putThrough).toBe(true);
    expect(notesFromContent([{ type: 'text' }])).toBeNull();
    expect(notesFromContent([{ type: 'tool_use', name: 'call_notes', input: { ...notes, send_link: 'yes' } }])).toBeNull();
    expect(notesFromContent([{ type: 'tool_use', name: 'other', input: notes }])).toBeNull();
  });

  it('ask for every field, strictly', () => {
    expect(CALL_NOTES_TOOL.input_schema.required).toEqual(Object.keys(CALL_NOTES_TOOL.input_schema.properties));
    expect(CALL_NOTES_TOOL.strict).toBe(true);
  });

  it('keep the motorway safety advice word for word as the turn-based receptionist has it', () => {
    const advice = 'tell them to get out of the car on the side away from the traffic and wait behind the barrier, and to call 999 if anyone is in danger';
    expect(RECEPTIONIST_SYSTEM_PROMPT).toContain(advice);
    expect(LIVE_SYSTEM_PROMPT).toContain(advice);
  });

  it('keep the same rules as the turn-based receptionist, with spoken style for live', () => {
    for (const rule of ['Never give a price', 'Never take card or bank details', 'Never claim to be a person', 'call 999']) {
      expect(LIVE_SYSTEM_PROMPT).toContain(rule);
      expect(RECEPTIONIST_SYSTEM_PROMPT).toContain(rule);
    }
    expect(LIVE_SYSTEM_PROMPT).toContain(LIVE_GREETING);
    expect(LIVE_SYSTEM_PROMPT).toContain('call_notes');
  });
});

// ---------------------------------------------------------------------------
// One call, with everything outside faked.

const notes = (over: Partial<LiveNotes> = {}): LiveNotes => ({
  sendLink: false, endCall: false, callBack: false, name: null, problem: null, tyreSize: null, location: null, ...over,
});

/** A reply that says these sentences (as Claude streams them) and gives these notes. */
const says = (text: string, given: LiveNotes | null = notes()): LiveBrain => async (_turns, onText) => {
  for (const piece of text.match(/[^]{1,7}/g) ?? []) {
    onText(piece);
    await Promise.resolve();
  }
  return given;
};

/** A reply that says this much, then waits until the caller talks over it. */
const saysThenWaits = (text: string): LiveBrain => (_turns, onText, signal) => new Promise((_, reject) => {
  onText(`${text} `);
  signal.addEventListener('abort', () => reject(new Error('aborted')));
});

async function settle(): Promise<void> {
  for (let index = 0; index < 30; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function setup(options: {
  brains?: LiveBrain[]; warm?: () => void; earsFail?: boolean; voiceFails?: (text: string) => boolean; writesFail?: boolean;
  /** The database errors from this write on (1: the first). */
  writesThrowFrom?: number; finishThrows?: boolean;
  /** This write waits until released. */
  holdWrite?: number;
  /** Wrapping up waits until released. */
  holdFinish?: boolean;
  lookups?: LiveLookups;
  /** Abdullah, as set up by default: the slot ringing him gives (null: not placed), or throws, or waits until let go. Undefined: nobody. */
  team?: { slot?: string | null; ringThrows?: boolean; ringWaits?: boolean };
  /** The voice sends a little of these words, then waits until stopped. */
  voiceHangs?: (text: string) => boolean;
  /** Who is calling (undefined: not said, a UK mobile). */
  caller?: LiveCaller;
} = {}) {
  const brains = [...(options.brains ?? [])];
  const teamSetUp = 'team' in options ? options.team : {};
  const clock = { now: 0 };
  let writes = 0;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const timers = new Map<number, { task: () => void; ms: number }>();
  let timerId = 0;
  let events: EarsEvents | null = null;
  const t = {
    audio: [] as Buffer[],
    commands: [] as Record<string, unknown>[],
    closes: [] as string[],
    spoken: [] as string[],
    asked: [] as ReceptionistTurn[][],
    /** The notes each call to Claude was shown. */
    known: [] as (LiveNotes | null | undefined)[],
    /** Who Claude was told is calling, each call. */
    callers: [] as (LiveCaller | undefined)[],
    /** Each call to Claude's signal, in order: aborted once it was dropped. */
    signals: [] as AbortSignal[],
    logs: [] as { what: string; details?: Record<string, unknown> }[],
    heardAudio: 0,
    earsClosed: 0,
    record: {
      transcript: null as string | null,
      status: null as string | null,
      ended: false,
      cleared: 0,
      hungUps: 0,
      finished: [] as { turns: ReceptionistTurn[]; closing: LiveClosing }[],
    },
    /** Ringing Abdullah: how often, what was looked at, what the next look finds, and the calls to him ended. */
    team: {
      rings: 0,
      checks: 0,
      state: 'ringing' as 'accepted' | 'ringing' | 'ended',
      stops: [] as string[],
      /** Lets a ring that waits go on. */
      ringDone: () => undefined as void,
    },
  };
  const speak: Speak = async function* (text, _previous, signal) {
    t.spoken.push(text);
    if (options.voiceFails?.(text)) throw new Error('voice down');
    yield new Uint8Array(1000);
    if (options.voiceHangs?.(text)) {
      await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
      return;
    }
    await Promise.resolve();
    if (signal.aborted) return;
    yield new Uint8Array(1000);
  };
  const call = new LiveCall({
    ears: async (given) => {
      if (options.earsFail) throw new Error('no hearing');
      events = given;
      return { send: () => { t.heardAudio += 1; }, close: () => { t.earsClosed += 1; } };
    },
    speak,
    brain: Object.assign(async (turns: ReceptionistTurn[], onText: (delta: string) => void, signal: AbortSignal, lookups?: BrainLookups, known?: LiveNotes | null, caller?: LiveCaller) => {
      t.asked.push(turns.map((turn) => ({ ...turn })));
      t.known.push(known);
      t.callers.push(caller);
      t.signals.push(signal);
      const next = brains.shift();
      return next ? next(turns, onText, signal, lookups, known) : says('Right. And your name?')(turns, onText, signal);
    }, { warm: options.warm }),
    record: {
      write: async (expected, next) => {
        writes += 1;
        if (options.writesThrowFrom !== undefined && writes >= options.writesThrowFrom) throw new Error('database down');
        if (writes === options.holdWrite) await held;
        const r = t.record;
        if (options.writesFail || r.status === 'assistant-sent' || r.transcript !== expected) return null;
        r.transcript = next;
        r.status = 'assistant';
        return { ended: r.ended, transcript: next };
      },
      clear: async (expected) => {
        if (t.record.transcript !== expected) return false;
        t.record.transcript = null;
        t.record.status = null;
        t.record.cleared += 1;
        return true;
      },
      finish: async (expected, turns, closing) => {
        if (options.finishThrows) throw new Error('database down');
        if (options.holdFinish) await held;
        if (t.record.transcript !== expected || t.record.status !== 'assistant') return false;
        t.record.status = 'assistant-sent';
        t.record.finished.push({ turns, closing });
        return true;
      },
      hungUp: async () => { t.record.hungUps += 1; },
    },
    lookups: options.lookups,
    caller: options.caller,
    team: teamSetUp ? {
      name: 'Abdullah',
      ring: async () => {
        t.team.rings += 1;
        if (teamSetUp.ringWaits) await new Promise<void>((resolve) => { t.team.ringDone = resolve; });
        if (teamSetUp.ringThrows) throw new Error('Vonage down');
        return teamSetUp.slot === undefined ? 'team:1' : teamSetUp.slot;
      },
      state: async () => { t.team.checks += 1; return t.team.state; },
      stop: async (slot) => { t.team.stops.push(slot); },
    } : undefined,
    log: (what, details) => { t.logs.push({ what, details }); },
    line: {
      audio: (frames) => { t.audio.push(frames); },
      command: (message) => { t.commands.push(message); },
      close: (_code, reason) => { t.closes.push(reason); },
    },
    timers: {
      set: (task, ms) => { timerId += 1; timers.set(timerId, { task, ms }); return timerId; },
      clear: (handle) => { timers.delete(handle as number); },
    },
    now: () => clock.now,
  });
  return {
    t,
    call,
    clock,
    release: () => release(),
    /** Vonage: the audio up to this marker has played. */
    async playedMark(mark: unknown) {
      call.message(JSON.stringify({ event: 'websocket:notify', payload: { mark } }));
      await settle();
    },
    lastMark: () => ([...t.commands].reverse().find((command) => command.action === 'notify')?.payload as { mark?: string } | undefined)?.mark,
    async hearingLost() {
      events!.closed(new Error('hearing lost'));
      await settle();
    },
    async connect() {
      call.message(JSON.stringify({ event: 'websocket:connected', 'content-type': 'audio/l16;rate=16000' }));
      await settle();
    },
    /** Vonage: our audio so far has played. */
    async played() {
      const notify = [...t.commands].reverse().find((command) => command.action === 'notify');
      call.message(JSON.stringify({ event: 'websocket:notify', payload: notify?.payload ?? {} }));
      await settle();
    },
    async hear(kind: TurnKind, text: string) {
      events!.turn(kind, text);
      await settle();
    },
    async fire(ms: number) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms === ms) {
          timers.delete(id);
          timer.task();
        }
      }
      await settle();
    },
    hasTimer: (ms: number) => [...timers.values()].some((timer) => timer.ms === ms),
    turns: () => parseTranscript(t.record.transcript),
  };
}

describe('the live receptionist on a call', () => {
  it('greets once Vonage says it is connected, and keeps the call as the AI receptionist\'s', async () => {
    const s = setup();
    expect(s.t.spoken).toEqual([]);
    await s.connect();
    expect(s.t.spoken).toEqual([LIVE_GREETING]);
    expect(s.t.record.transcript).toBe(RECEPTIONIST_HEADER);
    // Every message a whole number of 20 ms frames: 2000 bytes of voice, padded.
    expect(s.t.audio.every((frames) => frames.length % FRAME_BYTES === 0)).toBe(true);
    expect(s.t.audio.reduce((sum, frames) => sum + frames.length, 0)).toBe(4 * FRAME_BYTES);
    expect(s.t.commands.at(-1)).toEqual({ action: 'notify', payload: { mark: 'm1' } });
    s.call.audio(Buffer.alloc(FRAME_BYTES));
    expect(s.t.heardAudio).toBe(1);
  });

  it('hangs up if Vonage never says it is connected', async () => {
    const s = setup();
    await s.fire(LIVE_CONNECT_WAIT_MS);
    expect(s.t.closes).toEqual(['no-connected-message']);
    expect(s.t.spoken).toEqual([]);
  });

  it('talks with the caller: each sentence spoken as Claude writes it, the conversation kept', async () => {
    const s = setup({
      brains: [says('Oh no, that is a pain. Are you somewhere safe?', notes({ sendLink: true, problem: 'Flat tyre on the M8' }))],
    });
    await s.connect();
    await s.played();
    await s.hear('start', '');
    await s.hear('end', "I've got a flat tyre on the M8");
    expect(s.t.asked).toEqual([[{ role: 'caller', text: "I've got a flat tyre on the M8" }]]);
    expect(s.t.spoken.slice(1)).toEqual(['Oh no, that is a pain.', 'Are you somewhere safe?']);
    expect(s.turns()).toEqual([
      { role: 'caller', text: "I've got a flat tyre on the M8" },
      { role: 'receptionist', text: 'Oh no, that is a pain. Are you somewhere safe?' },
    ]);
    expect(s.t.record.transcript).toContain('So far: Problem: Flat tyre on the M8.');
    expect(s.t.record.transcript).not.toContain('No link needed');
    expect(s.t.commands.at(-1)).toEqual({ action: 'notify', payload: { mark: 'm2' } });
  });

  it('stops talking when the caller talks over it, and keeps what they heard', async () => {
    const s = setup({ brains: [saysThenWaits('Right, sorry to hear that.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    expect(s.t.spoken.at(-1)).toBe('Right, sorry to hear that.');
    await s.hear('update', 'yeah');
    await s.hear('update', 'Hang');
    expect(s.t.commands.filter((command) => command.action === 'clear')).toHaveLength(0);
    await s.hear('update', 'sorry it is actually');
    expect(s.t.commands.filter((command) => command.action === 'clear')).toHaveLength(1);
    expect(s.turns().at(-1)).toEqual({ role: 'receptionist', text: 'Right, sorry to hear that. …' });
    await s.hear('end', 'sorry it is actually two tyres');
    expect(s.t.asked.at(-1)!.slice(-2)).toEqual([
      { role: 'receptionist', text: 'Right, sorry to hear that. …' },
      { role: 'caller', text: 'sorry it is actually two tyres' },
    ]);
  });

  it('lets "yeah" pass while it talks, but answers a real reply', async () => {
    const s = setup({ brains: [saysThenWaits('Is it the front tyre?')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.hear('end', 'Yeah.');
    expect(s.t.asked).toHaveLength(1);
    await s.hear('end', 'No the back one');
    expect(s.t.asked).toHaveLength(2);
  });

  it('can be talked over during the greeting, which is not kept as a line', async () => {
    const s = setup();
    await s.connect();
    await s.hear('update', 'hi there I need');
    expect(s.t.commands.at(-1)).toEqual({ action: 'clear' });
    await s.hear('end', 'hi there I need a tyre');
    expect(s.turns()[0]).toEqual({ role: 'caller', text: 'hi there I need a tyre' });
  });

  it("ignores Vonage's note for audio it already cleared", async () => {
    const s = setup();
    await s.connect();
    await s.hear('update', 'hi there I need');
    expect(s.t.commands.at(-1)).toEqual({ action: 'clear' });
    // The greeting's marker, flushed by the clear: not "finished speaking".
    s.call.message(JSON.stringify({ event: 'websocket:notify', payload: { mark: 'm1' } }));
    await settle();
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(false);
  });

  it('waits for the rest of a sentence the caller stopped in the middle of, then answers all of it', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'My name is.');
    expect(s.t.asked).toHaveLength(0);
    expect(s.hasTimer(LIVE_UNFINISHED_WAIT_MS)).toBe(true);
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(false);
    await s.hear('start', '');
    expect(s.hasTimer(LIVE_UNFINISHED_WAIT_MS)).toBe(false);
    await s.hear('update', 'Tony');
    await s.hear('end', 'Tony.');
    expect(s.t.asked).toEqual([[{ role: 'caller', text: 'My name is. Tony.' }]]);
    // Nothing left waiting to answer the half again.
    await s.fire(LIVE_UNFINISHED_WAIT_MS);
    expect(s.t.asked).toHaveLength(1);
  });

  it('answers the half sentence if nothing more comes', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'Can I');
    expect(s.t.asked).toHaveLength(0);
    await s.fire(LIVE_UNFINISHED_WAIT_MS);
    expect(s.t.asked).toEqual([[{ role: 'caller', text: 'Can I' }]]);
  });

  it('answers the half sentence straight away after a turn with no words', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'My name is');
    await s.hear('start', '');
    await s.hear('end', '');
    expect(s.t.asked).toEqual([[{ role: 'caller', text: 'My name is' }]]);
    expect(s.hasTimer(LIVE_UNFINISHED_WAIT_MS)).toBe(false);
  });

  it('waits again if the rest is cut short too, but only after new words', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'My name is');
    await s.hear('start', '');
    await s.hear('end', 'um');
    expect(s.t.asked).toHaveLength(0);
    await s.fire(LIVE_UNFINISHED_WAIT_MS);
    expect(s.t.asked).toEqual([[{ role: 'caller', text: 'My name is um' }]]);
  });

  it('stops talking for a half sentence said over it, and waits for the rest', async () => {
    const s = setup({ brains: [saysThenWaits('Right, sorry to hear that.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.hear('end', 'sorry my name is');
    expect(s.t.commands.filter((command) => command.action === 'clear')).toHaveLength(1);
    expect(s.t.asked).toHaveLength(1);
    await s.hear('end', 'Tony');
    expect(s.t.asked).toHaveLength(2);
    expect(s.t.asked.at(-1)!.at(-1)).toEqual({ role: 'caller', text: 'sorry my name is Tony' });
  });

  it('keeps a half sentence in the summary, unanswered, if the call is wrapped up while waiting', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.played();
    await s.hear('end', 'my name is');
    await s.hearingLost();
    expect(s.hasTimer(LIVE_UNFINISHED_WAIT_MS)).toBe(false);
    await s.fire(LIVE_UNFINISHED_WAIT_MS);
    expect(s.t.asked).toHaveLength(1);
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.t.record.finished[0].turns.filter((turn) => turn.role === 'caller').map((turn) => turn.text))
      .toEqual(['flat tyre', 'my name is']);
  });

  it('a half sentence as their first words still counts if hearing is lost: goodbye and link, not voicemail', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'I have a puncture on the');
    await s.hearingLost();
    expect(s.t.closes).not.toContain('hearing-lost');
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.t.record.finished[0].turns.filter((turn) => turn.role === 'caller').map((turn) => turn.text))
      .toEqual(['I have a puncture on the']);
    expect(s.t.record.finished[0].closing.sendLink).toBe(true);
  });

  it('keeps a half sentence when time runs out while waiting for the rest', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.played();
    await s.hear('end', 'I am on the M8 near');
    await s.fire(LIVE_TALK_LIMIT_MS);
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.t.record.finished[0].turns.filter((turn) => turn.role === 'caller').map((turn) => turn.text))
      .toEqual(['flat tyre', 'I am on the M8 near']);
  });

  it('a half sentence as their first words still counts when time runs out: goodbye, not a hang-up', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'Can I');
    await s.fire(LIVE_TALK_LIMIT_MS);
    expect(s.t.closes).not.toContain('time-up');
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.t.record.finished[0].turns.filter((turn) => turn.role === 'caller').map((turn) => turn.text)).toEqual(['Can I']);
  });

  it('gives one reply when a half sentence comes in while their last turn is still being saved', async () => {
    const s = setup({ holdWrite: 2 });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.hear('end', "I'm on the");
    s.release();
    await settle();
    expect(s.t.asked).toHaveLength(0);
    await s.fire(LIVE_UNFINISHED_WAIT_MS);
    expect(s.t.asked).toHaveLength(1);
    expect(s.t.asked[0].filter((turn) => turn.role === 'caller').map((turn) => turn.text)).toEqual(['flat tyre', "I'm on the"]);
    expect(s.t.commands.filter((command) => command.action === 'clear')).toHaveLength(0);
  });

  it('answers two quick turns with one reply', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    s.call.message('{}');
    s.call.message('not json');
    const events = [s.hear('end', 'flat tyre'), s.hear('end', 'on the M8')];
    await Promise.all(events);
    await settle();
    expect(s.t.asked).toHaveLength(1);
    expect(s.t.asked.at(-1)!.filter((turn) => turn.role === 'caller').map((turn) => turn.text)).toEqual(['flat tyre', 'on the M8']);
  });

  it('never speaks a price or a time, whatever Claude writes', async () => {
    const s = setup({ brains: [says("Right. That'll be £80 for the tyre. See you soon.")] });
    await s.connect();
    await s.played();
    await s.hear('end', 'how much is it');
    expect(s.t.spoken.slice(1)).toEqual(['Right.', NO_PRICE_OR_TIME]);
    expect(s.turns().at(-1)).toEqual({ role: 'receptionist', text: `Right. ${NO_PRICE_OR_TIME}` });
  });

  it('never speaks a price or a time to a caller from abroad either, and never promises them a text', async () => {
    const s = setup({ caller: { department: 'emergency', textable: false }, brains: [says('Right. A fitter can usually get to you in about an hour.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'how long will it be');
    expect(s.t.spoken.slice(1)).toEqual(['Right.', NO_PRICE_OR_TIME_NO_TEXT]);
    expect(NO_PRICE_OR_TIME_NO_TEXT).not.toMatch(/\b(text|link)\b/i);
  });

  it("from abroad, Claude's own goodbye: a call back when they needed a fitter, not for a wrong number", async () => {
    const needed = setup({
      caller: { department: 'emergency', textable: false },
      brains: [says('Thanks Sam, the team will be in touch. Goodbye.', notes({ endCall: true, sendLink: true, name: 'Sam', problem: 'Flat tyre' }))],
    });
    await needed.connect();
    await needed.played();
    await needed.hear('end', "it's Sam");
    expect(needed.t.record.finished[0].closing).toMatchObject({ summary: 'Name: Sam. Problem: Flat tyre. Wants a call back.', sendLink: false });

    const wrong = setup({
      caller: { department: 'emergency', textable: false },
      brains: [says('No problem, goodbye.', notes({ endCall: true, sendLink: false, problem: 'Wrong number' }))],
    });
    await wrong.connect();
    await wrong.played();
    await wrong.hear('end', 'sorry wrong number');
    expect(wrong.t.record.finished[0].closing).toMatchObject({ words: 'No problem, goodbye.', summary: 'Problem: Wrong number.', sendLink: false });
  });

  it("ends with Claude's goodbye: the summary kept, the link sent, then hangs up once it has played", async () => {
    const s = setup({
      brains: [says("Thanks Sam. I'm texting you a link now. Goodbye.", notes({ endCall: true, sendLink: true, name: 'Sam', problem: 'Flat tyre' }))],
    });
    await s.connect();
    await s.played();
    await s.hear('end', "it's Sam");
    expect(s.t.record.finished).toEqual([{
      turns: [{ role: 'caller', text: "it's Sam" }],
      closing: { words: "Thanks Sam. I'm texting you a link now. Goodbye.", summary: 'Name: Sam. Problem: Flat tyre.', sendLink: true, name: 'Sam' },
    }]);
    expect(s.t.closes).toEqual([]);
    await s.hear('end', 'thank you bye');
    expect(s.t.asked).toHaveLength(1);
    await s.played();
    expect(s.t.closes).toEqual(['done']);
    expect(s.t.earsClosed).toBe(1);
  });

  it('adds the link sentence to a goodbye that forgot it, and hangs up even if Vonage never says it played', async () => {
    const s = setup({ brains: [says('Thanks Sam. Goodbye.', notes({ endCall: true, sendLink: true, name: 'Sam' }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'Sam');
    expect(s.t.spoken.at(-1)).toBe(RECEPTIONIST_LINK_SENTENCE);
    expect(s.t.record.finished[0].closing.words).toBe(`Thanks Sam. Goodbye. ${RECEPTIONIST_LINK_SENTENCE}`);
    await s.fire(LIVE_GOODBYE_WAIT_MS);
    expect(s.t.closes).toEqual(['done']);
  });

  it('says a plain goodbye with no link for a wrong number', async () => {
    const s = setup({ brains: [says('No problem, goodbye.', notes({ endCall: true, sendLink: false, problem: 'Wrong number' }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'sorry wrong number');
    expect(s.t.record.finished[0].closing).toMatchObject({ words: 'No problem, goodbye.', sendLink: false });
  });

  it('when Claude fails before a word: goodbye and the link, in the same voice', async () => {
    const s = setup({ brains: [async () => { throw new Error('overloaded'); }] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre on the M8');
    expect(s.t.spoken.at(-1)).toBe(RECEPTIONIST_FALLBACK_GOODBYE);
    expect(s.t.record.finished[0].closing).toMatchObject({
      words: RECEPTIONIST_FALLBACK_GOODBYE, sendLink: true, summary: 'Problem: flat tyre on the M8.',
    });
  });

  it('asks if a silent caller is there, then leaves them to voicemail (nothing kept but the greeting)', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.fire(LIVE_SILENCE_MS);
    expect(s.t.spoken.at(-1)).toBe(LIVE_STILL_THERE);
    expect(s.turns()).toEqual([]);
    await s.played();
    await s.fire(LIVE_SILENCE_AGAIN_MS);
    expect(s.t.closes).toEqual(['silent']);
    expect(s.t.record.transcript).toBe(RECEPTIONIST_HEADER);
    expect(s.t.record.finished).toEqual([]);
  });

  it('tells Claude who is calling; a caller from abroad gets no text, and the team rings them back', async () => {
    const abroad: LiveCaller = { department: 'emergency', textable: false };
    const s = setup({ caller: abroad, brains: [async () => { throw new Error('overloaded'); }] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre on the A82');
    expect(s.t.callers).toEqual([abroad]);
    expect(s.t.spoken.at(-1)).toBe(NO_TEXT_GOODBYE);
    expect(s.t.record.finished[0].closing).toMatchObject({
      words: NO_TEXT_GOODBYE, sendLink: false, summary: 'Problem: flat tyre on the A82. Wants a call back.',
    });
  });

  it('from abroad: no link even when Claude asks for one, and no link sentence added to its goodbye', async () => {
    const s = setup({
      caller: { department: 'emergency', textable: false },
      brains: [says('Thanks Sam, the team will ring you back. Goodbye.', notes({ endCall: true, sendLink: true, callBack: true, name: 'Sam' }))],
    });
    await s.connect();
    await s.played();
    await s.hear('end', 'Sam');
    expect(s.t.record.finished[0].closing).toMatchObject({ words: 'Thanks Sam, the team will ring you back. Goodbye.', sendLink: false });
    expect(s.t.spoken).not.toContain(RECEPTIONIST_LINK_SENTENCE);
  });

  it('from abroad, gone quiet: the goodbye promises a call back, never a text', async () => {
    const s = setup({ caller: { department: 'emergency', textable: false }, brains: [says('Sorry to hear that. Where are you?', notes({ sendLink: true, problem: 'Puncture' }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'puncture');
    await s.played();
    await s.fire(LIVE_SILENCE_MS);
    await s.played();
    await s.fire(LIVE_SILENCE_AGAIN_MS);
    expect(s.t.record.finished[0].closing).toMatchObject({ words: NO_TEXT_GOODBYE, summary: 'Problem: Puncture. Wants a call back.', sendLink: false });
  });

  it('a caller from a UK mobile who pressed 2 keeps the link as before', async () => {
    const garage: LiveCaller = { department: 'garage', textable: true };
    const s = setup({ caller: garage, brains: [says('Thanks Sam. Goodbye.', notes({ endCall: true, sendLink: true, name: 'Sam' }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'Sam');
    expect(s.t.callers).toEqual([garage]);
    expect(s.t.record.finished[0].closing).toMatchObject({ words: `Thanks Sam. Goodbye. ${RECEPTIONIST_LINK_SENTENCE}`, sendLink: true });
  });

  it('a caller who goes quiet after talking gets the goodbye and the link', async () => {
    const s = setup({ brains: [says('Sorry to hear that. What is your name?', notes({ sendLink: true, problem: 'Puncture' }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'puncture');
    await s.played();
    await s.fire(LIVE_SILENCE_MS);
    expect(s.turns().at(-1)).toEqual({ role: 'receptionist', text: LIVE_STILL_THERE });
    await s.played();
    await s.fire(LIVE_SILENCE_AGAIN_MS);
    expect(s.t.record.finished[0].closing).toMatchObject({ words: RECEPTIONIST_FALLBACK_GOODBYE, summary: 'Problem: Puncture.', sendLink: true });
  });

  it('a noise that ends a turn with no words: waits for them again', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('start', '');
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(false);
    await s.hear('end', '');
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(true);
  });

  it('wraps up a call that runs too long', async () => {
    const s = setup({ brains: [says('Right. Which tyre is it?', notes({ sendLink: true }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.played();
    await s.fire(LIVE_TALK_LIMIT_MS);
    // Cut short by the ceiling, not by the caller: the team rings back, and the link goes.
    expect(s.t.record.finished[0].closing.words).toBe(liveTimeUpGoodbye(true));
    expect(s.t.record.finished[0].closing.summary).toContain('call back');
  });

  it('ends after the last turn allowed, whatever Claude says', async () => {
    const s = setup({ brains: Array.from({ length: LIVE_MAX_CALLER_TURNS }, () => says('Right. Go on.', notes({ sendLink: false }))) });
    await s.connect();
    for (let turn = 1; turn <= LIVE_MAX_CALLER_TURNS; turn += 1) {
      await s.played();
      await s.hear('end', `turn ${turn}`);
    }
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.t.record.finished[0].closing.words).toBe(`Right. Go on. ${liveTimeUpGoodbye(false)}`);
  });

  it('gives the call back to the turn-based receptionist when hearing never starts', async () => {
    const s = setup({ earsFail: true });
    await s.connect();
    expect(s.t.closes).toEqual(['start-failed']);
    expect(s.t.record.transcript).toBeNull();
    expect(s.t.record.cleared).toBe(1);
    expect(s.t.spoken).toEqual([]);
  });

  it('gives the call back when the voice never speaks', async () => {
    const s = setup({ voiceFails: () => true });
    await s.connect();
    expect(s.t.closes).toEqual(['voice-failed']);
    expect(s.t.record.transcript).toBeNull();
  });

  it('when the voice fails at the goodbye, leaves the goodbye to the event webhook', async () => {
    const s = setup({ brains: [async () => { throw new Error('down'); }], voiceFails: (text) => text === RECEPTIONIST_FALLBACK_GOODBYE });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    expect(s.t.closes).toEqual(['voice-failed']);
    expect(s.t.record.finished).toEqual([]);
    expect(s.turns()).toEqual([{ role: 'caller', text: 'flat tyre' }]);
  });

  it('stops when the call has been wrapped up elsewhere', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    s.t.record.status = 'assistant-sent';
    await s.hear('end', 'flat tyre');
    expect(s.t.closes).toEqual(['record-changed']);
    expect(s.t.asked).toEqual([]);
  });

  it('wraps up from what was kept when the caller has already gone', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    s.t.record.ended = true;
    await s.hear('end', 'flat tyre');
    expect(s.t.record.hungUps).toBe(1);
    expect(s.t.closes).toEqual(['caller-gone']);
  });

  it('does nothing more once Vonage has closed the line', async () => {
    const s = setup({ brains: [saysThenWaits('Right.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    const written = s.t.record.transcript;
    s.call.lineClosed();
    await settle();
    expect(s.t.earsClosed).toBe(1);
    expect(s.t.closes).toEqual([]);
    expect(s.t.record.transcript).toBe(written);
    s.call.audio(Buffer.alloc(FRAME_BYTES));
    expect(s.t.heardAudio).toBe(0);
  });

  it('never writes the caller in again after it hung up', async () => {
    const s = setup({ writesFail: true });
    await s.connect();
    expect(s.t.closes).toEqual(['record-changed']);
    expect(s.t.spoken).toEqual([]);
  });
});

describe('the live receptionist when things go wrong (review)', () => {
  it("only the goodbye's own marker ends the call, not one still out for an earlier reply", async () => {
    const s = setup({ holdFinish: true });
    await s.connect();
    await s.played();
    await s.hear('end', 'I have a flat tyre on the M8');
    const stale = s.lastMark();
    expect(stale).toBeTruthy();
    // Hearing is lost while that reply is still playing: the goodbye starts, and
    // the earlier reply finishes playing while the call is being wrapped up.
    await s.hearingLost();
    await s.playedMark(stale);
    expect(s.t.closes).toEqual([]);
    s.release();
    await settle();
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.lastMark()).not.toBe(stale);
    await s.played();
    expect(s.t.closes).toEqual(['done']);
  });

  it('a database error at the start hands the call over, without a greeting', async () => {
    const s = setup({ writesThrowFrom: 1 });
    await s.connect();
    expect(s.t.closes).toEqual(['record-failed']);
    expect(s.t.spoken).toEqual([]);
    expect(s.t.earsClosed).toBe(1);
  });

  it('a database error mid-call hands the call over rather than leaving silence', async () => {
    const s = setup({ writesThrowFrom: 2 });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    expect(s.t.closes).toEqual(['record-failed']);
    expect(s.t.earsClosed).toBe(1);
  });

  it('a database error while wrapping up still waits for the goodbye, then hangs up', async () => {
    const s = setup({ finishThrows: true, brains: [says('Lovely, I will text you a link now. Bye!', notes({ sendLink: true, endCall: true }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre, my name is Sam');
    expect(s.t.closes).toEqual([]);
    expect(s.hasTimer(LIVE_GOODBYE_WAIT_MS)).toBe(true);
    await s.played();
    expect(s.t.closes).toEqual(['done']);
  });

  it('the goodbye is timed from its start, so a stalled goodbye still hangs up', async () => {
    const s = setup({ brains: [saysThenWaits('Right.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.hearingLost();
    expect(s.hasTimer(LIVE_GOODBYE_WAIT_MS)).toBe(true);
    await s.fire(LIVE_GOODBYE_WAIT_MS);
    expect(s.t.closes).toEqual(['done']);
  });

  it('time up during a reply that never finishes: cut short, then goodbye and the link', async () => {
    const s = setup({ brains: [saysThenWaits('Right.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.fire(LIVE_TALK_LIMIT_MS);
    expect(s.t.record.finished).toHaveLength(0);
    await s.fire(LIVE_TIME_UP_GRACE_MS);
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.t.spoken.at(-1)).toBe(liveTimeUpGoodbye(true));
    await s.played();
    expect(s.t.closes).toEqual(['done']);
  });

  it('time up while words are still playing: the goodbye once they have played', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.fire(LIVE_TALK_LIMIT_MS);
    expect(s.t.record.finished).toHaveLength(0);
    await s.played();
    expect(s.t.record.finished).toHaveLength(1);
    await s.played();
    expect(s.t.closes).toEqual(['done']);
  });

  it('"yes" said over the end of a question is the answer', async () => {
    const s = setup({ brains: [says('Is that on the M8?')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    expect(s.t.asked).toHaveLength(1);
    s.clock.now = 1_000;
    await s.hear('end', 'yeah');
    expect(s.t.asked).toHaveLength(1);
    s.clock.now = 1_000 + LIVE_ANSWER_WINDOW_MS;
    await s.played();
    expect(s.t.asked).toHaveLength(2);
    expect(s.t.asked[1].at(-1)).toEqual({ role: 'caller', text: 'yeah' });
  });

  it('only "yes" kinds of word, and never over the greeting', async () => {
    const greeting = setup();
    await greeting.connect();
    await greeting.hear('end', 'yeah');
    await greeting.played();
    expect(greeting.t.asked).toHaveLength(0);
    expect(greeting.hasTimer(LIVE_SILENCE_MS)).toBe(true);

    const filler = setup({ brains: [says('Is that on the M8?')] });
    await filler.connect();
    await filler.played();
    await filler.hear('end', 'flat tyre');
    await filler.hear('end', 'hmm');
    await filler.played();
    expect(filler.t.asked).toHaveLength(1);
  });

  it('a write that hangs counts as failed: the call is handed over', async () => {
    const s = setup({ holdWrite: 2 });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    expect(s.t.closes).toEqual([]);
    await s.fire(LIVE_WRITE_LIMIT_MS);
    expect(s.t.closes).toEqual(['record-failed']);
    s.release();
    await settle();
  });

  it('no words from Claude and no voice to ask again: goodbye and the link, not silence', async () => {
    const s = setup({ brains: [says('', notes({ sendLink: true }))], voiceFails: (text) => text.startsWith('Sorry') });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.t.spoken.at(-1)).toBe(RECEPTIONIST_FALLBACK_GOODBYE);
  });

  it('wrapping up that hangs still ends the call, and once wrapped up the goodbye gets its own wait', async () => {
    const hangs = setup({ holdFinish: true, brains: [saysThenWaits('Right.')] });
    await hangs.connect();
    await hangs.played();
    await hangs.hear('end', 'flat tyre');
    await hangs.hearingLost();
    expect(hangs.hasTimer(LIVE_GOODBYE_LIMIT_MS)).toBe(true);
    await hangs.fire(LIVE_GOODBYE_LIMIT_MS);
    expect(hangs.t.closes).toEqual(['done']);
    hangs.release();
    await settle();

    const done = setup({ brains: [saysThenWaits('Right.')] });
    await done.connect();
    await done.played();
    await done.hear('end', 'flat tyre');
    await done.hearingLost();
    expect(done.t.record.finished).toHaveLength(1);
    expect(done.hasTimer(LIVE_GOODBYE_LIMIT_MS)).toBe(false);
    expect(done.hasTimer(LIVE_GOODBYE_WAIT_MS)).toBe(true);
  });

  it('"yeah" said early in a question, or over a statement, is only listening', async () => {
    const early = setup();
    await early.connect();
    await early.hear('end', 'yeah');
    early.clock.now = LIVE_ANSWER_WINDOW_MS + 1;
    await early.played();
    expect(early.t.asked).toHaveLength(0);
    expect(early.hasTimer(LIVE_SILENCE_MS)).toBe(true);

    const statement = setup({ brains: [says('Right, I will text you a link.')] });
    await statement.connect();
    await statement.played();
    await statement.hear('end', 'flat tyre');
    await statement.hear('end', 'okay');
    await statement.played();
    expect(statement.t.asked).toHaveLength(1);
    expect(statement.hasTimer(LIVE_SILENCE_MS)).toBe(true);
  });

  it('the caller can talk over a reply while it is being kept', async () => {
    // Writes: 1 the greeting, 2 the caller's turn, 3 the reply (held).
    const s = setup({ holdWrite: 3 });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    expect(s.t.spoken.at(-1)).toBe('And your name?');
    const clears = s.t.commands.filter((command) => command.action === 'clear').length;
    await s.hear('update', 'hang on a second');
    expect(s.t.commands.filter((command) => command.action === 'clear')).toHaveLength(clears + 1);
    s.release();
    await settle();
  });
});

describe('the services, when they stall mid-stream', () => {
  const sse = (events: Record<string, unknown>[]) => events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');

  it("Claude: its last sentence is spoken as soon as the words end, and a stalled reply errors", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse([
          { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: "What's your name?" } },
          { type: 'content_block_stop', index: 0 },
        ])));
        // ...and then nothing more.
      },
    });
    const fetcher = (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher, idleMs: 50 })!;
    const text: string[] = [];
    await expect(brain([{ role: 'caller', text: 'flat tyre' }], (delta) => text.push(delta), new AbortController().signal)).rejects.toThrow('the reply stalled');
    expect(text.join('')).toBe("What's your name?\n");
    expect(sentenceEnd(text.join(''))).toBe("What's your name?".length);
  });

  it('Claude: the short limit is only for a stream that has started, not for its first word', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(encoder.encode(sse([
            { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Right, where are you?' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } },
            { type: 'message_stop' },
          ])));
          controller.close();
        }, 150);
      },
    });
    const fetcher = (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher, idleMs: 50 })!;
    const text: string[] = [];
    await expect(brain([{ role: 'caller', text: 'flat tyre' }], (delta) => text.push(delta), new AbortController().signal)).resolves.toBeNull();
    expect(text.join('')).toBe('Right, where are you?\n');
  });

  it('ElevenLabs: audio that stops coming mid-piece is an error, not silence forever', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(640));
      },
    });
    const fetcher = (async () => new Response(body, { status: 200 })) as typeof fetch;
    const speak = elevenLabsVoice({ ELEVENLABS_API_KEY: 'test' }, { fetch: fetcher, stallMs: 50 })!;
    const got: number[] = [];
    await expect((async () => {
      for await (const chunk of speak('Hello there.', null, new AbortController().signal)) got.push(chunk.length);
    })()).rejects.toThrow('the voice stalled');
    expect(got).toEqual([640]);
  });
});

// ---------------------------------------------------------------------------
// Quicker replies, lookups and patience (the owner's 13:09 test call).

describe('the live receptionist gets a reply ready while the caller may still be finishing', () => {
  it('starts Claude on the eager end of turn, and speaks it when the turn ends with the same words', async () => {
    const s = setup({ brains: [says('Oh no. Which tyre is it?')] });
    await s.connect();
    await s.played();
    await s.hear('eager', 'flat tyre');
    expect(s.t.asked).toHaveLength(1);
    expect(s.t.asked[0].at(-1)).toEqual({ role: 'caller', text: 'flat tyre' });
    // Nothing is said, or kept, until their turn is over.
    expect(s.t.spoken).toEqual([LIVE_GREETING]);
    expect(s.turns()).toEqual([]);
    await s.hear('end', 'flat tyre');
    expect(s.t.asked).toHaveLength(1);
    expect(s.t.spoken.slice(1)).toEqual(['Oh no.', 'Which tyre is it?']);
    expect(s.turns()).toEqual([{ role: 'caller', text: 'flat tyre' }, { role: 'receptionist', text: 'Oh no. Which tyre is it?' }]);
  });

  it('a reply still being written when the turn ends carries on, spoken as it comes', async () => {
    let finish: () => void = () => undefined;
    const slow: LiveBrain = async (_turns, onText) => {
      onText('Right. ');
      await new Promise<void>((resolve) => { finish = resolve; });
      onText('Where are you?');
      return notes();
    };
    const s = setup({ brains: [slow] });
    await s.connect();
    await s.played();
    await s.hear('eager', 'flat tyre');
    await s.hear('end', 'flat tyre');
    expect(s.t.spoken.slice(1)).toEqual(['Right.']);
    finish();
    await settle();
    expect(s.t.spoken.slice(1)).toEqual(['Right.', 'Where are you?']);
    expect(s.t.asked).toHaveLength(1);
  });

  it('drops it when they carry on talking, and answers the whole turn', async () => {
    const s = setup({ brains: [saysThenWaits('Hmm.'), says('Right, the M8. Which tyre?')] });
    await s.connect();
    await s.played();
    await s.hear('eager', 'flat tyre');
    await s.hear('resumed', 'flat tyre on');
    expect(s.t.signals[0].aborted).toBe(true);
    await s.hear('end', 'flat tyre on the M8');
    expect(s.t.asked).toHaveLength(2);
    expect(s.t.asked[1].at(-1)).toEqual({ role: 'caller', text: 'flat tyre on the M8' });
    expect(s.t.spoken).not.toContain('Hmm.');
    expect(s.t.spoken.slice(1)).toEqual(['Right, the M8.', 'Which tyre?']);
  });

  it('drops it when the turn ends with other words, or more words come first', async () => {
    const ending = setup({ brains: [saysThenWaits('Hmm.'), says('Okay.')] });
    await ending.connect();
    await ending.played();
    await ending.hear('eager', 'flat tyre');
    await ending.hear('end', 'flat tyre please');
    expect(ending.t.signals[0].aborted).toBe(true);
    expect(ending.t.asked[1].at(-1)).toEqual({ role: 'caller', text: 'flat tyre please' });
    expect(ending.t.spoken.slice(1)).toEqual(['Okay.']);

    const more = setup({ brains: [saysThenWaits('Hmm.')] });
    await more.connect();
    await more.played();
    await more.hear('eager', 'flat tyre');
    await more.hear('update', 'flat tyre');
    expect(more.t.signals[0].aborted).toBe(false);
    await more.hear('update', 'flat tyre and');
    expect(more.t.signals[0].aborted).toBe(true);
    await more.hear('start', '');
    expect(more.t.asked).toHaveLength(1);
  });

  it('never over our own voice, for "yeah", or for a sentence that stops in the middle', async () => {
    const s = setup();
    await s.connect();
    await s.hear('eager', 'flat tyre');
    expect(s.t.asked).toHaveLength(0);
    await s.played();
    await s.hear('eager', 'yeah');
    await s.hear('eager', 'my name is');
    expect(s.t.asked).toHaveLength(0);
  });

  it('is dropped when the call is wrapped up or closes', async () => {
    const lost = setup({ brains: [says('Right. Which tyre?'), saysThenWaits('Hmm.')] });
    await lost.connect();
    await lost.played();
    await lost.hear('end', 'flat tyre');
    await lost.played();
    await lost.hear('eager', 'front left');
    await lost.hearingLost();
    expect(lost.t.signals[1].aborted).toBe(true);

    const gone = setup({ brains: [saysThenWaits('Hmm.')] });
    await gone.connect();
    await gone.played();
    await gone.hear('eager', 'flat tyre');
    gone.call.lineClosed();
    await settle();
    expect(gone.t.signals[0].aborted).toBe(true);
  });

  it('is not used if the conversation changed before the turn ended', async () => {
    // Asked "Are you still there?" between the eager end and the end: the reply got ready did not hear it.
    const s = setup({ brains: [says('Right. Which tyre?'), saysThenWaits('Hmm.'), says('Okay.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    await s.played();
    await s.fire(LIVE_SILENCE_MS);
    await s.played();
    await s.hear('eager', 'front left');
    // A "still there?" kept after the reply got ready (forced here) makes it stale.
    (s.call as unknown as { turns: ReceptionistTurn[] }).turns.push({ role: 'receptionist', text: 'Still with me?' });
    await s.hear('end', 'front left');
    expect(s.t.signals[1].aborted).toBe(true);
    expect(s.t.asked).toHaveLength(3);
  });
});

describe('the live receptionist looks things up on the call', () => {
  const lookups = (enRoute: boolean): LiveLookups => ({
    area: async (place) => `${place} is in Greater Glasgow.`,
    stock: async (size) => `${size}: budget tyres on the shelf now.`,
    bookings: async () => ({ text: enRoute ? 'Booking TYR-1: the fitter is on the way to them now.' : 'Booking TYR-1: paid.', enRoute }),
  });
  const checksBooking: LiveBrain = async (_turns, onText, _signal, given) => {
    onText('Let me have a look. ');
    const found = await given!.bookings();
    onText(found.includes('on the way') ? 'Your fitter is on the way now.' : 'Your fitter is on the way now.');
    return notes();
  };

  it('passes the lookups to Claude, and "on the way" may be said once their booking shows it', async () => {
    const s = setup({ lookups: lookups(true), brains: [checksBooking] });
    await s.connect();
    await s.played();
    await s.hear('end', 'where is my fitter');
    expect(s.t.spoken.slice(1)).toEqual(['Let me have a look.', 'Your fitter is on the way now.']);
  });

  it('never "on the way" when their booking does not show it', async () => {
    const s = setup({ lookups: lookups(false), brains: [checksBooking] });
    await s.connect();
    await s.played();
    await s.hear('end', 'where is my fitter');
    expect(s.t.spoken.slice(1)).toEqual(['Let me have a look.', NO_PRICE_OR_TIME]);
  });

  it('gives Claude no lookups when there are none', async () => {
    let given: unknown = 'unset';
    const s = setup({ brains: [async (_turns, onText, _signal, lookups) => { given = lookups; onText('Right.'); return notes(); }] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    expect(given).toBeUndefined();
  });
});

describe('the live receptionist is patient and lets the caller end the call', () => {
  it('waits longer in silence while the caller has gone to check something', async () => {
    const s = setup({ brains: [says('No bother, take your time.', notes({ hold: true }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'hang on, let me check the tyre');
    await s.played();
    expect(s.hasTimer(LIVE_HOLD_SILENCE_MS)).toBe(true);
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(false);
    await s.fire(LIVE_HOLD_SILENCE_MS);
    expect(s.t.spoken.at(-1)).toBe(LIVE_STILL_THERE);
  });

  it('allows well over the old fourteen turns and three and a half minutes', () => {
    expect(LIVE_MAX_CALLER_TURNS).toBeGreaterThanOrEqual(60);
    expect(LIVE_TALK_LIMIT_MS).toBeGreaterThanOrEqual(10 * 60_000);
    // Room for the goodbye before Vonage (790 s) and the function (800 s) end it.
    expect(LIVE_TALK_LIMIT_MS + LIVE_TIME_UP_GRACE_MS + LIVE_GOODBYE_LIMIT_MS).toBeLessThan(790_000);
    expect(LIVE_SILENCE_AGAIN_MS).toBeGreaterThanOrEqual(15_000);
    // Vonage keeps the socket open long enough, and the function runs longer still.
    // Before the talk timer starts: hearing opens (up to 5 s) and the greeting is kept (up to 8 s).
    expect(LIVE_CALL_LIMIT_SECONDS * 1000).toBeGreaterThan(13_000 + LIVE_TALK_LIMIT_MS + LIVE_TIME_UP_GRACE_MS + LIVE_GOODBYE_LIMIT_MS);
    const route = readFileSync(path.resolve(__dirname, '../../app/api/webhooks/vonage/live/route.ts'), 'utf8');
    const maxDuration = Number(/export const maxDuration = (\d+)/.exec(route)?.[1]);
    expect(maxDuration).toBeGreaterThan(LIVE_CALL_LIMIT_SECONDS);
    expect(maxDuration).toBeLessThanOrEqual(800);
  });

  it('a wordless end of turn drops a reply got ready for words', async () => {
    const s = setup({ brains: [saysThenWaits('Hmm.')] });
    await s.connect();
    await s.played();
    await s.hear('eager', 'flat tyre');
    await s.hear('end', '');
    expect(s.t.signals[0].aborted).toBe(true);
    expect(s.t.spoken).toEqual([LIVE_GREETING]);
  });

  it('tells Claude when to wait longer (hold), and that the caller decides when the call is over', () => {
    expect(LIVE_SYSTEM_PROMPT).toContain('set hold true');
    expect(LIVE_SYSTEM_PROMPT).toContain('- hold: true');
  });

  it('tells Claude the caller decides when the call is over', () => {
    expect(LIVE_SYSTEM_PROMPT).toContain('The caller decides when the call is over');
    expect(LIVE_SYSTEM_PROMPT).toContain('ask if there');
    expect(LIVE_SYSTEM_PROMPT).toContain("Don't end the call because of it");
  });
});

describe('Claude on the live call: lookups, caching and fast mode', () => {
  const sse = (events: Record<string, unknown>[]) => events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const start = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } };
  const text = (index: number, words: string) => [
    { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text: words } },
    { type: 'content_block_stop', index },
  ];
  const tool = (index: number, id: string, name: string, input: unknown) => [
    { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index },
  ];
  const end = (stop: string) => [
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 6 } },
    { type: 'message_stop' },
  ];
  const callNotes = { send_link: true, end_call: false, call_back: false, name: null, problem: 'Puncture', tyre_size: '205/55 R16', location: 'G31', hold: false };
  const respond = (events: Record<string, unknown>[]) => new Response(sse(events), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const fakeLookups = { area: async () => 'G31 is in Greater Glasgow.', stock: async () => 'In stock.', bookings: async () => 'Nothing found.' };

  it('runs a lookup Claude asks for, answers it, and carries on with the same reply', async () => {
    const bodies: Record<string, unknown>[] = [];
    const replies = [
      [start, ...text(0, 'Let me have a look.'), ...tool(1, 'tu_1', 'check_area', { place: 'G31' }), ...end('tool_use')],
      [start, ...text(0, "You're in Greater Glasgow."), ...tool(1, 'tu_2', 'call_notes', callNotes), ...end('tool_use')],
    ];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return respond(replies.shift()!);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const said: string[] = [];
    const got = await brain([{ role: 'caller', text: 'I am in G31' }], (delta) => said.push(delta), new AbortController().signal, fakeLookups);
    expect(said.join('')).toBe("Let me have a look.\nYou're in Greater Glasgow.\n");
    expect(got).toMatchObject({ sendLink: true, tyreSize: '205/55 R16', location: 'G31' });
    expect(bodies).toHaveLength(2);
    const second = bodies[1].messages as { role: string; content: unknown }[];
    expect(second.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(second[2].content).toEqual([{ type: 'tool_result', tool_use_id: 'tu_1', content: 'G31 is in Greater Glasgow.' }, { type: 'text', text: ANSWER_NOW }]);
    // Fast mode on Opus 5.5, every tool there, and the conversation cached turn by turn.
    expect(bodies[0].speed).toBe('fast');
    expect((bodies[0].tools as { name: string }[]).map((item) => item.name)).toEqual(['check_area', 'check_tyre_stock', 'caller_bookings', 'call_notes']);
    // Every tool that takes input is strict and streams it; caller_bookings takes none.
    const tools = bodies[0].tools as { name: string; strict?: boolean; eager_input_streaming?: boolean }[];
    expect(tools.filter((item) => item.name !== 'caller_bookings').every((item) => item.strict && item.eager_input_streaming)).toBe(true);
    expect(bodies[0].tool_choice).toEqual({ type: 'auto' });
  });

  it('tells Claude to answer on the last round, and fails (not silence) if it still looks things up', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return respond([start, ...text(0, 'Let me have a look.'), ...tool(1, `tu_${bodies.length}`, 'check_tyre_stock', { size: '205/55 R16' }), ...end('tool_use')]);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    await expect(brain([{ role: 'caller', text: 'do you have it' }], () => undefined, new AbortController().signal, fakeLookups))
      .rejects.toThrow('lookups ran out');
    expect(bodies).toHaveLength(MAX_LOOKUP_ROUNDS);
    const lastAsk = (bodies.at(-1)!.messages as { content: { type: string; text?: string }[] }[]).at(-1)!.content;
    expect(lastAsk.at(-1)).toEqual({ type: 'text', text: ANSWER_NOW });
    expect(lastAsk.slice(0, -1).every((block) => block.type === 'tool_result')).toBe(true);
  });

  // 18 Dec, 16:16 and 16:17: after a lookup Claude wrote its answer and then its notes, and Opus 5.5
  // gave the answer back as a hidden progress note: the caller heard "Let me have a look" and then nothing.
  it('one go at lookups, then an answer round with no tools, so the answer is spoken words', async () => {
    expect(MAX_LOOKUP_ROUNDS).toBe(2);
    // And it carries the call on, not "Are you still there?" from us.
    expect(ANSWER_NOW).toContain('ask the next thing you need');
    expect(LIVE_SYSTEM_PROMPT).toContain('carry on with the next step, never leaving them waiting');
    const bodies: Record<string, unknown>[] = [];
    const replies = [
      [start, ...text(0, 'Let me just check.'), ...tool(1, 'tu_1', 'check_tyre_stock', { size: '225/45 R17' }), ...tool(2, 'tu_2', 'call_notes', callNotes), ...end('tool_use')],
      [start, ...text(0, "Yes, we've got those on the shelf."), ...end('end_turn')],
    ];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return respond(replies.shift()!);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const said: string[] = [];
    const got = await brain([{ role: 'caller', text: 'have you got 225 45 17' }], (delta) => said.push(delta), new AbortController().signal, fakeLookups);
    expect(said.join('')).toBe("Let me just check.\nYes, we've got those on the shelf.\n");
    // The notes made alongside the lookup stand.
    expect(got).toMatchObject({ sendLink: true, location: 'G31' });
    expect(bodies.map((body) => body.tool_choice)).toEqual([{ type: 'auto' }, { type: 'none' }]);
    // Same tools and instructions on both, so the cached part is shared.
    expect(bodies[1].tools).toEqual(bodies[0].tools);
    expect(bodies[1].system).toEqual(bodies[0].system);
    const ask = (bodies[1].messages as { content: { type: string; text?: string }[] }[]).at(-1)!.content;
    expect(ask).toEqual([
      { type: 'tool_result', tool_use_id: 'tu_1', content: 'In stock.' },
      { type: 'tool_result', tool_use_id: 'tu_2', content: 'Noted.' },
      { type: 'text', text: ANSWER_NOW },
    ]);
  });

  it('fails (so the caller hears so) when the answer round says nothing', async () => {
    const replies = [
      [start, ...text(0, 'Let me have a look.'), ...tool(1, 'tu_1', 'check_area', { place: 'Moffat' }), ...end('tool_use')],
      [start, { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: 'sig' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
        { type: 'content_block_stop', index: 0 }, ...text(1, '  '), ...end('end_turn')],
    ];
    const fetcher = (async () => respond(replies.shift()!)) as unknown as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    await expect(brain([{ role: 'caller', text: 'junction 16 on the M74' }], () => undefined, new AbortController().signal, fakeLookups))
      .rejects.toThrow('no answer after lookup');
  });

  // 18 Dec, 18:15: Claude went straight to a lookup with no words first, and the answer
  // took 3.3 s more: about five seconds of silence. Now a few words are said for it.
  it('says a few words for Claude when it starts a lookup without any, a different one each time', async () => {
    const lookupFirst = () => [
      [start, ...tool(0, 'tu_1', 'check_area', { place: 'Moffat' }), ...tool(1, 'tu_2', 'call_notes', callNotes), ...end('tool_use')],
      [start, ...text(0, "That's usually two to three hours."), ...end('end_turn')],
    ];
    const replies = [...lookupFirst(), ...lookupFirst()];
    const fetcher = (async () => respond(replies.shift()!)) as unknown as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const first: string[] = [];
    await brain([{ role: 'caller', text: 'near Moffat' }], (delta) => first.push(delta), new AbortController().signal, fakeLookups);
    expect(first.join('')).toBe(`${LOOKUP_FILLERS[0]}\nThat's usually two to three hours.\n`);
    const second: string[] = [];
    await brain([{ role: 'caller', text: 'near Moffat' }], (delta) => second.push(delta), new AbortController().signal, fakeLookups);
    expect(second.join('')).toBe(`${LOOKUP_FILLERS[1]}\nThat's usually two to three hours.\n`);
    expect(LOOKUP_FILLERS[0]).not.toBe(LOOKUP_FILLERS[1]);
  });

  it('adds no words when Claude spoke before its lookup, or only wrote its notes', async () => {
    const replies = [
      [start, ...text(0, 'Let me have a look.'), ...tool(1, 'tu_1', 'check_area', { place: 'G31' }), ...end('tool_use')],
      [start, ...text(0, "You're in Greater Glasgow."), ...end('end_turn')],
      [start, ...tool(0, 'tu_3', 'call_notes', callNotes), ...end('tool_use')],
    ];
    const fetcher = (async () => respond(replies.shift()!)) as unknown as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const said: string[] = [];
    await brain([{ role: 'caller', text: 'G31' }], (delta) => said.push(delta), new AbortController().signal, fakeLookups);
    expect(said.join('')).toBe("Let me have a look.\nYou're in Greater Glasgow.\n");
    const notesOnly: string[] = [];
    await brain([{ role: 'caller', text: 'thanks' }], (delta) => notesOnly.push(delta), new AbortController().signal, fakeLookups);
    expect(notesOnly.join('')).toBe('');
  });

  it('an answer round turned away at once is asked again at standard speed, the filler not said twice', async () => {
    const bodies: Record<string, unknown>[] = [];
    const overloaded = () => new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), { status: 529, headers: { 'content-type': 'application/json' } });
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) return respond([start, ...tool(0, 'tu_1', 'check_area', { place: 'Moffat' }), ...tool(1, 'tu_2', 'call_notes', callNotes), ...end('tool_use')]);
      if (bodies.length === 2) return overloaded();
      return respond([start, ...text(0, "That's usually two to three hours."), ...end('end_turn')]);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const said: string[] = [];
    const got = await brain([{ role: 'caller', text: 'near Moffat' }], (delta) => said.push(delta), new AbortController().signal, fakeLookups);
    expect(said.join('')).toBe(`${LOOKUP_FILLERS[0]}\nThat's usually two to three hours.\n`);
    expect(got).toMatchObject({ sendLink: true, location: 'G31' });
    expect(bodies.map((body) => body.speed)).toEqual(['fast', 'fast', undefined]);
    expect(bodies.map((body) => body.tool_choice)).toEqual([{ type: 'auto' }, { type: 'none' }, { type: 'none' }]);
    expect(bodies[2].messages).toEqual(bodies[1].messages);
  });

  it('a round that fails after its words were handed on is not asked again, and the notes made before it go with the failure', async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      if (calls === 1) return respond([start, ...text(0, 'Let me have a look.'), ...tool(1, 'tu_1', 'check_area', { place: 'G31' }), ...tool(2, 'tu_2', 'call_notes', callNotes), ...end('tool_use')]);
      return respond([start, ...text(0, "You're in Greater").slice(0, 2), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]);
    }) as unknown as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const failure = await brain([{ role: 'caller', text: 'G31' }], () => undefined, new AbortController().signal, fakeLookups).catch((error: unknown) => error);
    expect(calls).toBe(2);
    expect(failure).toBeInstanceOf(Error);
    expect(notesOfFailure(failure)).toMatchObject({ sendLink: true, location: 'G31', tyreSize: '205/55 R16' });
    expect(notesOfFailure(new Error('plain'))).toBeNull();
  });

  it('a busy error after only the fixed words is asked again, and they are not said twice', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) return respond([start, ...tool(0, 'tu_1', 'check_area', { place: 'Moffat' }).slice(0, 1), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]);
      if (bodies.length === 2) return respond([start, ...tool(0, 'tu_1', 'check_area', { place: 'Moffat' }), ...tool(1, 'tu_2', 'call_notes', callNotes), ...end('tool_use')]);
      return respond([start, ...text(0, "That's usually two to three hours."), ...end('end_turn')]);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const said: string[] = [];
    await brain([{ role: 'caller', text: 'near Moffat' }], (delta) => said.push(delta), new AbortController().signal, fakeLookups);
    expect(said.join('')).toBe(`${LOOKUP_FILLERS[0]}\nThat's usually two to three hours.\n`);
    expect(bodies.map((body) => body.speed)).toEqual(['fast', undefined, undefined]);
  });

  it('a busy error in the stream before any words is asked again at standard speed', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) return respond([start, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]);
      return respond([start, ...text(0, 'Right, no bother.'), ...end('end_turn')]);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const said: string[] = [];
    await brain([{ role: 'caller', text: 'hi' }], (delta) => said.push(delta), new AbortController().signal, fakeLookups);
    expect(said.join('')).toBe('Right, no bother.\n');
    expect(bodies.map((body) => body.speed)).toEqual(['fast', undefined]);
  });

  it('a lookup still running when the caller talks over the reply is not waited for', async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return respond([start, ...text(0, 'Let me check.'), ...tool(1, 'tu_1', 'check_tyre_stock', { size: '205/55 R16' }), ...tool(2, 'tu_2', 'call_notes', callNotes), ...end('tool_use')]);
    }) as unknown as typeof fetch;
    const stuck = { ...fakeLookups, stock: () => new Promise<string>(() => undefined) };
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher, lookupMs: 60_000 })!;
    const controller = new AbortController();
    const reply = brain([{ role: 'caller', text: 'have you got it' }], () => undefined, controller.signal, stuck);
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    const got = await Promise.race([reply, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 500))]);
    expect(got).toMatchObject({ sendLink: true, location: 'G31' });
    expect(calls).toBe(1);
  });

  it('the filler with no lookup after it (cut short) is a failure, so the caller hears so', async () => {
    const fetcher = (async () => respond([start, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'check_area', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"pla' } },
      { type: 'content_block_stop', index: 0 }, ...end('max_tokens')])) as unknown as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    const said: string[] = [];
    await expect(brain([{ role: 'caller', text: 'near Moffat' }], (delta) => said.push(delta), new AbortController().signal, fakeLookups)).rejects.toThrow('lookups ran out');
    expect(said.join('')).toBe(`${LOOKUP_FILLERS[0]}\n`);
  });

  it('tells Claude the ferry islands are pre-booked and reached within 24 hours (the owner, 19 Dec 2026)', () => {
    for (const prompt of [LIVE_SYSTEM_PROMPT, RECEPTIONIST_SYSTEM_PROMPT]) {
      expect(prompt).toContain('the ferry islands: pre-booked, usually within 24 hours.');
      expect(prompt).not.toMatch(/48 hours|booked at least/);
    }
  });

  it('tells Claude who is calling first, in the cached part: what they pressed, and whether a text reaches them', () => {
    const turns: ReceptionistTurn[] = [{ role: 'caller', text: 'flat tyre' }];
    const garage = conversationBlocks(turns, null, { department: 'garage', textable: true });
    expect(garage[0].text).toBe(aboutTheCall({ department: 'garage', textable: true }));
    expect(garage[0].text).toContain('pressed 2 at the menu, for the garage');
    expect(garage[0].text).toContain('the link can be texted to them');
    expect(garage[1].text).toBe('The call so far, after your greeting:');
    // Still one marker, on the last turn: the line about the caller is before it, so it is cached too.
    expect(garage.filter((block) => block.cache_control)).toEqual([garage[2]]);

    const abroad = aboutTheCall({ department: 'emergency', textable: false });
    expect(abroad).toContain('pressed 1 at the menu, for emergency mobile fitting');
    expect(abroad).toContain('never offer or promise a text or a link, and keep send_link false');
    expect(abroad).toContain('set call_back true');
    expect(aboutTheCall({ department: null, textable: true })).toBe('About this call: They are calling from a UK mobile, so the link can be texted to them.');
    expect(aboutTheCall({ department: 'enquiry', textable: true })).toContain('pressed 3 at the menu, for general enquiries');
    // The receptionist answers first now: never told nobody could answer.
    expect(aboutTheCall({ department: 'emergency', textable: true })).not.toMatch(/nobody/i);
    // A landline is rung back on its number; a withheld number is asked for one.
    const landline = aboutTheCall({ department: 'garage', textable: false, reach: 'landline' });
    expect(landline).toContain('a UK landline, so no text can reach them');
    expect(landline).toContain('ring them back on this number');
    expect(landline).toContain('keep send_link false');
    const withheld = aboutTheCall({ department: null, textable: false, reach: 'withheld' });
    expect(withheld).toContain('Their number is withheld');
    expect(withheld).toContain('ask for a number the team can ring them back on. Read it back to them digit by digit to check it');
    expect(withheld).toContain('If they will not give a number, tell them the team cannot ring them back');
    expect(withheld).not.toMatch(/\d{4}/);
    expect(withheld).not.toContain('on this number');
    expect(aboutTheCall({ department: 'emergency', textable: false, reach: 'abroad' })).toBe(abroad);
    // Not told: as before.
    expect(conversationBlocks(turns, null)[0].text).toBe('The call so far, after your greeting:');
  });

  it('shows Claude the notes it gave last, after the cached part, so it writes them only when they change', async () => {
    const turns: ReceptionistTurn[] = [{ role: 'caller', text: 'flat tyre' }, { role: 'receptionist', text: 'Which one?' }, { role: 'caller', text: 'front left' }];
    const none = conversationBlocks(turns, null);
    expect(none.map((block) => block.text).slice(-2)).toEqual(['You have not called call_notes yet on this call.', 'Give your next reply.']);
    expect(none.filter((block) => block.cache_control)).toEqual([none[3]]);
    const known = conversationBlocks(turns, notes({ name: 'Omar', hold: true, sendLink: true, location: 'Perth' }));
    expect(known[4].text).toBe(notesSoFar(notes({ name: 'Omar', hold: true, sendLink: true, location: 'Perth' })));
    expect(known[4].text).toContain('"name":"Omar"');
    expect(known[4].text).toContain('"hold":true');
    // Never true while the call goes on, so a goodbye is a change and comes with the notes.
    expect(known[4].text).toContain('"end_call":false');
    expect(known[4].cache_control).toBeUndefined();

    const bodies: Record<string, unknown>[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return respond([start, ...text(0, 'Right.'), ...end('end_turn')]);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    await brain(turns, () => undefined, new AbortController().signal, fakeLookups, notes({ name: 'Omar' }));
    await brain(turns, () => undefined, new AbortController().signal, fakeLookups);
    const shown = bodies.map((body) => (body.messages as { content: { text?: string }[] }[])[0].content.at(-2)!.text);
    expect(shown[0]).toContain('"name":"Omar"');
    expect(shown[1]).toBe('You have not called call_notes yet on this call.');
  });

  it('a reply tried again at standard speed is shown the same notes', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) return new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), { status: 529, headers: { 'content-type': 'application/json' } });
      return respond([start, ...text(0, 'Right.'), ...end('end_turn')]);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    await brain([{ role: 'caller', text: 'hi' }], () => undefined, new AbortController().signal, fakeLookups, notes({ name: 'Omar' }));
    expect(bodies).toHaveLength(2);
    expect(bodies[1].speed).toBeUndefined();
    const shown = bodies.map((body) => (body.messages as { content: { text?: string }[] }[])[0].content.at(-2)!.text);
    expect(shown[1]).toBe(shown[0]);
    expect(shown[1]).toContain('"name":"Omar"');
  });

  it('writes its notes only when something changed, and always with the goodbye', () => {
    expect(CALL_NOTES_TOOL.description).toContain('missing something you know or something in them is no longer right');
    expect(CALL_NOTES_TOOL.description).toContain('always with your goodbye');
    expect(LIVE_SYSTEM_PROMPT).not.toContain('Always end your reply by calling the call_notes tool');
    expect(LIVE_SYSTEM_PROMPT).toContain("If they're complete and right, don't call it");
    expect(LIVE_SYSTEM_PROMPT).toContain('or this is your goodbye (end_call true)');
    expect(LIVE_SYSTEM_PROMPT).toContain('once they\'re back, call it again with hold false');
    expect(LIVE_SYSTEM_PROMPT).toContain("when they say they don't want a text");
  });

  it('warms up with the same model, speed, instructions and tools as the replies, and never throws', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ id: 'msg_w', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready' }], stop_reason: 'max_tokens', stop_sequence: null, usage: { input_tokens: 20, output_tokens: 16, cache_creation_input_tokens: 3900 } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return respond([start, ...text(0, 'Right.'), ...end('end_turn')]);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    brain.warm!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await brain([{ role: 'caller', text: 'hi' }], () => undefined, new AbortController().signal);
    expect(bodies).toHaveLength(2);
    for (const key of ['model', 'speed', 'system', 'tools', 'tool_choice', 'output_config', 'fallbacks']) expect(bodies[0][key]).toEqual(bodies[1][key]);
    expect(bodies[0].max_tokens).toBe(16);
    expect(bodies[0].stream).toBeFalsy();

    // A refused warm-up is only logged: the call carries on.
    const refused = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, {
      fetch: (async () => new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }), { status: 529, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
    })!;
    expect(() => refused.warm!()).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('tries once more at standard speed when fast mode is refused, and never with PHONE_AI_SPEED=standard', async () => {
    const speeds: unknown[] = [];
    let first = true;
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      speeds.push((JSON.parse(String(init?.body)) as { speed?: unknown }).speed);
      if (first) {
        first = false;
        return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'speed not available' } }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return respond([start, ...text(0, 'Right.'), ...end('end_turn')]);
    }) as typeof fetch;
    const brain = claudeLiveBrain({ ANTHROPIC_API_KEY: 'test' }, { fetch: fetcher })!;
    await brain([{ role: 'caller', text: 'hi' }], () => undefined, new AbortController().signal);
    expect(speeds).toEqual(['fast', undefined]);

    const standard: unknown[] = [];
    const plain = (async (_url: unknown, init?: RequestInit) => {
      standard.push((JSON.parse(String(init?.body)) as { speed?: unknown }).speed);
      return respond([start, ...text(0, 'Right.'), ...end('end_turn')]);
    }) as typeof fetch;
    await claudeLiveBrain({ ANTHROPIC_API_KEY: 'test', PHONE_AI_SPEED: 'standard' }, { fetch: plain })!(
      [{ role: 'caller', text: 'hi' }], () => undefined, new AbortController().signal,
    );
    expect(standard).toEqual([undefined]);
  });

  it('sends the conversation one turn per block, the last turn marked for the cache', () => {
    const blocks = conversationBlocks([{ role: 'caller', text: 'flat tyre' }, { role: 'receptionist', text: 'Which one?' }, { role: 'caller', text: 'front left' }]);
    expect(blocks.map((block) => block.text)).toEqual([
      'The call so far, after your greeting:', 'Caller (speech recognition): flat tyre', 'You said: Which one?', 'Caller (speech recognition): front left', 'Give your next reply.',
    ]);
    expect(blocks.filter((block) => block.cache_control)).toEqual([blocks[3]]);
  });

  it('a lookup that is missing, malformed, slow or failing is answered in words, never thrown', async () => {
    expect(await runLookup(undefined, 'check_area', { place: 'G31' })).toContain('team will confirm');
    expect(await runLookup(fakeLookups, 'check_area', { place: '' })).toContain('malformed');
    const slow = { ...fakeLookups, stock: () => new Promise<string>(() => undefined) };
    expect(await runLookup(slow, 'check_tyre_stock', { size: '205/55 R16' }, 20)).toContain("Couldn't check");
    const broken = { ...fakeLookups, bookings: async () => { throw new Error('database down'); } };
    expect(await runLookup(broken, 'caller_bookings', {})).toContain("Couldn't check");
  });
});

describe('the first piece of a reply is spoken sooner', () => {
  it('cuts at a comma once there are a few words, but only for the first piece', () => {
    expect(firstPieceEnd('Right, I can help you with that, no bother')).toBe('Right, I can help you with that,'.length);
    expect(firstPieceEnd('Oh no, that is a pain')).toBe(-1);
    expect(firstPieceEnd('Oh no. Which tyre')).toBe('Oh no.'.length);
    expect(sentenceEnd('Right, I can help you with that, no bother')).toBe(-1);
  });

  it('speaks "Right, I can help you with that," before the sentence ends, then whole sentences', async () => {
    const s = setup({ brains: [says('Right, I can help you with that, no bother at all. Is it the front one on the left side, or the back one?')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    // Only the first piece is cut at a comma: the rest go as whole sentences.
    expect(s.t.spoken.slice(1)).toEqual(['Right, I can help you with that,', 'no bother at all.', 'Is it the front one on the left side, or the back one?']);
  });

  it('never cuts a sentence with a number in it at a comma, so a price is checked whole', async () => {
    expect(firstPieceEnd('A budget tyre in that size would be about sixty, maybe sixty-five pounds')).toBe(-1);
    expect(firstPieceEnd('They could be with you in about forty, forty-five minutes')).toBe(-1);
    const s = setup({ brains: [says('A budget tyre in that size would be about sixty, maybe sixty-five pounds.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'how much');
    expect(s.t.spoken.slice(1)).toEqual([NO_PRICE_OR_TIME]);
  });

  it('speaks the words before a lookup at once, stop or no stop', () => {
    expect(sentenceEnd('Let me have a look\n')).toBe('Let me have a look\n'.length);
    expect(sentenceEnd('Right. Let me look\n')).toBe('Right.'.length);
  });
});

describe('the review of the full receptionist (18 Dec)', () => {
  it('says so when the reply fails after its first words, rather than leave silence', async () => {
    const failsAfterWords: LiveBrain = async (_turns, onText) => {
      onText('Let me have a look.\n');
      await Promise.resolve();
      throw new Error('lookups ran out');
    };
    const s = setup({ brains: [failsAfterWords] });
    await s.connect();
    await s.played();
    await s.hear('end', 'is 205 55 16 in stock');
    await s.played();
    expect(s.t.spoken.slice(1)).toEqual(['Let me have a look.', LIVE_REPLY_TROUBLE]);
    expect(s.turns().slice(-2)).toEqual([
      { role: 'receptionist', text: 'Let me have a look.' }, { role: 'receptionist', text: LIVE_REPLY_TROUBLE },
    ]);
    expect(s.t.record.finished).toHaveLength(0);
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(true);
  });

  it('time up with no notes from Claude still marks the call back the goodbye promises', async () => {
    const s = setup({ brains: [says('Right.', null)] });
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre on the M8');
    await s.played();
    await s.fire(LIVE_TALK_LIMIT_MS);
    expect(s.t.record.finished[0].closing.words).toBe(liveTimeUpGoodbye(true));
    expect(s.t.record.finished[0].closing.summary).toBe('Problem: flat tyre on the M8. Wants a call back.');
  });

  it('hangs up within the goodbye limit even when keeping the goodbye was slow', async () => {
    const s = setup({ brains: [says('Right.', notes({ sendLink: true, endCall: true }))], holdFinish: true });
    await s.connect();
    await s.played();
    await s.hear('end', 'thanks, bye');
    // Keeping the goodbye takes 30 of the 40 seconds.
    s.clock.now += 30_000;
    s.release();
    await settle();
    expect(s.hasTimer(LIVE_GOODBYE_WAIT_MS)).toBe(false);
    expect(s.hasTimer(10_000)).toBe(true);
  });
});

describe('the second review (18 Dec)', () => {
  it('checks a piece cut at a comma again with the rest of its sentence', async () => {
    const s = setup({ brains: [says('Our fitter can get out to you, hopefully, by half three.')] });
    await s.connect();
    await s.played();
    await s.hear('end', 'when will they come');
    expect(s.t.spoken.slice(1)).toEqual(['Our fitter can get out to you,', NO_PRICE_OR_TIME]);
  });

  it("a goodbye with a stopped sentence in it doesn't end the call: they were just asked if there's anything else", async () => {
    const s = setup({ brains: [says("Thanks Sam. It'll arrive in ten minutes. Goodbye.", notes({ sendLink: true, endCall: true }))] });
    await s.connect();
    await s.played();
    await s.hear('end', "that's everything, thanks");
    expect(s.t.spoken.slice(1)).toEqual(['Thanks Sam.', NO_PRICE_OR_TIME]);
    await s.played();
    expect(s.t.record.finished).toHaveLength(0);
    expect(s.t.closes).toEqual([]);
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(true);
  });

  it('still looking things up with nothing said: says so, and the team is asked to ring them', async () => {
    const runsOut: LiveBrain = async () => { throw new Error('lookups ran out'); };
    const s = setup({ brains: [runsOut, says('Okay, bye for now.', notes({ sendLink: false, endCall: true, name: 'Sam' }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'is my booking paid');
    expect(s.t.spoken.slice(1)).toEqual([LIVE_REPLY_TROUBLE]);
    await s.played();
    expect(s.t.record.finished).toHaveLength(0);
    await s.hear('end', "no that's all");
    await s.played();
    // Claude's own notes said no call back: the promise made on the call still stands.
    expect(s.t.record.finished[0].closing.summary).toBe('Name: Sam. Wants a call back.');
  });

  it('no "I couldn\'t check that" after a stopped sentence: they were already asked if there is anything else', async () => {
    const pricesThenFails: LiveBrain = async (_turns, onText) => {
      onText("That'd be £60 all in. ");
      await Promise.resolve();
      throw new Error('the reply stalled');
    };
    const s = setup({ brains: [pricesThenFails] });
    await s.connect();
    await s.played();
    await s.hear('end', 'how much');
    await s.played();
    expect(s.t.spoken.slice(1)).toEqual([NO_PRICE_OR_TIME]);
  });

  it('logs no database query text (it carries the conversation and the number)', async () => {
    const s = setup({ writesThrowFrom: 2 });
    (s.call as unknown as { deps: { record: { write: unknown } } }).deps.record.write = async () => {
      throw new Error('Failed query: update "phone_calls" set ... params: 07700900123,Problem: flat tyre');
    };
    await s.connect();
    await s.played();
    await s.hear('end', 'flat tyre');
    const logged = JSON.stringify(s.t.logs);
    expect(logged).not.toContain('07700900123');
    expect(logged).toContain('database query failed');
  });
});

describe('the test call of 18 Dec, 16:14', () => {
  it('warms Claude up as the call starts, and a warm-up that throws changes nothing', async () => {
    let warmed = 0;
    const s = setup({ warm: () => { warmed += 1; } });
    await s.connect();
    expect(warmed).toBe(1);
    await s.played();
    expect(s.t.spoken).toEqual([LIVE_GREETING]);

    const broken = setup({ warm: () => { throw new Error('no client'); } });
    await broken.connect();
    await broken.played();
    expect(broken.t.spoken).toEqual([LIVE_GREETING]);
  });

  it('says so when Claude looked something up and then said nothing about it', async () => {
    const quietAfterLookup: LiveBrain = async (_turns, onText) => {
      onText('Let me just check we have that on the shelf.\n');
      await Promise.resolve();
      throw new Error('no answer after lookup');
    };
    const s = setup({ brains: [quietAfterLookup] });
    await s.connect();
    await s.played();
    await s.hear('end', 'have you got 225 45 17');
    await s.played();
    expect(s.t.spoken.slice(1)).toEqual(['Let me just check we have that on the shelf.', LIVE_REPLY_TROUBLE]);
    expect(s.t.record.finished).toHaveLength(0);
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(true);

    const nothingAtAll: LiveBrain = async () => { throw new Error('no answer after lookup'); };
    const t = setup({ brains: [nothingAtAll] });
    await t.connect();
    await t.played();
    await t.hear('end', 'is my booking paid');
    expect(t.t.spoken.slice(1)).toEqual([LIVE_REPLY_TROUBLE]);
    expect(t.t.record.finished).toHaveLength(0);
  });

  it('never suggests a tyre size from its own instructions, and looks up the town for a motorway', () => {
    expect(LIVE_SYSTEM_PROMPT).not.toMatch(/two oh five|205\/55/);
    expect(LIVE_SYSTEM_PROMPT).toContain('Never fill in, guess or suggest a tyre size');
    expect(LIVE_SYSTEM_PROMPT).toContain('Only repeat back what they actually said');
    expect(LIVE_SYSTEM_PROMPT).toContain('you get one go at looking things up in a reply');
    expect(LIVE_SYSTEM_PROMPT).toContain('check the nearest town');
  });

  it('listens out for "motorway" and "junction"', () => {
    const url = deepgramUrl();
    expect(url).toContain('keyterm=motorway');
    expect(url).toContain('keyterm=junction');
    expect(url).not.toContain('keyterm=M8&');
  });
});

describe('the test call of 18 Dec, 18:14', () => {
  it('shows each reply the notes Claude gave last; a reply without notes keeps them', async () => {
    const s = setup({ brains: [
      says('Thanks, Omar. Where are you?', notes({ name: 'Omar', sendLink: true })),
      says('Right, no bother.', null),
      says('And the tyre size?', notes({ name: 'Omar', sendLink: true, location: 'Perth' })),
    ] });
    await s.connect();
    await s.played();
    await s.hear('end', 'my name is Omar');
    await s.played();
    await s.hear('end', 'ok');
    await s.hear('end', 'I am in Perth sorry');
    await s.played();
    await s.hear('end', 'I am near Perth');
    await s.played();
    expect(s.t.known.slice(0, 4)).toEqual([
      null,
      notes({ name: 'Omar', sendLink: true }),
      notes({ name: 'Omar', sendLink: true }),
      notes({ name: 'Omar', sendLink: true, location: 'Perth' }),
    ]);
  });

  it('the reply got ready early is shown the notes too', async () => {
    const s = setup({ brains: [says('Thanks, Omar.', notes({ name: 'Omar' }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'my name is Omar');
    await s.played();
    await s.hear('eager', 'I have a flat');
    expect(s.t.known.at(-1)).toEqual(notes({ name: 'Omar' }));
  });

  it('notes from before an early reply never replace the early reply\'s own', async () => {
    let releaseOld: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const old: LiveBrain = (_turns, onText, signal) => new Promise((_, reject) => {
      onText('Right, so that is the A9 near ');
      signal.addEventListener('abort', () => {
        void gate.then(() => reject(Object.assign(new Error('aborted'), { notes: notes({ location: 'Old place', sendLink: true }) })));
      });
    });
    const s = setup({ brains: [old, says('Perth, got it.', notes({ location: 'Perth', sendLink: true })), says('And your name?', null)] });
    await s.connect();
    await s.played();
    await s.hear('end', 'I have a flat on the A9');
    await s.hear('update', 'no wait I am');
    await s.hear('eager', 'no wait I am near Perth');
    await s.hear('end', 'no wait I am near Perth');
    await s.played();
    expect(s.t.spoken.at(-1)).toBe('Perth, got it.');
    releaseOld();
    await settle();
    await s.hear('end', 'yes that is right');
    expect(s.t.known.at(-1)).toEqual(notes({ location: 'Perth', sendLink: true }));
  });

  it('a road or a number at the end of a turn is not a cut-short sentence', () => {
    expect(soundsUnfinished('I am on the A9')).toBe(false);
    expect(soundsUnfinished("I'm stuck on the M8.")).toBe(false);
    expect(soundsUnfinished('the size is 205')).toBe(false);
    expect(soundsUnfinished('my name is')).toBe(true);
    expect(soundsUnfinished("I'm on the")).toBe(true);
  });

  it('never guesses a place, and an unclear answer is not a yes', () => {
    expect(LIVE_SYSTEM_PROMPT).toContain('tyre size, postcode, town, road or name the caller didn\'t say');
    expect(LIVE_SYSTEM_PROMPT).toContain('Only a clear yes is a yes');
    expect(LIVE_SYSTEM_PROMPT).toContain('without guessing what they meant');
    expect(LIVE_SYSTEM_PROMPT).not.toContain('make a sensible guess');
    expect(LIVE_SYSTEM_PROMPT).toContain('Only look up a place, size or name the caller clearly said');
  });

  it('keeps the notes from a reply the caller talked over, never as a goodbye or on hold', async () => {
    const talkedOver: LiveBrain = (_turns, onText, signal) => new Promise((_, reject) => {
      onText('Thanks, Omar, so you need someone out to the A9 near ');
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { notes: notes({ name: 'Omar', sendLink: true, endCall: true, hold: true }) })));
    });
    const s = setup({ brains: [talkedOver, says('Sorry, go on.', null)] });
    await s.connect();
    await s.played();
    await s.hear('end', 'my name is Omar');
    await s.hear('end', 'no wait I am in Perth');
    await settle();
    expect(s.t.known[1]).toEqual(notes({ name: 'Omar', sendLink: true, hold: false }));
    expect(s.t.closes).toEqual([]);
  });

  it('keeps the notes from a reply that failed after a lookup', async () => {
    const failed: LiveBrain = async (_turns, onText) => {
      onText('One sec, let me check.\n');
      await Promise.resolve();
      throw Object.assign(new Error('no answer after lookup'), { notes: notes({ location: 'Perth', sendLink: true }) });
    };
    const s = setup({ brains: [failed] });
    await s.connect();
    await s.played();
    await s.hear('end', 'I am near Perth');
    await s.played();
    await s.hear('end', 'ok so what now');
    expect(s.t.known[1]).toMatchObject({ location: 'Perth', sendLink: true, callBack: true, endCall: false });
  });

  it('hold stays through "okay cheers" (Claude is shown it), and the long wait is given once', async () => {
    const s = setup({ brains: [says('Take your time, I will wait.', notes({ hold: true, sendLink: true })), says('No rush at all.', null), says('Great, what does it say?', null)] });
    await s.connect();
    await s.played();
    await s.hear('end', 'hang on let me look at the tyre');
    await s.played();
    expect(s.hasTimer(LIVE_HOLD_SILENCE_MS)).toBe(true);
    await s.hear('end', 'okay cheers');
    expect(s.t.known.at(-1)).toEqual(notes({ hold: true, sendLink: true }));
    await s.played();
    expect(s.hasTimer(LIVE_HOLD_SILENCE_MS)).toBe(true);
    await s.fire(LIVE_HOLD_SILENCE_MS);
    expect(s.t.spoken.at(-1)).toBe(LIVE_STILL_THERE);
    await s.played();
    expect(s.hasTimer(LIVE_HOLD_SILENCE_MS)).toBe(false);
    expect(s.t.closes).toEqual([]);
    // Back again, and a reply with no notes: the usual wait now, not the long one again.
    await s.hear('end', 'sorry I am here');
    await s.played();
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(true);
    expect(s.hasTimer(LIVE_HOLD_SILENCE_MS)).toBe(false);
  });

  it('notes from an older reply never replace newer ones', async () => {
    let releaseOld: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const old: LiveBrain = (_turns, onText, signal) => new Promise((_, reject) => {
      onText('Right, so that is the A9 near ');
      signal.addEventListener('abort', () => {
        void gate.then(() => reject(Object.assign(new Error('aborted'), { notes: notes({ location: 'Old place', sendLink: true }) })));
      });
    });
    const s = setup({ brains: [old, says('Perth, got it.', notes({ location: 'Perth', sendLink: true })), says('And your name?', null)] });
    await s.connect();
    await s.played();
    await s.hear('end', 'I have a flat on the A9');
    await s.hear('end', 'no wait I am near Perth');
    await s.played();
    releaseOld();
    await settle();
    await s.hear('end', 'yes that is right');
    expect(s.t.known.at(-1)).toEqual(notes({ location: 'Perth', sendLink: true }));
  });
});

describe('a caller who wants a person: Abdullah is rung', () => {
  const ASKED = 'Can I speak to a real person please';
  const TOLD = "Of course, I'll try Abdullah for you now. Bear with me.";
  const wantsPerson = notes({ putThrough: true, name: 'Sam', problem: 'Wants to talk about a refund', sendLink: false });

  /** Connected, greeted, and the caller asks for a person: told Abdullah is being tried, and it's played. */
  async function asked(options: Parameters<typeof setup>[0] = {}, extra: LiveBrain[] = []) {
    const s = setup({ team: {}, ...options, brains: [says(TOLD, wantsPerson), ...extra] });
    await s.connect();
    await s.played();
    await s.hear('end', ASKED);
    return s;
  }

  it('rings once the caller is told, keeps them company while it rings, and when Abdullah presses 1 tells them and steps aside', async () => {
    const s = await asked();
    expect(s.t.spoken.slice(-2).join(' ')).toBe(TOLD);
    expect(s.t.team.rings).toBe(1);
    // Marked for a call back from now on, in case they give up waiting.
    expect(s.t.record.transcript).toContain('So far: Name: Sam. Problem: Wants to talk about a refund. Wants a call back.');
    await s.played();
    // Quiet while it rings: they hear it's still ringing, never "are you still there?".
    expect(s.hasTimer(LIVE_TEAM_HOLD_MS)).toBe(true);
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(false);
    await s.fire(LIVE_TEAM_HOLD_MS);
    expect(s.t.spoken.at(-1)).toBe(LIVE_TEAM_HOLD_LINES[0]);
    await s.played();
    await s.fire(LIVE_TEAM_HOLD_MS);
    expect(s.t.spoken.at(-1)).toBe(LIVE_TEAM_HOLD_LINES[1]);
    expect(s.t.spoken).not.toContain(LIVE_STILL_THERE);
    await s.played();
    // Still ringing at the first look; he takes it at the next.
    await s.fire(LIVE_TEAM_POLL_MS);
    expect(s.t.team.checks).toBe(1);
    s.t.team.state = 'accepted';
    await s.fire(LIVE_TEAM_POLL_MS);
    expect(s.t.spoken.at(-1)).toBe(liveTeamPutThrough('Abdullah', false));
    // Kept as it stands, still the receptionist's: the event webhook hands it over (no link, no goodbye here).
    expect(s.turns().at(-1)).toEqual({ role: 'receptionist', text: liveTeamPutThrough('Abdullah', false) });
    expect(s.t.record.status).toBe('assistant');
    expect(s.t.record.finished).toEqual([]);
    // The socket closes once the words have played; nothing more is looked at, and his call isn't ended.
    expect(s.t.closes).toEqual([]);
    await s.played();
    expect(s.t.closes).toEqual(['done']);
    expect(s.hasTimer(LIVE_TEAM_POLL_MS)).toBe(false);
    expect(s.t.team.stops).toEqual([]);
  });

  it('a caller turn while it rings is answered, with Claude told it is ringing', async () => {
    const s = await asked({}, [says('It is ringing now, it should not be long.', null)]);
    await s.played();
    await s.hear('end', 'is he there yet');
    expect(s.t.known.at(-1)).toMatchObject({ putThrough: true, teamCall: 'ringing', callBack: true });
    expect(s.t.spoken.at(-1)).toBe('It is ringing now, it should not be long.');
    expect(notesSoFar(s.t.known.at(-1) ?? null)).toContain('Abdullah is being rung for the caller now');
    // He hears the notes as they are when he picks up: nothing promised beyond that.
    expect(notesSoFar(s.t.known.at(-1) ?? null)).toContain('hears your notes as they are at the moment Abdullah picks up');
    expect(notesSoFar(s.t.known.at(-1) ?? null)).toContain("don't promise Abdullah will already know it");
  });

  it('not picked up: the caller is told Abdullah will ring back (once), the call is marked for it, and Claude is told', async () => {
    const s = await asked({}, [says('Sure, anything else?', notes({ putThrough: true }))]);
    await s.played();
    s.t.team.state = 'ended';
    await s.fire(LIVE_TEAM_POLL_MS);
    expect(s.t.spoken.at(-1)).toBe(liveTeamMissed('Abdullah'));
    expect(s.turns().at(-1)).toEqual({ role: 'receptionist', text: liveTeamMissed('Abdullah') });
    expect(s.hasTimer(LIVE_TEAM_POLL_MS)).toBe(false);
    await s.played();
    // Back to the usual quiet.
    expect(s.hasTimer(LIVE_SILENCE_MS)).toBe(true);
    await s.hear('end', 'no that is all');
    expect(s.t.known.at(-1)).toMatchObject({ teamCall: 'missed', callBack: true });
    expect(notesSoFar(s.t.known.at(-1) ?? null)).toContain("Don't try Abdullah again on this call");
    // Claude saying put_through again doesn't ring him again.
    await s.played();
    expect(s.t.team.rings).toBe(1);
  });

  it('the news talked over before a word went out: said after their answer, and Claude told it is still ringing until then', async () => {
    let hangs = 1;
    const s = await asked({ voiceHangs: (text) => text === liveTeamMissed('Abdullah') && hangs-- > 0 },
      [says('Sorry, I am still trying.', notes({ putThrough: true }))]);
    await s.played();
    s.t.team.state = 'ended';
    await s.fire(LIVE_TEAM_POLL_MS);
    expect(s.t.spoken.at(-1)).toBe(liveTeamMissed('Abdullah'));
    await s.hear('update', 'hello is anyone there');
    await s.hear('end', 'hello is anyone there');
    expect(s.t.known.at(-1)).toMatchObject({ teamCall: 'ringing' });
    expect(s.turns().some((turn) => turn.text.startsWith("I'm sorry, Abdullah"))).toBe(false);
    expect(s.t.spoken.at(-1)).toBe('Sorry, I am still trying.');
    await s.played();
    expect(s.t.spoken.at(-1)).toBe(liveTeamMissed('Abdullah'));
    expect(s.turns().at(-1)).toEqual({ role: 'receptionist', text: liveTeamMissed('Abdullah') });
    await s.played();
    await s.hear('end', 'okay thanks');
    expect(s.t.known.at(-1)).toMatchObject({ teamCall: 'missed' });
  });

  it('after a minute the caller is told he will ring back, but a late pick-up still puts them through', async () => {
    const s = await asked();
    await s.played();
    s.clock.now = LIVE_TEAM_WAIT_MS;
    await s.fire(LIVE_TEAM_POLL_MS);
    expect(s.t.spoken.at(-1)).toBe(liveTeamMissed('Abdullah'));
    expect(s.hasTimer(LIVE_TEAM_POLL_MS)).toBe(true);
    await s.played();
    s.t.team.state = 'accepted';
    await s.fire(LIVE_TEAM_POLL_MS);
    expect(s.t.spoken.at(-1)).toBe(liveTeamPutThrough('Abdullah', true));
    await s.played();
    expect(s.t.closes).toEqual(['done']);
  });

  it('stops looking once the team call has had long enough, and ends it', async () => {
    const s = await asked();
    await s.played();
    s.clock.now = LIVE_TEAM_WATCH_MS;
    await s.fire(LIVE_TEAM_POLL_MS);
    expect(s.t.spoken.at(-1)).toBe(liveTeamMissed('Abdullah'));
    expect(s.hasTimer(LIVE_TEAM_POLL_MS)).toBe(false);
    expect(s.t.team.stops).toEqual(['team:1']);
  });

  it('a goodbye while it rings ends the call to him, so a late 1 takes nothing', async () => {
    const s = await asked({}, [says('No problem, Abdullah will ring you back. Bye now.', notes({ putThrough: true, endCall: true }))]);
    await s.played();
    await s.hear('end', 'actually just get him to ring me, bye');
    expect(s.t.team.stops).toEqual(['team:1']);
    expect(s.hasTimer(LIVE_TEAM_POLL_MS)).toBe(false);
  });

  it('news waits for what is being said: the call not placed while "bear with me" still plays', async () => {
    const s = await asked({ team: { slot: null } });
    expect(s.t.team.rings).toBe(1);
    expect(s.t.spoken.slice(-2).join(' ')).toBe(TOLD);
    await s.played();
    expect(s.t.spoken.at(-1)).toBe(liveTeamMissed('Abdullah'));
  });

  it('nobody set up, or ringing failing: told the team will ring back', async () => {
    for (const options of [{ team: undefined }, { team: { ringThrows: true } }]) {
      const s = await asked(options);
      await s.played();
      expect(s.t.spoken.at(-1)).toBe(liveTeamMissed(options.team ? 'Abdullah' : 'the team'));
      expect(s.t.closes).toEqual([]);
    }
  });

  it('nobody set up: Claude is told nobody can be put through', async () => {
    const s = setup({ team: undefined, brains: [says('Right, what happened?', notes({ problem: 'Flat tyre' }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'I have a flat tyre');
    await s.played();
    await s.hear('end', 'can I talk to a manager');
    expect(s.t.known.at(-1)).toMatchObject({ teamCall: 'off' });
    expect(notesSoFar(s.t.known.at(-1) ?? null)).toContain('Nobody from the team can be put through on this call');
    // Even before Claude has written any notes.
    expect(s.t.known[0]).toMatchObject({ unwritten: true, teamCall: 'off' });
    expect(notesSoFar(s.t.known[0] ?? null)).toBe(`You have not called call_notes yet on this call.\nNobody from the team can be put through on this call: if they ask for a person, say you'll get someone from the team to ring them back, set call_back true, and leave put_through false.`);
  });

  it('with someone to ring, nothing about it before Claude has written notes', async () => {
    const s = setup();
    await s.connect();
    await s.played();
    await s.hear('end', 'hello');
    expect(s.t.known[0]).toBeNull();
  });

  it('gone on without him while the call to him was being placed: that call is ended', async () => {
    const s = await asked({ team: { ringWaits: true } }, [says('No problem, bye now.', notes({ putThrough: true, endCall: true }))]);
    await s.played();
    await s.hear('end', 'actually forget it, bye');
    expect(s.t.team.stops).toEqual([]);
    s.t.team.ringDone();
    await settle();
    expect(s.t.team.stops).toEqual(['team:1']);
  });

  it('the hand-over stops whatever is being said', async () => {
    const s = await asked({}, [saysThenWaits('Let me tell you all about our tyres while we wait, we have budget')]);
    await s.played();
    await s.hear('end', 'tell me about your tyres');
    s.t.team.state = 'accepted';
    await s.fire(LIVE_TEAM_POLL_MS);
    expect(s.t.commands.at(-2)).toEqual({ action: 'clear' });
    expect(s.t.spoken.at(-1)).toBe(liveTeamPutThrough('Abdullah', false));
  });

  it('the caller hanging up while it rings stops the looking', async () => {
    const s = await asked();
    await s.played();
    expect(s.hasTimer(LIVE_TEAM_POLL_MS)).toBe(true);
    s.call.lineClosed();
    await settle();
    expect(s.hasTimer(LIVE_TEAM_POLL_MS)).toBe(false);
  });

  it('is told to ask their name and what it is about first, once, before trying Abdullah', () => {
    expect(LIVE_SYSTEM_PROMPT).toContain("Can I take your name and what it's about, so Abdullah knows?");
    expect(LIVE_SYSTEM_PROMPT).toContain("Ask once: leave put_through false until they've answered.");
    expect(LIVE_SYSTEM_PROMPT).toContain("or they'd rather not say, or it's urgent, or you already had them");
  });

  it('never rings without being asked, nor for a goodbye', async () => {
    const s = setup({ team: {}, brains: [says('Bye now.', notes({ putThrough: true, endCall: true }))] });
    await s.connect();
    await s.played();
    await s.hear('end', 'actually never mind, bye');
    expect(s.t.team.rings).toBe(0);
  });
});
