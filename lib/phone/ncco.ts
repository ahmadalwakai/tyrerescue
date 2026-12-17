import { formatUkNumber, normaliseUkNumber, webhookUrl, type PhoneConfig } from './config';

/**
 * Call scripts. An NCCO is the list of steps Vonage runs on a leg: speak,
 * wait in a conversation, record, collect a key press.
 *
 * How an inbound call goes:
 *  - the caller waits in a conversation of their own, hearing a ringing tone;
 *  - meanwhile the panel and the staff mobiles are rung, each on its own leg;
 *  - the panel joins on answer; a mobile hears who is calling and joins on 1
 *    (so a mobile's own voicemail can never take the call);
 *  - if nobody takes it, the caller is moved to our voicemail.
 */

export type Ncco = Record<string, unknown>[];

const VOICE = { language: 'en-GB', style: 0 } as const;

export function conversationName(callId: string): string {
  return `tr-${callId}`;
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

/** The customer: a short hello, then a ringing tone until someone joins. */
export function callerWaitNcco(config: PhoneConfig, callId: string): Ncco {
  return [
    { action: 'talk', text: 'Thanks for calling Tyre Rescue. Connecting you now.', ...VOICE },
    {
      action: 'conversation',
      name: conversationName(callId),
      startOnEnter: false,
      musicOnHoldUrl: [new URL('/audio/phone-ringback.mp3', config.baseUrl).toString()],
    },
  ];
}

/** Someone of ours joining the customer. Leaving does not end the call for the others. */
export function agentJoinNcco(callId: string): Ncco {
  return [{ action: 'conversation', name: conversationName(callId), startOnEnter: true, endOnExit: false }];
}

/** A staff mobile: who is calling, and press 1 to take it. */
export function mobileWhisperNcco(
  config: PhoneConfig,
  callId: string,
  staffId: string,
  callerNumber: string | null,
  mode: 'ring' | 'transfer',
): Ncco {
  const intro = mode === 'transfer' ? 'Tyre Rescue. A call is being passed to you' : 'Tyre Rescue call';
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

/** An iPhone that answered after the call was taken, ended, or went to voicemail. */
export function callOverNcco(): Ncco {
  return [{ action: 'talk', text: 'This call has already been answered, or it has ended.', ...VOICE }];
}

export function alreadyTakenNcco(): Ncco {
  return [{ action: 'talk', text: 'This call has already been answered, or the caller has gone. Goodbye.', ...VOICE }];
}

/** The customer, when nobody took the call: leave a message after the tone. */
export function voicemailNcco(config: PhoneConfig, callId: string): Ncco {
  return [
    {
      action: 'talk',
      text: 'Sorry, nobody can take your call right now. Please leave your name, your number and where you are after the tone, and we will call you back.',
      ...VOICE,
    },
    {
      action: 'record',
      format: 'mp3',
      beepStart: true,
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

/** A call placed from the panel: ring the number, showing our number. */
export function dialOutNcco(config: PhoneConfig, callId: string, to: string): Ncco {
  return [
    {
      action: 'connect',
      from: config.number,
      timeout: 45,
      endpoint: [{ type: 'phone', number: to }],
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
