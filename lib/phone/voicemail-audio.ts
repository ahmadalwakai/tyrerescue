/**
 * Serving a voicemail to the iPhone app. The app's player (AVPlayer, through
 * expo-audio) asks for byte ranges, starting with "bytes=0-1" to learn the
 * size, so the file is served in the ranges it asks for, not only whole.
 */

const CALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A call id as the database writes it; anything else has no voicemail. */
export function isCallId(value: string): boolean {
  return CALL_ID.test(value);
}

/**
 * The bytes asked for; null for the whole file (no range, or one this does not
 * read: several ranges, bad syntax); 'unsatisfiable' for one range wholly past the end.
 */
export function requestedRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header || size <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return null;
  let start: number;
  let end: number;
  if (!startRaw) {
    // "bytes=-500": the last 500 bytes; "bytes=-0" asks for none.
    const suffix = Number.parseInt(endRaw, 10);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number.parseInt(startRaw, 10);
    end = endRaw ? Number.parseInt(endRaw, 10) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) return null;
  if (start >= size) return 'unsatisfiable';
  if (end < start) return null; // "bytes=5-2" is not a range
  return { start, end: Math.min(end, size - 1) };
}

/** Vonage records voicemail as MP3; anything not labelled as audio is played as that. */
export function voicemailContentType(header: string | null): string {
  return header && /^audio\/[\w.+-]+$/i.test(header.split(';')[0].trim()) ? header.split(';')[0].trim() : 'audio/mpeg';
}

/** The recording, whole or the range asked for, never cached on the way. */
export function voicemailAudioResponse(bytes: Uint8Array<ArrayBuffer>, contentType: string, rangeHeader: string | null, head = false): Response {
  const range = requestedRange(rangeHeader, bytes.length);
  const headers: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
    'Cache-Control': 'private, no-store',
  };
  if (range === 'unsatisfiable') {
    // The player's idea of the size is wrong: say what it is, send nothing.
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${bytes.length}` } });
  }
  if (range) {
    const chunk = bytes.subarray(range.start, range.end + 1);
    return new Response(head ? null : chunk, {
      status: 206,
      headers: { ...headers, 'Content-Length': String(chunk.length), 'Content-Range': `bytes ${range.start}-${range.end}/${bytes.length}` },
    });
  }
  return new Response(head ? null : bytes, { status: 200, headers: { ...headers, 'Content-Length': String(bytes.length) } });
}
