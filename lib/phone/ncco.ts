import { formatUkNumber, liveSocketUrl, normaliseUkNumber, webhookUrl, type PhoneConfig } from './config';
import { RECEPTIONIST_AGAIN, RECEPTIONIST_GREETING } from './receptionist';

/**
 * Call scripts. An NCCO is the list of steps Vonage runs on a leg: speak,
 * wait in a conversation, record, collect a key press.
 *
 * How an inbound call goes:
 *  - the caller hears the menu and presses 1, 2 or 3 (no key, twice: put
 *    through anyway, with no department);
 *  - then waits in a conversation of their own, hearing a ringing tone;
 *  - meanwhile the panel and the staff mobiles are rung, each on its own leg;
 *  - the panel joins on answer; a mobile hears who is calling and joins on 1
 *    (so a mobile's own voicemail can never take the call);
 *  - if nobody takes it, the caller is moved to our voicemail.
 */

export type Ncco = Record<string, unknown>[];

const VOICE = { language: 'en-GB', style: 0 } as const;

/** What the caller chose at the menu. */
export type Department = 'emergency' | 'garage' | 'enquiry';

/** The key pressed at the menu, as a department; null for no key or any other key. */
export function menuDepartment(digits: string | null): Department | null {
  if (digits === '1') return 'emergency';
  if (digits === '2') return 'garage';
  if (digits === '3') return 'enquiry';
  return null;
}

/** The same names the Assisted Chat app shows. */
export const DEPARTMENT_LABELS: Readonly<Record<Department, string>> = {
  emergency: 'Emergency mobile fitting',
  garage: 'Garage appointment',
  enquiry: 'General enquiry',
};

export function isDepartment(value: unknown): value is Department {
  return value === 'emergency' || value === 'garage' || value === 'enquiry';
}

/** How long the menu waits for a key once it has finished speaking. */
export const MENU_WAIT_SECONDS = 5;

const MENU_OPTIONS = 'For emergency mobile tyre fitting, press 1. '
  + 'To book an appointment at our garage, press 2. '
  + 'For general enquiries, press 3.';

/** The key for the virtual assistant, in the menu only while the app's switch is on (it replaced the hidden 9). */
export const RECEPTIONIST_KEY = '4';
export const RECEPTIONIST_OPTION = 'To talk to our virtual assistant, press 4.';

/** The menu as it is said: with key 4 while the receptionist answers calls. */
export function menuOptions(config: Pick<PhoneConfig, 'assistant'>): string {
  return (config.assistant ?? 'test') === 'on' ? `${MENU_OPTIONS} ${RECEPTIONIST_OPTION}` : MENU_OPTIONS;
}

export function conversationName(callId: string): string {
  return `tr-${callId}`;
}

/** Which call a conversation is, from the name we gave it; null for a name that is not ours. */
export function callIdFromConversationName(name: string | null | undefined): string | null {
  const match = /^tr-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(name ?? '');
  return match ? match[1].toLowerCase() : null;
}

/** "0 7 7 0 0, 9 0 0, 1 2 3": digits a voice reads one by one. */
export function spokenNumber(e164: string | null | undefined): string {
  const number = normaliseUkNumber(e164);
  if (!number) return 'an unknown number';
  return formatUkNumber(number)
    .split(' ')
    .map((group) => group.split('').join(' '))
    .join(', ');
}

/** Any number said digit by digit: a UK one as usual, one from abroad as "plus 1, 2 0 2, ...". */
export function spokenAnyNumber(e164: string | null | undefined): string {
  if (normaliseUkNumber(e164)) return spokenNumber(e164);
  const digits = (e164 ?? '').trim().replace(/^\+/, '');
  if (!/^[1-9]\d{7,14}$/.test(digits)) return 'an unknown number';
  return `plus ${(digits.match(/.{1,3}/g) ?? []).map((group) => group.split('').join(' ')).join(', ')}`;
}

/** Every caller hears this first, in full: a key cannot skip it. */
export const RECORDING_NOTICE = 'Calls may be recorded for training and monitoring purposes.';

