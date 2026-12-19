import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import {
  LOCAL_EARS_PING_EVERY_MS,
  LOCAL_EARS_REST_MS,
  localEars,
  localEarsRest,
  localEarsWanted,
  withBackupEars,
} from '@/lib/phone/live/local-ears';
import type { Ears, EarsEvents, OpenEars, TurnKind } from '@/lib/phone/live/session';

/** A stand-in for the ws socket. */
class FakeSocket extends EventEmitter {
  readyState = 0;
  sent: unknown[] = [];
  pings = 0;
  answersPings = true;
  constructor(outcome: 'open' | 'fail') {
    super();
    setTimeout(() => {
      if (outcome === 'open') {
        this.readyState = 1;
        this.emit('open');
      } else {
        this.emit('error', new Error('Unexpected server response: 503'));
        this.emit('close', 1006);
      }
    }, 0);
  }
  send(data: unknown) { this.sent.push(data); }
  ping() {
    this.pings += 1;
    if (this.answersPings) setTimeout(() => this.emit('pong'), 0);
  }
  close() { this.readyState = 3; this.emit('close', 1000); }
  terminate() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', 1006);
  }
}

function recorder() {
  const turns: Array<[TurnKind, string]> = [];
  const closed: Array<Error | null> = [];
  const events: EarsEvents = { turn: (k, t) => turns.push([k, t]), closed: (e) => closed.push(e) };
  return { turns, closed, events };
}

const ENV = { PHONE_EARS: 'local', PHONE_EARS_LOCAL_URL: 'wss://office.example/listen', PHONE_EARS_LOCAL_KEY: 'k'.repeat(40) };

beforeEach(() => {
  localEarsRest.until = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('our own hearing (Faster-Whisper on the office computer)', () => {
  it('is off unless PHONE_EARS=local', () => {
    expect(localEarsWanted({})).toBe(false);
    expect(localEarsWanted({ PHONE_EARS: 'deepgram' })).toBe(false);
    expect(localEarsWanted({ PHONE_EARS: ' Local ' })).toBe(true);
  });

  it('needs a wss address and a key', () => {
    expect(localEars({ PHONE_EARS_LOCAL_KEY: 'k' })).toBeUndefined();
    expect(localEars({ PHONE_EARS_LOCAL_URL: 'ws://plain.example/listen', PHONE_EARS_LOCAL_KEY: 'k' })).toBeUndefined();
    expect(localEars(ENV)).toBeTypeOf('function');
  });

  it('sends the key, passes audio on, and reads turns in the Deepgram shape', async () => {
    let socket!: FakeSocket;
    const seen: Array<[string, string]> = [];
    const open = localEars(ENV, (url, key) => {
      seen.push([url, key]);
      socket = new FakeSocket('open');
      return socket as unknown as WebSocket;
    })!;
    const r = recorder();
    const ears = await open(r.events);
    expect(seen).toEqual([[ENV.PHONE_EARS_LOCAL_URL, ENV.PHONE_EARS_LOCAL_KEY]]);
    ears.send(Buffer.from([1, 2, 3]));
    expect(socket.sent[0]).toEqual(Buffer.from([1, 2, 3]));
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'TurnInfo', event: 'EagerEndOfTurn', transcript: 'flat tyre' })), false);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'TurnInfo', event: 'EndOfTurn', transcript: 'flat tyre' })), false);
    expect(r.turns).toEqual([['eager', 'flat tyre'], ['end', 'flat tyre']]);
    ears.close();
    expect(socket.sent).toContain(JSON.stringify({ type: 'CloseStream' }));
    expect(r.closed).toEqual([null]);
  });
});

describe('our own hearing: still there?', () => {
  it('keeps a line that answers its checks', async () => {
    vi.useFakeTimers();
    let socket!: FakeSocket;
    const open = localEars(ENV, () => {
      socket = new FakeSocket('open');
      return socket as unknown as WebSocket;
    })!;
    const r = recorder();
    const opening = open(r.events);
    await vi.advanceTimersByTimeAsync(1);
    await opening;
    await vi.advanceTimersByTimeAsync(LOCAL_EARS_PING_EVERY_MS * 4);
    expect(socket.pings).toBeGreaterThanOrEqual(3);
    expect(r.closed).toEqual([]);
  });

  it('gives up on a line that stops answering, so Deepgram can take over', async () => {
    vi.useFakeTimers();
    let socket!: FakeSocket;
    const open = localEars(ENV, () => {
      socket = new FakeSocket('open');
      return socket as unknown as WebSocket;
    })!;
    const r = recorder();
    const opening = open(r.events);
    await vi.advanceTimersByTimeAsync(1);
    await opening;
    socket.answersPings = false;
    await vi.advanceTimersByTimeAsync(LOCAL_EARS_PING_EVERY_MS * 3);
    expect(r.closed).toHaveLength(1);
    expect(r.closed[0]?.message).toContain('1006');
  });
});

