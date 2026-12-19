import type { AdminOpsPushInput } from '@/lib/notifications/admin-ops-push';
import {
  assistantMode, assistantTakesUnanswered, callerReach, heardSpeech, receptionistAnswersFirst, type CallerReach, isFromAbroad, isUkMobile, spokenName, type AssistantLinkSender,
} from './assistant';
import { staffUserId } from './auth';
import { PANEL_USER, formatUkNumber, isDiallableUkNumber, isVonageApiUrl, normaliseUkNumber, webhookUrl, type PhoneConfig } from './config';
import {
  ASSISTANT_STEPS, assistantGoodbyeNcco, assistantNameNcco, assistantProblemAgainNcco, assistantStartNcco,
  type AssistantStep,
  RECEPTIONIST_STEPS, receptionistAgainNcco, receptionistGoodbyeNcco, receptionistReplyNcco, receptionistStartNcco,
  type ReceptionistStep,
  liveStartNcco,
  DEPARTMENT_LABELS, MENU_WAIT_SECONDS, agentJoinNcco, alreadyTakenNcco, callIdFromConversationName, callOverNcco, callerWaitNcco, dialOutNcco,
  menuDepartment, menuNcco, mobileWhisperNcco, rejectedDialNcco, voicemailNcco, type Department, type Ncco,
  TEAM_RING_SECONDS, teamBriefNcco, teamBriefText, teamCallerJoinNcco, teamJoinNcco, teamLaterNcco, teamTooLateNcco,
  BRIEF_MAX_TURNS, BRIEF_RING_SECONDS, spokenAnyNumber, teamBookingBriefGoodbyeNcco, teamBookingBriefNcco, teamBookingBriefText,
  type BriefOutcome,
  UPDATE_LENGTH_SECONDS, UPDATE_RING_SECONDS, onTheWayByeNcco, onTheWayCallBackNcco, onTheWayNcco,
} from './ncco';
import {
  MAX_CALLER_WORDS, NO_PRICE_OR_TIME, NO_TEXT_GOODBYE, PLAIN_GOODBYE, RECEPTIONIST_AGAIN, RECEPTIONIST_FALLBACK_GOODBYE, RECEPTIONIST_LINK_SENTENCE, RECEPTIONIST_MAX_CALLER_TURNS,
  bookingFromSummary, callerTurnCount, cleanName, closingWords, hungUpSummary, isReceptionistTranscript, keptSummary, knownSoFar, lastReceptionistWords, oneLine,
  parseTranscript, receptionistSummary, renderTranscript, replyToCallerTurn, soFarNotes, soundsLikePriceOrTime,
  type KnownSoFar, type ReceptionistBrain, type ReceptionistReply, type ReceptionistTurn,
} from './receptionist';
import type { LiveRecord, LiveTeam } from './live/session';
import type { BriefAnswerer } from './receptionist-claude';
import * as store from './store';
import { isGoneLeg, isRejected, type VoiceApi } from './vonage-api';
import type { VoipPusher } from './voip-push';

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
  /** Waits. Tests pass one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
  /** Rings the Assisted Chat iPhones; null when no Apple push key is set up. */
  voip?: VoipPusher | null;
  /** Texts a caller the location link for the virtual assistant; missing: the text is never sent. */
  assistantLink?: AssistantLinkSender;
  /** The AI receptionist's replies (Claude); missing: the scripted virtual assistant answers instead. */
  receptionist?: ReceptionistBrain;
  /**
   * The live receptionist is set up (hearing, voice and Claude, live/session.ts):
   * the caller talks with it over a WebSocket instead of turn by turn.
   */
  live?: boolean;
  /** Answers the team member's questions on the brief after a call (Claude); missing: he hears the brief only. */
  briefAnswer?: BriefAnswerer;
  /**
   * The config with the app's receptionist switch read again now: a call rings
   * for up to ~40 s after the webhook these deps came from, and the switch may
   * have been flipped meanwhile. Missing: deps.config.
   */
  currentConfig?: () => Promise<PhoneConfig>;
}

/** How long after a hang-up to look whether the receptionist took anything down: a last answer or a voicemail lands first. */
const HUNG_UP_CHECK_MS = 15_000;

function wait(deps: FlowDeps, ms: number): Promise<void> {
  return deps.sleep ? deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
}

/** A number that calls this often within two minutes rings the panel only. */
// A customer whose calls went unanswered may well call back a few times: only the
// fifth call in two minutes from one number stops ringing the iPhones.
const REPEAT_CALLS = 5;
const REPEAT_WINDOW_SECONDS = 120;
/** Longer than any ring leg can ring (ringing_timer), with room for late events. */
const RING_GRACE_SECONDS = 20;
/**
 * Longer than the menu can take: spoken twice (about 12 s each) with the wait
 * for a key after each. A caller still at the menu after this is put right by the sweep.
 */
const MENU_LIMIT_SECONDS = 2 * (15 + MENU_WAIT_SECONDS) + 20;
/** After the caller hangs up, time for the assistant's last webhook before the sweep texts the link itself. */
const ASSISTANT_GRACE_SECONDS = 30;

type Body = Record<string, unknown>;
type Query = Record<string, string | undefined>;

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

function logFailure(what: string, error: unknown): void {
  console.error(`[phone] ${what} failed`, error instanceof Error ? error.message : 'unknown error');
}

/**
 * What an app sent with its call (the Client SDK's serverCall data, less `to`).
 * Vonage sends it as a JSON-encoded string; an object is taken as well.
 */
export function clientCustomData(value: unknown): Body {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Body;
  if (typeof value !== 'string' || !value.trim().startsWith('{')) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Body : {};
  } catch {
    return {};
  }
}

function callerLabel(number: string | null): string {
  const uk = normaliseUkNumber(number);
  if (uk) return formatUkNumber(uk);
  // A visitor's phone: shown in full, so the team can ring them back.
  return isFromAbroad(number) ? `+${(number ?? '').trim().replace(/^\+/, '')}` : 'A withheld number';
}

/** "07911 123456 (Emergency mobile fitting)": who called, and what they pressed. */
function callerWithDepartment(number: string | null, department: Department | null): string {
  return department ? `${callerLabel(number)} (${DEPARTMENT_LABELS[department]})` : callerLabel(number);
}

// ---------------------------------------------------------------------------
// The answer webhook: a call has reached our number, or the panel is dialling.

export async function handleAnswer(deps: FlowDeps, body: Body): Promise<Ncco> {
  const legUuid = str(body.uuid);
  if (!legUuid) return [];
  const customData = clientCustomData(body.custom_data);
  // One of ours calling out: the web panel, or an admin's iPhone. Vonage vouches
  // for from_user, and only we hand out tokens for these users.
  const fromUser = str(body.from_user);
  const appUserId = staffUserId(fromUser);
  if (appUserId) {
    // Vonage vouches for the name, but its token can outlive the account.
    if (!(await store.isActivePhoneAdmin(appUserId))) {
      console.warn('[phone] refused a call from an admin who can no longer use the line');
      return rejectedDialNcco();
    }
    const join = str(customData.join) ?? (str(body.to) ? null : await answeringCall(legUuid, appUserId, body));
    return join ? joinFromApp(deps, legUuid, appUserId, join) : dialFromPanel(deps, body, legUuid);
  }
  if (fromUser === PANEL_USER) return dialFromPanel(deps, body, legUuid);
  return answerInbound(deps, body, legUuid);
}

/**
 * An admin's iPhone calling in with no number and no call to join: the call
 * that admin just pressed Answer on (or joined on this same leg before), so a
 * join whose data went missing still reaches the customer.
 */
async function answeringCall(legUuid: string, userId: string, body: Body): Promise<string | null> {
  const earlier = await store.findLegByUuid(legUuid);
  const callId = earlier?.kind === 'app' ? earlier.callId : await store.answeringCallFor(userId);
  if (!callId) {
    console.warn('[phone] an iPhone call with no number and no call to join', typeof body.custom_data);
  }
  return callId;
}

async function answerInbound(deps: FlowDeps, body: Body, legUuid: string): Promise<Ncco> {
  const { config } = deps;
  const from = str(body.from);
  const fromNumber = normaliseUkNumber(from);
  // Our own number calling in is one of our legs coming back (a staff mobile
  // that diverts to this line). Ringing everyone again would go round and round.
  if (fromNumber && fromNumber === normaliseUkNumber(config.number)) return [];

  const call = await store.createCall({
    direction: 'inbound',
    callerLegUuid: legUuid,
    conversationUuid: str(body.conversation_uuid),
    from,
    to: str(body.to),
  });
  // The caller had already hung up by the time we got here.
  if (call.ended) return [];
  // A repeated answer webhook: the caller heard nothing from the first, so the
  // same again, and never ring everyone a second time.
  if (!call.inserted && call.rang) return callerWaitNcco(config, call.id, call.department);
  return menuNcco(config, call.id, false);
}

