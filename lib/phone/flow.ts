import type { AdminOpsPushInput } from '@/lib/notifications/admin-ops-push';
import { PANEL_USER, formatUkNumber, isDiallableUkNumber, normaliseUkNumber, webhookUrl, type PhoneConfig } from './config';
import {
  agentJoinNcco, alreadyTakenNcco, callerWaitNcco, dialOutNcco, mobileWhisperNcco, rejectedDialNcco,
  voicemailNcco, type Ncco,
} from './ncco';
import * as store from './store';
import type { VoiceApi } from './vonage-api';

/**
 * What happens on each webhook from Vonage. The routes check the signature
 * and hand over here; everything Vonage-facing goes through `api`, so tests
 * can play the whole call through against a real database.
 */

export interface FlowDeps {
  config: PhoneConfig;
  api: VoiceApi;
  push: (input: AdminOpsPushInput) => Promise<unknown>;
  /** Runs work after the response has gone (next/server `after` in production). */
  defer: (task: () => Promise<void>) => void;
}

type Body = Record<string, unknown>;
type Query = Record<string, string | undefined>;

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

function logFailure(what: string, error: unknown): void {
  console.error(`[phone] ${what} failed`, error instanceof Error ? error.message : 'unknown error');
}

function callerLabel(number: string | null): string {
  return normaliseUkNumber(number) ? formatUkNumber(normaliseUkNumber(number)) : 'A withheld number';
}

// ---------------------------------------------------------------------------
// The answer webhook: a call has reached our number, or the panel is dialling.

export async function handleAnswer(deps: FlowDeps, body: Body): Promise<Ncco> {
  const legUuid = str(body.uuid);
  if (!legUuid) return [];
  const customData = (body.custom_data && typeof body.custom_data === 'object' ? body.custom_data : {}) as Body;
  if (str(body.from_user) === PANEL_USER || customData.origin === 'panel') return dialFromPanel(deps, body, legUuid);
  return answerInbound(deps, body, legUuid);
}

async function answerInbound(deps: FlowDeps, body: Body, legUuid: string): Promise<Ncco> {
  const { config } = deps;
  const call = await store.createCall({
    direction: 'inbound',
    callerLegUuid: legUuid,
    conversationUuid: str(body.conversation_uuid),
    from: str(body.from),
    to: str(body.to),
  });
  // A repeated answer webhook must not ring everyone a second time.
  if (!call.inserted) return callerWaitNcco(config, call.id);

  const ringing = config.staff.filter((member) => member.rings);
  const slots: store.LegSlot[] = [
    { slot: 'panel', kind: 'panel' },
    ...ringing.map((member) => ({ slot: `mobile:${member.id}`, kind: 'mobile' as const, staffId: member.id })),
  ];
  // Saved before anything rings, so the voicemail check counts every leg.
  await store.addLegSlots(call.id, slots);
  const from = str(body.from);

  deps.defer(async () => {
    await Promise.all(slots.map(async (slot) => {
      try {
        const member = ringing.find((item) => item.id === slot.staffId);
        const uuid = slot.kind === 'panel'
          ? await deps.api.createCall({
            to: [{ type: 'app', user: PANEL_USER }],
            from: { type: 'phone', number: config.number },
            answer_url: [webhookUrl(config, 'leg-answer', { call: call.id, slot: slot.slot })],
            event_url: [webhookUrl(config, 'event', { call: call.id, slot: slot.slot, kind: slot.kind })],
            ringing_timer: config.ringSeconds,
          })
          : await deps.api.createCall({
            to: [{ type: 'phone', number: member!.number }],
            from: { type: 'phone', number: config.number },
            ncco: mobileWhisperNcco(config, call.id, member!.id, from, 'ring'),
            event_url: [webhookUrl(config, 'event', { call: call.id, slot: slot.slot, kind: slot.kind, staff: member!.id })],
            ringing_timer: config.ringSeconds,
          });
        await store.setLegUuid(call.id, slot.slot, uuid);
      } catch (error) {
        logFailure(`ringing ${slot.kind}`, error);
        await store.markLegFailed(call.id, slot.slot);
        await sendToVoicemailIfUnanswered(deps, call.id);
      }
    }));
  });

  return callerWaitNcco(config, call.id);
}

async function dialFromPanel(deps: FlowDeps, body: Body, legUuid: string): Promise<Ncco> {
  const to = normaliseUkNumber(str(body.to));
  if (!to || !isDiallableUkNumber(to)) return rejectedDialNcco();
  const call = await store.createCall({
    direction: 'outbound',
    callerLegUuid: legUuid,
    conversationUuid: str(body.conversation_uuid),
    from: deps.config.number,
    to,
  });
  await store.addLegSlots(call.id, [{ slot: 'callee', kind: 'callee' }]);
  return dialOutNcco(deps.config, call.id, to);
}

