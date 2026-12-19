import { describe, expect, it, vi } from 'vitest';
import { LOCAL_VOICE_REST_MS, localVoice, warmVoice, withBackupVoice } from '@/lib/phone/live/local-voice';
import { liveParts } from '@/lib/phone/live/socket';
import type { Speak } from '@/lib/phone/live/session';

const KEY = 'k'.repeat(48);
const ENV = { PHONE_VOICE_LOCAL_URL: 'https://office.tail1234.ts.net', PHONE_VOICE_LOCAL_KEY: KEY };

function streamOf(chunks: Uint8Array[], delayMs = 0): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

async function collect(speak: Speak, text = 'Hello.', signal = new AbortController().signal): Promise<number[]> {
  const out: number[] = [];
  for await (const chunk of speak(text, null, signal)) out.push(...chunk);
  return out;
}

const silenced = () => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
};

describe('our own voice', () => {
  it('is on only with an https address and a long key', () => {
    expect(localVoice({})).toBeUndefined();
    expect(localVoice({ ...ENV, PHONE_VOICE_LOCAL_URL: 'http://office.tail1234.ts.net' })).toBeUndefined();
    expect(localVoice({ ...ENV, PHONE_VOICE_LOCAL_URL: 'https://office.tail1234.ts.net/speak' })).toBeUndefined();
    expect(localVoice({ ...ENV, PHONE_VOICE_LOCAL_KEY: 'short' })).toBeUndefined();
    expect(localVoice(ENV)).toBeTypeOf('function');
    expect(localVoice({ ...ENV, PHONE_VOICE_LOCAL_URL: 'https://office.tail1234.ts.net/' })).toBeTypeOf('function');
  });

  it('asks the office computer with the key and the voice, and streams what it sends', async () => {
    silenced();
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/health')) return new Response('{"ok":true}');
      calls.push({ url, init });
      return new Response(streamOf([new Uint8Array([1, 2]), new Uint8Array([3, 4])]));
    }) as unknown as typeof fetch;
    expect(await collect(localVoice({ ...ENV, PHONE_VOICE_LOCAL_URL: 'https://office.tail1234.ts.net/' }, { fetch: fetcher })!)).toEqual([1, 2, 3, 4]);
    expect(calls[0].url).toBe('https://office.tail1234.ts.net/speak');
    expect(new Headers(calls[0].init.headers).get('authorization')).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ text: 'Hello.', voice: 'bm_george' });

    await collect(localVoice({ ...ENV, PHONE_VOICE_LOCAL_VOICE: 'bf_emma' }, { fetch: fetcher })!);
    expect(JSON.parse(String(calls[1].init.body)).voice).toBe('bf_emma');
    await collect(localVoice({ ...ENV, PHONE_VOICE_LOCAL_VOICE: 'someone-else' }, { fetch: fetcher })!);
    expect(JSON.parse(String(calls[2].init.body)).voice).toBe('bm_george');
    vi.restoreAllMocks();
  });

  it('fails fast when the computer refuses, is off, or sends nothing in time', async () => {
    silenced();
    const refused = (async (url: string) => url.endsWith('/health') ? new Response('{"ok":true}') : new Response('no', { status: 401 })) as unknown as typeof fetch;
    await expect(collect(localVoice(ENV, { fetch: refused })!)).rejects.toThrow('our voice 401');

    const never = ((url: string, init: RequestInit) => url.endsWith('/health') ? Promise.resolve(new Response('ok')) : new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;
    const started = Date.now();
    await expect(collect(localVoice(ENV, { fetch: never, firstMs: 60 })!)).rejects.toThrow('too slow to start');
    expect(Date.now() - started).toBeLessThan(1_000);

    const quiet = (async (url: string) => url.endsWith('/health') ? new Response('ok') : new Response(streamOf([new Uint8Array([1])], 300))) as unknown as typeof fetch;
    await expect(collect(localVoice(ENV, { fetch: quiet, firstMs: 60 })!)).rejects.toThrow('stalled');

    const stalls = (async (url: string) => url.endsWith('/health') ? new Response('ok') : new Response(streamOf([new Uint8Array([1]), new Uint8Array([2])], 40))) as unknown as typeof fetch;
    await expect(collect(localVoice(ENV, { fetch: stalls, firstMs: 500, stallMs: 10 })!)).rejects.toThrow('stalled');
    vi.restoreAllMocks();
  });
});

