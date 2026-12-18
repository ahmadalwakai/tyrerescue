/**
 * Vonage takes the call's audio over the WebSocket as 16-bit, 16 kHz mono PCM,
 * one 20 ms frame (640 bytes) per message, and buffers up to 3072 messages
 * (about a minute). The voice's audio arrives in pieces of any size: this cuts
 * it into frames, the last one padded with silence.
 */

export const FRAME_BYTES = 640;
/** One frame per message, as Vonage plays it. */
const FRAMES_PER_MESSAGE = 1;

export class FrameBuffer {
  private rest: Buffer = Buffer.alloc(0);

  /** Adds audio; returns the messages now ready, each a whole number of frames. */
  push(chunk: Uint8Array): Buffer[] {
    if (chunk.length === 0) return [];
    const all = this.rest.length > 0 ? Buffer.concat([this.rest, Buffer.from(chunk)]) : Buffer.from(chunk);
    const whole = all.length - (all.length % FRAME_BYTES);
    this.rest = Buffer.from(all.subarray(whole));
    const messages: Buffer[] = [];
    const step = FRAME_BYTES * FRAMES_PER_MESSAGE;
    for (let start = 0; start < whole; start += step) {
      messages.push(Buffer.from(all.subarray(start, Math.min(start + step, whole))));
    }
    return messages;
  }

  /** The audio left over, padded with silence to a whole frame; null when there is none. */
  flush(): Buffer | null {
    if (this.rest.length === 0) return null;
    const frame = Buffer.alloc(FRAME_BYTES);
    this.rest.copy(frame);
    this.rest = Buffer.alloc(0);
    return frame;
  }
}

/**
 * Where the first whole sentence in `text` ends (just after its full stop,
 * question or exclamation mark), or -1 while it is still being written. A
 * very long run with no stop is cut at its last comma, so speech can start.
 */
export function sentenceEnd(text: string): number {
  const match = /[.!?](?=\s)/.exec(text);
  // The words before a lookup end with a new line, stop or no stop.
  const newline = text.indexOf('\n');
  if (match && (newline < 0 || match.index < newline)) return match.index + 1;
  if (newline >= 0) return newline + 1;
  if (text.length > 160) {
    const comma = text.lastIndexOf(', ');
    if (comma > 40 && !NUMBERISH.test(text)) return comma + 1;
  }
  return -1;
}

/**
 * A number, a unit or a pound in a sentence: it is never cut at a comma, so
 * the check for prices and times always sees it whole ("about sixty, maybe
 * sixty-five pounds").
 */
const NUMBERISH = /\d|£|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|half|quarter|couple|few|pounds?|quid|minutes?|mins?|hours?)\b/i;

/** The first piece of a reply comes sooner: a comma once there are a few words is enough to start speaking. */
export const FIRST_PIECE_MIN_CHARS = 24;

/** Where the first piece of a reply can end: a whole sentence, or a comma after a few words. */
export function firstPieceEnd(text: string): number {
  const end = sentenceEnd(text);
  if (end >= 0) return end;
  const comma = text.indexOf(', ', FIRST_PIECE_MIN_CHARS);
  return comma >= 0 && !NUMBERISH.test(text) ? comma + 1 : -1;
}