/**
 * The caller pressed a key at the menu, or none. With the app's switch on, the
 * receptionist answers whatever they pressed (1, 2, 3, 4 or nothing) and
 * nothing rings. Off: no key (or one not on the menu, 4 and 9 included) hears
 * it once more, then is put through anyway with no department.
 */
async function menuChoice(deps: FlowDeps, callId: string, again: boolean, body: Body): Promise<Ncco> {
  const dtmf = (body.dtmf && typeof body.dtmf === 'object' ? body.dtmf : {}) as Body;
  const digits = str(dtmf.digits);
  if (receptionistAnswersFirst(deps.config)) {
    const call = await store.findCall(callId);
    if (!call || call.ended || call.direction !== 'inbound') return [];
    // Already ringing our phones (it was switched on since): the caller keeps waiting as before.
    if (call.rang) return putThrough(deps, callId, call.department);
    // 1, 2 or 3 tell the receptionist what they want; 4, nothing or another key: no department.
    const department = menuDepartment(digits);
    // Only while nothing has rung (a key arriving after they were put through does nothing).
    if (await store.startAssistantFromMenu(callId, department)) return receptionistFirstNcco(deps, callId, call.from);
    // Vonage repeating the key press: the same opening, unless it has moved on.
    const now = await store.findCall(callId);
    return now && now.status === 'voicemail' && !now.rang && !now.ended && now.assistant === null
      ? receptionistFirstNcco(deps, callId, now.from) : [];
  }
  const department = menuDepartment(digits);
  if (!department && !again) {
    const call = await store.findCall(callId);
    if (!call || call.ended || call.direction !== 'inbound' || call.rang) return [];
    return menuNcco(deps.config, callId, true);
  }
  return putThrough(deps, callId, department);
}

/** Rings our phones for a caller who has been through the menu, and keeps them waiting meanwhile. */
async function putThrough(deps: FlowDeps, callId: string, department: Department | null): Promise<Ncco> {
  const { config } = deps;
  const started = await store.startRinging(callId, department);
  if (!started) {
    // A repeat of this webhook (the call is already ringing), or a caller who has gone.
    const call = await store.findCall(callId);
    if (!call || call.ended || call.direction !== 'inbound' || !call.rang) return [];
    return call.status === 'ringing' || call.status === 'answered' ? callerWaitNcco(config, callId, call.department) : [];
  }
  const { from } = started;
  const fromNumber = normaliseUkNumber(from);

  // Never ring the phone that is calling (a staff mobile diverting here would
  // loop), and a number calling again and again rings the panel only.
  const repeating = from !== null && (await store.countRecentCallsFrom(from, REPEAT_WINDOW_SECONDS)) >= REPEAT_CALLS;
  const ringing = repeating ? [] : config.staff.filter((member) => member.rings && member.number !== fromNumber);
  // A number calling again and again rings the panel only, not everyone's iPhone.
  const devices = deps.voip && !repeating
    ? await store.ringableAppDevices().catch((error: unknown) => { logFailure('finding the iPhones to ring', error); return []; })
    : [];
  const slots: store.LegSlot[] = [
    { slot: 'panel', kind: 'panel' },
    // All the iPhones ring together as one slot, ended by the ring timer.
    ...(devices.length > 0 ? [{ slot: 'app', kind: 'app' as const }] : []),
    ...ringing.map((member) => ({ slot: `mobile:${member.id}`, kind: 'mobile' as const, staffId: member.id })),
  ];
  // Saved before anything rings, so the voicemail check counts every leg.
  await store.addLegSlots(callId, slots);

  deps.defer(async () => {
    await Promise.all(slots.map((slot) => (slot.kind === 'app'
      ? ringApps(deps, callId, from, devices, department)
      : ringLeg(deps, callId, slot, from, department))));
  });

  return callerWaitNcco(config, callId, department);
}

/**
 * Rings every admin's iPhone with a VoIP push, then, once the ring time is up,
 * lets the call go to voicemail unless one of them (or the panel) took it.
 */
async function ringApps(
  deps: FlowDeps, callId: string, from: string | null, devices: store.AppDevice[], department: Department | null,
): Promise<void> {
  let delivered = 0;
  try {
    const results = await deps.voip!.ring(devices, {
      kind: 'call', callId, caller: callerLabel(from), callerNumber: normaliseUkNumber(from), ringSeconds: deps.config.ringSeconds,
      department,
    });
    for (const result of results) {
      const device = devices.find((item) => item.id === result.deviceId);
      if (result.dead && device) await store.disableAppDevice(device.voipToken, result.reason ?? 'dead');
      if (!result.delivered) logFailure(`ringing an iPhone (${result.reason ?? 'unknown'})`, null);
    }
    const rang = results.filter((result) => result.delivered).map((result) => result.deviceId);
    delivered = rang.length;
    await store.markAppDevicesRang(rang);
  } catch (error) {
    logFailure('ringing the iPhones', error);
  }
  // A little longer than the iPhones ring, which start a moment after the push.
  if (delivered > 0) await wait(deps, (deps.config.ringSeconds + APP_RING_EXTRA_SECONDS) * 1000);
  await store.endAppRing(callId);
  // Someone pressed Answer and is joining: give them a few seconds before voicemail.
  for (let waited = 0; waited < ANSWERING_GRACE_SECONDS && (await store.hasAppAnswering(callId)); waited += 1) {
    await wait(deps, 1000);
  }
  await store.endAppAnswering(callId);
  await sendToVoicemailIfUnanswered(deps, callId);
}

/** The server waits this much past the ring time; the iPhones stop ringing at the ring time. */
const APP_RING_EXTRA_SECONDS = 2;
/** How long voicemail waits for an admin who pressed Answer to join. */
const ANSWERING_GRACE_SECONDS = 15;
/** An admin's iPhone that drops this soon after taking a call sends the customer to voicemail. */
const QUICK_DROP_SECONDS = 8;
/**
 * The team member who pressed 1 hung up before the hand-over was recorded: looked
 * at again this much later, in case it was handed over just as they went.
 */
const TEAM_DROP_RECHECK_MS = 4_000;
/** The team member hangs up this soon after the caller reached them: the caller hears they'll be rung back. */
const TEAM_QUICK_DROP_SECONDS = 10;
/** The conversation is kept as put through once the hand-over has had this long to settle. */
const TEAM_SETTLE_MS = 12_000;
/** A caller who hangs up within this of being handed over never really got to talk: they're rung back. */
const TEAM_MIN_TALK_SECONDS = 3;

/** An admin pressed Answer: holds voicemail off while their iPhone joins. False once the call is not ringing. */
export async function appAnswering(callId: string, userId: string): Promise<boolean> {
  return store.markAppAnswering(callId, userId);
}

/**
 * An admin answered on their iPhone: the app calls in as that admin and asks
 * to join the waiting customer. First to answer takes the call.
 */
async function joinFromApp(deps: FlowDeps, legUuid: string, userId: string, callId: string): Promise<Ncco> {
  const call = await store.findCall(callId);
  if (!call || call.direction !== 'inbound' || call.ended || !call.rang) return callOverNcco();
  // One slot per answering leg: a repeat of this webhook is the same slot, so it joins again.
  const slot = `app:${userId}:${legUuid.slice(0, 12)}`;
  await store.addLegSlots(call.id, [{ slot, kind: 'app', staffId: userId }]);
  await store.setLegUuid(call.id, slot, legUuid);
  const name = (await store.staffName(userId)) ?? 'Assisted Chat';
  const steps = await takeCall(deps, call.id, slot, name);
  // Joined, or too late: either way this admin's hold on voicemail is over.
  await store.endAppAnswering(call.id, userId);
  if (steps !== ALREADY_TAKEN) return steps;
  deps.defer(() => sendToVoicemailIfUnanswered(deps, call.id));
  return callOverNcco();
}

/** Rings only this admin's iPhones, with nobody on the line: checks the whole path to the call screen. */
export async function sendTestRing(deps: FlowDeps, userId: string): Promise<{ devices: number; delivered: number; reasons: string[] }> {
  const devices = deps.voip ? await store.ringableAppDevices(userId) : [];
  if (!deps.voip || devices.length === 0) return { devices: devices.length, delivered: 0, reasons: [] };
  const results = await deps.voip.ring(devices, {
    kind: 'test', callId: `test-${Date.now()}`, caller: 'Tyre Rescue test call', callerNumber: null, ringSeconds: deps.config.ringSeconds,
    department: null,
  });
  for (const result of results) {
    const device = devices.find((item) => item.id === result.deviceId);
    if (result.dead && device) await store.disableAppDevice(device.voipToken, result.reason ?? 'dead');
  }
  return {
    devices: devices.length,
    delivered: results.filter((result) => result.delivered).length,
    reasons: results.flatMap((result) => (result.reason ? [result.reason] : [])),
  };
}

