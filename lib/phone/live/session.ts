import type { Department } from '../ncco';
import {
  LIVE_GREETING, MAX_CALLER_WORDS, NO_PRICE_OR_TIME, NO_PRICE_OR_TIME_NO_TEXT, NO_TEXT_GOODBYE, PLAIN_GOODBYE, RECEPTIONIST_FALLBACK_GOODBYE, RECEPTIONIST_LINK_SENTENCE,
  callerTurnCount, cleanName, oneLine, receptionistSummary, renderTranscript, soFarNotes, soundsLikePriceOrTime,
  type ReceptionistTurn,
} from '../receptionist';
import { FrameBuffer, firstPieceEnd, sentenceEnd } from './frames';

/**
 * The live AI receptionist, one call at a time. Vonage streams the caller's
 * audio to us over a WebSocket and plays back whatever audio we send. Here:
 * the caller is heard (Deepgram), Claude replies, and each sentence is spoken
 * (ElevenLabs) as soon as Claude has written it. The caller can talk over it:
 * the voice stops at once and listens.
 *
 * The conversation is kept on the call exactly as the turn-based receptionist
 * keeps it (receptionist.ts), so a hang-up, the sweep and the app all work the
 * same. If anything here fails, the socket is closed and the event webhook
 * (flow.ts, handleLiveEvent) carries on from what was kept: the turn-based
 * receptionist if this never got going, voicemail if the caller said nothing,
 * else a goodbye with the link.
 */

/** What Claude knows so far, from its call_notes tool. */
export interface LiveNotes {
  /** The caller needs a fitter or tyres: the link is texted when the call ends. */
  sendLink: boolean;
  /** What was just said is the goodbye. */
  endCall: boolean;
  callBack: boolean;
  name: string | null;
  problem: string | null;
  tyreSize: string | null;
  location: string | null;
  /** How many tyres (1 to 6), for their booking. */
  tyreCount?: number | null;
  /** When they want it: now, a day and time, or at the garage. */
  when?: string | null;
  /** The caller has gone to check or fetch something (the tyre size): silence is waited out longer. */
  hold?: boolean;
  /** The caller asked for a person, and was told the team is being rung for them. */
  putThrough?: boolean;
  /** None written yet by Claude: carried only to tell it nobody can be rung. */
  unwritten?: boolean;
  /** Where ringing the team has got to (off: nobody can be rung): the receptionist's own news for Claude, never from Claude. */
  teamCall?: 'ringing' | 'missed' | 'off';
}

/**
 * The caller started a turn, said more, may have finished (eager: a reply can be
 * got ready), carried on after that after all (resumed), or finished it (end).
 */
export type TurnKind = 'start' | 'update' | 'eager' | 'resumed' | 'end';

/** Hearing the caller (Deepgram). */
export interface Ears {
  send(audio: Buffer): void;
  close(): void;
}
export interface EarsEvents {
  /** The caller started a turn, said more, or finished it. */
  turn(kind: TurnKind, transcript: string): void;
  /** Hearing stopped (null: closed by us). */
  closed(error: Error | null): void;
}
export type OpenEars = (events: EarsEvents) => Promise<Ears>;

/** The voice (ElevenLabs): 16 kHz PCM for one piece of text, as it is made. */
export type Speak = (text: string, previous: string | null, signal: AbortSignal) => AsyncIterable<Uint8Array>;

/** What can be checked during the call (live/lookups.ts): plain sentences, never a price. */
export interface LiveLookups {
  area(place: string): Promise<string>;
  stock(size: string): Promise<string>;
  /** The caller's own bookings; enRoute when a fitter is driving to them now. */
  bookings(): Promise<{ text: string; enRoute: boolean }>;
}

/** The same lookups, as Claude uses them while it writes a reply. */
export interface BrainLookups {
  area(place: string): Promise<string>;
  stock(size: string): Promise<string>;
  bookings(): Promise<string>;
}

/** Claude: its words as it writes them (onText), then its notes (null: it gave none). */
/** The notes Claude gave before its reply failed, if it gave any (the brain attaches them to the error). */
export function notesOfFailure(error: unknown): LiveNotes | null {
  const notes = (error as { notes?: unknown } | null)?.notes;
  return notes && typeof notes === 'object' ? notes as LiveNotes : null;
}

/** Who is calling, as Claude is told before the conversation. */
export interface LiveCaller {
  /** What they pressed at the menu (null: 4, or no key that counts). */
  department: Department | null;
  /** A UK mobile: the link can go by text. False for a landline, a withheld number or a number abroad. */
  textable: boolean;
  /** Which kind of number it is, for what the receptionist says about a call back (unset: told by textable alone). */
  reach?: 'mobile' | 'abroad' | 'landline' | 'withheld';
}

export type LiveBrain = ((
  turns: ReceptionistTurn[], onText: (delta: string) => void, signal: AbortSignal, lookups?: BrainLookups,
  /** The notes Claude gave last (null: none yet). It calls call_notes again only when something changed. */
  known?: LiveNotes | null,
  caller?: LiveCaller,
) => Promise<LiveNotes | null>) & {
  /** Gets ready while the greeting plays, so the first reply is quick too. Best effort. */
  warm?: () => void;
};

/** Our end of Vonage's WebSocket. */
export interface CallLine {
  audio(frames: Buffer): void;
  command(message: Record<string, unknown>): void;
  close(code: number, reason: string): void;
}

/** How the call ends: the last words, the summary, and whether the link goes. */
export interface LiveClosing {
  words: string;
  summary: string;
  sendLink: boolean;
  name: string | null;
}

/** The conversation as kept on the call (phone_calls), written only if it is unchanged since we last wrote it. */
export interface LiveRecord {
  write(expected: string | null, next: string): Promise<{ ended: boolean; transcript: string } | null>;
  /** Puts back "nothing kept yet", so the event webhook gives the caller the turn-based receptionist. */
  clear(expected: string): Promise<boolean>;
  /** Keeps the summary and texts the link (or tells the iPhones). False: wrapped up already. */
  finish(expected: string, turns: ReceptionistTurn[], closing: LiveClosing): Promise<boolean>;
  /** The caller hung up: wraps up from what was kept (the hang-up event may already have). */
  hungUp(): Promise<void>;
}

/** Before Claude has written any notes: shown only to tell it nobody can be put through. */
const NO_NOTES: LiveNotes = {
  sendLink: false, endCall: false, callBack: false, name: null, problem: null, tyreSize: null, location: null, unwritten: true,
};

