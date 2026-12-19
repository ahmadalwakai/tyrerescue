import 'server-only';
import type { Speak } from './session';

/**
 * Our own voice (owner, 19 Dec 2026: "نزل موديل و نشغله", then "عالكمبيوتر هون"):
 * Kokoro-82M (Apache-2.0) on the office computer's graphics card, reached over
 * HTTPS through Tailscale Funnel. It answers POST /speak with 16 kHz 16-bit
 * mono PCM, the format ElevenLabs streams and Vonage plays.
 *
 * PHONE_VOICE_LOCAL_URL (https only) and PHONE_VOICE_LOCAL_KEY switch it on;
 * PHONE_VOICE_LOCAL_VOICE picks the voice (default George, bm_george).
 * ElevenLabs stays behind it: withBackupVoice.
 */

export const DEFAULT_LOCAL_VOICE = 'bm_george';
const LOCAL_VOICES = new Set(['bm_george', 'bm_lewis', 'bf_emma', 'bf_isabella']);
/** It starts in ~0.15 s: past this, the computer is off or the line is bad, and the backup speaks. */
const FIRST_AUDIO_TIMEOUT_MS = 2_500;
/** How long it may then go quiet mid-sentence before we give up on it. */
const NEXT_AUDIO_TIMEOUT_MS = 4_000;
/** After a failure, the backup speaks for this long before our voice is tried again. */
export const LOCAL_VOICE_REST_MS = 60_000;
/**
 * The site runs in the US and the office computer is in Glasgow, and Node closes
 * an idle connection after 4 s: the first sentence of every reply waited for a
 * new one across the Atlantic (~0.65-0.88 s in the owner's test call, 19 Dec
 * 2026). A light check every 3 s keeps it open between replies.
 */
const KEEP_OPEN_EVERY_MS = 3_000;
/** For this long after the call starts or the last sentence: then the checks stop. */
const KEEP_OPEN_FOR_MS = 45_000;
/**
 * Connections kept open, not one: a reply's next sentence is asked for while
 * the one before is still coming, which needs a connection of its own (a new
 * one took ~0.75 s in the test call of 19 Dec 2026, 12:00, against ~0.1 s).
 */
const KEEP_OPEN_CONNECTIONS = 3;

/** A voice that can open its connection ahead of the first sentence. */
export type WarmSpeak = Speak & { warm: () => void };

/** Opens the voice's connection now, if it has one to open (the call is starting). */
export function warmVoice(speak: Speak): void {
  (speak as Partial<WarmSpeak>).warm?.();
}

async function readWithin(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('our voice stalled')), ms);
  });
  try {
    return await Promise.race([reader.read(), stalled]);
  } finally {
    clearTimeout(timer);
  }
}

export function localVoice(
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch; firstMs?: number; stallMs?: number; keepOpenEveryMs?: number; keepOpenForMs?: number; keepOpenConnections?: number } = {},
): WarmSpeak | undefined {
  const base = env.PHONE_VOICE_LOCAL_URL?.trim().replace(/\/+$/, '') ?? '';
  const key = env.PHONE_VOICE_LOCAL_KEY?.trim() ?? '';
  if (!/^https:\/\/[^\s/]+$/.test(base) || key.length < 32) return undefined;
  const chosen = env.PHONE_VOICE_LOCAL_VOICE?.trim() ?? '';
  const voice = LOCAL_VOICES.has(chosen) ? chosen : DEFAULT_LOCAL_VOICE;
  const send = options.fetch ?? fetch;
  const firstMs = options.firstMs ?? FIRST_AUDIO_TIMEOUT_MS;
  const stallMs = options.stallMs ?? NEXT_AUDIO_TIMEOUT_MS;
  const keepOpenEveryMs = options.keepOpenEveryMs ?? KEEP_OPEN_EVERY_MS;
  const keepOpenForMs = options.keepOpenForMs ?? KEEP_OPEN_FOR_MS;
  const keepOpenConnections = options.keepOpenConnections ?? KEEP_OPEN_CONNECTIONS;

  let lastUsed = 0;
  let checks: ReturnType<typeof setInterval> | null = null;
  const check = () => {
    // At the same time, so each takes (and keeps) a connection of its own.
    for (let i = 0; i < keepOpenConnections; i += 1) {
      send(`${base}/health`, { signal: AbortSignal.timeout(2_000) })
        // Read to the end, so the connection goes back to the pool open (a cancel can close it).
        .then((response) => response.arrayBuffer())
        .catch(() => undefined);
    }
  };
  const warm = () => {
    lastUsed = Date.now();
    if (checks) return;
    check();
    checks = setInterval(() => {
      if (Date.now() - lastUsed > keepOpenForMs) {
        if (checks) clearInterval(checks);
        checks = null;
        return;
      }
      check();
    }, keepOpenEveryMs);
    (checks as { unref?: () => void }).unref?.();
  };

  const speak = async function* speak(text: string, _previous: string | null, signal: AbortSignal) {
    warm();
    const started = Date.now();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error('our voice was too slow to start')), firstMs);
    let response: Response;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let first: ReadableStreamReadResult<Uint8Array>;
    try {
      response = await send(`${base}/speak`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice }),
        signal: AbortSignal.any([signal, timeout.signal]),
      });
      if (!response.ok || !response.body) throw new Error(`our voice ${response.status}`);
      reader = response.body.getReader();
      // The first audio, within the same deadline: a reply with nothing in it counts as slow.
      first = await readWithin(reader, Math.max(1, firstMs - (Date.now() - started)));
    } catch (error) {
      reader?.cancel().catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    console.info('[phone] live voice', JSON.stringify({ own: true, firstByteMs: Date.now() - started, chars: text.length }));
    try {
      if (first.done) return;
      if (first.value) yield first.value;
      for (;;) {
        if (signal.aborted) return;
        const { done, value } = await readWithin(reader, stallMs);
        if (done) return;
        if (value) yield value;
      }
    } finally {
      reader.cancel().catch(() => undefined);
    }
  };
  return Object.assign(speak, { warm });
}

/**
 * The first voice (Google's, or ours on the office computer); the backup
 * (ElevenLabs) for a sentence the first could not start, and for the next
 * minute after that, so a call does not wait on a voice that is down for every
 * sentence. Once a sentence has started, a failure is
 * the caller's to hear about (the session recovers as for any voice failure).
 */
export function withBackupVoice(
  primary: Speak | undefined,
  backup: Speak | undefined,
  clock: () => number = Date.now,
): Speak | undefined {
  if (!primary) return backup;
  if (!backup) return primary;
  let restUntil = 0;
  const speak = async function* speak(text: string, previous: string | null, signal: AbortSignal) {
    if (clock() >= restUntil) {
      let started = false;
      try {
        for await (const chunk of primary(text, previous, signal)) {
          started = true;
          yield chunk;
        }
        return;
      } catch (error) {
        if (started || signal.aborted) throw error;
        restUntil = clock() + LOCAL_VOICE_REST_MS;
        console.warn('[phone] the first voice failed, the backup speaks', error instanceof Error ? error.message : 'unknown error');
      }
    }
    yield* backup(text, previous, signal);
  };
  return Object.assign(speak, { warm: () => warmVoice(primary) });
}