async function ringLeg(
  deps: FlowDeps, callId: string, slot: store.LegSlot, from: string | null, department: Department | null,
): Promise<void> {
  const { config } = deps;
  const member = config.staff.find((item) => item.id === slot.staffId);
  if (slot.kind === 'mobile' && !member) {
    await store.markLegNotStarted(callId, slot.slot);
    await sendToVoicemailIfUnanswered(deps, callId);
    return;
  }
  try {
    const uuid = slot.kind === 'panel' || !member
      ? await deps.api.createCall({
        to: [{ type: 'app', user: PANEL_USER }],
        from: { type: 'phone', number: config.number },
        answer_url: [webhookUrl(config, 'leg-answer', { call: callId, slot: slot.slot })],
        event_url: [webhookUrl(config, 'event', { call: callId, slot: slot.slot, kind: slot.kind })],
        ringing_timer: config.ringSeconds,
      })
      : await deps.api.createCall({
        to: [{ type: 'phone', number: member.number }],
        from: { type: 'phone', number: config.number },
        ncco: mobileWhisperNcco(config, callId, member.id, from, 'ring', department),
        event_url: [webhookUrl(config, 'event', { call: callId, slot: slot.slot, kind: slot.kind, staff: member.id })],
        ringing_timer: config.ringSeconds,
      });
    await store.setLegUuid(callId, slot.slot, uuid);
    return;
  } catch (error) {
    logFailure(`ringing ${slot.kind}`, error);
    if (isRejected(error)) {
      await store.markLegNotStarted(callId, slot.slot);
    } else {
      // A timeout or a 5xx: Vonage may have rung it anyway, and then its events
      // come as usual. If none have come by the time it would have stopped
      // ringing, it never started.
      await wait(deps, (config.ringSeconds + 5) * 1000);
      if (!(await store.markLegNotStartedIfSilent(callId, slot.slot))) return;
    }
  }
  await sendToVoicemailIfUnanswered(deps, callId);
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
  if (call.ended) return [];
  await store.addLegSlots(call.id, [{ slot: 'callee', kind: 'callee' }]);
  return dialOutNcco(deps.config, call.id, to);
}

// ---------------------------------------------------------------------------
// The panel picked up: first to answer takes the call.

export async function handleLegAnswer(deps: FlowDeps, query: Query): Promise<Ncco> {
  const callId = query.call ?? '';
  const slot = query.slot ?? '';
  // The team member the live receptionist rang for a caller picked up: who it is, as it stands now.
  if (query.mode === 'team' && slot.startsWith(store.TEAM_SLOT_PREFIX)) return teamBrief(deps, callId, slot);
  // The team member rung after the call with what the receptionist did.
  if (query.mode === 'brief' && isBriefOutcome(slot)) return bookingBrief(deps, callId, slot, 1);
  if (slot !== 'panel') return alreadyTakenNcco();
  return takeCall(deps, callId, slot, 'Office (panel)');
}

const ALREADY_TAKEN: Ncco = alreadyTakenNcco();

async function takeCall(deps: FlowDeps, callId: string, slot: string, answeredBy: string): Promise<Ncco> {
  if (!(await store.findCall(callId))) return ALREADY_TAKEN;
  if (!(await store.claimCall(callId, slot, answeredBy))) return ALREADY_TAKEN;
  deps.defer(() => hangUpOtherLegs(deps, callId, slot));
  return agentJoinNcco(deps.config, callId, true);
}

// ---------------------------------------------------------------------------
// A staff mobile pressed a key after hearing who is calling.

export async function handleInput(deps: FlowDeps, query: Query, body: Body): Promise<Ncco> {
  const callId = query.call ?? '';
  // The caller at the menu.
  if (query.mode === 'menu' || query.mode === 'menu-again') return menuChoice(deps, callId, query.mode === 'menu-again', body);
  // The caller answering the virtual assistant.
  if (ASSISTANT_STEPS.includes(query.mode as AssistantStep)) return assistantStep(deps, callId, query.mode as AssistantStep, body);
  // The caller talking with the AI receptionist.
  if (RECEPTIONIST_STEPS.includes(query.mode as ReceptionistStep)) {
    return receptionistStep(deps, callId, query.mode as ReceptionistStep, Number(query.turn), body);
  }
  // The team member the live receptionist rang for the caller, after hearing who wants them.
  if (query.mode === 'team') return teamInput(deps, callId, query.slot ?? '', body);
  // The team member on the brief after a call: 1 hears it again, or a question about the call.
  if (query.mode === 'brief') return briefInput(deps, callId, query.slot ?? '', Number(query.turn), body);
  // A customer rung with an update on their booking: 1 asks the team to ring them back.
  if (query.mode === 'update') return updateInput(deps, callId, body);
  const staffId = query.staff ?? '';
  const member = deps.config.staff.find((item) => item.id === staffId);
  const dtmf = (body.dtmf && typeof body.dtmf === 'object' ? body.dtmf : {}) as Body;
  // No key, or another key: the leg ends here, and a mobile voicemail never takes the call.
  if (!member || str(dtmf.digits) !== '1') return [];

  if (query.mode === 'transfer') {
    const call = await store.findCall(callId);
    if (!call || call.ended || call.status !== 'answered') return alreadyTakenNcco();
    // The call is already being recorded, from when it was taken.
    return agentJoinNcco(deps.config, callId, false);
  }
  return takeCall(deps, callId, `mobile:${member.id}`, member.label);
}

// ---------------------------------------------------------------------------
// Call events: legs ringing, answering, ending.

export async function handleEvent(deps: FlowDeps, query: Query, body: Body): Promise<void> {
  // A taken call's recording: Vonage sends it here, not to the join's eventUrl.
  const recordingUrl = str(body.recording_url);
  if (recordingUrl) {
    await recordingFromEvent(deps, body, recordingUrl);
    return;
  }
  // The brief rung to the team after a call, or an update rung to a customer: no call kept here.
  if (query.kind === 'brief' || query.kind === 'update') return;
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
  let call = await store.findCallByCallerLeg(uuid);
  if (!call) {
    // An admin's iPhone leg: it called in to join, so its events come here.
    const leg = await store.findLegByUuid(uuid);
    if (leg) {
      await legEvent(deps, leg, uuid, status, body);
      return;
    }
    // The caller hung up while the answer webhook was still on its way (a slow
    // start). Saved as a missed call so that webhook, when it lands, rings nobody.
    const from = str(body.from);
    if (!from || !/^\+?\d{7,15}$/.test(from)) return;
    const saved = await store.recordEarlyEnd({
      callerLegUuid: uuid, conversationUuid: str(body.conversation_uuid), from, to: str(body.to),
      duration: body.duration, price: body.price,
    });
    if (saved) {
      await deps.push({
        kind: 'phone_missed',
        title: 'Missed call',
        body: `${callerLabel(from)} hung up before anyone could answer.`,
      });
      return;
    }
    call = await store.findCallByCallerLeg(uuid);
    if (!call) return;
  }
  const finished = await store.finishCall(call.id, { duration: body.duration, price: body.price });
  if (!finished) return;
  await hangUpOpenLegs(deps, call.id);
  if (call.direction === 'inbound' && finished.previousStatus === 'ringing') {
    await deps.push({
      kind: 'phone_missed',
      title: 'Missed call',
      body: finished.rang
        ? `${callerWithDepartment(call.from, call.department)} hung up after ${finished.secondsRinging}s, before anyone answered.`
        : `${callerLabel(call.from)} hung up at the menu, before choosing.`,
      data: { callId: call.id },
    });
  }
  // Hung up on the virtual assistant after saying what happened: the link still goes.
  if (call.direction === 'inbound' && finished.previousStatus === 'voicemail') {
    const wrapped = await finishAndText(deps, call.id);
    // Straight from the menu to the receptionist, and gone before it took anything down
    // (or before its socket opened): nothing else would tell anyone about the call.
    if (!wrapped && !finished.rang) {
      const { id, from, department } = call;
      deps.defer(async () => {
        // What they said last, or a voicemail, can land just after the hang-up: those say it themselves.
        await wait(deps, HUNG_UP_CHECK_MS);
        const state = await store.receptionistState(id);
        if (!state || state.transcript !== null || state.status !== null || await store.voicemailLeft(id)) return;
        await deps.push({
          kind: 'phone_missed',
          title: 'Missed call',
          body: `${callerWithDepartment(from, department)} hung up before the AI receptionist could take any details.`,
          data: { callId: id },
        });
      });
    }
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
      // An iPhone that took the call and dropped at once: voicemail, not a hang-up.
      const voicemail = leg.kind === 'app' && result.answeredSlot === leg.slot
        ? await store.reopenForVoicemail(leg.callId, QUICK_DROP_SECONDS)
        : null;
      if (voicemail) await startVoicemail(deps, leg.callId, voicemail);
      // The team member the receptionist put them through to, gone at once: they'll ring back.
      else if (isTeamSlot(leg.slot, result.answeredSlot) && (await teamDroppedAtJoin(deps, leg.callId, leg.slot))) return;
      // The last of ours has hung up: end the customer's leg as well.
      else await hangUpCaller(deps, leg.callId);
    } else if (result.callStatus === 'voicemail' && isTeamSlot(leg.slot, result.answeredSlot)) {
      // The team member who pressed 1 has gone before the call was handed to them, or
      // just as it was: if it was handed over all the same, the caller isn't left alone in it.
      deps.defer(async () => {
        await wait(deps, TEAM_DROP_RECHECK_MS);
        if (!(await teamDroppedAtJoin(deps, leg.callId, leg.slot))) await endIfAlone(deps, leg.callId);
      });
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
  if (voicemail) await startVoicemail(deps, callId, voicemail);
}

async function startVoicemail(deps: FlowDeps, callId: string, voicemail: store.VoicemailStart): Promise<void> {
  // A caller no text can reach (an emergency from abroad) gets only the live
  // receptionist, which is told so: the others offer the link by text.
  const textable = isUkMobile(voicemail.from);
  // Where an unanswered call goes is decided now, with the switch as it is now.
  const config = deps.currentConfig ? await deps.currentConfig() : deps.config;
  const assistant = assistantTakesUnanswered(config, voicemail) && (textable || Boolean(deps.live && deps.receptionist));
  const moved = await moveToVoicemail(deps, callId, voicemail.callerLegUuid, assistant, textable);
  const taker = deps.receptionist ? 'the AI receptionist' : 'the virtual assistant';
  const where = moved === 'assistant' ? `, ${taker} is taking it` : moved === 'voicemail' ? ', sent to voicemail' : '';
  await deps.push({
    kind: 'phone_missed',
    title: 'Missed call',
    body: `${callerWithDepartment(voicemail.from, voicemail.department)}: nobody answered${where}.`,
    data: { callId },
  });
}

/**
 * Where the caller now is: voicemail, the virtual assistant, or nowhere (they
 * hung up, or Vonage would not move them). Never leaves them listening to ringing.
 */
async function moveToVoicemail(
  deps: FlowDeps, callId: string, callerLegUuid: string, assistant = false, textable = true,
): Promise<'voicemail' | 'assistant' | null> {
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // The last try is plain voicemail: Vonage may be refusing the assistant's
    // steps. The live receptionist is tried first only, and is the only one
    // for a caller no text can reach.
    const toAssistant = assistant && attempt < attempts && (textable || attempt === 1);
    const steps = toAssistant ? assistantOpeningNcco(deps, callId, attempt === 1) : voicemailNcco(deps.config, callId);
    try {
      await deps.api.transfer(callerLegUuid, steps);
      return toAssistant ? 'assistant' : 'voicemail';
    } catch (error) {
      // The caller hung up in the same moment: nobody to move.
      if (isGoneLeg(error)) return null;
      logFailure(`sending the caller to voicemail (try ${attempt})`, error);
      if (attempt < attempts) await wait(deps, attempt * 1500);
    }
  }
  // Vonage will not move them: end the call rather than let it ring on forever.
  await deps.api.hangup(callerLegUuid).catch((error) => logFailure('ending the caller leg', error));
  return null;
}