/** Ringing the team (Abdullah) for a caller who wants a person (flow.ts). */
export interface LiveTeam {
  /** Who is rung, as the caller hears it. */
  name: string;
  /** Rings them with what the receptionist knows: the call's slot, or null when it couldn't be placed. */
  ring(): Promise<string | null>;
  /** Where that call has got to: they pressed 1 (accepted), it's still going, or it's over. */
  state(slot: string): Promise<'accepted' | 'ringing' | 'ended'>;
  /** Ends the call to them: the caller has gone on without them. */
  stop(slot: string): Promise<void>;
}

export interface Timers {
  set(task: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface LiveDeps {
  ears: OpenEars;
  speak: Speak;
  brain: LiveBrain;
  record: LiveRecord;
  line: CallLine;
  lookups?: LiveLookups;
  /** Who is rung for a caller who wants a person; missing: nobody, and the team rings them back. */
  team?: LiveTeam;
  timers?: Timers;
  now?: () => number;
  /** Timings and reasons only: nothing the caller said. */
  log?: (what: string, details?: Record<string, unknown>) => void;
  /** Who is calling; missing: a UK mobile, nothing pressed. */
  caller?: LiveCaller;
}

/** No word from the caller after we finish speaking: asked once if they're there. */
export const LIVE_SILENCE_MS = 10_000;
/** The same, while they've gone to check something (the tyre size on the car). */
export const LIVE_HOLD_SILENCE_MS = 45_000;
/** After asking if they're still there. */
export const LIVE_SILENCE_AGAIN_MS = 15_000;
/**
 * The caller decides when the call ends; this is only the ceiling, well before
 * the 800 s the function may run (the goodbye fits in the time left).
 */
export const LIVE_TALK_LIMIT_MS = 690_000;
/** Once time is up, how long a reply on its way may take before it is cut short. */
export const LIVE_TIME_UP_GRACE_MS = 15_000;
/** Once the call is wrapped up: hung up by then if Vonage never says the goodbye has played. */
export const LIVE_GOODBYE_WAIT_MS = 25_000;
/** From the start of the goodbye: hung up by then whatever happens. */
export const LIVE_GOODBYE_LIMIT_MS = 40_000;
/** "Yes" said over the end of a question: an answer, not "I'm listening". */
export const LIVE_ANSWER_WINDOW_MS = 2_500;
/** A write of the conversation that takes longer has failed. */
export const LIVE_WRITE_LIMIT_MS = 8_000;

/** Short answers to a question ("Is that right?" "Yeah."). */
const AFFIRMATIVE = new Set(['yeah', 'yes', 'yep', 'yup', 'ok', 'okay', 'right', 'sure', 'alright', 'fine', 'correct']);
/** Waiting for Vonage's first message on the socket. */
export const LIVE_CONNECT_WAIT_MS = 10_000;
/** Caller turns before the call is wrapped up whatever Claude says: a guard against a call that never ends. */
export const LIVE_MAX_CALLER_TURNS = 80;

export const LIVE_STILL_THERE = 'Are you still there?';

/** While the team is being rung: quiet this long, and the caller hears it's still ringing. */
export const LIVE_TEAM_HOLD_MS = 12_000;
/** How often we look whether they've picked up. */
export const LIVE_TEAM_POLL_MS = 1_000;
/**
 * How long the caller waits for the team before being told they'll be rung
 * back: the phone rings for 30 s, then the details take about 20 s to read.
 */
export const LIVE_TEAM_WAIT_MS = 60_000;
/** Until then, a late pick-up still puts the caller through (if the team call hasn't ended). */
export const LIVE_TEAM_WATCH_MS = 150_000;
/** Said in turn while it rings. */
export const LIVE_TEAM_HOLD_LINES = ["It's still ringing, bear with me.", 'Still trying, bear with me.', 'Just waiting for them to pick up.'] as const;

/** The team didn't pick up (or couldn't be rung): they'll ring the caller back. */
export function liveTeamMissed(name: string): string {
  return `I'm sorry, ${name} can't get to the phone just now. I've passed everything on, and ${name} will ring you back as soon as possible. Is there anything else I can help with meanwhile?`;
}

/** They picked up: the caller is put through. */
export function liveTeamPutThrough(name: string, late: boolean): string {
  return late ? `Oh, ${name} has just picked up after all. I'm putting you through now.` : `Good news, ${name} has picked up. I'm putting you through now.`;
}

/** Claude still looking things up at the end, or saying nothing about what it found: the trouble line. */
const LOOKUP_TROUBLE = new Set(['lookups ran out', 'no answer after lookup']);
/** Words went out, then the reply failed (a lookup that never came back): said rather than left in silence. */
export const LIVE_REPLY_TROUBLE =
  "Sorry, I couldn't check that just now, but the team will confirm it for you. Is there anything else I can help with?";

/** The ceiling reached (or the turns run out): the team rings back to finish, and the link goes if it's needed. */
export function liveTimeUpGoodbye(sendLink: boolean): string {
  const link = sendLink ? ", and I'm texting you the link now too" : '';
  return `I'm sorry, I'll have to let you go in a moment, but I'll get the team to ring you straight back to finish this off${link}. Thanks for calling Tyre Rescue. Goodbye.`;
}

/** Short sounds a caller makes while listening; they don't stop the voice. */
const BACKCHANNEL = new Set([
  'yeah', 'yes', 'yep', 'yup', 'ok', 'okay', 'mm', 'mhm', 'mmhm', 'mm-hm', 'mm-hmm', 'uh', 'huh', 'uh-huh', 'right', 'sure', 'aha', 'ah', 'oh', 'hmm', 'cool', 'fine', 'alright',
]);

function words(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z\s'-]/g, ' ').split(/\s+/).filter(Boolean);
}

/** "Yeah", "okay", "mm-hm": listening sounds, not an answer. */
export function isBackchannel(text: string): boolean {
  const said = words(text);
  return said.length > 0 && said.length <= 2 && said.every((word) => BACKCHANNEL.has(word));
}

/** A turn that ends like this was cut short: "My name is", "Can I", "I'm on the". */
const UNFINISHED_ENDINGS = new Set([
  'is', 'am', 'are', 'was', "i'm", 'im', 'my', 'your', 'our', 'the', 'a', 'an', 'to', 'and', 'but', 'or', 'so',
  'of', 'in', 'at', 'on', 'for', 'with', 'from', 'near', 'by', 'um', 'uh', 'er', 'erm', 'i', 'can', 'could', 'called',
]);

/** Once a turn sounds cut short: how long we wait for the rest before answering what we have. */
export const LIVE_UNFINISHED_WAIT_MS = 2_000;

/** The caller stopped mid-sentence ("My name is…"), so more is probably coming. */
export function soundsUnfinished(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.endsWith('?')) return false;
  if (trimmed.endsWith(',') || trimmed.endsWith('…') || trimmed.endsWith('...')) return true;
  // A road or a number at the end ("on the A9", "the M8", "two oh five") is whole, not "a" or "m".
  if (/\d/.test(trimmed.split(/\s+/).at(-1) ?? '')) return false;
  const said = words(trimmed);
  return said.length > 0 && UNFINISHED_ENDINGS.has(said[said.length - 1]);
}

const defaultTimers: Timers = {
  set: (task, ms) => setTimeout(task, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * A reply being got ready while the caller may still be finishing (Deepgram's
 * eager end of turn): Claude starts on it, and it is spoken only if their turn
 * ends with exactly these words.
 */
interface Prefetch {
  /** What they said in this turn (without a half sentence held from before). */
  said: string;
  /** The whole turn, as it would be answered. */
  text: string;
  turns: ReceptionistTurn[];
  controller: AbortController;
  /** Claude's words so far, until the reply takes them over. */
  deltas: string[];
  listener: ((delta: string) => void) | null;
  result: Promise<LiveNotes | null>;
  /** Which call to Claude this is (they are numbered), so older notes never replace newer ones. */
  call: number;
}

function sameTurns(a: ReceptionistTurn[], b: ReceptionistTurn[]): boolean {
  return a.length === b.length && a.every((turn, index) => turn.role === b[index].role && turn.text === b[index].text);
}

/** What is being spoken right now (the greeting, a reply, a prompt), so the caller can stop it. */
interface Utterance {
  controller: AbortController;
  /** Text whose audio has all gone to Vonage. */
  sent: string[];
  /** Kept as the receptionist's line if the caller talks over it (the greeting is not). */
  keep: boolean;
}

export class LiveCall {
  private readonly timers: Timers;
  private ears: Ears | null = null;
  private turns: ReceptionistTurn[] = [];
  /** The conversation as we last wrote it; null until the greeting. */
  private transcript: string | null = null;
  private notes: LiveNotes | null = null;
  /** Calls to Claude so far, and which one the notes kept came from. */
  private brainCalls = 0;
  private notesCall = 0;
  private utterance: Utterance | null = null;
  /** The notify mark we wait for while our audio plays. */
  private playing: string | null = null;
  private marks = 0;
  private lastSpoken: string | null = null;
  private started = false;
  private closed = false;
  private ending = false;
  private timeUp = false;
  private askedStillThere = false;
  /** Counts the caller's turns as heard, so only the latest gets a reply. */
  private heardTurns = 0;
  private silenceTimer: unknown = null;
  private talkTimer: unknown = null;
  private connectTimer: unknown = null;
  private goodbyeTimer: unknown = null;
  private graceTimer: unknown = null;
  /** A short "yes" heard while a question was still playing: when, and the question's marker. */
  private heldAnswer: { text: string; at: number; mark: string } | null = null;
  /** A turn that stopped mid-sentence, waiting for the rest (timer null: they are talking again). */
  private unfinished: { text: string; timer: unknown } | null = null;
  /** A reply got ready before their turn was certainly over. */
  private prefetch: Prefetch | null = null;
  /** Their booking shows a fitter driving to them: "on the way" may be said. */
  private enRoute = false;
  /** Replies got ready early, and how many of them were used (for the logs: each costs a request). */
  private earlyReplies = { started: 0, used: 0 };
  /** When the goodbye started: the call is hung up within LIVE_GOODBYE_LIMIT_MS of it, whatever happens. */
  private goodbyeAt = 0;
  /** We told them the team will confirm something: the call is marked for a call back from then on. */
  private promisedCallBack = false;
  /**
   * Ringing the team for the caller: its slot once placed, where it's got to,
   * whether the caller has heard they'll be rung back, the next look, and
   * whether the call to them was ended.
   */
  private team: { slot: string | null; phase: 'ringing' | 'missed'; told: boolean; since: number; holds: number; poll: unknown; stopped: boolean } | null = null;
  /** News for the caller (the team couldn't be reached), said once what's playing has played. */
  private news: string | null = null;
  private saving: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: LiveDeps) {
    this.timers = deps.timers ?? defaultTimers;
    this.connectTimer = this.timers.set(() => this.hangUp('no-connected-message'), LIVE_CONNECT_WAIT_MS);
  }

  // -------------------------------------------------------------------------
  // From Vonage

  /** A text message on the socket. */
  message(text: string): void {
    let event: { event?: unknown; payload?: { mark?: unknown } };
    try {
      event = JSON.parse(text) as typeof event;
    } catch {
      return;
    }
    if (event.event === 'websocket:connected') this.run(this.start(), 'start');
    else if (event.event === 'websocket:notify') this.played(typeof event.payload?.mark === 'string' ? event.payload.mark : null);
  }

  /** The caller's audio. */
  audio(frame: Buffer): void {
    if (!this.closed) this.ears?.send(frame);
  }

  /** Vonage closed the socket: the caller hung up, or the call moved on. */
  lineClosed(): void {
    if (this.closed) return;
    this.shutDown();
  }

  // -------------------------------------------------------------------------
  // The start

  private async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    this.timers.clear(this.connectTimer);
    try {
      this.deps.brain.warm?.();
    } catch (error) {
      this.log('warm-up failed', error);
    }
    // Hearing opens while the call is marked as the AI's (kept before the
    // greeting, so a caller who goes now is wrapped up as an AI call).
    const opening = this.deps.ears({
      turn: (kind, transcript) => this.heard(kind, transcript),
      closed: (error) => this.earsClosed(error),
    });
    const kept = this.keep();
    let ears: Ears;
    try {
      ears = await opening;
    } catch (error) {
      this.log('hearing did not start', error);
      await kept.catch(() => false);
      await this.giveBack('start-failed');
      return;
    }
    if (!(await kept) || this.closed) {
      ears.close();
      return;
    }
    this.ears = ears;
    this.talkTimer = this.timers.set(() => this.onTimeUp(), LIVE_TALK_LIMIT_MS);
    const spoke = await this.say(LIVE_GREETING, false);
    // No voice at all: the turn-based receptionist instead (it has its own).
    if (spoke === 'failed') await this.giveBack('voice-failed');
  }

  /** Never got going: "nothing kept" again, so the event webhook starts the turn-based receptionist. */
  private async giveBack(reason: string): Promise<void> {
    const transcript = this.transcript;
    if (transcript !== null && callerTurnCount(this.turns) === 0) {
      await this.whenSaved(() => this.deps.record.clear(transcript)).catch(() => false);
    }
    this.hangUp(reason);
  }

  // -------------------------------------------------------------------------
  // Hearing the caller

  private heard(kind: TurnKind, transcript: string): void {
    if (this.closed || !this.started) return;
    const said = transcript.trim();
    if (kind === 'eager') {
      this.prefetchReply(said);
      return;
    }
    if (kind !== 'end') {
      // A new turn, or more words than the reply being got ready was for.
      if (this.prefetch && (kind !== 'update' || (said && said !== this.prefetch.said))) this.dropPrefetch();
      if (kind === 'start' || said) {
        this.stopSilenceTimer();
        // The rest of a sentence they stopped in the middle of: no answer to the half.
        if (this.unfinished && this.unfinished.timer !== null) {
          this.timers.clear(this.unfinished.timer);
          this.unfinished.timer = null;
        }
      }
      // Talking over the voice: it stops, unless that's just "yeah" or a cough.
      if (this.speaking() && !this.ending && words(said).length >= 2 && !isBackchannel(said)) this.interrupt();
      return;
    }
    if (this.ending) return;
    // Put back together with the half we were waiting on, if any.
    const held = this.unfinished;
    this.unfinished = null;
    if (held?.timer != null) this.timers.clear(held.timer);
    const text = held ? `${held.text} ${said}`.trim() : said;
    if (!text) {
      // A turn with no words (a noise): back to waiting for them.
      this.dropPrefetch();
      if (!this.speaking()) this.startSilenceTimer();
      return;
    }
    this.stopSilenceTimer();
    if (this.speaking() && isBackchannel(text)) {
      this.dropPrefetch();
      // Said over the end of a question (all of it sent, still playing), "yes" is the
      // answer: kept until that question has played. Not over the greeting.
      if (this.utterance === null && this.playing !== null && this.lastSpoken?.trim().endsWith('?')
        && callerTurnCount(this.turns) > 0 && words(text).every((word) => AFFIRMATIVE.has(word))) {
        this.heldAnswer = { text, at: this.now(), mark: this.playing };
      }
      return;
    }
    if (this.speaking()) this.interrupt();
    // The reply got ready on the eager end of turn, if it was for exactly these words.
    const prefetch = this.takePrefetch(text);
    // Only new words can leave it unfinished: a wordless turn after a half sentence gets the answer.
    if (said && soundsUnfinished(text)) {
      prefetch?.controller.abort();
      // "My name is…": a pause to think, not the end. Wait a little for the rest.
      // A reply to their previous turn still being saved is dropped: one reply, to all of it.
      this.heardTurns += 1;
      this.unfinished = { text, timer: this.timers.set(() => this.unfinishedTimeUp(), LIVE_UNFINISHED_WAIT_MS) };
      return;
    }
    this.run(this.callerSaid(text, prefetch ?? undefined), 'reply');
  }

  /**
   * They have probably finished: Claude starts on the reply now, so it can be
   * spoken the moment their turn ends. Not over our own voice, for "yeah", or
   * for a sentence that stops in the middle.
   */
  private prefetchReply(said: string): void {
    this.dropPrefetch();
    if (this.ending || this.speaking() || !said) return;
    const held = this.unfinished;
    const text = held ? `${held.text} ${said}`.trim() : said;
    if (isBackchannel(text) || soundsUnfinished(text)) return;
    const turns: ReceptionistTurn[] = [...this.turns, { role: 'caller', text: oneLine(text, MAX_CALLER_WORDS) }];
    const controller = new AbortController();
    const prefetch: Prefetch = { said, text, turns, controller, deltas: [], listener: null, result: Promise.resolve(null), call: ++this.brainCalls };
    prefetch.result = this.deps.brain(
      turns,
      (delta) => {
        if (prefetch.listener) prefetch.listener(delta);
        else prefetch.deltas.push(delta);
      },
      controller.signal,
      this.brainLookups(),
      this.knownForClaude(),
      this.deps.caller,
    );
    // Dropped ones are never awaited.
    prefetch.result.catch(() => undefined);
    this.prefetch = prefetch;
    this.earlyReplies.started += 1;
  }

  /** The reply got ready for exactly this turn, if there is one; any other is dropped. */
  private takePrefetch(text: string): Prefetch | null {
    const prefetch = this.prefetch;
    this.prefetch = null;
    if (!prefetch) return null;
    if (prefetch.text === text) return prefetch;
    prefetch.controller.abort();
    return null;
  }

  private dropPrefetch(): void {
    this.prefetch?.controller.abort();
    this.prefetch = null;
  }

  /** The lookups as Claude uses them; a booking with a fitter on the way lets "on the way" be said. */
  private brainLookups(): BrainLookups | undefined {
    const lookups = this.deps.lookups;
    if (!lookups) return undefined;
    return {
      area: (place) => lookups.area(place),
      stock: (size) => lookups.stock(size),
      bookings: async () => {
        const found = await lookups.bookings();
        if (found.enRoute) this.enRoute = true;
        return found.text;
      },
    };
  }

  /** Nothing more came after a half sentence: answer what we have. */
  private unfinishedTimeUp(): void {
    const held = this.unfinished;
    this.unfinished = null;
    if (!held || this.closed || this.ending) return;
    this.run(this.callerSaid(held.text), 'reply');
  }

  private dropUnfinished(): void {
    if (this.unfinished?.timer != null) this.timers.clear(this.unfinished.timer);
    this.unfinished = null;
  }

  /** The call is being wrapped up mid-wait: the half sentence still counts as what they said. */
  private keepUnfinished(): void {
    const held = this.unfinished;
    this.dropUnfinished();
    if (held) this.turns.push({ role: 'caller', text: oneLine(held.text, MAX_CALLER_WORDS) });
  }

  private async callerSaid(text: string, prefetch?: Prefetch): Promise<void> {
    this.heldAnswer = null;
    this.askedStillThere = false;
    this.heardTurns += 1;
    const turn = this.heardTurns;
    this.turns.push({ role: 'caller', text: oneLine(text, MAX_CALLER_WORDS) });
    // Got ready for the conversation exactly as it now stands, or not used.
    let ready = prefetch;
    if (ready && !sameTurns(ready.turns, this.turns)) {
      ready.controller.abort();
      ready = undefined;
    }
    let kept = false;
    try {
      kept = await this.keep();
    } finally {
      if (!kept) ready?.controller.abort();
    }
    if (!kept) return;
    // They said more while this was being kept: one reply, to all of it.
    if (turn !== this.heardTurns || this.closed || this.ending) {
      ready?.controller.abort();
      return;
    }
    await this.reply(ready);
  }

  private earsClosed(error: Error | null): void {
    if (this.closed || this.ending) return;
    this.log('hearing stopped', error);
    this.keepUnfinished();
    // Can't hear them any more: goodbye with what we know, or voicemail if nothing yet.
    if (callerTurnCount(this.turns) === 0) this.hangUp('hearing-lost');
    else this.run(this.endWith(this.fallbackClosing(), 'hearing-lost'), 'goodbye');
  }

  // -------------------------------------------------------------------------
  // Replying

  private async reply(prefetch?: Prefetch): Promise<void> {
    const utterance = this.begin(true);
    const { signal } = utterance.controller;
    let pending = '';
    let blocked = false;
    let failure: unknown = null;
    let queue: Promise<void> = Promise.resolve();
    // A piece cut at a comma is checked again with the rest of its sentence, so a
    // price or a time split across the cut ("get to you, hopefully, by half three") is still stopped.
    let carry = '';
    const speakNext = (sentence: string) => {
      const whole = carry ? `${carry} ${sentence}` : sentence;
      carry = sentence.endsWith(',') ? whole : '';
      queue = queue.then(async () => {
        if (signal.aborted || blocked || this.closed) return;
        // Never a price or an arrival time, whatever Claude wrote.
        let text = sentence;
        if (soundsLikePriceOrTime(whole, { onTheWay: this.enRoute })) {
          // No text reaches a caller from abroad: the team confirms when they ring back.
          text = this.textable() ? NO_PRICE_OR_TIME : NO_PRICE_OR_TIME_NO_TEXT;
          blocked = true;
        }
        await this.speakText(text, utterance);
      }).catch((error: unknown) => {
        failure ??= error;
      });
    };
    // The first piece is spoken as early as it can be: the caller is waiting for it.
    let spokeFirst = false;
    const nextCut = () => (spokeFirst ? sentenceEnd(pending) : firstPieceEnd(pending));
    const onText = (delta: string) => {
      if (signal.aborted) return;
      pending += delta;
      for (let cut = nextCut(); cut >= 0; cut = nextCut()) {
        const sentence = pending.slice(0, cut).trim();
        pending = pending.slice(cut);
        if (sentence) {
          spokeFirst = true;
          speakNext(sentence);
        }
      }
    };

    let notes: LiveNotes | null = null;
    const call = prefetch ? prefetch.call : ++this.brainCalls;
    try {
      if (prefetch) {
        this.earlyReplies.used += 1;
        // Already under way: what it has written so far is spoken now, the rest as it comes.
        signal.addEventListener('abort', () => prefetch.controller.abort(), { once: true });
        if (signal.aborted) prefetch.controller.abort();
        for (const delta of prefetch.deltas.splice(0)) onText(delta);
        prefetch.listener = onText;
        notes = await prefetch.result;
      } else {
        notes = await this.deps.brain([...this.turns], onText, signal, this.brainLookups(), this.knownForClaude(), this.deps.caller);
      }
    } catch (error) {
      // What Claude noted before it failed, or before the caller talked over it, still stands.
      this.keepNotes(notesOfFailure(error), call, signal.aborted);
      if (signal.aborted) return;
      failure = error;
    }
    this.keepNotes(notes, call, signal.aborted);
    if (signal.aborted || this.closed) return;
    if (pending.trim()) speakNext(pending.trim());
    await queue;
    if (signal.aborted || this.closed) return;
    this.utterance = null;

    const said = utterance.sent.join(' ');
    // Claude still looking things up after the last round: the voice works, so it can say so.
    const lookupTrouble = failure instanceof Error && LOOKUP_TROUBLE.has(failure.message);
    if (failure !== null && !said && !lookupTrouble) {
      // Claude or the voice failed before a word: the caller still gets the link, not dead air.
      this.log('reply failed', failure);
      await this.endWith(this.fallbackClosing(), 'reply-failed');
      return;
    }

    const known = this.notes;
    const mustEnd = this.timeUp || callerTurnCount(this.turns) >= LIVE_MAX_CALLER_TURNS;
    // Claude's goodbye stands only if none of it was stopped: a stopped sentence asked "anything else?".
    const goodbyeStands = notes?.endCall === true && !blocked;
    if (goodbyeStands || mustEnd) {
      const sendLink = this.linkGoes(known);
      // Cut short by the ceiling: the team rings back to finish.
      const goodbye = !notes?.endCall ? liveTimeUpGoodbye(sendLink) : sendLink ? RECEPTIONIST_FALLBACK_GOODBYE : this.textable() ? PLAIN_GOODBYE : NO_TEXT_GOODBYE;
      // The goodbye must say the link is coming, and a call out of time can't run on.
      let words = said;
      if (!said) words = goodbye;
      else if (!goodbyeStands) words = `${said} ${goodbye}`;
      else if (sendLink && !/\b(text|link)\b/i.test(said)) words = `${said} ${RECEPTIONIST_LINK_SENTENCE}`;
      const extra = words.slice(said.length).trim();
      // A caller from abroad gets no text: our goodbye promises the team rings them
      // back, and so does one who needs a fitter (the link they would have had).
      const promised = !this.textable() && (!said || (known?.sendLink ?? true));
      const summary = goodbyeStands
        ? (known ? receptionistSummary(promised ? { ...known, callBack: true } : known) : this.fallbackClosing().summary)
        : this.fallbackClosing(true).summary;
      await this.endWith({
        words,
        summary,
        sendLink,
        name: cleanName(known?.name),
      }, goodbyeStands ? 'goodbye' : 'time-up', { already: said, extra });
      return;
    }

    if (failure !== null && !blocked) {
      // Claude failed after its first words, or still wanted to look things up: say so, not silence,
      // and the team is asked to ring them about it. (After a stopped sentence they were already asked "anything else?".)
      this.log('reply failed after words', failure);
      if (said) this.turns.push({ role: 'receptionist', text: said });
      this.promiseCallBack();
      const recovered = await this.say(LIVE_REPLY_TROUBLE, true);
      if (recovered === 'failed') await this.endWith(this.fallbackClosing(), 'voice-failed');
      return;
    }

    if (!said) {
      // Claude gave notes but no words: ask again rather than leave silence.
      const again = await this.say("Sorry, could you say that again?", true);
      if (again === 'failed') await this.endWith(this.fallbackClosing(), 'voice-failed');
      return;
    }
    this.turns.push({ role: 'receptionist', text: said });
    // Still playing while it is kept: the caller can talk over it meanwhile.
    this.waitForPlayback();
    if (!(await this.keep())) return;
    // They asked for a person and were just told the team is being rung: once a call.
    if (this.notes?.putThrough && this.team === null && !this.closed && !this.ending) this.run(this.callTeam(), 'team');
  }

  /** Says fixed words, then waits for them to play; the caller can talk over them. */
  private async say(text: string, keep: boolean): Promise<'said' | 'stopped' | 'failed'> {
    const utterance = this.begin(keep);
    try {
      await this.speakText(text, utterance);
    } catch (error) {
      if (utterance.controller.signal.aborted) return 'stopped';
      this.log('voice failed', error);
      if (this.utterance === utterance) this.utterance = null;
      if (utterance.sent.length === 0) return 'failed';
      this.waitForPlayback();
      return 'said';
    }
    if (utterance.controller.signal.aborted || this.closed) return 'stopped';
    if (this.utterance === utterance) this.utterance = null;
    this.waitForPlayback();
    if (keep) {
      this.turns.push({ role: 'receptionist', text });
      if (!(await this.keep())) return 'stopped';
    }
    return 'said';
  }

  private begin(keep: boolean): Utterance {
    this.utterance?.controller.abort();
    const utterance: Utterance = { controller: new AbortController(), sent: [], keep };
    this.utterance = utterance;
    return utterance;
  }

  /** One piece of text through the voice, its audio sent to the caller as it comes. */
  private async speakText(text: string, utterance: Utterance): Promise<void> {
    const { signal } = utterance.controller;
    const frames = new FrameBuffer();
    for await (const chunk of this.deps.speak(text, this.lastSpoken, signal)) {
      if (signal.aborted || this.closed) return;
      for (const message of frames.push(chunk)) this.deps.line.audio(message);
    }
    if (signal.aborted || this.closed) return;
    const tail = frames.flush();
    if (tail) this.deps.line.audio(tail);
    utterance.sent.push(text);
    this.lastSpoken = text;
  }

  private speaking(): boolean {
    return this.utterance !== null || this.playing !== null;
  }

  /** The caller talked over us: our audio stops, and what they heard is kept. */
  private interrupt(): void {
    this.heldAnswer = null;
    const utterance = this.utterance;
    this.utterance = null;
    utterance?.controller.abort();
    if (this.playing !== null) this.playing = null;
    this.deps.line.command({ action: 'clear' });
    if (utterance?.keep && utterance.sent.length > 0) {
      this.turns.push({ role: 'receptionist', text: `${utterance.sent.join(' ')} …` });
      void this.keep();
    }
  }

  /** Vonage tells us when our audio up to here has played. */
  private waitForPlayback(): void {
    if (this.closed) return;
    this.marks += 1;
    const mark = `m${this.marks}`;
    this.playing = mark;
    this.deps.line.command({ action: 'notify', payload: { mark } });
  }

  private played(mark: string | null): void {
    if (mark === null || mark !== this.playing) return;
    this.playing = null;
    if (this.ending) {
      this.hangUp('done');
      return;
    }
    if (this.timeUp) {
      this.timeIsUp();
      return;
    }
    const held = this.heldAnswer;
    this.heldAnswer = null;
    if (held && held.mark === mark && this.now() - held.at <= LIVE_ANSWER_WINDOW_MS) {
      this.run(this.callerSaid(held.text), 'reply');
      return;
    }
    const news = this.news;
    this.news = null;
    if (news !== null) {
      this.run(this.sayNews(news), 'news');
      return;
    }
    this.startSilenceTimer();
  }

  // -------------------------------------------------------------------------
  // Silence, time, and the end

  private startSilenceTimer(): void {
    this.stopSilenceTimer();
    const wait = this.teamRinging() ? LIVE_TEAM_HOLD_MS
      : this.askedStillThere ? LIVE_SILENCE_AGAIN_MS : this.notes?.hold ? LIVE_HOLD_SILENCE_MS : LIVE_SILENCE_MS;
    this.silenceTimer = this.timers.set(() => this.run(this.silent(), 'silence'), wait);
  }

  private stopSilenceTimer(): void {
    if (this.silenceTimer !== null) this.timers.clear(this.silenceTimer);
    this.silenceTimer = null;
  }

  private async silent(): Promise<void> {
    this.silenceTimer = null;
    if (this.closed || this.ending || this.speaking()) return;
    // Waiting for the team together: they hear it's still ringing, never "are you still there?".
    if (this.team && this.teamRinging()) {
      const line = LIVE_TEAM_HOLD_LINES[this.team.holds % LIVE_TEAM_HOLD_LINES.length];
      this.team.holds += 1;
      if ((await this.say(line, false)) === 'failed') this.hangUp('voice-failed');
      return;
    }
    if (!this.askedStillThere) {
      this.askedStillThere = true;
      // The long wait for someone checking something is given once; after that, the usual.
      if (this.notes?.hold) this.notes = { ...this.notes, hold: false };
      const asked = await this.say(LIVE_STILL_THERE, callerTurnCount(this.turns) > 0);
      if (asked === 'failed') this.hangUp('voice-failed');
      return;
    }
    // Still nothing: a message after the tone if they never spoke, else goodbye and the link.
    if (callerTurnCount(this.turns) === 0) this.hangUp('silent');
    else await this.endWith(this.fallbackClosing(), 'silent');
  }

  private onTimeUp(): void {
    this.timeUp = true;
    if (this.closed || this.ending) return;
    if (this.utterance === null && this.playing === null) {
      this.timeIsUp();
      return;
    }
    // Words on their way end the call themselves once they have played (a reply sees
    // the time is up); if they never get there, they are cut short.
    this.graceTimer = this.timers.set(() => {
      if (this.closed || this.ending) return;
      const utterance = this.utterance;
      this.utterance = null;
      utterance?.controller.abort();
      this.timeIsUp();
    }, LIVE_TIME_UP_GRACE_MS);
  }

  private timeIsUp(): void {
    if (this.closed || this.ending) return;
    this.keepUnfinished();
    if (callerTurnCount(this.turns) === 0) {
      this.hangUp('time-up');
      return;
    }
    // The ceiling, not the caller, ended it: the team rings back to finish.
    const closing = this.fallbackClosing(true);
    this.run(this.endWith({ ...closing, words: liveTimeUpGoodbye(closing.sendLink) }, 'time-up'), 'goodbye');
  }

  // -------------------------------------------------------------------------
  // Ringing the team for a caller who wants a person

  private teamRinging(): boolean {
    return this.team?.phase === 'ringing';
  }

  /**
   * The notes as Claude is shown them: with where ringing the team has got to
   * (missed only once the caller has heard so), or that nobody can be rung.
   */
  private knownForClaude(): LiveNotes | null {
    if (!this.notes) return this.deps.team ? null : { ...NO_NOTES, teamCall: 'off' };
    if (!this.deps.team) return { ...this.notes, teamCall: 'off' };
    if (!this.team) return this.notes;
    return { ...this.notes, teamCall: this.team.phase === 'missed' && this.team.told ? 'missed' : 'ringing' };
  }

  /**
   * Rings the team (they hear the caller's details first), then watches for them
   * picking up. Marked for a call back from now on, so a caller who gives up
   * waiting is rung back; once they're put through, that's dropped.
   */
  private async callTeam(): Promise<void> {
    const team = this.deps.team;
    const call: NonNullable<LiveCall['team']> = { slot: null, phase: 'ringing', told: false, since: this.now(), holds: 0, poll: null, stopped: false };
    this.team = call;
    this.promiseCallBack();
    this.run(this.keep(), 'team');
    let slot: string | null = null;
    if (team) {
      try {
        slot = await team.ring();
      } catch (error) {
        this.log('ringing the team failed', error);
      }
    }
    this.log('ringing the team', { placed: slot !== null });
    if (this.closed || this.ending || this.team !== call) {
      // Gone on without them while it was being placed: that call ends.
      if (slot && team) team.stop(slot).catch((error: unknown) => this.log('ending the team call failed', error));
      return;
    }
    if (!slot) {
      this.teamMissed();
      return;
    }
    call.slot = slot;
    this.watchTeam();
  }

  private watchTeam(): void {
    if (!this.team || this.closed || this.ending) return;
    this.team.poll = this.timers.set(() => this.run(this.checkTeam(), 'team'), LIVE_TEAM_POLL_MS);
  }

  /**
   * Whether they've picked up: if so, the caller goes through. Past the wait the
   * caller is told they'll be rung back, but a late pick-up still puts them
   * through while the team call lasts.
   */
  private async checkTeam(): Promise<void> {
    const call = this.team;
    if (!call || call.slot === null || this.closed || this.ending) return;
    call.poll = null;
    let state: 'accepted' | 'ringing' | 'ended' = 'ringing';
    try {
      state = await this.deps.team!.state(call.slot);
    } catch (error) {
      this.log('checking the team call failed', error);
    }
    if (this.closed || this.ending || this.team !== call) return;
    if (state === 'accepted') {
      await this.handOver(call.phase === 'missed');
      return;
    }
    if (state === 'ended') {
      this.teamMissed();
      return;
    }
    const waited = this.now() - call.since;
    if (waited >= LIVE_TEAM_WAIT_MS) this.teamMissed();
    if (waited < LIVE_TEAM_WATCH_MS) this.watchTeam();
    else this.stopTeam();
  }

  /** The caller goes on without them (goodbye, or long enough): the call to them ends, so a late 1 takes nothing. */
  private stopTeam(): void {
    const call = this.team;
    const team = this.deps.team;
    if (!call || call.slot === null || call.stopped || !team) return;
    call.stopped = true;
    if (call.poll !== null) this.timers.clear(call.poll);
    call.poll = null;
    const slot = call.slot;
    team.stop(slot).catch((error: unknown) => this.log('ending the team call failed', error));
  }

  /** Nobody picked up: the caller is told the team will ring them back (once), and the call marked for it. */
  private teamMissed(): void {
    if (!this.team || this.team.phase === 'missed') return;
    this.team.phase = 'missed';
    this.promiseCallBack();
    this.log('the team did not pick up', { waitedMs: this.now() - this.team.since });
    this.tell(liveTeamMissed(this.deps.team?.name ?? 'the team'));
  }

  /** News for the caller: said now if nothing is being said, else once what's playing has played. */
  private tell(text: string): void {
    if (this.closed || this.ending) return;
    if (this.speaking()) {
      this.news = text;
      return;
    }
    this.stopSilenceTimer();
    this.run(this.sayNews(text), 'news');
  }

  /**
   * The news, said: once heard (even cut short) Claude is told so. Talked over
   * before a word of it went out, it's said once the caller has had their answer.
   */
  private async sayNews(text: string): Promise<void> {
    if (this.closed || this.ending) return;
    const said = await this.say(text, true);
    if (said === 'failed') {
      await this.endWith(this.fallbackClosing(), 'voice-failed');
      return;
    }
    if (said === 'said' || this.wasHeard(text)) {
      if (this.team) this.team.told = true;
      return;
    }
    if (!this.closed && !this.ending && this.news === null) this.news = text;
  }

  /** These words are in the conversation as the caller heard them, whole or cut short. */
  private wasHeard(text: string): boolean {
    return this.turns.some((turn) => turn.role === 'receptionist' && (turn.text === text || turn.text === `${text} …`));
  }

  /**
   * They pressed 1: the caller is told, the conversation is kept as it stands
   * (still the receptionist's), and once the words have played the socket closes.
   * The event webhook then hands the call to them and puts the caller through,
   * or, if they've gone again by then, tells the caller they'll be rung back.
   * Meanwhile they hear a ringing tone.
   */
  private async handOver(late: boolean): Promise<void> {
    if (this.closed || this.ending) return;
    const name = this.deps.team?.name ?? 'the team';
    this.ending = true;
    this.heldAnswer = null;
    this.news = null;
    this.dropPrefetch();
    this.keepUnfinished();
    this.stopSilenceTimer();
    // Whatever was being said stops: they're waiting on the line.
    const current = this.utterance;
    this.utterance = null;
    current?.controller.abort();
    if (current !== null || this.playing !== null) this.deps.line.command({ action: 'clear' });
    this.playing = null;
    this.goodbyeAt = this.now();
    this.goodbyeTimer = this.timers.set(() => this.hangUp('handed-over'), LIVE_GOODBYE_LIMIT_MS);
    const words = liveTeamPutThrough(name, late);
    try {
      await this.speakText(words, this.begin(false));
    } catch (error) {
      this.log('voice failed at the hand-over', error);
    }
    if (this.closed) return;
    this.utterance = null;
    this.turns.push({ role: 'receptionist', text: words });
    const kept = await this.keep();
    this.log('handing over', { kept, late, callerTurns: callerTurnCount(this.turns), waitedMs: this.now() - (this.team?.since ?? 0) });
    if (this.closed) return;
    this.waitForPlayback();
  }

  /**
   * Claude's latest notes, kept as soon as they come (even from a reply the caller
   * talked over, or one that failed): the next reply is shown them, and Claude
   * writes them again only when something changed. Never kept as a goodbye: only
   * the reply's own notes end the call. Notes from an older call to Claude never
   * replace newer ones, and from a reply the caller talked over they aren't on hold.
   */
  private keepNotes(given: LiveNotes | null, call: number, talkedOver: boolean): void {
    if (!given || call < this.notesCall) return;
    this.notesCall = call;
    this.notes = {
      ...given,
      endCall: false,
      ...(talkedOver ? { hold: false } : {}),
      ...(this.promisedCallBack ? { callBack: true } : {}),
    };
  }

  /** From now on the call is marked for a call back: we told them the team will confirm something. */
  private promiseCallBack(): void {
    this.promisedCallBack = true;
    if (this.notes) this.notes = { ...this.notes, callBack: true };
  }

  /** A text reaches the caller: a UK mobile (a number from abroad gets none). */
  private textable(): boolean {
    return this.deps.caller?.textable ?? true;
  }

  /** Whether the link goes at the end: Claude's say, only where a text can reach them. */
  private linkGoes(known: LiveNotes | null): boolean {
    return this.textable() && (known?.sendLink ?? true);
  }

  /** The closing when Claude gave none; callBack when the goodbye promises the team will ring them. */
  private fallbackClosing(wantsCallBack = false): LiveClosing {
    // Our goodbye to a caller from abroad promises the team rings them back.
    const callBack = wantsCallBack || this.promisedCallBack || !this.textable();
    const known = this.notes;
    const first = this.turns.find((turn) => turn.role === 'caller');
    const sendLink = this.linkGoes(known);
    return {
      words: sendLink ? RECEPTIONIST_FALLBACK_GOODBYE : this.textable() ? PLAIN_GOODBYE : NO_TEXT_GOODBYE,
      summary: known
        ? receptionistSummary(callBack ? { ...known, callBack: true } : known)
        : receptionistSummary({ name: null, problem: first?.text ?? null, tyreSize: null, location: null, callBack }),
      sendLink,
      name: cleanName(known?.name),
    };
  }

  /**
   * Says the last words (unless Claude's goodbye was already spoken), keeps the
   * summary and texts the link, then hangs up once they have played. If the
   * voice fails here, the socket closes and the event webhook says goodbye.
   */
  private async endWith(closing: LiveClosing, reason: string, spoken?: { already: string; extra: string }): Promise<void> {
    if (this.closed || this.ending) return;
    this.ending = true;
    // Going without the team member being rung: that call ends.
    this.stopTeam();
    this.heldAnswer = null;
    this.dropPrefetch();
    this.keepUnfinished();
    this.stopSilenceTimer();
    // Only the goodbye's own marker ends the call, not one still out for earlier words.
    this.playing = null;
    this.goodbyeAt = this.now();
    this.goodbyeTimer = this.timers.set(() => this.hangUp('done'), LIVE_GOODBYE_LIMIT_MS);
    const toSay = spoken ? spoken.extra : closing.words;
    if (toSay) {
      const utterance = this.begin(false);
      try {
        await this.speakText(toSay, utterance);
      } catch (error) {
        this.log('voice failed at the goodbye', error);
        if (!spoken?.already) {
          this.hangUp('voice-failed');
          return;
        }
      }
      if (this.closed) return;
      this.utterance = null;
    }
    let finished = false;
    try {
      finished = await this.whenSaved(() => this.transcript !== null
        ? this.deps.record.finish(this.transcript, [...this.turns], closing)
        : Promise.resolve(false));
    } catch (error) {
      // Not kept: once this socket closes, the event webhook wraps up from what was.
      this.log('wrapping up failed', error);
    }
    this.log('wrapped up', { reason, finished, callerTurns: callerTurnCount(this.turns), sendLink: closing.sendLink });
    if (this.closed) return;
    // Wrapped up (the link has gone): now only the goodbye's playing is waited for,
    // still within LIVE_GOODBYE_LIMIT_MS of the goodbye starting.
    const left = LIVE_GOODBYE_LIMIT_MS - (this.now() - this.goodbyeAt);
    if (left <= 0) {
      this.hangUp('done');
      return;
    }
    this.timers.clear(this.goodbyeTimer);
    this.goodbyeTimer = this.timers.set(() => this.hangUp('done'), Math.min(LIVE_GOODBYE_WAIT_MS, left));
    this.waitForPlayback();
  }

  /** Keeps the conversation as it now stands (after any write already on its way). False: the call has gone. */
  private keep(): Promise<boolean> {
    return this.whenSaved(async () => {
      if (this.closed) return false;
      const next = renderTranscript(this.turns, this.notes ? { soFar: soFarNotes(this.notes) } : null);
      if (next === this.transcript) return true;
      let saved: Awaited<ReturnType<LiveRecord['write']>>;
      try {
        saved = await this.within(this.deps.record.write(this.transcript, next), LIVE_WRITE_LIMIT_MS);
      } catch (error) {
        // Can't keep the conversation: the event webhook carries on from what was kept.
        this.log('keeping the conversation failed', error);
        this.hangUp('record-failed');
        return false;
      }
      if (!saved) {
        // Wrapped up elsewhere (the caller hung up), or no longer ours.
        this.hangUp('record-changed');
        return false;
      }
      this.transcript = saved.transcript;
      if (saved.ended) {
        await this.deps.record.hungUp().catch((error: unknown) => this.log('wrapping up after the hang-up failed', error));
        this.hangUp('caller-gone');
        return false;
      }
      return true;
    });
  }

  /** Runs a write after the ones before it, one at a time. */
  private whenSaved<T>(task: () => Promise<T>): Promise<T> {
    const run = this.saving.then(task);
    this.saving = run.catch((error: unknown) => {
      this.log('keeping the conversation failed', error);
    });
    return run;
  }

  /** Runs a step of the call in the background; if it throws, the call is handed to the event webhook. */
  private run(task: Promise<unknown>, what: string): void {
    task.catch((error: unknown) => {
      this.log(`${what} failed`, error);
      this.hangUp('error');
    });
  }

  /** The task, or an error if it takes longer than this. */
  private within<T>(task: Promise<T>, ms: number): Promise<T> {
    let timer: unknown = null;
    const late = new Promise<never>((_, reject) => {
      timer = this.timers.set(() => reject(new Error('too slow')), ms);
    });
    return Promise.race([task, late]).finally(() => this.timers.clear(timer));
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** We end the call: the socket closes, and the event webhook does what is left (if anything). */
  private hangUp(reason: string): void {
    if (this.closed) return;
    this.log('closing', { reason, earlyReplies: this.earlyReplies.started, earlyRepliesUsed: this.earlyReplies.used });
    this.shutDown();
    try {
      this.deps.line.close(1000, reason);
    } catch {
      // Already closed.
    }
  }

  private shutDown(): void {
    this.closed = true;
    this.heldAnswer = null;
    this.dropUnfinished();
    this.dropPrefetch();
    for (const timer of [this.silenceTimer, this.talkTimer, this.connectTimer, this.goodbyeTimer, this.graceTimer, this.team?.poll ?? null]) {
      if (timer !== null) this.timers.clear(timer);
    }
    if (this.team) this.team.poll = null;
    this.news = null;
    this.silenceTimer = null;
    this.utterance?.controller.abort();
    this.utterance = null;
    this.playing = null;
    const ears = this.ears;
    this.ears = null;
    ears?.close();
  }

  private log(what: string, details?: unknown): void {
    if (!this.deps.log) return;
    // A database error's message carries the query and its values (the conversation, the caller's number).
    if (details instanceof Error) this.deps.log(what, { error: /failed query|params:/i.test(details.message) ? 'database query failed' : details.message.slice(0, 200) });
    else if (details && typeof details === 'object') this.deps.log(what, details as Record<string, unknown>);
    else this.deps.log(what);
  }
}