/**
 * The customer, first: the greeting and the recording notice, then the menu.
 * A key pressed while the menu speaks counts. The second time round says it
 * did not catch a key, and gives the menu alone.
 */
export function menuNcco(config: PhoneConfig, callId: string, again: boolean): Ncco {
  const greeting: Ncco = again ? [] : [
    { action: 'talk', text: `Thanks for calling Tyre Rescue. ${RECORDING_NOTICE}`, ...VOICE },
  ];
  return [
    ...greeting,
    {
      action: 'talk',
      text: again ? `Sorry, we did not catch that. ${menuOptions(config)}` : menuOptions(config),
      bargeIn: true,
      ...VOICE,
    },
    {
      action: 'input',
      type: ['dtmf'],
      dtmf: { maxDigits: 1, timeOut: MENU_WAIT_SECONDS },
      eventUrl: [webhookUrl(config, 'input', { call: callId, mode: again ? 'menu-again' : 'menu' })],
      eventMethod: 'POST',
    },
  ];
}

function connectingText(department: Department | null): string {
  if (department === 'emergency') return 'Connecting you to our emergency team now.';
  if (department === 'garage') return 'Connecting you to the garage now.';
  return 'Connecting you now.';
}

/** The customer, once they have chosen: a ringing tone until someone joins. */
export function callerWaitNcco(config: PhoneConfig, callId: string, department: Department | null): Ncco {
  return [
    { action: 'talk', text: connectingText(department), ...VOICE },
    {
      action: 'conversation',
      name: conversationName(callId),
      startOnEnter: false,
      musicOnHoldUrl: [new URL('/audio/phone-ringback.mp3', config.baseUrl).toString()],
    },
  ];
}

/** Vonage deletes a recording 30 days after it was made: after that there is nothing to play. */
export const RECORDING_KEPT_DAYS = 30;

/** Where Vonage reports a whole call's recording (not a voicemail's). */
function callRecordingWebhook(config: PhoneConfig, callId: string) {
  return { eventUrl: [webhookUrl(config, 'recording', { call: callId, kind: 'call' })], eventMethod: 'POST' };
}

/**
 * Someone of ours joining the customer. Leaving does not end the call for the
 * others. The one who takes the call starts its recording: a moderated
 * conversation records from when its moderator (startOnEnter) joins, so the
 * customer's wait is not in it. A transfer joins the call already recording.
 * Vonage sends this recording to the application's event webhook, not to the
 * eventUrl given here (seen on live calls, 18 Dec 2026): the event webhook
 * files it by the conversation's name. The eventUrl stays, should Vonage use it.
 */
export function agentJoinNcco(config: PhoneConfig, callId: string, record: boolean): Ncco {
  return [{
    action: 'conversation',
    name: conversationName(callId),
    startOnEnter: true,
    endOnExit: false,
    ...(record ? { record: true, ...callRecordingWebhook(config, callId) } : {}),
  }];
}

/** A staff mobile: who is calling, and press 1 to take it. */
export function mobileWhisperNcco(
  config: PhoneConfig,
  callId: string,
  staffId: string,
  callerNumber: string | null,
  mode: 'ring' | 'transfer',
  department: Department | null = null,
): Ncco {
  const intro = mode === 'transfer' ? 'Tyre Rescue. A call is being passed to you'
    : department === 'emergency' ? 'Tyre Rescue emergency call'
      : department === 'garage' ? 'Tyre Rescue garage booking call'
        : 'Tyre Rescue call';
  return [
    {
      action: 'talk',
      text: `${intro} from ${spokenNumber(callerNumber)}. Press 1 to answer.`,
      bargeIn: true,
      ...VOICE,
    },
    {
      action: 'input',
      type: ['dtmf'],
      dtmf: { maxDigits: 1, timeOut: 8 },
      eventUrl: [webhookUrl(config, 'input', { call: callId, staff: staffId, mode })],
      eventMethod: 'POST',
    },
  ];
}

// ---------------------------------------------------------------------------
// The AI receptionist ringing the team (Abdullah) for a caller who wants a person.

/** How long his phone rings before the receptionist tells the caller he'll ring back. */
export const TEAM_RING_SECONDS = 30;