/**
 * The caller answering the virtual assistant: what happened (asked twice at
 * most, then voicemail), then their name, then the location link by text.
 */
async function assistantStep(deps: FlowDeps, callId: string, step: AssistantStep, body: Body): Promise<Ncco> {
  const { config } = deps;
  const call = await store.findCall(callId);
  if (!call || call.direction !== 'inbound' || call.status !== 'voicemail') return [];
  const heard = heardSpeech(body);

  if (step !== 'assistant-name') {
    // Done with this call already (a late webhook): nothing more to ask.
    if (call.assistant !== null && call.assistant !== 'assistant') return [];
    if (!heard) return step === 'assistant-problem' ? assistantProblemAgainNcco(config, callId) : voicemailNcco(config, callId);
    const saved = await store.saveAssistantProblem(callId, heard);
    if (!saved) return [];
    // The caller hung up before this reached us: the link still goes.
    if (saved.ended) {
      await finishAndText(deps, callId);
      return [];
    }
    return assistantNameNcco(config, callId);
  }

  const name = spokenName(heard);
  const finished = await store.finishAssistant(callId, name);
  if (!finished) {
    // Vonage repeating this webhook: the same goodbye (the link is already on its way).
    const now = await store.findCall(callId);
    return now && !now.ended && now.assistant === 'assistant-sent' ? assistantGoodbyeNcco(name) : [];
  }
  deps.defer(() => sendAssistantLink(deps, callId, finished, name));
  return assistantGoodbyeNcco(name);
}

/** The caller went after saying what happened: text them the link (once), after this response. */
async function finishAndText(deps: FlowDeps, callId: string): Promise<boolean> {
  const task = await wrapUpAfterHangUp(deps, callId);
  if (task) deps.defer(task);
  return task !== null;
}

/**
 * Wraps up the assistant or the AI receptionist for a caller who went after
 * saying something. Returns what is left to do (text the link, tell the
 * iPhones), or null when it was wrapped up already.
 */
async function wrapUpAfterHangUp(deps: FlowDeps, callId: string): Promise<(() => Promise<void>) | null> {
  let state = await store.receptionistState(callId);
  if (!state || !isReceptionistTranscript(state.transcript)) {
    const done = await store.finishAssistant(callId, null);
    return done ? () => sendAssistantLink(deps, callId, done, null) : null;
  }
  // No text reaches a caller from abroad: rung back instead if they needed us.
  const textable = isUkMobile((await store.findCall(callId))?.from);
  // A turn may be written in the same moment: read again and retry.
  for (let attempt = 0; attempt < 3 && state && state.status === 'assistant'; attempt += 1) {
    const transcript = state.transcript!;
    const known = knownSoFar(transcript);
    // The live receptionist keeps the call from its greeting: gone before a word, no link.
    const said = callerTurnCount(parseTranscript(transcript)) > 0;
    const needed = said && (known?.sendLink ?? true);
    const summary = !said ? 'Hung up before saying anything.' : known ? `Hung up mid-call. ${known.summary}` : hungUpSummary(transcript);
    const closing: Closing = {
      words: '',
      summary: textable || !needed || /Wants a call back\./.test(summary) ? summary : `${summary} Wants a call back.`,
      sendLink: needed && textable,
      name: known?.name ?? null,
    };
    const final = renderTranscript(parseTranscript(transcript), { summary: closing.summary });
    const finished = await store.finishReceptionistTranscript(callId, transcript, final);
    if (finished) return receptionistOutcome(deps, callId, finished, closing);
    state = await store.receptionistState(callId);
  }
  return null;
}

/**
 * Texts the caller the location link, notes whether it went, and tells the
 * iPhones. For the AI receptionist, `summary` is what the team needs (its
 * whole conversation stays on the call); without one, the caller hung up.
 */
async function sendAssistantLink(
  deps: FlowDeps, callId: string, finished: store.AssistantFinish, name: string | null, summary?: string,
): Promise<void> {
  const ai = isReceptionistTranscript(finished.notes);
  const notes = ai ? `AI receptionist: ${summary ?? hungUpSummary(finished.notes)}` : finished.notes;
  // A text reaches only a UK mobile: a landline (say, after a server error) is called back instead.
  const phone = isUkMobile(finished.from) ? normaliseUkNumber(finished.from) : null;
  // The size and how many the receptionist heard go on the booking.
  const booking = ai ? bookingFromSummary(summary ?? knownSoFar(finished.notes)?.summary) : { tyreSize: null, tyreCount: null };
  let texted = false;
  let reused = false;
  if (phone && deps.assistantLink) {
    try {
      const result = await deps.assistantLink({ callId, phone, name, notes, ...booking });
      texted = result.ok;
      reused = result.reused;
    } catch (error) {
      logFailure('texting the location link', error);
    }
  }
  await store.noteAssistantText(callId, texted);
  await deps.push({
    kind: 'phone_voicemail',
    title: `${ai ? 'AI receptionist' : 'Virtual assistant'}: ${callerLabel(finished.from)}`,
    body: `${notes.replace(/^(Virtual assistant|AI receptionist): /, '')} ${texted ? 'Location link texted.' : 'Text not sent: call them back.'}`,
    data: { callId },
  });
  // A booking made (not an open one sent again), with something to tell: the team is rung and told what was done.
  if (ai && texted && !reused && hasBookingDetails(notes)) deps.defer(() => ringBrief(deps, callId, finished.from, 'texted'));
}

/** The summary says something about the caller (their name, problem, tyre or place), not only that they hung up. */
function hasBookingDetails(summary: string): boolean {
  return /(?:^|[.:] )(?:Name|Problem|Tyre size|Location): /.test(summary);
}

// ---------------------------------------------------------------------------
// The AI receptionist (receptionist.ts): Claude talks with the caller nobody
// could answer, then the location link is texted as with the virtual assistant.

