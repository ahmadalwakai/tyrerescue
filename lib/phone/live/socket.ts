import 'server-only';
import type { WebSocket, WebSocketData } from '@vercel/functions';
import { callerReach, isUkMobile } from '../assistant';
import { verifyVonageSocket } from '../auth';
import { isOurWebhookQuery, type PhoneConfig } from '../config';
import { liveRecord, liveTeam, type FlowDeps } from '../flow';
import * as store from '../store';
import { claudeLiveBrain } from './claude-live';
import { deepgramEars } from './deepgram';
import { elevenLabsVoice } from './elevenlabs';
import { googleVoice } from './google-voice';
import { localEars, localEarsWanted, withBackupEars } from './local-ears';
import { localVoice, withBackupVoice } from './local-voice';
import { liveLookups } from './lookups';
import { LiveCall, type LiveBrain, type LiveCaller, type OpenEars, type Speak } from './session';

/** What the live receptionist needs besides the call flow: hearing, a voice and Claude. */
export interface LiveParts {
  ears: OpenEars;
  speak: Speak;
  brain: LiveBrain;
}

/**
 * The live receptionist is set up when all three keys are, unless PHONE_AI_LIVE
 * switches it off (the turn-based receptionist answers instead).
 */
export function liveParts(env: Record<string, string | undefined> = process.env): LiveParts | null {
  if (/^(off|false|0|no|disabled)$/i.test(env.PHONE_AI_LIVE?.trim() ?? '')) return null;
  // Our own hearing on the office computer only when PHONE_EARS=local, Deepgram behind it.
  const deepgram = deepgramEars(env);
  const ears = localEarsWanted(env) ? withBackupEars(localEars(env), deepgram) : deepgram;
  // Google's voice first (the owner's pick), else our own on the office computer; ElevenLabs behind it.
  const speak = withBackupVoice(googleVoice(env) ?? localVoice(env), elevenLabsVoice(env));
  const brain = claudeLiveBrain(env);
  return ears && speak && brain ? { ears, speak, brain } : null;
}

/**
 * Whether Vonage may open the live socket for this call: our signed URL, a
 * token Vonage signed, and a caller waiting for the receptionist with nothing
 * kept yet. Returns the call, or the HTTP status to refuse with.
 */
export async function checkLiveSocket(
  config: Pick<PhoneConfig, 'signatureSecret' | 'applicationId'>,
  request: Request,
): Promise<{ callId: string; caller: LiveCaller } | { status: number }> {
  if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') return { status: 426 };
  const query = Object.fromEntries(new URL(request.url).searchParams.entries());
  if (!query.call || !query.sig || !isOurWebhookQuery(config, 'live', query)) return { status: 401 };
  if ((await verifyVonageSocket(config, request.headers.get('authorization'))) !== 'ok') return { status: 401 };
  const call = await store.findCall(query.call);
  if (!call || call.ended || call.direction !== 'inbound' || call.status !== 'voicemail') return { status: 409 };
  const state = await store.receptionistState(call.id);
  if (!state || state.transcript !== null || state.status !== null) return { status: 409 };
  return { callId: call.id, caller: { department: call.department, textable: isUkMobile(call.from), reach: callerReach(call.from) } };
}

function asBuffer(data: WebSocketData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Runs one call's conversation on Vonage's socket until either side closes it. */
export function runLiveCall(socket: WebSocket, deps: FlowDeps, callId: string, parts: LiveParts, caller?: LiveCaller): LiveCall {
  const call = new LiveCall({
    ...parts,
    caller,
    record: liveRecord(deps, callId),
    lookups: liveLookups(callId),
    team: liveTeam(deps, callId),
    line: {
      audio: (frames) => {
        if (socket.readyState === socket.OPEN) socket.send(frames, { binary: true });
      },
      command: (message) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      },
      close: (code, reason) => socket.close(code, reason),
    },
    log: (what, details) => console.info('[phone] live receptionist', what, details ? JSON.stringify(details) : ''),
  });
  socket.on('message', (data: WebSocketData, isBinary: boolean) => {
    if (isBinary) call.audio(asBuffer(data));
    else call.message(asBuffer(data).toString('utf8'));
  });
  socket.on('close', () => call.lineClosed());
  socket.on('error', (error: Error) => console.error('[phone] live receptionist socket error', error.message));
  return call;
}