/**
 * What he hears when he picks up: who wants him and what about, read from the
 * receptionist's notes, then 1 to talk to them now, 2 to hear it again. He can
 * press a key while it is still being read.
 */
export function teamBriefNcco(config: PhoneConfig, callId: string, slot: string, brief: string): Ncco {
  return [
    { action: 'talk', text: brief, bargeIn: true, ...VOICE },
    {
      action: 'input',
      type: ['dtmf'],
      dtmf: { maxDigits: 1, timeOut: 10 },
      eventUrl: [webhookUrl(config, 'input', { call: callId, slot, mode: 'team' })],
      eventMethod: 'POST',
    },
  ];
}

/** The words of the brief: the receptionist's summary (without "Wants a call back") and the caller's number. */
export function teamBriefText(name: string, summary: string | null, from: string | null): string {
  const details = (summary ?? '').replace(/\s*Wants a call back\.\s*/g, ' ').trim();
  const about = details && details !== 'No details given.' ? details : "They haven't given any details yet.";
  return `Hi ${name}, it's the Tyre Rescue AI receptionist. A caller would like to speak to you. ${about} `
    + `They're calling from ${spokenNumber(from)}. Press 1 to talk to them now, or 2 to hear this again.`;
}

// ---------------------------------------------------------------------------
// After a call: the team member is rung with what the receptionist did (a
// booking made, or a caller from abroad to ring back), and can ask about it.

/** What the brief is about: a booking texted to the caller, or a caller from abroad no text reaches. */
export type BriefOutcome = 'texted' | 'abroad';

/** How long his phone rings for the brief. */
export const BRIEF_RING_SECONDS = 30;
/** The questions he can ask on one brief. */
export const BRIEF_MAX_TURNS = 8;

const BRIEF_PRESSED: Readonly<Record<Department, string>> = {
  emergency: ' for an emergency callout',
  garage: ' about the garage',
  enquiry: ' with a general enquiry',
};

/** What he hears first. */
export function teamBookingBriefText(input: {
  name: string; from: string | null; department: Department | null; summary: string | null; outcome: BriefOutcome;
}): string {
  const details = (input.summary ?? '').replace(/\s*Wants a call back\.\s*/g, ' ').trim();
  const about = details && details !== 'No details given.' ? `${details} ` : '';
  const pressed = input.department ? BRIEF_PRESSED[input.department] : '';
  if (input.outcome === 'abroad') {
    return `Hi ${input.name}, it's the Tyre Rescue AI receptionist. A caller from abroad called${pressed}, and no text can reach them, `
      + `so they need you to ring them back. ${about}Their number is ${spokenAnyNumber(input.from)}. `
      + 'Ask me anything about the call, or press 1 to hear this again.';
  }
  return `Hi ${input.name}, it's the Tyre Rescue AI receptionist with a new booking. ${spokenNumber(input.from)} called${pressed}. ${about}`
    + 'I texted them the booking link: they share exactly where they are and check the tyre size on it, '
    + 'and then their price comes to you in Assisted Chat to confirm. Ask me anything about the call, or press 1 to hear this again.';
}

/** Says this, then listens for his question (or 1 to hear the brief again). */
export function teamBookingBriefNcco(config: PhoneConfig, callId: string, outcome: BriefOutcome, turn: number, text: string): Ncco {
  return [
    { action: 'talk', text, bargeIn: true, ...RECEPTIONIST_VOICE },
    {
      action: 'input',
      type: ['dtmf', 'speech'],
      dtmf: { maxDigits: 1, timeOut: 10 },
      speech: { language: 'en-GB', endOnSilence: 1.5, startTimeout: 10, maxDuration: 30 },
      eventUrl: [webhookUrl(config, 'input', { call: callId, mode: 'brief', slot: outcome, turn: String(turn) })],
      eventMethod: 'POST',
    },
  ];
}

/** He's done, or has asked as much as one brief allows. */
export function teamBookingBriefGoodbyeNcco(): Ncco {
  return [{ action: 'talk', text: 'Okay. Everything from the call is in Assisted Chat. Bye for now.', ...RECEPTIONIST_VOICE }];
}