describe('withBackupEars: Deepgram behind our own hearing', () => {
  function fakeEars(name: string, log: string[], opts: { fail?: boolean } = {}) {
    let events: EarsEvents | null = null;
    const open: OpenEars = async (e) => {
      log.push(`open ${name}`);
      if (opts.fail) throw new Error(`${name} down`);
      events = e;
      const ears: Ears = { send: (a) => log.push(`${name} got ${a.length}`), close: () => { log.push(`close ${name}`); events?.closed(null); } };
      return ears;
    };
    return { open, events: () => events! };
  }

  it('hears with ours when it opens', async () => {
    const log: string[] = [];
    const ours = fakeEars('ours', log);
    const deepgram = fakeEars('deepgram', log);
    const r = recorder();
    const ears = await withBackupEars(ours.open, deepgram.open, Date.now, () => {})!(r.events);
    ears.send(Buffer.alloc(640));
    ours.events().turn('end', 'hello');
    expect(log).toEqual(['open ours', 'ours got 640']);
    expect(r.turns).toEqual([['end', 'hello']]);
  });

  it('hears with Deepgram when ours does not open, and leaves ours to rest', async () => {
    const log: string[] = [];
    let now = 1_000;
    const both = withBackupEars(fakeEars('ours', log, { fail: true }).open, fakeEars('deepgram', log).open, () => now, () => {})!;
    const ears = await both(recorder().events);
    ears.send(Buffer.alloc(10));
    expect(log).toEqual(['open ours', 'open deepgram', 'deepgram got 10']);
    log.length = 0;
    await both(recorder().events);
    expect(log).toEqual(['open deepgram']); // still resting
    now += LOCAL_EARS_REST_MS;
    await both(recorder().events);
    expect(log).toEqual(['open deepgram', 'open ours', 'open deepgram']);
  });

  it('carries the call on with Deepgram if ours stops mid-call', async () => {
    const log: string[] = [];
    const ours = fakeEars('ours', log);
    const deepgram = fakeEars('deepgram', log);
    const r = recorder();
    const ears = await withBackupEars(ours.open, deepgram.open, Date.now, () => {})!(r.events);
    ours.events().closed(new Error('our hearing closed (1006)'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    ears.send(Buffer.alloc(320));
    deepgram.events().turn('end', 'still here');
    expect(log).toEqual(['open ours', 'open deepgram', 'deepgram got 320']);
    expect(r.closed).toEqual([]); // the call never noticed
    expect(r.turns).toEqual([['end', 'still here']]);
    ears.close();
    expect(r.closed).toEqual([null]);
  });

  it('passes a plain close straight on, without opening Deepgram', async () => {
    const log: string[] = [];
    const ours = fakeEars('ours', log);
    const r = recorder();
    await withBackupEars(ours.open, fakeEars('deepgram', log).open, Date.now, () => {})!(r.events);
    ours.events().closed(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).toEqual(['open ours']);
    expect(r.closed).toEqual([null]);
  });

  it('rests ours for every call this server handles, not only the call that failed', async () => {
    const log: string[] = [];
    let now = 5_000;
    const deepgram = fakeEars('deepgram', log);
    // Each call builds its own hearing (liveParts runs per call): the rest must still carry over.
    await withBackupEars(fakeEars('ours', log, { fail: true }).open, deepgram.open, () => now, () => {})!(recorder().events);
    log.length = 0;
    await withBackupEars(fakeEars('ours', log).open, deepgram.open, () => now, () => {})!(recorder().events);
    expect(log).toEqual(['open deepgram']);
    now += LOCAL_EARS_REST_MS;
    log.length = 0;
    await withBackupEars(fakeEars('ours', log).open, deepgram.open, () => now, () => {})!(recorder().events);
    expect(log).toEqual(['open ours']);
  });

  it('ends the turn the caller was in with what ours had heard, and keeps the audio from the switch', async () => {
    const log: string[] = [];
    const ours = fakeEars('ours', log);
    let letDeepgramOpen!: () => void;
    const deepgramReady = new Promise<void>((resolve) => { letDeepgramOpen = resolve; });
    const deepgram = fakeEars('deepgram', log);
    const slowDeepgram: OpenEars = async (e) => {
      await deepgramReady;
      return deepgram.open(e);
    };
    const r = recorder();
    const ears = await withBackupEars(ours.open, slowDeepgram, Date.now, () => {})!(r.events);
    ours.events().turn('start', '');
    ours.events().turn('update', 'my postcode is');
    ours.events().turn('eager', 'my postcode is G3 8AB');
    ours.events().closed(new Error('our hearing closed (1011)'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    ears.send(Buffer.alloc(640));
    ears.send(Buffer.alloc(320));
    letDeepgramOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(r.turns).toEqual([
      ['start', ''], ['update', 'my postcode is'], ['eager', 'my postcode is G3 8AB'], ['end', 'my postcode is G3 8AB'],
    ]);
    expect(log).toEqual(['open ours', 'open deepgram', 'deepgram got 640', 'deepgram got 320']);
    expect(r.closed).toEqual([]);
  });

  it('does not invent a turn end when the caller was not mid-turn', async () => {
    const log: string[] = [];
    const ours = fakeEars('ours', log);
    const r = recorder();
    await withBackupEars(ours.open, fakeEars('deepgram', log).open, Date.now, () => {})!(r.events);
    ours.events().turn('start', '');
    ours.events().turn('end', 'hello');
    ours.events().closed(new Error('gone'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(r.turns).toEqual([['start', ''], ['end', 'hello']]);
  });

  it('tells the call hearing is lost only when Deepgram cannot take over either', async () => {
    const log: string[] = [];
    const ours = fakeEars('ours', log);
    const r = recorder();
    await withBackupEars(ours.open, fakeEars('deepgram', log, { fail: true }).open, Date.now, () => {})!(r.events);
    ours.events().closed(new Error('gone'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(r.closed.map((e) => e?.message)).toEqual(['gone']);
  });
});
