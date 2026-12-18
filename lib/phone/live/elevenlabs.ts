import 'server-only';
import type { Speak } from './session';

/**
 * The receptionist's voice: ElevenLabs, streamed as 16 kHz PCM, the format
 * Vonage plays on the call. ELEVENLABS_API_KEY switches it on; PHONE_VOICE_ID
 * picks another voice and PHONE_VOICE_MODEL another model.
 */

/** George: a warm British voice from ElevenLabs' own library. */
export const DEFAULT_VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';
/** Their fastest model, made for live conversation. */
export const DEFAULT_VOICE_MODEL = 'eleven_flash_v2_5';
/** How long the voice may take to start a piece of speech. */
const FIRST_AUDIO_TIMEOUT_MS = 6_000;
/** How long it may then go quiet mid-piece before we give up on it. */
const NEXT_AUDIO_TIMEOUT_MS = 5_000;

/** The next piece of audio, or an error if the stream has stalled. */
async function readWithin(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the voice stalled')), ms);
  });
  try {
    return await Promise.race([reader.read(), stalled]);
  } finally {
    clearTimeout(timer);
  }
}

export function elevenLabsVoice(
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch; stallMs?: number } = {},
): Speak | undefined {
  const key = env.ELEVENLABS_API_KEY?.trim();
  if (!key) return undefined;
  const voice = env.PHONE_VOICE_ID?.trim() || DEFAULT_VOICE_ID;
  const model = env.PHONE_VOICE_MODEL?.trim() || DEFAULT_VOICE_MODEL;
  const send = options.fetch ?? fetch;
  const stallMs = options.stallMs ?? NEXT_AUDIO_TIMEOUT_MS;

  return async function* speak(text: string, previous: string | null, signal: AbortSignal) {
    const started = Date.now();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error('the voice was too slow to start')), FIRST_AUDIO_TIMEOUT_MS);
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}/stream?output_format=pcm_16000`;
    let response: Response;
    try {
      response = await send(url, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          model_id: model,
          language_code: 'en',
          // The sentence before, so each piece sounds like part of one reply.
          ...(previous ? { previous_text: previous } : {}),
        }),
        signal: AbortSignal.any([signal, timeout.signal]),
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok || !response.body) {
      // The body can name the problem (a bad key, no credit), never what was said.
      const reason = await response.text().catch(() => '');
      throw new Error(`ElevenLabs ${response.status} ${reason.slice(0, 200)}`);
    }
    console.info('[phone] live voice', JSON.stringify({ firstByteMs: Date.now() - started, chars: text.length }));
    const reader = response.body.getReader();
    try {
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
}