describe('keeping the connection to the office open', () => {
  const healthChecks = () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      return url.endsWith('/health') ? new Response('{"ok":true}') : new Response(streamOf([new Uint8Array([1])]));
    }) as unknown as typeof fetch;
    return { urls, fetcher, health: () => urls.filter((url) => url.endsWith('/health')).length };
  };

  it('keeps three connections open at once, as sentences overlap', async () => {
    vi.useFakeTimers();
    try {
      const { fetcher, health } = healthChecks();
      const speak = localVoice(ENV, { fetch: fetcher, keepOpenEveryMs: 3_000, keepOpenForMs: 10_000 })!;
      warmVoice(speak);
      expect(health()).toBe(3);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(health()).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens it as the call starts, keeps it open between replies, then stops', async () => {
    vi.useFakeTimers();
    try {
      const { fetcher, health } = healthChecks();
      const speak = localVoice(ENV, { fetch: fetcher, keepOpenEveryMs: 3_000, keepOpenForMs: 10_000, keepOpenConnections: 1 })!;
      warmVoice(speak);
      expect(health()).toBe(1);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(health()).toBe(4);
      await vi.advanceTimersByTimeAsync(9_000);
      const stoppedAt = health();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(health()).toBe(stoppedAt);
      expect(stoppedAt).toBeLessThanOrEqual(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts again with the next sentence, and one call keeps one set of checks', async () => {
    silenced();
    vi.useFakeTimers();
    try {
      const { fetcher, health, urls } = healthChecks();
      const speak = localVoice(ENV, { fetch: fetcher, keepOpenEveryMs: 3_000, keepOpenForMs: 10_000, keepOpenConnections: 1 })!;
      await collect(speak);
      await collect(speak);
      expect(health()).toBe(1);
      expect(urls.filter((url) => url.endsWith('/speak'))).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(health()).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('a check that fails changes nothing', async () => {
    vi.useFakeTimers();
    try {
      const failing = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
      const speak = localVoice(ENV, { fetch: failing, keepOpenEveryMs: 3_000, keepOpenForMs: 10_000, keepOpenConnections: 1 })!;
      expect(() => warmVoice(speak)).not.toThrow();
      await vi.advanceTimersByTimeAsync(6_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes through the backup wrapper, and is nothing for a voice without it', () => {
    const { fetcher, health } = healthChecks();
    const ours = localVoice(ENV, { fetch: fetcher })!;
    const backup: Speak = async function* () { yield new Uint8Array([9]); };
    warmVoice(withBackupVoice(ours, backup)!);
    expect(health()).toBe(3);
    expect(() => warmVoice(backup)).not.toThrow();
  });
});

describe('the backup voice', () => {
  const backup: Speak = async function* () { yield new Uint8Array([9]); };
  const failing = (calls: { n: number }): Speak => async function* () {
    calls.n += 1;
    throw new Error('computer off');
  };

  it('speaks a sentence ours could not start, rests ours for a minute, then tries it again', async () => {
    silenced();
    let now = 1_000;
    const calls = { n: 0 };
    const speak = withBackupVoice(failing(calls), backup, () => now)!;
    expect(await collect(speak)).toEqual([9]);
    expect(calls.n).toBe(1);
    now += LOCAL_VOICE_REST_MS - 1;
    expect(await collect(speak)).toEqual([9]);
    expect(calls.n).toBe(1);
    now += 1;
    expect(await collect(speak)).toEqual([9]);
    expect(calls.n).toBe(2);
    vi.restoreAllMocks();
  });

  it('keeps ours when it works, and does not switch voices halfway through a sentence', async () => {
    const ours: Speak = async function* () { yield new Uint8Array([1]); };
    expect(await collect(withBackupVoice(ours, backup)!)).toEqual([1]);
    const breaks: Speak = async function* () {
      yield new Uint8Array([1]);
      throw new Error('stalled');
    };
    await expect(collect(withBackupVoice(breaks, backup)!)).rejects.toThrow('stalled');
  });

  it('does not speak for a caller who has gone', async () => {
    const controller = new AbortController();
    const ours: Speak = async function* () {
      controller.abort();
      throw new Error('aborted');
    };
    await expect(collect(withBackupVoice(ours, backup)!, 'Hello.', controller.signal)).rejects.toThrow('aborted');
  });

  it('uses whichever there is when only one is set up', () => {
    expect(withBackupVoice(undefined, backup)).toBe(backup);
    expect(withBackupVoice(backup, undefined)).toBe(backup);
    expect(withBackupVoice(undefined, undefined)).toBeUndefined();
  });

  it('lets the live receptionist run on our voice alone, without ElevenLabs', () => {
    const base = { ANTHROPIC_API_KEY: 'a', DEEPGRAM_API_KEY: 'd' };
    expect(liveParts(base)).toBeNull();
    expect(liveParts({ ...base, ...ENV })).not.toBeNull();
    expect(liveParts({ ...base, ELEVENLABS_API_KEY: 'e' })).not.toBeNull();
  });
});