// ---------------------------------------------------------------------------
// The panel picked up: first to answer takes the call.

export async function handleLegAnswer(deps: FlowDeps, query: Query): Promise<Ncco> {
  const callId = query.call ?? '';
  const slot = query.slot ?? '';
  if (slot !== 'panel') return alreadyTakenNcco();
  return takeCall(deps, callId, slot, 'Office (panel)');
}

async function takeCall(deps: FlowDeps, callId: string, slot: string, answeredBy: string): Promise<Ncco> {
  if (!(await store.findCall(callId))) return alreadyTakenNcco();
  if (!(await store.claimCall(callId, slot, answeredBy))) return alreadyTakenNcco();
  deps.defer(() => hangUpOtherLegs(deps, callId, slot));
  return agentJoinNcco(callId);
}

// ---------------------------------------------------------------------------
// A staff mobile pressed a key after hearing who is calling.

export async function handleInput(deps: FlowDeps, query: Query, body: Body): Promise<Ncco> {
  const callId = query.call ?? '';
  const staffId = query.staff ?? '';
  const member = deps.config.staff.find((item) => item.id === staffId);
  const dtmf = (body.dtmf && typeof body.dtmf === 'object' ? body.dtmf : {}) as Body;
  // No key, or another key: the leg ends here, and a mobile voicemail never takes the call.
  if (!member || str(dtmf.digits) !== '1') return [];

  if (query.mode === 'transfer') {
    const call = await store.findCall(callId);
    if (!call || call.ended || call.status !== 'answered') return alreadyTakenNcco();
    return agentJoinNcco(callId);
  }
  return takeCall(deps, callId, `mobile:${member.id}`, member.label);
}

// ---------------------------------------------------------------------------
// Call events: legs ringing, answering, ending.

export async function handleEvent(deps: FlowDeps, query: Query, body: Body): Promise<void> {
  const status = str(body.status);
  if (!status) return;
  const uuid = str(body.uuid);
  const kind = query.kind as store.LegKind | undefined;

  if (query.call && query.slot && kind && store.LEG_KINDS.includes(kind)) {
    await legEvent(deps, { callId: query.call, slot: query.slot, kind, staffId: query.staff ?? null }, uuid, status, body);
    return;
  }

  // The application's own events: the customer's leg, or the panel's leg when it dials.
  if (!uuid || !store.TERMINAL_LEG_STATUSES.has(status)) return;
  const call = await store.findCallByCallerLeg(uuid);
  if (!call) return;
  const finished = await store.finishCall(call.id, { duration: body.duration, price: body.price });
  if (!finished) return;
  await hangUpOpenLegs(deps, call.id);
  if (call.direction === 'inbound' && finished.previousStatus === 'ringing') {
    await deps.push({
      kind: 'phone_missed',
      title: 'Missed call',
      body: `${callerLabel(call.from)} hung up after ${finished.secondsRinging}s, before anyone answered.`,
      data: { callId: call.id },
    });
  }
}

async function legEvent(
  deps: FlowDeps,
  leg: { callId: string; slot: string; kind: store.LegKind; staffId: string | null },
  uuid: string | null,
  status: string,
  body: Body,
): Promise<void> {
  const result = await store.recordLegEvent({
    ...leg, legUuid: uuid, status, duration: body.duration, price: body.price,
  });
  if (!result) return;

  if (leg.kind === 'callee') {
    if (status === 'answered') await store.markOutboundAnswered(leg.callId);
    return;
  }

  if (store.TERMINAL_LEG_STATUSES.has(status)) {
    if (result.callStatus === 'ringing') {
      await sendToVoicemailIfUnanswered(deps, leg.callId);
    } else if (result.callStatus === 'answered' && !(await store.hasOpenAgentLegs(leg.callId))) {
      // The last of ours has hung up: end the customer's leg as well.
      await hangUpCaller(deps, leg.callId);
    }
    return;
  }

  // A leg still ringing after the call was taken by someone else, or ended.
  const lateRing = result.callStatus !== 'ringing' && leg.kind !== 'transfer' && result.answeredSlot !== leg.slot;
  if (uuid && !result.legEnded && (result.callEnded || lateRing)) {
    await deps.api.hangup(uuid).catch((error) => logFailure('hanging up a late leg', error));
  }
}