// ---------------------------------------------------------------------------
// A customer is rung when their fitter sets off.

/** What the customer hears when their fitter sets off. */
export function onTheWayText(name: string | null): string {
  return `Hi${name ? ` ${name}` : ''}, this is Tyre Rescue with an update on your booking. Your fitter is on the way to you now. `
    + 'Please stay with the vehicle, somewhere safe. If anything has changed, press 1 now and the team will ring you straight back.';
}

/** How long the customer's phone rings for the update, and the longest the call lasts. */
export const UPDATE_RING_SECONDS = 40;
export const UPDATE_LENGTH_SECONDS = 120;

export function onTheWayNcco(config: PhoneConfig, bookingId: string, name: string | null): Ncco {
  return [
    { action: 'talk', text: onTheWayText(name), bargeIn: true, ...RECEPTIONIST_VOICE },
    {
      action: 'input',
      type: ['dtmf'],
      dtmf: { maxDigits: 1, timeOut: 6 },
      eventUrl: [webhookUrl(config, 'input', { call: bookingId, mode: 'update' })],
      eventMethod: 'POST',
    },
  ];
}

/** No key pressed (or another one): the update ends. */
export function onTheWayByeNcco(): Ncco {
  return [{ action: 'talk', text: 'Thank you, see you soon. Goodbye.', ...RECEPTIONIST_VOICE }];
}

/** They pressed 1: the team is told to ring them back. */
export function onTheWayCallBackNcco(): Ncco {
  return [{ action: 'talk', text: "Thanks. I've let the team know, and they'll ring you back in a few minutes. Goodbye.", ...RECEPTIONIST_VOICE }];
}

/** He pressed 1: told it's coming, then a ringing tone until the receptionist has told the caller and they join. */
export function teamJoinNcco(config: PhoneConfig, callId: string): Ncco {
  return [
    { action: 'talk', text: 'Putting you through now.', ...VOICE },
    {
      action: 'conversation',
      name: conversationName(callId),
      startOnEnter: false,
      musicOnHoldUrl: [new URL('/audio/phone-ringback.mp3', config.baseUrl).toString()],
    },
  ];
}

/** The caller, once handed to him: into the call with him, which starts (and is recorded) as they join. */
export function teamCallerJoinNcco(config: PhoneConfig, callId: string): Ncco {
  return agentJoinNcco(config, callId, true);
}

/** He pressed 1, but the caller has gone or the receptionist has already said goodbye. */
export function teamTooLateNcco(): Ncco {
  return [{ action: 'talk', text: "Sorry, the caller has already gone. Their details are in the app. Goodbye.", ...VOICE }];
}

/** He didn't press 1: the caller is told he'll ring them back. */
export function teamLaterNcco(): Ncco {
  return [{ action: 'talk', text: "No problem. I'll tell them you'll ring them back. Their details are in the app. Goodbye.", ...VOICE }];
}

/** An iPhone that answered after the call was taken, ended, or went to voicemail. */
export function callOverNcco(): Ncco {
  return [{ action: 'talk', text: 'This call has already been answered, or it has ended.', ...VOICE }];
}

export function alreadyTakenNcco(): Ncco {
  return [{ action: 'talk', text: 'This call has already been answered, or the caller has gone. Goodbye.', ...VOICE }];
}

/** The tone before a voicemail: a 16-bit WAV, as Vonage's stream step needs. */
export const VOICEMAIL_TONE_PATH = '/audio/voicemail-tone.wav';

/**
 * The customer, when nobody took the call: leave a message after the tone.
 * The tone is ours and ends before the recording starts: Vonage's own
 * (beepStart) would be at the start of every message staff play back.
 */
