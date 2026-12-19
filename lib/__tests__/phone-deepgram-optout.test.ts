import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { deepgramEars, deepgramUrl, isRefusedSetting } from '@/lib/phone/live/deepgram';

/** A stand-in for the ws socket: it either opens or fails the way ws reports a refused upgrade. */
class FakeSocket extends EventEmitter {
  readyState = 0;
  sent: unknown[] = [];
  constructor(private readonly outcome: 'open' | { status: number }) {
    super();
    setTimeout(() => {
      if (this.outcome === 'open') {
        this.readyState = 1;
        this.emit('open');
      } else {
        this.emit('error', new Error(`Unexpected server response: ${this.outcome.status}`));
        this.emit('close', 1006);
      }
    }, 0);
  }
  send(data: unknown) { this.sent.push(data); }
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
}

const events = { turn: () => {}, closed: () => {} };

afterEach(() => vi.restoreAllMocks());

describe('Deepgram model-improvement opt-out', () => {
  it('asks Deepgram not to keep the call audio, unless told not to ask', () => {
    expect(new URL(deepgramUrl()).searchParams.get('mip_opt_out')).toBe('true');
    expect(new URL(deepgramUrl({ optOut: false })).searchParams.has('mip_opt_out')).toBe(false);
  });

  it('knows a refused setting (HTTP 400) from other failures', () => {
    expect(isRefusedSetting(new Error('Unexpected server response: 400'))).toBe(true);
    expect(isRefusedSetting(new Error('Unexpected server response: 401'))).toBe(false);
    expect(isRefusedSetting(new Error('Unexpected server response: 4000'))).toBe(false);
    expect(isRefusedSetting('Unexpected server response: 400')).toBe(false);
  });

  it('opens with the opt-out when Deepgram accepts it', async () => {
    const urls: string[] = [];
    const open = deepgramEars({ DEEPGRAM_API_KEY: 'dg' }, (url) => {
      urls.push(url);
      return new FakeSocket('open') as unknown as WebSocket;
    })!;
    await expect(open(events)).resolves.toBeTruthy();
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]).searchParams.get('mip_opt_out')).toBe('true');
  });

  it('still hears the caller if Deepgram refuses the opt-out, and says so in the log', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const urls: string[] = [];
    const open = deepgramEars({ DEEPGRAM_API_KEY: 'dg' }, (url) => {
      urls.push(url);
      return new FakeSocket(urls.length === 1 ? { status: 400 } : 'open') as unknown as WebSocket;
    })!;
    await expect(open(events)).resolves.toBeTruthy();
    expect(urls).toHaveLength(2);
    expect(new URL(urls[0]).searchParams.get('mip_opt_out')).toBe('true');
    expect(new URL(urls[1]).searchParams.has('mip_opt_out')).toBe(false);
    expect(logged).toHaveBeenCalledWith('[phone] Deepgram refused mip_opt_out; listening without it');
  });

  it('does not retry other failures, such as a bad key', async () => {
    const urls: string[] = [];
    const open = deepgramEars({ DEEPGRAM_API_KEY: 'dg' }, (url) => {
      urls.push(url);
      return new FakeSocket({ status: 401 }) as unknown as WebSocket;
    })!;
    await expect(open(events)).rejects.toThrow('Unexpected server response: 401');
    expect(urls).toHaveLength(1);
  });
});