/**
 * The first words when the assistant takes a call: the live receptionist when
 * it is set up (and `live` allows it), else the turn-based AI receptionist when
 * Claude is, else the scripted assistant.
 */
function assistantOpeningNcco(deps: FlowDeps, callId: string, live = true): Ncco {
  if (live && deps.live && deps.receptionist) return liveStartNcco(deps.config, callId);
  return deps.receptionist ? receptionistStartNcco(deps.config, callId) : assistantStartNcco(deps.config, callId);
}

/**
 * The switch is on and the caller is through the menu: the receptionist
 * answers first. The live one talks to anyone (no text reaches a landline, a
 * withheld number or a number abroad: it takes their details for a call back);
 * the others offer a text, so a caller none can text leaves a message.
 */
function receptionistFirstNcco(deps: FlowDeps, callId: string, from: string | null): Ncco {
  if (deps.live && deps.receptionist) return liveStartNcco(deps.config, callId);
  return isUkMobile(from) ? assistantOpeningNcco(deps, callId, false) : voicemailNcco(deps.config, callId);
}

// ---------------------------------------------------------------------------
// The live receptionist (live/session.ts) talks over a WebSocket and keeps the
// conversation on the call as the turn-based one does. When its socket fails
// or closes, Vonage asks the connect's event URL (kind=live) what next.

/** Socket statuses that mean it never opened. */
const LIVE_NEVER_OPENED = new Set(['failed', 'unanswered', 'rejected', 'timeout', 'busy', 'cancelled']);

/**
 * The live receptionist's socket failed to open, or closed with the caller
 * still on the line: carries on from what was kept. Null: nothing more (the
 * call ends, or has moved on).
 */
export async function handleLiveEvent(deps: FlowDeps, query: Query, body: Body): Promise<Ncco | null> {
  const status = str(body.status);
  const callId = query.call;
  if (!status || !callId) return null;
  if (!LIVE_NEVER_OPENED.has(status) && status !== 'disconnected') return null;
  const call = await store.findCall(callId);
  // The team member the caller asked for pressed 1: the caller goes through to them.
  if (call && !call.ended && call.direction === 'inbound' && status === 'disconnected'
    && call.answeredSlot?.startsWith(store.TEAM_SLOT_PREFIX)) {
    const joined = await joinTeam(deps, call);
    if (joined) return joined;
  }
  if (!call || call.ended || call.direction !== 'inbound' || call.status !== 'voicemail') return null;
  const state = await store.receptionistState(callId);
  if (!state || state.ended) return null;
  console.info('[phone] live receptionist socket', JSON.stringify({ status, kept: state.status ?? 'nothing' }));

  const textable = isUkMobile(call.from);
  // Never got going: the turn-based receptionist (or the scripted assistant)
  // instead; they offer a text, so a caller none reaches leaves a message.
  if (state.transcript === null && state.status === null) {
    return textable ? assistantOpeningNcco(deps, callId, false) : voicemailNcco(deps.config, callId);
  }
  // Wrapped up (the goodbye was said), or someone else's notes: the call ends.
  if (state.status !== 'assistant' || !isReceptionistTranscript(state.transcript)) return null;
  const transcript = state.transcript!;
  const turns = parseTranscript(transcript);
  if (callerTurnCount(turns) === 0) {
    // Greeted, but never heard a word: a message after the tone.
    const cleared = await store.clearReceptionistTranscript(callId, transcript);
    return cleared ? voicemailNcco(deps.config, callId) : null;
  }
  const known = knownSoFar(transcript);
  // The team member they were being put through to has gone again: they'll ring back.
  if (call.answeredSlot?.startsWith(store.TEAM_SLOT_PREFIX) && /putting you through/i.test(lastReceptionistWords(turns) ?? '')) {
    return finishReceptionist(deps, callId, transcript, turns, teamDroppedClosing(deps, turns, known, textable));
  }
  // Cut off mid-conversation: goodbye with what is known, and the link.
  return finishReceptionist(deps, callId, transcript, turns, fallbackClosing(turns, known, textable));
}

// ---------------------------------------------------------------------------
// The live receptionist ringing the team (Abdullah) for a caller who wants a
// person. He hears who it is and what about, and presses 1 to take the call:
// the receptionist tells the caller, hands the call to him and closes its
// socket, and the event webhook (above) puts the caller through. If he doesn't
// take it, the caller is told he'll ring them back.

/** Who took the call, as the apps show it. */
function teamAnswerer(deps: FlowDeps): string {
  return `${deps.config.team?.name ?? 'The team'} (put through by the AI receptionist)`;
}

/**
 * Rings the team for the caller on this call. Returns the leg's slot, or null
 * when there is nobody to ring (none set up, the call has moved on, or it is
 * his own phone calling) or Vonage would not place the call.
 */
export async function ringTeam(deps: FlowDeps, callId: string): Promise<string | null> {
  const person = deps.config.team;
  if (!person) return null;
  const call = await store.findCall(callId);
  if (!call || call.ended || call.direction !== 'inbound' || call.status !== 'voicemail' || call.answeredSlot) return null;
  // His own phone is the one on this call: it would only be busy.
  if (normaliseUkNumber(call.from) === person.number) return null;
  const state = await store.receptionistState(callId);
  if (!state || state.status !== 'assistant') return null;
  const slot = `${store.TEAM_SLOT_PREFIX}${Date.now()}`;
  // Saved before it rings, so its events find it.
  await store.addLegSlots(callId, [{ slot, kind: 'transfer' }]);
  try {
    const uuid = await deps.api.createCall({
      to: [{ type: 'phone', number: person.number }],
      from: { type: 'phone', number: deps.config.number },
      // What he hears is made when he picks up, so it has everything said until then.
      answer_url: [webhookUrl(deps.config, 'leg-answer', { call: callId, slot, mode: 'team' })],
      event_url: [webhookUrl(deps.config, 'event', { call: callId, slot, kind: 'transfer' })],
      ringing_timer: TEAM_RING_SECONDS,
    });
    await store.setLegUuid(callId, slot, uuid);
  } catch (error) {
    logFailure('ringing the team for the AI receptionist', error);
    if (isRejected(error)) {
      await store.markLegNotStarted(callId, slot);
      return null;
    }
    // Unclear whether it rang: once it would have stopped ringing, a leg we never heard from is let go.
    deps.defer(async () => {
      await wait(deps, (TEAM_RING_SECONDS + 5) * 1000);
      await store.markLegNotStartedIfSilent(callId, slot);
    });
  }
  return slot;
}

/** What the team member hears: the caller's details as the receptionist has them now, or that the caller has gone. */
async function teamBrief(deps: FlowDeps, callId: string, slot: string): Promise<Ncco> {
  const person = deps.config.team;
  const call = await store.findCall(callId);
  const state = await store.receptionistState(callId);
  if (!person || !call || call.ended || call.status !== 'voicemail' || state?.status !== 'assistant') return teamTooLateNcco();
  return teamBriefNcco(deps.config, callId, slot, teamBriefText(person.name, knownSoFar(state.transcript)?.summary ?? null, call.from));
}

/** The team member we rang pressed a key, or none, after hearing who wants them: 1 takes the call, 2 hears it again. */
async function teamInput(deps: FlowDeps, callId: string, slot: string, body: Body): Promise<Ncco> {
  const person = deps.config.team;
  if (!person || !slot.startsWith(store.TEAM_SLOT_PREFIX)) return [];
  const dtmf = (body.dtmf && typeof body.dtmf === 'object' ? body.dtmf : {}) as Body;
  const digits = str(dtmf.digits);
  if (digits === '2') return teamBrief(deps, callId, slot);
  if (digits !== '1') return teamLaterNcco();
  if (await store.acceptTeamCall(callId, slot)) return teamJoinNcco(deps.config, callId);
  // Vonage repeating this webhook after the call was handed to him: into it all the same.
  const call = await store.findCall(callId);
  if (call && !call.ended && call.status === 'answered' && call.answeredSlot === slot) return teamJoinNcco(deps.config, callId);
  return teamTooLateNcco();
}

/**
 * The caller's socket closed after the team member they asked for pressed 1:
 * the call is handed to them here (whether the receptionist said it was coming,
 * or failed first), its conversation kept with no link, and the caller put
 * through. Not after the receptionist's goodbye, and not once they've gone
 * again: null, and the caller is told they'll be rung back (below).
 */
async function joinTeam(deps: FlowDeps, call: store.CallRef): Promise<Ncco | null> {
  const slot = call.answeredSlot!;
  // Vonage repeating this event once the call was handed over: through all the same, while they're there.
  if (call.status === 'answered') {
    return (await store.teamCallState(call.id, slot)) === 'accepted' ? teamCallerJoinNcco(deps.config, call.id) : null;
  }
  if (call.status !== 'voicemail') return null;
  const state = await store.receptionistState(call.id);
  if (state?.status !== 'assistant' || !isReceptionistTranscript(state.transcript)) return null;
  if (!(await store.claimTeamCall(call.id, slot, teamAnswerer(deps)))) return null;
  deps.defer(async () => {
    await wait(deps, TEAM_SETTLE_MS);
    await keepHandOver(deps, call.id);
  });
  return teamCallerJoinNcco(deps.config, call.id);
}