export function voicemailNcco(config: PhoneConfig, callId: string): Ncco {
  return [
    {
      action: 'talk',
      text: 'Sorry, nobody can take your call right now. Please leave your name, your number and where you are after the tone, and we will call you back.',
      ...VOICE,
    },
    { action: 'stream', streamUrl: [new URL(VOICEMAIL_TONE_PATH, config.baseUrl).toString()] },
    {
      action: 'record',
      format: 'mp3',
      beepStart: false,
      endOnSilence: 5,
      endOnKey: '#',
      timeOut: 180,
      eventUrl: [webhookUrl(config, 'recording', { call: callId })],
      eventMethod: 'POST',
      transcription: {
        language: 'en-GB',
        eventUrl: [webhookUrl(config, 'transcription', { call: callId })],
        eventMethod: 'POST',
      },
    },
    { action: 'talk', text: 'Thank you. We will call you back. Goodbye.', ...VOICE },
  ];
}

// ---------------------------------------------------------------------------
// The virtual assistant: when nobody can take an emergency call, it asks what
// happened and the caller's name, then texts them the location link (where
// they share where they are and their tyre size, and staff confirm the price).
// It never gives a price, a time, or takes a payment.

/** The webhook modes of the assistant's questions. */
export type AssistantStep = 'assistant-problem' | 'assistant-problem-again' | 'assistant-name';
export const ASSISTANT_STEPS: readonly AssistantStep[] = ['assistant-problem', 'assistant-problem-again', 'assistant-name'];

/** Words callers are likely to use, so the speech recognition expects them. */
const PROBLEM_HINTS = [
  'puncture', 'slow puncture', 'flat tyre', 'blowout', 'burst tyre', 'new tyres', 'tyre change',
  'locking wheel nut', 'spare wheel', 'motorway', 'hard shoulder', 'car park',
];

function assistantQuestion(config: PhoneConfig, callId: string, step: AssistantStep, text: string, maxDuration: number, context?: string[]): Ncco {
  return [
    { action: 'talk', text, bargeIn: true, ...VOICE },
    {
      action: 'input',
      type: ['speech'],
      speech: {
        language: 'en-GB',
        endOnSilence: 1.2,
        startTimeout: 8,
        maxDuration,
        ...(context ? { context } : {}),
      },
      eventUrl: [webhookUrl(config, 'input', { call: callId, mode: step })],
      eventMethod: 'POST',
    },
  ];
}

/** The caller nobody could answer, first: what happened? */
export function assistantStartNcco(config: PhoneConfig, callId: string): Ncco {
  return assistantQuestion(
    config, callId, 'assistant-problem',
    "Sorry, our team can't get to the phone right now. I'm Tyre Rescue's virtual assistant, and I can get things moving for you. In a few words, what's happened?",
    30, PROBLEM_HINTS,
  );
}

/** Nothing was heard the first time: asked once more, then voicemail. */
export function assistantProblemAgainNcco(config: PhoneConfig, callId: string): Ncco {
  return assistantQuestion(config, callId, 'assistant-problem-again', "Sorry, I didn't catch that. What's happened with your tyre?", 30, PROBLEM_HINTS);
}

export function assistantNameNcco(config: PhoneConfig, callId: string): Ncco {
  return assistantQuestion(config, callId, 'assistant-name', 'Thanks. And what is your name?', 8);
}

/** The end: the link is texted after this is said, so the caller is told to expect it. */
export function assistantGoodbyeNcco(name: string | null): Ncco {
  return [{
    action: 'talk',
    text: `Thank you${name ? `, ${name}` : ''}. I'm texting you a link now. Tap it to share where you are and your tyre size, `
      + 'and our team will confirm your price on that page. Goodbye.',
    ...VOICE,
  }];
}

// ---------------------------------------------------------------------------
// The AI receptionist: the same place in the call as the virtual assistant,
// but Claude decides what to say each turn (receptionist.ts). Each answer
// carries its turn number, so a webhook Vonage sends twice gets the same reply.

export type ReceptionistStep = 'ai-turn' | 'ai-again';
export const RECEPTIONIST_STEPS: readonly ReceptionistStep[] = ['ai-turn', 'ai-again'];

/** The premium (more natural) version of the same voice, where Vonage has one. */
const RECEPTIONIST_VOICE = { ...VOICE, premium: true } as const;

