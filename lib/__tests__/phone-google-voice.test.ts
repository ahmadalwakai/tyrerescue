import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_GOOGLE_VOICE, googleClientOptions, googleVoice, type GoogleSynth, type SynthStream } from '@/lib/phone/live/google-voice';
import { warmVoice, withBackupVoice } from '@/lib/phone/live/local-voice';
import { liveParts } from '@/lib/phone/live/socket';
import type { Speak } from '@/lib/phone/live/session';

const ENV = { GOOGLE_TTS_API_KEY: 'AIza' + 'x'.repeat(35) };

/** A pretend streaming call: plays back what the test scripts once the request has ended. */
class FakeStream extends EventEmitter implements SynthStream {
  written: unknown[] = [];
  cancelled = false;
  constructor(private readonly script: (stream: FakeStream) => void) {
    super();
  }
  write(message: unknown) {
    this.written.push(message);
    return true;
  }
  end() {
    queueMicrotask(() => this.script(this));
    return this;
  }
  cancel() {
    this.cancelled = true;
  }
  audio(...bytes: number[]) {
    this.emit('data', { audioContent: Uint8Array.from(bytes) });
  }
}

function fakeSynth(script: (stream: FakeStream) => void, warm: () => Promise<unknown> = async () => undefined) {
  const streams: FakeStream[] = [];
  const synth: GoogleSynth = {
    open: async () => {
      const stream = new FakeStream(script);
      streams.push(stream);
      return stream;
    },
    warm,
  };
  return { synth, streams };
}

async function collect(speak: Speak, text = 'Hello.', signal = new AbortController().signal): Promise<number[]> {
  const out: number[] = [];
  for await (const chunk of speak(text, null, signal)) out.push(...chunk);
  return out;
}

const later = (ms: number, fn: () => void) => setTimeout(fn, ms);

const silenced = () => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
};