const isTeamSlot = (slot: string, answeredSlot: string | null): boolean => slot.startsWith(store.TEAM_SLOT_PREFIX) && answeredSlot === slot;

/**
 * Once the hand-over has settled, the conversation is kept: put through (no
 * link), or, if the caller hung up as it happened, marked for a call back with
 * the link if it's needed. Not if the caller was already told the team member
 * dropped off (kept then).
 */
async function keepHandOver(deps: FlowDeps, callId: string): Promise<void> {
  const state = await store.receptionistState(callId);
  if (state?.status !== 'assistant' || !isReceptionistTranscript(state.transcript)) return;
  const call = await store.findCall(callId);
  if (!call || (call.status !== 'answered' && call.status !== 'completed')) return;
  const talked = await store.handedOverSeconds(callId);
  const transcript = state.transcript!;
  const turns = parseTranscript(transcript);
  const known = knownSoFar(transcript);
  const name = deps.config.team?.name ?? 'the team';
  if (talked?.ended && talked.seconds < TEAM_MIN_TALK_SECONDS) {
    const base = teamDroppedClosing(deps, turns, known, isUkMobile(call.from));
    const closing = { ...base, summary: `${base.summary} Hung up as they were put through to ${name}.` };
    const finished = await store.finishReceptionistTranscript(callId, transcript, renderTranscript(turns, { summary: closing.summary }));
    if (finished) await receptionistOutcome(deps, callId, finished, closing)();
    return;
  }
  const summary = `${withoutCallBack(known?.summary ?? 'No details given.')} Put through to ${name}.`;
  const finished = await store.finishReceptionistTranscript(callId, transcript, renderTranscript(turns, { summary }));
  if (!finished) return;
  await deps.push({
    kind: 'phone_voicemail',
    title: `AI receptionist: ${callerLabel(finished.from)}`,
    body: summary,
    data: { callId },
  });
}

/**
 * The team member hung up as (or just after) the caller reached them: the call
 * is the receptionist's again, and the caller hears they'll be rung back (and
 * gets the link if it's needed). False if it's not that.
 */
async function teamDroppedAtJoin(deps: FlowDeps, callId: string, slot: string): Promise<boolean> {
  if (await store.hasOpenAgentLegs(callId)) return false;
  const state = await store.receptionistState(callId);
  if (state?.status !== 'assistant' || !isReceptionistTranscript(state.transcript)) return false;
  const callerLeg = await store.reopenAfterTeamDrop(callId, slot, TEAM_QUICK_DROP_SECONDS);
  if (!callerLeg) return false;
  const transcript = state.transcript!;
  const turns = parseTranscript(transcript);
  // No text reaches a caller from abroad: the goodbye must not promise one.
  const textable = isUkMobile((await store.findCall(callId))?.from);
  const goodbye = await finishReceptionist(deps, callId, transcript, turns, teamDroppedClosing(deps, turns, knownSoFar(transcript), textable));
  try {
    await deps.api.transfer(callerLeg, goodbye);
  } catch (error) {
    logFailure('telling the caller the team member dropped off', error);
    await hangUpCaller(deps, callId);
  }
  return true;
}

/** A summary without "Wants a call back.": they're being put through instead. */
function withoutCallBack(summary: string): string {
  return summary.replace(/\s*Wants a call back\.\s*/g, ' ').trim() || 'No details given.';
}

/** The team member they were going through to has gone again: they'll ring back, and the link if it's needed. */
function teamDroppedClosing(deps: FlowDeps, turns: ReceptionistTurn[], known: KnownSoFar | null, textable = true): Closing {
  const name = deps.config.team?.name ?? 'the team';
  const base = fallbackClosing(turns, known, textable);
  const summary = /Wants a call back\./.test(base.summary) ? base.summary : `${base.summary} Wants a call back.`;
  return {
    ...base,
    words: `I'm sorry, ${name} has just dropped off the line, but ${name} will ring you back as soon as possible.${base.sendLink ? ` ${RECEPTIONIST_LINK_SENTENCE}` : ''} Thanks for calling Tyre Rescue. Goodbye.`,
    summary,
  };
}

/** The live receptionist's way to the team; undefined when there is nobody to ring. */
export function liveTeam(deps: FlowDeps, callId: string): LiveTeam | undefined {
  const person = deps.config.team;
  if (!person) return undefined;
  return {
    name: person.name,
    ring: () => ringTeam(deps, callId),
    state: (slot) => store.teamCallState(callId, slot),
    stop: async (slot) => {
      const leg = (await store.openLegs(callId)).find((item) => item.slot === slot);
      if (leg?.legUuid) await deps.api.hangup(leg.legUuid).catch((error) => logFailure('ending the call to the team', error));
    },
  };
}

/** Where the live receptionist keeps its conversation, and how its call is wrapped up. */
export function liveRecord(deps: FlowDeps, callId: string): LiveRecord {
  return {
    write: (expected, next) => store.writeReceptionistTranscript(callId, expected, next),
    clear: (expected) => store.clearReceptionistTranscript(callId, expected),
    finish: async (expected, turns, closing) => {
      const final = renderTranscript([...turns, { role: 'receptionist', text: closing.words }], { summary: closing.summary });
      const finished = await store.finishReceptionistTranscript(callId, expected, final);
      if (!finished) return false;
      await receptionistOutcome(deps, callId, finished, closing)();
      return true;
    },
    hungUp: async () => {
      const task = await wrapUpAfterHangUp(deps, callId);
      if (task) await task();
    },
  };
}

/** How long a repeat of a turn waits for the first copy's reply. */
const RECEPTIONIST_REPEAT_WAIT_MS = 6_000;

/** How the receptionist's call ends: the last words, the summary, and whether the link goes. */
interface Closing {
  words: string;
  summary: string;
  sendLink: boolean;
  name: string | null;
}

/**
 * One turn of the caller talking with the AI receptionist: what they said is
 * kept, Claude replies, and either the caller is listened to again or the call
 * ends (the link texted). A turn Vonage sends twice gets the same reply.
 */
async function receptionistStep(deps: FlowDeps, callId: string, step: ReceptionistStep, turn: number, body: Body): Promise<Ncco> {
  const { config } = deps;
  // Not refused once the caller has hung up: what they said before going still
  // reaches us, and the link still goes.
  const call = await store.findCall(callId);
  if (!call || call.direction !== 'inbound' || call.status !== 'voicemail') return [];
  if (!Number.isInteger(turn) || turn < 1 || turn > RECEPTIONIST_MAX_CALLER_TURNS) return [];
  const state = await store.receptionistState(callId);
  if (!state) return [];
  // Someone else's notes (a real voicemail, the scripted assistant): not ours to add to.
  if (state.transcript !== null && !isReceptionistTranscript(state.transcript)) return [];
  const turns = parseTranscript(state.transcript);
  // Wrapped up already (a late repeat): the same last words.
  if (state.status === 'assistant-sent') {
    const last = lastReceptionistWords(turns);
    return last ? receptionistGoodbyeNcco(last) : [];
  }
  if (state.status !== null && state.status !== 'assistant') return [];

  const callerTurns = callerTurnCount(turns);
  // Vonage repeating a turn that has been answered.
  if (turn <= callerTurns) return repeatedTurn(deps, callId, turn);
  if (turn !== callerTurns + 1) return [];

  const known = knownSoFar(state.transcript);
  const heard = heardSpeech(body, MAX_CALLER_WORDS);
  if (!heard) {
    // Nothing heard: asked again once, then a message after the tone, or the
    // end if they had already said what happened.
    if (step === 'ai-turn') return receptionistAgainNcco(config, callId, turn);
    if (callerTurns === 0) return voicemailNcco(config, callId);
    return finishReceptionist(deps, callId, state.transcript!, turns, fallbackClosing(turns, known));
  }

  const withCaller: ReceptionistTurn[] = [...turns, { role: 'caller', text: heard }];
  const saved = await store.writeReceptionistTranscript(
    callId, state.transcript, renderTranscript(withCaller, known ? { soFar: soFarLine(state.transcript) } : null),
  );
  // Another copy of this webhook got there first: its reply.
  if (!saved) return repeatedTurn(deps, callId, turn);
  // The caller hung up before this reached us: the link still goes.
  if (saved.ended) {
    await finishAndText(deps, callId);
    return [];
  }

  let reply: ReceptionistReply;
  try {
    if (!deps.receptionist) throw new Error('the AI receptionist is switched off');
    reply = await deps.receptionist(parseTranscript(saved.transcript));
  } catch (error) {
    // Claude slow or down: the caller still gets the link, rather than dead air.
    logFailure('asking the AI receptionist', error);
    return finishReceptionist(deps, callId, saved.transcript, withCaller, fallbackClosing(withCaller, known));
  }
  // Time's up: goodbye (with the link if they need one), whatever was next.
  if (reply.action === 'listen' && turn >= RECEPTIONIST_MAX_CALLER_TURNS) {
    reply = { ...reply, action: 'finish', say: reply.sendLink ? RECEPTIONIST_FALLBACK_GOODBYE : PLAIN_GOODBYE };
  }
  if (reply.action === 'finish') {
    return finishReceptionist(deps, callId, saved.transcript, withCaller, {
      words: closingWords(reply), summary: receptionistSummary(reply), sendLink: reply.sendLink, name: cleanName(reply.name),
    });
  }

  const said = oneLine(reply.say);
  // A last check: never a price or an arrival time, whatever Claude wrote.
  const say = !said ? RECEPTIONIST_AGAIN : soundsLikePriceOrTime(said) ? NO_PRICE_OR_TIME : said;
  await store.writeReceptionistTranscript(
    callId, saved.transcript, renderTranscript([...withCaller, { role: 'receptionist', text: say }], { soFar: soFarNotes(reply) }),
  );
  return receptionistReplyNcco(config, callId, turn + 1, say);
}

