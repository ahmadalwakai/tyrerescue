import 'server-only';
import type { WarmSpeak } from './local-voice';

/**
 * The receptionist's voice from Google Cloud Text-to-Speech (owner, 19 Dec 2026:
 * picked "Google Aoede" from samples of Piper, Kokoro and four Chirp 3 HD voices).
 * Google's streaming call sends the first audio of a sentence in ~0.12 s
 * (measured from Glasgow, 19 Dec 2026); its plain request waits for the whole
 * sentence (0.36-0.70 s), so only streaming is used. The audio comes back as
 * 16 kHz 16-bit mono PCM, the format Vonage plays.
 *
 * GOOGLE_TTS_API_KEY switches it on (a key limited to the Text-to-Speech API);
 * PHONE_VOICE_GOOGLE picks another Chirp 3 HD British voice. ElevenLabs stays
 * behind it: withBackupVoice.
 */

export const DEFAULT_GOOGLE_VOICE = 'en-GB-Chirp3-HD-Aoede';
const GOOGLE_VOICE_NAME = /^en-GB-Chirp3-HD-[A-Z][a-z]+$/;
/** It starts in ~0.12 s: past this, Google is down or slow, and the backup speaks. */
const FIRST_AUDIO_TIMEOUT_MS = 2_000;
/** How long it may then go quiet mid-sentence before we give up on it. */
const NEXT_AUDIO_TIMEOUT_MS = 4_000;
/** The connection is opened again ahead of a call when it was last opened longer ago than this. */
const WARM_AGAIN_AFTER_MS = 60_000;