describe("Google's voice", () => {
  it('gives the client a project id, so it does not wait ~2 s on a metadata address that is not there', () => {
    expect(googleClientOptions('the-key')).toEqual({ apiKey: 'the-key', projectId: expect.stringMatching(/\S/) });
  });

  it('is on only with a key', () => {
    expect(googleVoice({})).toBeUndefined();
    expect(googleVoice({ GOOGLE_TTS_API_KEY: '  ' })).toBeUndefined();
    expect(googleVoice({ GOOGLE_TTS_API_KEY: 'short' })).toBeUndefined();
    expect(googleVoice(ENV, { synth: fakeSynth(() => undefined).synth })).toBeTypeOf('function');
  });

  it('asks for the chosen British voice as 16 kHz PCM, and streams the audio in order', async () => {
    silenced();
    const { synth, streams } = fakeSynth((s) => {
      s.audio(1, 2);
      s.audio(3, 4);
      s.emit('end');
    });
    expect(await collect(googleVoice(ENV, { synth })!, "Oh no, that's a pain.")).toEqual([1, 2, 3, 4]);
    expect(streams[0].written).toEqual([
      {
        streamingConfig: {
          voice: { languageCode: 'en-GB', name: DEFAULT_GOOGLE_VOICE },
          streamingAudioConfig: { audioEncoding: 'PCM', sampleRateHertz: 16000 },
        },
      },
      { input: { text: "Oh no, that's a pain." } },
    ]);
    expect(DEFAULT_GOOGLE_VOICE).toBe('en-GB-Chirp3-HD-Aoede');

    await collect(googleVoice({ ...ENV, PHONE_VOICE_GOOGLE: 'en-GB-Chirp3-HD-Kore' }, { synth })!);
    expect((streams[1].written[0] as { streamingConfig: { voice: { name: string } } }).streamingConfig.voice.name).toBe('en-GB-Chirp3-HD-Kore');
    await collect(googleVoice({ ...ENV, PHONE_VOICE_GOOGLE: 'en-US-Studio-O' }, { synth })!);
    expect((streams[2].written[0] as { streamingConfig: { voice: { name: string } } }).streamingConfig.voice.name).toBe(DEFAULT_GOOGLE_VOICE);
    vi.restoreAllMocks();
  });

  it('keeps audio that arrives before it is asked for, and ignores empty pieces', async () => {
    silenced();
    const { synth } = fakeSynth((s) => {
      s.emit('data', { audioContent: new Uint8Array(0) });
      s.emit('data', {});
      s.audio(7);
      later(20, () => {
        s.audio(8);
        s.emit('end');
      });
    });
    expect(await collect(googleVoice(ENV, { synth })!)).toEqual([7, 8]);
    vi.restoreAllMocks();
  });

  it('fails without saying what was said when Google refuses, sends nothing, is slow or stalls', async () => {
    silenced();
    const secret = 'My name is Jane and my number is 07700 900123.';
    const refused = fakeSynth((s) => s.emit('error', new Error('7 PERMISSION_DENIED: API key not valid')));
    const error = await collect(googleVoice(ENV, { synth: refused.synth })!, secret).catch((e: Error) => e);
    expect(String(error)).toContain('PERMISSION_DENIED');
    expect(String(error)).not.toContain('Jane');

    const empty = fakeSynth((s) => s.emit('end'));
    await expect(collect(googleVoice(ENV, { synth: empty.synth })!)).rejects.toThrow('sent no audio');

    const never = fakeSynth(() => undefined);
    const started = Date.now();
    await expect(collect(googleVoice(ENV, { synth: never.synth, firstMs: 60 })!)).rejects.toThrow('too slow to start');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(never.streams[0].cancelled).toBe(true);

    const emptyFirst = fakeSynth((s) => s.emit('data', { audioContent: new Uint8Array(0) }));
    const t1 = Date.now();
    await expect(collect(googleVoice(ENV, { synth: emptyFirst.synth, firstMs: 60, stallMs: 5_000 })!)).rejects.toThrow('too slow to start');
    expect(Date.now() - t1).toBeLessThan(1_000);

    const stuck: GoogleSynth = { open: () => new Promise(() => undefined), warm: async () => undefined };
    await expect(collect(googleVoice(ENV, { synth: stuck, firstMs: 60 })!)).rejects.toThrow('too slow to start');

    const stalls = fakeSynth((s) => {
      s.audio(1);
      later(200, () => s.audio(2));
    });
    await expect(collect(googleVoice(ENV, { synth: stalls.synth, firstMs: 500, stallMs: 30 })!)).rejects.toThrow('stalled');
    expect(stalls.streams[0].cancelled).toBe(true);
    vi.restoreAllMocks();
  });

  it('stops at once for a caller who has gone, and cancels the call to Google', async () => {
    silenced();
    const { synth, streams } = fakeSynth((s) => {
      s.audio(1);
      later(500, () => s.audio(2));
    });
    const control = new AbortController();
    const out: number[] = [];
    const started = Date.now();
    for await (const chunk of googleVoice(ENV, { synth })!('Hello.', null, control.signal)) {
      out.push(...chunk);
      control.abort();
    }
    expect(out).toEqual([1]);
    expect(Date.now() - started).toBeLessThan(400);
    expect(streams[0].cancelled).toBe(true);
    vi.restoreAllMocks();
  });

  it('stops waiting at once when the caller goes before the first audio, without an error', async () => {
    silenced();
    const { synth, streams } = fakeSynth(() => undefined);
    const control = new AbortController();
    setTimeout(() => control.abort(), 30);
    const started = Date.now();
    expect(await collect(googleVoice(ENV, { synth, firstMs: 5_000 })!, 'Hello.', control.signal)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(streams[0].cancelled).toBe(true);
    vi.restoreAllMocks();
  });

  it('closes a stream that opens after it was given up on, so its later error is heard', async () => {
    silenced();
    let late: FakeStream | undefined;
    const slow: GoogleSynth = {
      open: () => new Promise((resolve) => setTimeout(() => {
        late = new FakeStream(() => undefined);
        resolve(late);
      }, 80)),
      warm: async () => undefined,
    };
    await expect(collect(googleVoice(ENV, { synth: slow, firstMs: 20 })!)).rejects.toThrow('too slow to start');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(late?.cancelled).toBe(true);
    expect(() => late?.emit('error', new Error('14 UNAVAILABLE'))).not.toThrow();
    vi.restoreAllMocks();
  });

  it('sends nothing to Google when the caller goes while the stream opens', async () => {
    silenced();
    let opened: FakeStream | undefined;
    const slow: GoogleSynth = {
      open: () => new Promise((resolve) => setTimeout(() => {
        opened = new FakeStream((s) => s.audio(1));
        resolve(opened);
      }, 40)),
      warm: async () => undefined,
    };
    const control = new AbortController();
    setTimeout(() => control.abort(), 10);
    expect(await collect(googleVoice(ENV, { synth: slow })!, 'Hello.', control.signal)).toEqual([]);
    expect(opened?.written).toEqual([]);
    expect(opened?.cancelled).toBe(true);
    vi.restoreAllMocks();
  });

  it('opens the connection as the call starts, once a minute at most, and a failure there changes nothing', async () => {
    let now = 0;
    const warmed: number[] = [];
    const { synth } = fakeSynth(() => undefined, async () => {
      warmed.push(now);
    });
    const voice = googleVoice(ENV, { synth, clock: () => now })!;
    warmVoice(voice);
    warmVoice(voice);
    now = 30_000;
    warmVoice(voice);
    now = 61_000;
    warmVoice(voice);
    expect(warmed).toEqual([0, 61_000]);

    const failing = googleVoice(ENV, { synth: fakeSynth(() => undefined, async () => { throw new Error('offline'); }).synth })!;
    expect(() => warmVoice(failing)).not.toThrow();
    // Through the backup wrapper, as the live route calls it.
    const backed = withBackupVoice(voice, (async function* () { yield new Uint8Array([9]); }) as Speak)!;
    now = 200_000;
    warmVoice(backed);
    expect(warmed).toEqual([0, 61_000, 200_000]);
  });

  it('hands a sentence it cannot start to ElevenLabs, but never switches voice halfway through one', async () => {
    silenced();
    const backup = (async function* () {
      yield new Uint8Array([9, 9]);
    }) as Speak;
    const down = fakeSynth((s) => s.emit('error', new Error('14 UNAVAILABLE')));
    expect(await collect(withBackupVoice(googleVoice(ENV, { synth: down.synth }), backup)!)).toEqual([9, 9]);

    const breaks = fakeSynth((s) => {
      s.audio(1);
      s.emit('error', new Error('13 INTERNAL'));
    });
    await expect(collect(withBackupVoice(googleVoice(ENV, { synth: breaks.synth }), backup)!)).rejects.toThrow('INTERNAL');
    vi.restoreAllMocks();
  });

  it('is the live receptionist voice when its key is set, with or without the others', () => {
    const base = { DEEPGRAM_API_KEY: 'd', ANTHROPIC_API_KEY: 'a' };
    expect(liveParts(base)).toBeNull();
    expect(liveParts({ ...base, ...ENV })).not.toBeNull();
    expect(liveParts({ ...base, ...ENV, ELEVENLABS_API_KEY: 'e' })).not.toBeNull();
  });
});