/** The "So far" line's notes, exactly as kept. */
function soFarLine(transcript: string | null): string {
  const line = (transcript ?? '').split('\n').find((item) => item.startsWith('So far: '));
  return line ? line.slice('So far: '.length) : '';
}

/**
 * A turn already taken: the reply it got, waiting a little if it is still
 * being worked out. If it never comes (the first copy died), the call ends
 * with what is known, rather than dead air or a turn out of step.
 */
async function repeatedTurn(deps: FlowDeps, callId: string, turn: number): Promise<Ncco> {
  for (let waited = 0; ; waited += 1_000) {
    const state = await store.receptionistState(callId);
    if (!state || state.ended) return [];
    const turns = parseTranscript(state.transcript);
    if (state.status === 'assistant-sent') {
      const last = lastReceptionistWords(turns);
      return last ? receptionistGoodbyeNcco(last) : [];
    }
    if (state.status !== 'assistant') return [];
    const reply = replyToCallerTurn(turns, turn);
    if (reply) return receptionistReplyNcco(deps.config, callId, turn + 1, reply);
    if (waited >= RECEPTIONIST_REPEAT_WAIT_MS) {
      return finishReceptionist(deps, callId, state.transcript!, turns, fallbackClosing(turns, knownSoFar(state.transcript)));
    }
    await wait(deps, 1_000);
  }
}

/** The end without Claude's last word: what it knew so far, else what the caller said first. */
function fallbackClosing(turns: ReceptionistTurn[], known: KnownSoFar | null, textable = true): Closing {
  const first = turns.find((item) => item.role === 'caller');
  // No text reaches a caller from abroad: the team rings them back instead, as the goodbye says.
  const sendLink = textable && (known?.sendLink ?? true);
  const summary = known?.summary ?? (first ? receptionistSummary({ name: null, problem: first.text, tyreSize: null, location: null, callBack: false }) : 'No details given.');
  return {
    words: sendLink ? RECEPTIONIST_FALLBACK_GOODBYE : textable ? PLAIN_GOODBYE : NO_TEXT_GOODBYE,
    summary: textable || /Wants a call back\./.test(summary) ? summary : `${summary} Wants a call back.`,
    sendLink,
    name: known?.name ?? null,
  };
}

/** The last words: kept with the summary, then the link texted if it should go, the iPhones told either way. */
async function finishReceptionist(
  deps: FlowDeps, callId: string, expected: string, turns: ReceptionistTurn[], closing: Closing,
): Promise<Ncco> {
  const final = renderTranscript([...turns, { role: 'receptionist', text: closing.words }], { summary: closing.summary });
  const finished = await store.finishReceptionistTranscript(callId, expected, final);
  // Wrapped up by another webhook or the hang-up already: the goodbye all the same.
  if (finished) deps.defer(receptionistOutcome(deps, callId, finished, closing));
  return receptionistGoodbyeNcco(closing.words);
}

/** The end of the receptionist's note to the iPhones when no link went: how to reach the caller. */
const NO_TEXT_NOTE: Readonly<Record<CallerReach, string>> = {
  mobile: 'No link sent.',
  abroad: 'Number from abroad, no text: call them back.',
  landline: 'Landline, no text: call them back.',
  withheld: 'Withheld number, no text: call back on the number in the notes.',
};

/** Texts the link when it should go; otherwise tells the iPhones what the call was. */
function receptionistOutcome(deps: FlowDeps, callId: string, finished: store.AssistantFinish, closing: Closing): () => Promise<void> {
  if (closing.sendLink) return () => sendAssistantLink(deps, callId, finished, closing.name, closing.summary);
  return async () => {
    const reach = callerReach(finished.from);
    const abroad = reach === 'abroad';
    await deps.push({
      kind: 'phone_voicemail',
      title: `AI receptionist: ${callerLabel(finished.from)}`,
      body: `${closing.summary} ${NO_TEXT_NOTE[reach]}`,
      data: { callId },
    });
    // A caller from abroad no text reaches, waiting to be rung back.
    if (abroad && /Wants a call back\./.test(closing.summary)) {
      deps.defer(() => ringBrief(deps, callId, finished.from, 'abroad'));
    }
  };
}

// ---------------------------------------------------------------------------
// After the receptionist's call, the team member is rung with what it did:
// the booking it texted the caller, or a caller from abroad to ring back. He
// can ask about the call, and Claude answers from the call as it was kept.

function isBriefOutcome(value: string): value is BriefOutcome {
  return value === 'texted' || value === 'abroad';
}

async function ringBrief(deps: FlowDeps, callId: string, from: string | null, outcome: BriefOutcome): Promise<void> {
  const person = deps.config.team;
  if (!person) return;
  // His own phone made the call: nothing to tell him.
  if (normaliseUkNumber(from) === person.number) return;
  // He took the call himself (pressed 1 when the receptionist rang him for the caller): he knows.
  const call = await store.findCall(callId);
  if (call?.answeredSlot?.startsWith(store.TEAM_SLOT_PREFIX)) return;
  try {
    await deps.api.createCall({
      to: [{ type: 'phone', number: person.number }],
      from: { type: 'phone', number: deps.config.number },
      answer_url: [webhookUrl(deps.config, 'leg-answer', { call: callId, mode: 'brief', slot: outcome })],
      event_url: [webhookUrl(deps.config, 'event', { call: callId, kind: 'brief' })],
      ringing_timer: BRIEF_RING_SECONDS,
      length_timer: BRIEF_LENGTH_SECONDS,
      // His voicemail picking up: no brief left on it (the iPhones have the alert).
      machine_detection: 'hangup',
    });
  } catch (error) {
    logFailure('ringing the team with the brief', error);
  }
}

// ---------------------------------------------------------------------------
// A customer is rung when their fitter sets off (the driver app's "en route"),
// once the AI receptionist is on for customers: a Tyre Rescue booking, a UK mobile.

export interface UpdateBooking {
  id: string;
  customerName: string | null;
  customerPhone: string | null;
  sourceApp: string | null;
}

/** The first name to greet them by, or none ("Customer" is the placeholder when no name was given). */
function greetingName(name: string | null): string | null {
  const first = cleanName(name)?.split(' ')[0] ?? null;
  return first && first.toLowerCase() !== 'customer' ? first : null;
}

/** Rings the customer to say their fitter is on the way. True when the call was placed. */
export async function ringOnTheWay(deps: FlowDeps, booking: UpdateBooking): Promise<boolean> {
  if (assistantMode(deps.config) !== 'on') return false;
  if ((booking.sourceApp ?? 'tyre_rescue') !== 'tyre_rescue') return false;
  const number = normaliseUkNumber(booking.customerPhone);
  if (!number || !isUkMobile(number)) return false;
  try {
    await deps.api.createCall({
      to: [{ type: 'phone', number }],
      from: { type: 'phone', number: deps.config.number },
      ncco: onTheWayNcco(deps.config, booking.id, greetingName(booking.customerName)),
      event_url: [webhookUrl(deps.config, 'event', { call: booking.id, kind: 'update' })],
      ringing_timer: UPDATE_RING_SECONDS,
      length_timer: UPDATE_LENGTH_SECONDS,
    });
    console.info('[phone] update call placed', JSON.stringify({ kind: 'on_the_way' }));
    return true;
  } catch (error) {
    logFailure('ringing the customer with an update', error);
    return false;
  }
}

