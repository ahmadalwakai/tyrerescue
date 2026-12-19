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

    socket.on('open', () => {
      open = true;
      clearTimeout(timer);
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
): OpenEars | undefined {
  if (!primary) return backup;
  if (!backup) return primary;
  let restUntil = 0;

  return async (events: EarsEvents) => {
    let current: Ears | null = null;
    let finished = false;
    let switching = false;

    const switchToBackup = async (error: Error): Promise<void> => {
      restUntil = clock() + LOCAL_EARS_REST_MS;
      log('switched to Deepgram mid-call');
      switching = true;
      current = null;
      try {
        const next = await backup({
          turn: (kind, transcript) => events.turn(kind, transcript),
          closed: (lost) => events.closed(lost),
        });
        if (finished) next.close();
        else current = next;
      } catch {
        events.closed(error);
      } finally {
        switching = false;
      }
    };

    const wrapped: EarsEvents = {
      turn: (kind, transcript) => {
        if (!finished) events.turn(kind, transcript);
      },
      closed: (error) => {
        if (finished || error === null) {
          events.closed(error);
          return;
        }
        void switchToBackup(error);
      },
    };

    if (clock() >= restUntil) {
      try {
        current = await primary(wrapped);
      } catch {
        restUntil = clock() + LOCAL_EARS_REST_MS;
        log('ours did not open: Deepgram hears this call');
      }
    }
    if (!current && !switching) current = await backup(events);

    return {
      send: (audio) => current?.send(audio),
      close: () => {
        finished = true;
        current?.close();
      },
    };
  };
}
