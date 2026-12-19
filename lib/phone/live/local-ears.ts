import 'server-only';
import WebSocket from 'ws';
import { turnFromMessage } from './deepgram';
import type { Ears, EarsEvents, OpenEars } from './session';

/**
 * Our own hearing (owner, 19 Dec 2026: Faster-Whisper on the office computer).
 * The hearing service in C:\stt-engine runs Whisper on the graphics card (CUDA
 * FP16, or INT8 on the processor if the card is not there) with Silero VAD,
 * and answers a WebSocket at /listen with the same TurnInfo messages Deepgram
 * Flux sends, so turnFromMessage reads both. Reached over Tailscale Funnel.
 *
 * PHONE_EARS=local switches it on; PHONE_EARS_LOCAL_URL (wss only) and
 * PHONE_EARS_LOCAL_KEY say where. Deepgram stays behind it: withBackupEars.
 * Nothing else about the call changes.
 */

/** It opens in well under a second: past this, the computer is off or busy, and Deepgram hears. */
export const LOCAL_EARS_OPEN_TIMEOUT_MS = 1_500;
/** After a failure, Deepgram hears for this long before our own is tried again. */
export const LOCAL_EARS_REST_MS = 60_000;
/**
 * A check that our hearing is still there, this often; no answer by the next
 * check and the line is treated as dead (a broadband drop or the computer
 * sleeping can leave it open but silent for minutes), so Deepgram takes over.
 */
export const LOCAL_EARS_PING_EVERY_MS = 5_000;
/** Audio kept while switching to Deepgram mid-call (it opens in ~0.3-0.5 s): 3 s of 16 kHz PCM16. */
const SWITCH_BUFFER_BYTES = 3 * 32_000;

/**
 * When ours failed last. Shared by every call this server instance handles
 * (each call builds its own hearing), so after a failure the next calls go
 * straight to Deepgram for a minute instead of each waiting for ours first.
 */
export const localEarsRest = { until: 0 };

export type EarsSocketFactory = (url: string, key: string) => WebSocket;

const realSocket: EarsSocketFactory = (url, key) =>
  new WebSocket(url, { headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: LOCAL_EARS_OPEN_TIMEOUT_MS });

export function localEarsWanted(env: Record<string, string | undefined> = process.env): boolean {
  return (env.PHONE_EARS ?? '').trim().toLowerCase() === 'local';
}

export function localEars(
  env: Record<string, string | undefined> = process.env,
  newSocket: EarsSocketFactory = realSocket,
): OpenEars | undefined {
  const url = env.PHONE_EARS_LOCAL_URL?.trim();
  const key = env.PHONE_EARS_LOCAL_KEY?.trim();
  if (!url || !key || !url.startsWith('wss://')) return undefined;

  return (events: EarsEvents) => new Promise<Ears>((resolve, reject) => {
    const socket = newSocket(url, key);
    let open = false;
    let closedByUs = false;
    const timer = setTimeout(() => {
      reject(new Error('our hearing did not answer in time'));
      socket.terminate();
    }, LOCAL_EARS_OPEN_TIMEOUT_MS);

    let alive = true;
    let pinger: ReturnType<typeof setInterval> | undefined;
    socket.on('pong', () => {
      alive = true;
    });

    socket.on('open', () => {
      open = true;
      clearTimeout(timer);
      pinger = setInterval(() => {
        if (!alive) {
          console.warn('[phone] our hearing stopped answering');
          clearInterval(pinger);
          socket.terminate();
          return;
        }
        alive = false;
        try {
          socket.ping();
        } catch {
          // closing: the close handler reports it
        }
      }, LOCAL_EARS_PING_EVERY_MS);
      resolve({
        send: (audio) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(audio);
        },
        close: () => {
          if (closedByUs) return;
          closedByUs = true;
          try {
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'CloseStream' }));
            socket.close(1000);
          } catch {
            socket.terminate();
          }
        },
      });
    });
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      const turn = turnFromMessage(data.toString());
      if (!turn) return;
      if ('error' in turn) {
        console.error('[phone] our hearing reported an error');
        return;
      }
      events.turn(turn.kind, turn.transcript);
    });
    socket.on('error', (error) => {
      if (!open) {
        clearTimeout(timer);
        reject(error);
      }
    });
    socket.on('close', (code) => {
      clearTimeout(timer);
      clearInterval(pinger);
      if (!open) {
        reject(new Error(`our hearing closed before opening (${code})`));
        return;
      }
      events.closed(closedByUs ? null : new Error(`our hearing closed (${code})`));
    });
  });
}

/**
 * Our own hearing first, Deepgram behind it: if ours does not open, Deepgram
 * hears the call; if ours stops in the middle of a call, Deepgram takes over
 * and the call goes on. After a failure ours rests for a minute.
 */
export function withBackupEars(
  primary: OpenEars | undefined,
  backup: OpenEars | undefined,
  clock: () => number = Date.now,
  log: (what: string) => void = (what) => console.warn('[phone] hearing', what),
  rest: { until: number } = localEarsRest,
): OpenEars | undefined {
  if (!primary) return backup;
  if (!backup) return primary;

  return async (events: EarsEvents) => {
    let current: Ears | null = null;
    let finished = false;
    let switching = false;
    // A turn ours had started and not ended, and the latest words it had for it.
    let turnOpen = false;
    let lastWords = '';
    // Audio that arrives while Deepgram opens, handed to it once it is open.
    let held: Buffer[] = [];
    let heldBytes = 0;

    const switchToBackup = async (error: Error): Promise<void> => {
      rest.until = clock() + LOCAL_EARS_REST_MS;
      log('switched to Deepgram mid-call');
      switching = true;
      current = null;
      // The caller was mid-turn: end it with what ours had heard so far, so the call
      // answers that (or, with no words yet, goes back to waiting) instead of hanging.
      if (turnOpen) {
        turnOpen = false;
        events.turn('end', lastWords);
      }
      try {
        const next = await backup({
          turn: (kind, transcript) => events.turn(kind, transcript),
          closed: (lost) => events.closed(lost),
        });
        if (finished) {
          next.close();
        } else {
          for (const audio of held) next.send(audio);
          current = next;
        }
      } catch {
        events.closed(error);
      } finally {
        switching = false;
        held = [];
        heldBytes = 0;
      }
    };

    const wrapped: EarsEvents = {
      turn: (kind, transcript) => {
        if (finished) return;
        if (kind === 'start') {
          turnOpen = true;
          lastWords = '';
        } else if (kind === 'end') {
          turnOpen = false;
        } else if (transcript.trim()) {
          lastWords = transcript;
        }
        events.turn(kind, transcript);
      },
      closed: (error) => {
        if (finished || error === null) {
          events.closed(error);
          return;
        }
        void switchToBackup(error);
      },
    };

    if (clock() >= rest.until) {
      try {
        current = await primary(wrapped);
      } catch {
        rest.until = clock() + LOCAL_EARS_REST_MS;
        log('ours did not open: Deepgram hears this call');
      }
    }
    if (!current && !switching) current = await backup(events);

    return {
      send: (audio) => {
        if (current) {
          current.send(audio);
        } else if (switching && heldBytes + audio.length <= SWITCH_BUFFER_BYTES) {
          held.push(audio);
          heldBytes += audio.length;
        }
      },
      close: () => {
        finished = true;
        current?.close();
      },
    };
  };
}