/** The customer pressed 1 on the update (else it ends): the team is told to ring them back. */
async function updateInput(deps: FlowDeps, bookingId: string, body: Body): Promise<Ncco> {
  const dtmf = (body.dtmf && typeof body.dtmf === 'object' ? body.dtmf : {}) as Body;
  if (str(dtmf.digits) !== '1') return onTheWayByeNcco();
  // The team is told even if the booking cannot be looked up just now.
  const booking = await store.bookingForUpdate(bookingId).catch((error: unknown) => {
    logFailure('finding the booking for an update call', error);
    return null;
  });
  const phone = normaliseUkNumber(booking?.phone);
  const who = booking
    ? `${cleanName(booking.name) ?? 'The customer'}${phone ? ` (${formatUkNumber(phone)})` : ''}, booking ${booking.ref},`
    : 'A customer';
  await deps.push({
    kind: 'phone_voicemail',
    title: 'Ring back: fitter on the way',
    body: `${who} pressed 1 on the call saying their fitter is on the way: something has changed. Ring them back.`,
  });
  return onTheWayCallBackNcco();
}

/** The longest a brief can last: a few questions. */
const BRIEF_LENGTH_SECONDS = 600;

async function briefCall(callId: string): Promise<{ call: store.CallRef; transcript: string } | null> {
  const call = await store.findCall(callId);
  const state = await store.receptionistState(callId);
  if (!call || !state?.transcript || !isReceptionistTranscript(state.transcript)) return null;
  return { call, transcript: state.transcript };
}

/** What he hears first (and on 1). */
async function bookingBrief(deps: FlowDeps, callId: string, outcome: BriefOutcome, turn: number): Promise<Ncco> {
  const person = deps.config.team;
  const kept = await briefCall(callId);
  if (!person || !kept) return teamBookingBriefGoodbyeNcco();
  const text = teamBookingBriefText({
    name: person.name, from: kept.call.from, department: kept.call.department, summary: keptSummary(kept.transcript), outcome,
  });
  return teamBookingBriefNcco(deps.config, callId, outcome, turn, text);
}

const BRIEF_NO_ANSWER = "Sorry, I can't look that up right now. Everything from the call is in Assisted Chat.";

/** He pressed 1, asked something, or said nothing: the brief again, an answer, or goodbye. */
async function briefInput(deps: FlowDeps, callId: string, outcome: string, turn: number, body: Body): Promise<Ncco> {
  if (!isBriefOutcome(outcome) || !Number.isInteger(turn) || turn < 1 || turn >= BRIEF_MAX_TURNS) return teamBookingBriefGoodbyeNcco();
  const dtmf = (body.dtmf && typeof body.dtmf === 'object' ? body.dtmf : {}) as Body;
  if (str(dtmf.digits) === '1') return bookingBrief(deps, callId, outcome, turn + 1);
  const question = heardSpeech(body);
  const kept = question ? await briefCall(callId) : null;
  if (!question || !kept) return teamBookingBriefGoodbyeNcco();
  let answer = BRIEF_NO_ANSWER;
  if (deps.briefAnswer) {
    try {
      answer = oneLine(await deps.briefAnswer({ transcript: kept.transcript, callerNumber: spokenAnyNumber(kept.call.from) }, question)) || BRIEF_NO_ANSWER;
    } catch (error) {
      logFailure('answering on the brief', error);
    }
  }
  return teamBookingBriefNcco(deps.config, callId, outcome, turn + 1, `${answer} Anything else? Or press 1 to hear the brief again.`);
}

/** Ends the customer's leg when nobody of ours is left on an answered call. */
async function endIfAlone(deps: FlowDeps, callId: string): Promise<void> {
  const call = await store.findCall(callId);
  if (!call || call.ended || call.status !== 'answered') return;
  if (!(await store.hasOpenAgentLegs(callId))) await hangUpCaller(deps, callId);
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
// Recordings: a voicemail (then its transcript), or a whole call (kind=call).

function secondsBetween(start: unknown, end: unknown): number | null {
  const from = Date.parse(String(start ?? ''));
  const to = Date.parse(String(end ?? ''));
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? Math.round((to - from) / 1000) : null;
}

export async function handleRecording(deps: FlowDeps, query: Query, body: Body): Promise<void> {
  const url = str(body.recording_url);
  if (!url) {
    // A recorded join gives its eventUrl for the recording, and Vonage's guide says a
    // conversation's eventUrl also gets its call states. Should the taker's states come
    // here, they are that leg's: hanging up still ends the customer's call at once.
    const status = str(body.status);
    const uuid = str(body.uuid);
    const leg = status && uuid ? await store.findLegByUuid(uuid) : null;
    if (leg && status) await legEvent(deps, leg, uuid, status, body);
    return;
  }
  const call = await store.findCall(query.call ?? '');
  if (!call) return;
  const seconds = secondsBetween(body.start_time, body.end_time);
  if (query.kind === 'call') await store.saveCallRecording(call.id, url, seconds);
  else await store.saveVoicemailRecording(call.id, url, seconds);
}

/**
 * A recording that came to the event webhook. Its body names only the
 * conversation, and a taken call's conversation is named after the call
 * (tr-<call id>): Vonage tells us the name. Any other recording is not ours to file.
 */
async function recordingFromEvent(deps: FlowDeps, body: Body, url: string): Promise<void> {
  const conversationUuid = str(body.conversation_uuid);
  if (!conversationUuid || !isVonageApiUrl(url)) return;
  const name = await deps.api.conversationName(conversationUuid);
  const callId = callIdFromConversationName(name);
  const call = callId ? await store.findCall(callId) : null;
  if (!call) {
    // Ids only: enough to find it again in Vonage, should a call's recording go missing.
    console.warn('[phone] recording not filed', conversationUuid, name ? 'named' : 'unknown conversation');
    return;
  }
  await store.saveCallRecording(call.id, url, secondsBetween(body.start_time, body.end_time));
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
  // Vonage may send this webhook more than once: one alert per message.
  if (!(await store.claimVoicemailAlert(call.id))) return;
  const pressed = call.department ? `${DEPARTMENT_LABELS[call.department]}: ` : '';
  await deps.push({
    kind: 'phone_voicemail',
    title: `Voicemail from ${callerLabel(call.from)}`,
    body: `${pressed}${text ? `"${text}"` : 'No transcript. Listen to it in the app, Phone line.'}`,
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
    if (isRejected(error)) {
      await store.markLegNotStarted(callId, slot);
      await endIfAlone(deps, callId);
    } else {
      // Unclear whether it rang. An open transfer leg keeps the customer on, so
      // once it would have stopped ringing, a leg we never heard from is let go.
      deps.defer(async () => {
        await wait(deps, 35_000);
        if (await store.markLegNotStartedIfSilent(callId, slot)) await endIfAlone(deps, callId);
      });
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The sweep: puts right what a lost webhook or a failed Vonage request left
// hanging. Runs every minute from the cron, and while the panel is open.

export interface SweepResult {
  sentToVoicemail: number;
  callersEnded: number;
  closed: number;
  /** Callers who told the virtual assistant what happened and hung up, texted here. */
  assistantTexts: number;
}

export async function sweepStuckCalls(deps: FlowDeps): Promise<SweepResult> {
  const result: SweepResult = { sentToVoicemail: 0, callersEnded: 0, closed: 0, assistantTexts: 0 };

  // Ringing for longer than any leg can ring: give up on the legs, go to voicemail.
  for (const callId of await store.stuckRingingCallIds(deps.config.ringSeconds + RING_GRACE_SECONDS, MENU_LIMIT_SECONDS)) {
    const legs = await store.closeRingLegs(callId);
    await Promise.all(legs.map((leg) => (leg.legUuid
      ? deps.api.hangup(leg.legUuid).catch((error) => logFailure('stopping a stuck leg', error))
      : Promise.resolve())));
    const voicemail = await store.startVoicemailIfUnanswered(callId);
    if (voicemail) {
      await startVoicemail(deps, callId, voicemail);
      result.sentToVoicemail += 1;
    }
  }

  // In voicemail for longer than a message can last (180 s), or answered with
  // nobody of ours on it for a minute: end the customer's leg.
  for (const call of await store.strandedCallerLegs({ voicemailSeconds: 300, aloneSeconds: 60 })) {
    const hungUp = await deps.api.hangup(call.callerLegUuid).catch((error: unknown) => {
      logFailure('ending a stranded caller', error);
      return null;
    });
    // Already gone at Vonage, so its last event never reached us: close it here.
    if (hungUp === false) await store.finishCall(call.id, { duration: null, price: null });
    if (hungUp !== null) result.callersEnded += 1;
  }

  // Still open after hours: the events that would have closed them never came.
  for (const callId of await store.staleOpenCallIds(4)) {
    if (await store.finishCall(callId, { duration: null, price: null })) result.closed += 1;
  }

  // Told the virtual assistant what happened and hung up, but the link never went.
  for (const callId of await store.unfinishedAssistantCallIds(ASSISTANT_GRACE_SECONDS)) {
    const task = await wrapUpAfterHangUp(deps, callId);
    if (!task) continue;
    await task();
    result.assistantTexts += 1;
  }
  return result;
}