/** One streaming call: what we send it and what it sends back (a gRPC duplex stream). */
export interface SynthStream {
  write(message: unknown): unknown;
  end(): unknown;
  on(event: 'data', listener: (response: { audioContent?: Uint8Array | null }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  cancel?(): void;
}

/** Google's client, reduced to what the voice needs. */
export interface GoogleSynth {
  open(): Promise<SynthStream>;
  /** Opens the connection without speaking (listing voices costs nothing). */
  warm(): Promise<unknown>;
}

type Client = {
  initialize(): Promise<unknown>;
  streamingSynthesize(): SynthStream;
  listVoices(request: { languageCode: string }): Promise<unknown>;
};

/**
 * Without a project id the client asks Google's metadata address (169.254.169.254,
 * only there on Google's own servers) for one, and waits ~2.2 s for it to time
 * out before its first call: measured 19 Dec 2026, 2.21 s to set up against
 * 0.01 s with one given. The key alone decides the project and the bill.
 */
export function googleClientOptions(key: string): { apiKey: string; projectId: string } {
  return { apiKey: key, projectId: 'tyrerescue-phone' };
}

/** One client per key for the life of the server, so its connection stays open between calls. */
let shared: { key: string; client: Promise<Client> } | null = null;

function googleSynth(key: string): GoogleSynth {
  const client = (): Promise<Client> => {
    if (!shared || shared.key !== key) {
      const created = import('@google-cloud/text-to-speech').then(async (module) => {
        const made = new module.TextToSpeechClient(googleClientOptions(key)) as unknown as Client;
        // Set up here, where a failure is ours to catch: the client's own first call
        // would otherwise leave it as an unhandled rejection.
        await made.initialize();
        return made;
      });
      // A failed set-up is tried again with the next sentence.
      created.catch(() => {
        if (shared?.client === created) shared = null;
      });
      shared = { key, client: created };
    }
    return shared.client;
  };
  return {
    open: async () => {
      const stream = (await client()).streamingSynthesize();
      // From the first moment: an error with no listener would bring the whole server down.
      stream.on('error', () => undefined);
      return stream;
    },
    warm: async () => (await client()).listVoices({ languageCode: 'en-GB' }),
  };
}

export function googleVoice(
  env: Record<string, string | undefined> = process.env,
  options: { synth?: GoogleSynth; firstMs?: number; stallMs?: number; clock?: () => number } = {},
): WarmSpeak | undefined {
  const key = env.GOOGLE_TTS_API_KEY?.trim() ?? '';
  if (key.length < 20) return undefined;
  const chosen = env.PHONE_VOICE_GOOGLE?.trim() ?? '';
  const voice = GOOGLE_VOICE_NAME.test(chosen) ? chosen : DEFAULT_GOOGLE_VOICE;
  const synth = options.synth ?? googleSynth(key);
  const firstMs = options.firstMs ?? FIRST_AUDIO_TIMEOUT_MS;
  const stallMs = options.stallMs ?? NEXT_AUDIO_TIMEOUT_MS;
  const clock = options.clock ?? Date.now;

  let warmedAt = -Infinity;
  const warm = () => {
    if (clock() - warmedAt < WARM_AGAIN_AFTER_MS) return;
    warmedAt = clock();
    synth.warm().catch(() => {
      // Nothing is lost: the first sentence opens the connection itself.
      warmedAt = -Infinity;
    });
  };

  const speak = async function* speak(text: string, _previous: string | null, signal: AbortSignal) {
    warm();
    const started = Date.now();
    let opening: ReturnType<typeof setTimeout> | undefined;
    const opened = synth.open();
    let stream: SynthStream;
    try {
      stream = await Promise.race([
        opened,
        new Promise<never>((_, reject) => {
          opening = setTimeout(() => reject(new Error('Google voice was too slow to start')), firstMs);
        }),
      ]);
    } catch (error) {
      // A stream that opens after we gave up on it is closed, never left to fail unheard.
      opened.then((late) => {
        late.on('error', () => undefined);
        late.cancel?.();
      }, () => undefined);
      throw error;
    } finally {
      clearTimeout(opening);
    }
    if (signal.aborted) {
      // The caller went while it opened: nothing is sent, so nothing is billed.
      stream.on('error', () => undefined);
      stream.cancel?.();
      return;
    }
    const audio: Uint8Array[] = [];
    let ended = false;
    let failure: Error | null = null;
    let wake: (() => void) | null = null;
    const notify = () => {
      const resume = wake;
      wake = null;
      resume?.();
    };
    stream.on('data', (response) => {
      const chunk = response.audioContent;
      if (chunk && chunk.length > 0) {
        audio.push(chunk);
        notify();
      }
    });
    stream.on('error', (error) => {
      failure = error;
      notify();
    });
    stream.on('end', () => {
      ended = true;
      notify();
    });
    const stop = () => {
      try {
        stream.cancel?.();
      } catch {
        // Already closed.
      }
    };
    const onAbort = () => {
      stop();
      notify();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    /** Waits for the next event, or fails when nothing comes within ms. */
    const next = (ms: number, why: string) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        wake = null;
        reject(new Error(why));
      }, Math.max(1, ms));
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    let first = true;
    try {
      stream.write({
        streamingConfig: {
          voice: { languageCode: 'en-GB', name: voice },
          streamingAudioConfig: { audioEncoding: 'PCM', sampleRateHertz: 16_000 },
        },
      });
      stream.write({ input: { text } });
      stream.end();
      for (;;) {
        if (signal.aborted) return;
        const chunk = audio.shift();
        if (chunk) {
          if (first) {
            first = false;
            console.info('[phone] live voice', JSON.stringify({ google: true, firstByteMs: Date.now() - started, chars: text.length }));
          }
          yield chunk;
          continue;
        }
        if (failure) {
          // The message can name the problem (a bad key, no quota), never what was said.
          throw new Error(`Google voice: ${(failure as Error).message.slice(0, 200)}`);
        }
        if (ended) {
          if (first) throw new Error('Google voice sent no audio');
          return;
        }
        await (first
          ? next(firstMs - (Date.now() - started), 'Google voice was too slow to start')
          : next(stallMs, 'Google voice stalled'));
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!ended) stop();
    }
  };
  return Object.assign(speak, { warm });
}
