import { describe, expect, it } from 'vitest';
import { CALL_NOTES_TOOL, claudeLiveBrain, notesFromContent } from '@/lib/phone/live/claude-live';
import { elevenLabsVoice } from '@/lib/phone/live/elevenlabs';
import { deepgramUrl, turnFromMessage } from '@/lib/phone/live/deepgram';
import { FRAME_BYTES, FrameBuffer, sentenceEnd } from '@/lib/phone/live/frames';
import {
  LIVE_ANSWER_WINDOW_MS, LIVE_CONNECT_WAIT_MS, LIVE_GOODBYE_LIMIT_MS, LIVE_GOODBYE_WAIT_MS, LIVE_WRITE_LIMIT_MS, LIVE_MAX_CALLER_TURNS, LIVE_SILENCE_AGAIN_MS, LIVE_SILENCE_MS,
  LIVE_STILL_THERE, LIVE_TALK_LIMIT_MS, LIVE_TIME_UP_GRACE_MS, LIVE_UNFINISHED_WAIT_MS, LiveCall, isBackchannel, soundsUnfinished,
  type EarsEvents, type LiveBrain, type LiveClosing, type LiveNotes, type Speak,
} from '@/lib/phone/live/session';
import {
  LIVE_GREETING, LIVE_SYSTEM_PROMPT, NO_PRICE_OR_TIME, PLAIN_GOODBYE, RECEPTIONIST_FALLBACK_GOODBYE, RECEPTIONIST_HEADER,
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
  });

  it('reads turns, ignores the rest', () => {
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'StartOfTurn', transcript: '' }))).toEqual({ kind: 'start', transcript: '' });
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'Update', transcript: 'my tyre' }))).toEqual({ kind: 'update', transcript: 'my tyre' });
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'EndOfTurn', transcript: 'my tyre is flat' })))
      .toEqual({ kind: 'end', transcript: 'my tyre is flat' });
    expect(turnFromMessage(JSON.stringify({ type: 'TurnInfo', event: 'EagerEndOfTurn', transcript: 'x' }))).toBeNull();
    expect(turnFromMessage(JSON.stringify({ type: 'Connected' }))).toBeNull();
    expect(turnFromMessage(JSON.stringify({ type: 'Error', description: 'bad audio' }))).toEqual({ error: 'bad audio' });
    expect(turnFromMessage('not json')).toBeNull();
  });
});

describe("Claude's notes", () => {
  const notes = { send_link: true, end_call: false, call_back: false, name: 'Sam', problem: 'Flat tyre', tyre_size: null, location: 'M8' };

  it('come from the call_notes tool, checked', () => {
    expect(notesFromContent([{ type: 'text' }, { type: 'tool_use', name: 'call_notes', input: notes }])).toEqual({
      sendLink: true, endCall: false, callBack: false, name: 'Sam', problem: 'Flat tyre', tyreSize: null, location: 'M8',
    });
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
  brains?: LiveBrain[]; earsFail?: boolean; voiceFails?: (text: string) => boolean; writesFail?: boolean;
  /** The database errors from this write on (1: the first). */
  writesThrowFrom?: number; finishThrows?: boolean;
  /** This write waits until released. */
  holdWrite?: number;
  /** Wrapping up waits until released. */
  holdFinish?: boolean;
} = {}) {
  const brains = [...(options.brains ?? [])];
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
  };
  const speak: Speak = async function* (text, _previous, signal) {
    t.spoken.push(text);
    if (options.voiceFails?.(text)) throw new Error('voice down');
    yield new Uint8Array(1000);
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
    brain: async (turns, onText, signal) => {
      t.asked.push(turns.map((turn) => ({ ...turn })));
      const next = brains.shift();
      return next ? next(turns, onText, signal) : says('Right. And your name?')(turns, onText, signal);
    },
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
    async hear(kind: 'start' | 'update' | 'end', text: string) {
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
    expect(s.t.record.finished[0].closing.words).toBe(RECEPTIONIST_FALLBACK_GOODBYE);
  });

  it('ends after the last turn allowed, whatever Claude says', async () => {
    const s = setup({ brains: Array.from({ length: LIVE_MAX_CALLER_TURNS }, () => says('Right. Go on.', notes({ sendLink: false }))) });
    await s.connect();
    for (let turn = 1; turn <= LIVE_MAX_CALLER_TURNS; turn += 1) {
      await s.played();
      await s.hear('end', `turn ${turn}`);
    }
    expect(s.t.record.finished).toHaveLength(1);
    expect(s.t.record.finished[0].closing.words).toBe(`Right. Go on. ${PLAIN_GOODBYE}`);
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
    expect(s.t.spoken.at(-1)).toBe(RECEPTIONIST_FALLBACK_GOODBYE);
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
