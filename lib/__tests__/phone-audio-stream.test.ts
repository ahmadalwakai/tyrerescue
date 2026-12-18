import { describe, expect, it } from 'vitest';
import { MAX_AUDIO_CHUNK, audioFileResponse, voicemailAudioResponse } from '@/lib/phone/voicemail-audio';

const byteAt = (index: number) => (index * 7) % 251;

/** A file as Vonage streams it: `size` bytes in chunks of `chunk`, counting how far it was read. */
function vonageFile(size: number, { chunk = 1000, length = true, endEarlyAt = Infinity } = {}) {
  const read = { bytes: 0, cancelled: false };
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= Math.min(size, endEarlyAt)) {
        controller.close();
        return;
      }
      const n = Math.min(chunk, size - sent, endEarlyAt - sent);
      controller.enqueue(Uint8Array.from({ length: n }, (_, index) => byteAt(sent + index)));
      sent += n;
      read.bytes = sent;
    },
    cancel() {
      read.cancelled = true;
    },
  }, { highWaterMark: 0 });
  const headers: Record<string, string> = { 'Content-Type': 'audio/mpeg' };
  if (length) headers['Content-Length'] = String(size);
  return { file: new Response(body, { headers }), read };
}

const expected = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, index) => byteAt(start + index));

describe('passing a call recording on from Vonage', () => {
  it('answers the player probe with two bytes, without downloading the call', async () => {
    const { file, read } = vonageFile(20_000_000);
    const response = await audioFileResponse(file, 'bytes=0-1');
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-1/20000000');
    expect(response.headers.get('Content-Length')).toBe('2');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(expected(0, 1));
    expect(read.bytes).toBeLessThanOrEqual(1000);
    expect(read.cancelled).toBe(true);
  });

  it('serves a range across chunks exactly, and stops reading after it', async () => {
    const { file, read } = vonageFile(50_000, { chunk: 1000 });
    const response = await audioFileResponse(file, 'bytes=2500-7499');
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 2500-7499/50000');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(expected(2500, 7499));
    expect(read.bytes).toBe(8000);
    expect(read.cancelled).toBe(true);
  });

  it('gives at most 4 MB an answer, for the player to ask on', async () => {
    const size = 10 * 1024 * 1024;
    const { file } = vonageFile(size, { chunk: 64 * 1024 });
    const response = await audioFileResponse(file, 'bytes=1000-');
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe(`bytes 1000-${1000 + MAX_AUDIO_CHUNK - 1}/${size}`);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.length).toBe(MAX_AUDIO_CHUNK);
    expect(body[0]).toBe(byteAt(1000));
    expect(body[body.length - 1]).toBe(byteAt(1000 + MAX_AUDIO_CHUNK - 1));
    // The end of the file, asked for on its own.
    const tail = await audioFileResponse(vonageFile(size, { chunk: 64 * 1024 }).file, 'bytes=-100');
    expect(tail.headers.get('Content-Range')).toBe(`bytes ${size - 100}-${size - 1}/${size}`);
    expect([...new Uint8Array(await tail.arrayBuffer())]).toEqual(expected(size - 100, size - 1));
  });

  it('streams the whole file when no range is asked for', async () => {
    const { file } = vonageFile(5000);
    const response = await audioFileResponse(file, null);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Length')).toBe('5000');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(expected(0, 4999));
  });

  it('sends only headers for HEAD, and says so for a range past the end', async () => {
    const head = vonageFile(5000);
    const response = await audioFileResponse(head.file, 'bytes=0-1', true);
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Length')).toBe('2');
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect(head.read.cancelled).toBe(true);
    const past = vonageFile(5000);
    const refused = await audioFileResponse(past.file, 'bytes=5000-');
    expect(refused.status).toBe(416);
    expect(refused.headers.get('Content-Range')).toBe('bytes */5000');
    expect(past.read.cancelled).toBe(true);
  });

  it('reads the file whole first when Vonage does not say its size', async () => {
    const { file } = vonageFile(3000, { length: false });
    const response = await audioFileResponse(file, 'bytes=100-199');
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 100-199/3000');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(expected(100, 199));
  });

  it('fails the answer rather than hand over a cut file', async () => {
    const { file } = vonageFile(10_000, { endEarlyAt: 4000 });
    const response = await audioFileResponse(file, 'bytes=3000-8999');
    expect(response.status).toBe(206);
    await expect(response.arrayBuffer()).rejects.toThrow();
  });
});

describe('a voicemail held whole', () => {
  it('also gives at most 4 MB an answer', async () => {
    const bytes = new Uint8Array(MAX_AUDIO_CHUNK + 5000);
    const response = voicemailAudioResponse(bytes, 'audio/mpeg', 'bytes=0-');
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe(`bytes 0-${MAX_AUDIO_CHUNK - 1}/${bytes.length}`);
    expect(response.headers.get('Content-Length')).toBe(String(MAX_AUDIO_CHUNK));
  });
});
