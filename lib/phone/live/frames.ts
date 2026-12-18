/**
 * Vonage takes the call's audio over the WebSocket as 16-bit, 16 kHz mono PCM
 * in 20 ms frames (640 bytes). Every message must be a whole number of frames
 * (a part frame at the end is dropped), and one message may carry at most
 * 3072 frames. The voice's audio arrives in pieces of any size: this cuts it
 * into messages Vonage will play.
 */

export const FRAME_BYTES = 640;
/** Frames per message: well under Vonage's 3072, so playback can start early. */
const FRAMES_PER_MESSAGE = 50;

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
  if (match) return match.index + 1;
  if (text.length > 160) {
    const comma = text.lastIndexOf(', ');
    if (comma > 40) return comma + 1;
  }
  return -1;
}
