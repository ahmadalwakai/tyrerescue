import { describe, expect, it, vi } from 'vitest';

// Google's voice stands in as a fake that says [42], so the choice can be heard without the network.
vi.mock('@/lib/phone/live/google-voice', () => ({
  googleVoice: (env: Record<string, string | undefined>) =>
    env.GOOGLE_TTS_API_KEY
      ? Object.assign(async function* () { yield new Uint8Array([42]); }, { warm: () => undefined })
      : undefined,
}));

const { liveParts } = await import('@/lib/phone/live/socket');

describe('which voice the live receptionist speaks with', () => {
  it("is Google's when its key is set, even with our own voice and ElevenLabs set up too", async () => {
    const parts = liveParts({
      ANTHROPIC_API_KEY: 'a',
      DEEPGRAM_API_KEY: 'd',
      ELEVENLABS_API_KEY: 'e',
      GOOGLE_TTS_API_KEY: 'g'.repeat(39),
      PHONE_VOICE_LOCAL_URL: 'https://office.tail1234.ts.net',
      PHONE_VOICE_LOCAL_KEY: 'k'.repeat(48),
    });
    const heard: number[] = [];
    for await (const chunk of parts!.speak('Hello.', null, new AbortController().signal)) heard.push(...chunk);
    expect(heard).toEqual([42]);
  });
});
