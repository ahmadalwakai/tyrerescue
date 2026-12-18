import 'server-only';
import WebSocket from 'ws';
import type { Ears, EarsEvents, OpenEars, TurnKind } from './session';

/**
 * Hearing the caller: Deepgram Flux, a speech model made for voice agents. It
 * says when the caller starts talking and when they have finished their turn
 * (not just paused), which is what lets the receptionist answer quickly
 * without cutting in. DEEPGRAM_API_KEY switches it on.
 */

const LISTEN_URL = 'wss://api.deepgram.com/v2/listen';
const OPEN_TIMEOUT_MS = 5_000;

/**
 * Words a caller is likely to say that a general model may mishear. Not "M8": in
 * Glasgow "mate" sounds just like it, and boosting it turned "Hi, mate" into "Hi, M8"
 * on a test call. Claude checks a motorway with the caller anyway.
 */
const KEY_TERMS = [
  'Tyre Rescue', 'tyre', 'tyres', 'puncture', 'flat tyre', 'alloy', 'run flat', 'locking wheel nut', 'spare wheel',
  'hard shoulder', 'motorway', 'junction', 'M74', 'M77', 'M80', 'M9', 'M90', 'Glasgow', 'Edinburgh', 'postcode',
];

const EVENTS: Record<string, TurnKind | undefined> = {
  StartOfTurn: 'start',
  Update: 'update',
  EagerEndOfTurn: 'eager',
  TurnResumed: 'resumed',
  EndOfTurn: 'end',
};

export function deepgramUrl(): string {
  const url = new URL(LISTEN_URL);
  url.searchParams.set('model', 'flux-general-en');
  url.searchParams.set('encoding', 'linear16');
  url.searchParams.set('sample_rate', '16000');
  // How sure it must be that they've finished, and the longest it waits once they stop.
  // 0.7 and 3 s cut callers off when they paused mid-sentence ("My name is…").
  url.searchParams.set('eot_threshold', '0.8');
  url.searchParams.set('eot_timeout_ms', '4000');
  // Earlier and less sure: Claude starts on the reply then, so it is ready when the turn ends
  // (the transcript then is exactly the same); TurnResumed if they carry on after all.
  url.searchParams.set('eager_eot_threshold', '0.6');
  for (const term of KEY_TERMS) url.searchParams.append('keyterm', term);
  return url.toString();
}

/** One Deepgram message, as a turn event (null: not one we act on). */
export function turnFromMessage(raw: string): { kind: TurnKind; transcript: string } | { error: string } | null {
  let message: { type?: unknown; event?: unknown; transcript?: unknown; description?: unknown };
  try {
    message = JSON.parse(raw) as typeof message;
  } catch {
    return null;
  }
  if (message.type === 'Error') return { error: typeof message.description === 'string' ? message.description : 'unknown' };
  if (message.type !== 'TurnInfo' || typeof message.event !== 'string') return null;
  const kind = EVENTS[message.event];
  if (!kind) return null;
  return { kind, transcript: typeof message.transcript === 'string' ? message.transcript : '' };
}

export function deepgramEars(env: Record<string, string | undefined> = process.env): OpenEars | undefined {
  const key = env.DEEPGRAM_API_KEY?.trim();
  if (!key) return undefined;

  return (events: EarsEvents) => new Promise<Ears>((resolve, reject) => {
    const socket = new WebSocket(deepgramUrl(), { headers: { Authorization: `Token ${key}` } });
    let open = false;
    let closedByUs = false;
    const timer = setTimeout(() => {
      reject(new Error('Deepgram did not answer in time'));
      socket.terminate();
    }, OPEN_TIMEOUT_MS);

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
        console.error('[phone] live hearing error', turn.error);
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
        reject(new Error(`Deepgram closed before opening (${code})`));
        return;
      }
      events.closed(closedByUs ? null : new Error(`Deepgram closed (${code})`));
    });
  });
}