function receptionistListen(config: PhoneConfig, callId: string, step: ReceptionistStep, turn: number, text: string): Ncco {
  return [
    { action: 'talk', text, bargeIn: true, ...RECEPTIONIST_VOICE },
    {
      action: 'input',
      type: ['speech'],
      speech: {
        language: 'en-GB',
        // Room for a pause mid-sentence ("my name is... Sam") before it counts as done.
        endOnSilence: 1.5,
        startTimeout: 8,
        maxDuration: 40,
        context: PROBLEM_HINTS,
      },
      eventUrl: [webhookUrl(config, 'input', { call: callId, mode: step, turn: String(turn) })],
      eventMethod: 'POST',
    },
  ];
}

/** The caller nobody could answer, first. */
export function receptionistStartNcco(config: PhoneConfig, callId: string): Ncco {
  return receptionistListen(config, callId, 'ai-turn', 1, RECEPTIONIST_GREETING);
}

/** Nothing heard: asked again once for this turn. */
export function receptionistAgainNcco(config: PhoneConfig, callId: string, turn: number): Ncco {
  return receptionistListen(config, callId, 'ai-again', turn, RECEPTIONIST_AGAIN);
}

/** Claude's reply, then the caller's next turn. */
export function receptionistReplyNcco(config: PhoneConfig, callId: string, turn: number, text: string): Ncco {
  return receptionistListen(config, callId, 'ai-turn', turn, text);
}

/** The last words; the call ends after them. */
export function receptionistGoodbyeNcco(text: string): Ncco {
  return [{ action: 'talk', text, ...RECEPTIONIST_VOICE }];
}

/**
 * The longest a live conversation can last, in seconds, before Vonage ends it:
 * just under the 800 s the live route may run (the receptionist itself wraps
 * up at eleven and a half minutes).
 */
export const LIVE_CALL_LIMIT_SECONDS = 790;

/**
 * The live AI receptionist: the caller's audio goes both ways over a
 * WebSocket to our server (live/session.ts), which hears them, asks Claude and
 * speaks with a natural voice. If the socket cannot be opened, or closes before
 * the call is wrapped up, the event webhook (kind "live") says what happens next.
 */
export function liveStartNcco(config: PhoneConfig, callId: string): Ncco {
  return [{
    action: 'connect',
    eventType: 'synchronous',
    eventUrl: [webhookUrl(config, 'event', { call: callId, kind: 'live' })],
    eventMethod: 'POST',
    from: config.number,
    limit: LIVE_CALL_LIMIT_SECONDS,
    endpoint: [{
      type: 'websocket',
      uri: liveSocketUrl(config, callId),
      'content-type': 'audio/l16;rate=16000',
      headers: { call: callId },
      authorization: { type: 'vonage' },
    }],
  }];
}

/** Said to a customer we call, when they answer and before they hear us (a static NCCO). */
export const OUTBOUND_NOTICE_PATH = '/phone/recording-notice.json';

/**
 * A call placed from the panel or an iPhone: record it, ring the number
 * showing our number, and tell the customer it may be recorded when they
 * answer. Until then the one calling hears a UK ringing tone.
 */
export function dialOutNcco(config: PhoneConfig, callId: string, to: string): Ncco {
  return [
    { action: 'record', format: 'mp3', ...callRecordingWebhook(config, callId) },
    {
      action: 'connect',
      from: config.number,
      timeout: 45,
      endpoint: [{
        type: 'phone',
        number: to,
        onAnswer: {
          url: new URL(OUTBOUND_NOTICE_PATH, config.baseUrl).toString(),
          ringbackTone: new URL('/audio/phone-ringback.mp3', config.baseUrl).toString(),
        },
      }],
      eventUrl: [webhookUrl(config, 'event', { call: callId, slot: 'callee', kind: 'callee' })],
      eventMethod: 'POST',
    },
  ];
}

/** Said to a caller when the system cannot take the call at all. */
export function unavailableNcco(): Ncco {
  return [
    {
      action: 'talk',
      text: 'Sorry, we cannot take your call right now. Please try again in a few minutes, or book online at tyre rescue dot U K.',
      ...VOICE,
    },
  ];
}

export function rejectedDialNcco(): Ncco {
  return [{ action: 'talk', text: 'That number cannot be called from here.', ...VOICE }];
}