async function sendToVoicemailIfUnanswered(deps: FlowDeps, callId: string): Promise<void> {
  const voicemail = await store.startVoicemailIfUnanswered(callId);
  if (!voicemail) return;
  try {
    await deps.api.transfer(voicemail.callerLegUuid, voicemailNcco(deps.config, callId));
  } catch (error) {
    // The caller hung up in the same moment; the call ends as missed.
    logFailure('sending the caller to voicemail', error);
  }
  await deps.push({
    kind: 'phone_missed',
    title: 'Missed call',
    body: `${callerLabel(voicemail.from)}: nobody answered, sent to voicemail.`,
    data: { callId },
  });
}

async function hangUpCaller(deps: FlowDeps, callId: string): Promise<void> {
  const call = await store.findCall(callId);
  if (!call || call.ended) return;
  await deps.api.hangup(call.callerLegUuid).catch((error) => logFailure('ending the caller leg', error));
}

async function hangUpOtherLegs(deps: FlowDeps, callId: string, keepSlot: string): Promise<void> {
  const legs = (await store.openLegs(callId)).filter((leg) => leg.slot !== keepSlot && leg.kind !== 'transfer');
  await Promise.all(legs.map((leg) => (leg.legUuid
    ? deps.api.hangup(leg.legUuid).catch((error) => logFailure('stopping a ringing leg', error))
    : Promise.resolve())));
}

async function hangUpOpenLegs(deps: FlowDeps, callId: string): Promise<void> {
  const legs = await store.openLegs(callId);
  await Promise.all(legs.map((leg) => (leg.legUuid
    ? deps.api.hangup(leg.legUuid).catch((error) => logFailure('ending a leg', error))
    : Promise.resolve())));
}

// ---------------------------------------------------------------------------
// Voicemail: the recording, then its transcript.

function secondsBetween(start: unknown, end: unknown): number | null {
  const from = Date.parse(String(start ?? ''));
  const to = Date.parse(String(end ?? ''));
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? Math.round((to - from) / 1000) : null;
}

export async function handleRecording(deps: FlowDeps, query: Query, body: Body): Promise<void> {
  const call = await store.findCall(query.call ?? '');
  const url = str(body.recording_url);
  if (!call || !url) return;
  await store.saveVoicemailRecording(call.id, url, secondsBetween(body.start_time, body.end_time));
}

/** The sentences of a Vonage transcription file, as one paragraph. */
export function transcriptText(file: unknown): string | null {
  const channels = (file as { channels?: unknown })?.channels;
  if (!Array.isArray(channels)) return null;
  const sentences: string[] = [];
  for (const channel of channels) {
    const transcript = (channel as { transcript?: unknown })?.transcript;
    if (!Array.isArray(transcript)) continue;
    for (const part of transcript) {
      const sentence = str((part as { sentence?: unknown })?.sentence);
      if (sentence) sentences.push(sentence);
    }
  }
  const text = sentences.join(' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 4000) : null;
}

export async function handleTranscription(deps: FlowDeps, query: Query, body: Body): Promise<void> {
  const call = await store.findCall(query.call ?? '');
  if (!call) return;
  const url = str(body.transcription_url);
  let text: string | null = null;
  let status = str(body.status) ?? 'unknown';
  if (url) {
    try {
      text = transcriptText(await (await deps.api.fetchFile(url)).json());
    } catch (error) {
      logFailure('reading the transcript', error);
      status = 'download_failed';
    }
  }
  await store.saveVoicemailTranscript(call.id, status, text);
  await deps.push({
    kind: 'phone_voicemail',
    title: `Voicemail from ${callerLabel(call.from)}`,
    body: text ? `"${text}"` : 'No transcript. Listen to it in the admin panel, Phone.',
    data: { callId: call.id },
  });
}

// ---------------------------------------------------------------------------
// From the panel: pass the call on to a staff mobile.

export class TransferError extends Error {}

export async function transferToStaff(deps: FlowDeps, callId: string, staffId: string): Promise<void> {
  const member = deps.config.staff.find((item) => item.id === staffId);
  if (!member) throw new TransferError('Unknown staff member.');
  const call = await store.findCall(callId);
  if (!call || call.ended || call.status !== 'answered') throw new TransferError('That call is not in progress.');
  const slot = `transfer:${member.id}:${Date.now()}`;
  await store.addLegSlots(callId, [{ slot, kind: 'transfer', staffId: member.id }]);
  try {
    const uuid = await deps.api.createCall({
      to: [{ type: 'phone', number: member.number }],
      from: { type: 'phone', number: deps.config.number },
      ncco: mobileWhisperNcco(deps.config, callId, member.id, call.from, 'transfer'),
      event_url: [webhookUrl(deps.config, 'event', { call: callId, slot, kind: 'transfer', staff: member.id })],
      ringing_timer: 30,
    });
    await store.setLegUuid(callId, slot, uuid);
  } catch (error) {
    await store.markLegFailed(callId, slot);
    throw error;
  }
}
