import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db';
import { callerPhoneKey } from '@/lib/calls/daily-callers';
import type { AdminOpsPushInput } from '@/lib/notifications/admin-ops-push';
import { prepareWhatsAppLink } from './assistant-link';
import type { PhoneConfig } from './config';
import { areaAnswer, bookingsLookup, stockLookup } from './live/lookups';
import {
  cleanName, soundsLikePriceOrTime, WHATSAPP_AI_CHECK, WHATSAPP_NO_PRICE_OR_TIME, WHATSAPP_NO_PRICE_OR_TIME_NO_LINK, WHATSAPP_NO_REPLY,
  WHATSAPP_SYSTEM_PROMPT,
} from './receptionist';
import {
  copyMedia, RECEPTIONIST_SENDER, savedMedia, sendReply, vonageMessagesApi, type MessagesApi, type WhatsAppKind,
} from './whatsapp';
import { switchedWhatsAppMode } from './whatsapp-switch';

/**
 * The AI receptionist on WhatsApp (the owner, 19 Dec 2026: "it should answer
 * WhatsApp messages too"). A customer's message is answered by Claude with the
 * receptionist's own brief and rules, the same checks (area, tyre stock, their
 * bookings) and the same booking link, sent in the chat. It reads photos (a
 * tyre's sidewall) and voice notes (Deepgram). Once someone from the team
 * replies in a chat, it stays out of that chat. WHATSAPP_RECEPTIONIST switches
 * it: off (the default), test (only chats where the customer wrote a message
 * starting "test") or on.
 */

export type WhatsAppReceptionistMode = 'off' | 'test' | 'on';

export function whatsAppReceptionistMode(env: Record<string, string | undefined> = process.env): WhatsAppReceptionistMode {
  const value = env.WHATSAPP_RECEPTIONIST?.trim().toLowerCase();
  return value === 'on' ? 'on' : value === 'test' ? 'test' : 'off';
}

/** People often send a few messages in a row: one answer, to all of them. */
export const GATHER_MS = 6_000;
/** Once the team has written in a chat, it is theirs for this long. */
export const TEAM_KEEPS_CHAT_MS = 12 * 60 * 60 * 1000;
/** A ceiling on the receptionist's messages to one customer a day (a loop, or someone toying with it). */
export const MAX_REPLIES_A_DAY = 30;
/** More customer messages than this in an hour and it stops answering (each one can cost a Claude run). */
export const MAX_MESSAGES_AN_HOUR = 40;
/** Everything from the message to the last send, inside the route's 180 s. */
export const ANSWER_DEADLINE_MS = 130_000;
/** A photo or a voice note that takes longer to fetch is left out. */
const MEDIA_LIMIT_MS = 10_000;
/** The chat as Claude reads it: the last day, at most this many messages. */
const THREAD_LIMIT = 40;
const MAX_IMAGES = 2;
const MAX_VOICE_NOTES = 3;
/** Test mode: only chats where the customer wrote a message starting "test". */
const TEST_WORD = /^\s*test\b/i;
const CLAUDE_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
/** Claude takes images up to 5 MB. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface ThreadMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  kind: WhatsAppKind;
  body: string | null;
  mediaUrl: string | null;
  location: { lat: number; lng: number; name: string | null; address: string | null } | null;
  /** A staff member's id; null for the customer and for the receptionist itself. */
  sentById: string | null;
  sentByName: string | null;
  contactName: string | null;
  at: Date;
}

/** Counts kept apart from the thread, which is cut to its last messages. */
export interface ChatStats {
  /** The receptionist's own messages to this customer in the last 24 hours. */
  repliesToday: number;
  /** When someone from the team last wrote in the chat, if ever. */
  teamWroteAt: Date | null;
  /** The customer's messages in the last hour. */
  messagesThisHour: number;
}

export type Decision = { reply: true } | { reply: false; why: string };

/** Whether the receptionist answers now, for the message that woke it. */
export function decide(mode: WhatsAppReceptionistMode, thread: ThreadMessage[], triggerId: string, now: number, stats: ChatStats): Decision {
  if (mode === 'off') return { reply: false, why: 'off' };
  const latest = thread[thread.length - 1];
  if (!latest || latest.direction !== 'inbound') return { reply: false, why: 'answered' };
  // A later message woke its own answer, to all of them.
  if (latest.id !== triggerId) return { reply: false, why: 'newer message' };
  if (stats.teamWroteAt && now - stats.teamWroteAt.getTime() < TEAM_KEEPS_CHAT_MS) return { reply: false, why: 'the team has the chat' };
  const lastOurs = thread.map((m) => m.direction).lastIndexOf('outbound');
  const unanswered = thread.slice(lastOurs + 1);
  // A reaction or a sticker on its own needs no answer.
  if (unanswered.every((m) => m.kind === 'other')) return { reply: false, why: 'nothing to answer' };
  if (mode === 'test' && !thread.some((m) => m.direction === 'inbound' && TEST_WORD.test(m.body ?? ''))) {
    return { reply: false, why: 'test mode' };
  }
  if (stats.repliesToday >= MAX_REPLIES_A_DAY) return { reply: false, why: 'daily limit' };
  if (stats.messagesThisHour > MAX_MESSAGES_AN_HOUR) return { reply: false, why: 'too many messages' };
  return { reply: true };
}

/** The photos and voice notes Claude is given: the latest photos, and voice notes not yet answered. */
export function mediaWanted(thread: ThreadMessage[]): { images: ThreadMessage[]; voiceNotes: ThreadMessage[] } {
  const lastOurs = thread.map((m) => m.direction).lastIndexOf('outbound');
  const images = thread.slice(-8).filter((m) => m.direction === 'inbound' && m.kind === 'image' && m.mediaUrl).slice(-MAX_IMAGES);
  const voiceNotes = thread.slice(lastOurs + 1).filter((m) => m.kind === 'audio' && m.mediaUrl).slice(-MAX_VOICE_NOTES);
  return { images, voiceNotes };
}

const CLOCK = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit' });

function quoted(text: string, max = 2_000): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export interface ChatExtras {
  images: Map<string, { mediaType: string; data: string }>;
  transcripts: Map<string, string | null>;
}

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;

/** The chat as Claude reads it: one message, the customer's words marked as theirs, photos shown. */
export function chatForClaude(thread: ThreadMessage[], extras: ChatExtras, contact: string): Block[] {
  const blocks: Block[] = [];
  const name = [...thread].reverse().find((m) => m.contactName)?.contactName ?? null;
  const intro = [
    `WhatsApp chat with ${name ? `${quoted(name, 60)} (their WhatsApp name)` : 'a customer'}, ${/^447\d{9}$/.test(contact) ? 'on a UK mobile' : `on a number from abroad (+${contact.slice(0, 3)}…)`}.`,
    'The last day of the chat, oldest first, times in UK time:',
  ];
  let text = intro.join('\n');
  const flush = () => {
    if (text) blocks.push({ type: 'text', text });
    text = '';
  };
  for (const m of thread) {
    const at = CLOCK.format(m.at);
    let line: string;
    if (m.direction === 'outbound') {
      line = m.sentById === null && m.sentByName === RECEPTIONIST_SENDER.name
        ? `You (${at}): ${quoted(m.body ?? '')}`
        : `${m.sentByName ? quoted(m.sentByName, 40) : 'Someone'} from the team (${at}): ${quoted(m.body ?? '')}`;
    } else {
      const who = `Customer (${at})`;
      switch (m.kind) {
        case 'text': line = `${who}: ${quoted(m.body ?? '')}`; break;
        case 'image': line = `${who} sent a photo${m.body ? ` with the caption: ${quoted(m.body, 300)}` : ''}${extras.images.has(m.id) ? ':' : ' (not shown)'}`; break;
        case 'audio': {
          const heard = extras.transcripts.get(m.id);
          line = heard ? `${who} sent a voice note (speech recognition): ${quoted(heard)}` : `${who} sent a voice note (not transcribed)`;
          break;
        }
        case 'location': line = m.location
          ? `${who} shared a location: ${[m.location.name, m.location.address].filter(Boolean).map((part) => quoted(part!, 200)).join(', ') || 'a pin'} (${m.location.lat.toFixed(5)}, ${m.location.lng.toFixed(5)})`
          : `${who} shared a location`; break;
        case 'video': line = `${who} sent a video${m.body ? `: ${quoted(m.body, 300)}` : ''} (not shown)`; break;
        case 'file': line = `${who} sent a file${m.body ? `: ${quoted(m.body, 300)}` : ''} (not shown)`; break;
        default: line = `${who} sent a reaction or a sticker`;
      }
    }
    text += `${text ? '\n' : ''}${line}`;
    const image = m.direction === 'inbound' ? extras.images.get(m.id) : undefined;
    if (image) {
      flush();
      blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType as 'image/jpeg', data: image.data } });
    }
  }
  text += `${text ? '\n\n' : ''}Write your next WhatsApp message to the customer, or ${WHATSAPP_NO_REPLY} if nothing needs saying.`;
  flush();
  return blocks;
}

// ---------------------------------------------------------------------------
// Claude

export interface WhatsAppTools {
  area(place: string): Promise<string>;
  stock(size: string): Promise<string>;
  bookings(): Promise<string>;
  /** signal: aborted once runTool has told Claude it took too long (the link must not go then). */
  link(input: { name: string | null; tyreSize: string | null; tyreCount: number | null; problem: string }, signal?: AbortSignal): Promise<string>;
  team(reason: string): Promise<string>;
}

/** Claude's next message for the chat (or NO_REPLY). Throws when there is none: declined, cut off or failed. */
export type WhatsAppBrain = (content: Block[], tools: WhatsAppTools, signal?: AbortSignal) => Promise<string>;

const nullable = (type: 'string' | 'integer', description: string) => ({ type: [type, 'null'], description });

const TOOLS = [
  {
    name: 'check_area',
    description: 'The area for a postcode or town: whether callouts run round the clock there, and the usual time a fitter takes to reach it.',
    input_schema: {
      type: 'object' as const,
      properties: { place: { type: 'string', description: 'The postcode (best, even just the first half like G31) or the town.' } },
      required: ['place'], additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'check_tyre_stock',
    description: 'Whether a tyre size is on the shelf now (budget, fitted the same day) or has to be ordered in. Never gives prices.',
    input_schema: {
      type: 'object' as const,
      properties: { size: { type: 'string', description: 'The tyre size in figures, like 205/55 R16.' } },
      required: ['size'], additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'customer_bookings',
    description: 'Bookings and booking links made from this WhatsApp number, and where each is up to.',
    input_schema: { type: 'object' as const, properties: {}, additionalProperties: false },
  },
  {
    name: 'send_booking_link',
    description: 'Sends the customer their booking link, in a message straight after yours: they share their location and tyre size there, the team confirms the price there, and they pay there.',
    input_schema: {
      type: 'object' as const,
      properties: {
        name: nullable('string', "The customer's name if they gave it."),
        tyre_size: nullable('string', 'The tyre size if known for sure, like 205/55 R16.'),
        tyre_count: nullable('integer', 'How many tyres, 1 to 6, if known.'),
        problem: { type: 'string', description: 'One short line for the team: what happened, which tyre, where, when.' },
      },
      required: ['name', 'tyre_size', 'tyre_count', 'problem'], additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'pass_to_team',
    description: 'Tells the team someone needs to reply in this chat themselves.',
    input_schema: {
      type: 'object' as const,
      properties: { reason: { type: 'string', description: 'One short line for the team: who, and what they need.' } },
      required: ['reason'], additionalProperties: false,
    },
    strict: true,
  },
];

const ToolInput = {
  check_area: z.object({ place: z.string().min(1).max(80) }),
  check_tyre_stock: z.object({ size: z.string().min(1).max(40) }),
  customer_bookings: z.object({}),
  send_booking_link: z.object({
    name: z.string().max(60).nullable(), tyre_size: z.string().max(40).nullable(),
    tyre_count: z.number().int().min(1).max(6).nullable(), problem: z.string().min(1).max(400),
  }),
  pass_to_team: z.object({ reason: z.string().min(1).max(400) }),
} as const;

type ToolName = keyof typeof ToolInput;
export const TOOL_LIMIT_MS = 8_000;
/** Rounds of tool calls before Claude must write its message. */
export const MAX_TOOL_ROUNDS = 3;

/** One tool call, answered in plain sentences (or why it couldn't be). */
export async function runTool(tools: WhatsAppTools, name: string | undefined, input: unknown, limitMs = TOOL_LIMIT_MS): Promise<string> {
  if (!name || !(name in ToolInput)) return 'There is no such tool.';
  const parsed = ToolInput[name as ToolName].safeParse(input);
  if (!parsed.success) return 'That tool call was malformed. Try again if it matters.';
  const data = parsed.data as Record<string, unknown>;
  const gaveUp = new AbortController();
  const task = name === 'check_area' ? tools.area(String(data.place))
    : name === 'check_tyre_stock' ? tools.stock(String(data.size))
      : name === 'customer_bookings' ? tools.bookings()
        : name === 'send_booking_link'
          ? tools.link({
            name: (data.name as string | null) ?? null, tyreSize: (data.tyre_size as string | null) ?? null,
            tyreCount: (data.tyre_count as number | null) ?? null, problem: String(data.problem),
          }, gaveUp.signal)
          : tools.team(String(data.reason));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { gaveUp.abort(); reject(new Error('too slow')); }, limitMs);
  });
  try {
    return await Promise.race([task, late]);
  } catch (error) {
    // A fixed reason only: a database error's message carries the query and its values (the customer's number).
    console.info('[whatsapp] receptionist tool failed', JSON.stringify({ name, reason: error instanceof Error && error.message === 'too slow' ? 'too slow' : 'error' }));
    return name === 'send_booking_link'
      ? "The link couldn't be made just now. Use pass_to_team so someone sends it."
      : "Couldn't check that just now. Say the team will confirm it.";
  } finally {
    clearTimeout(timer);
  }
}

function takesFallbacks(model: string): boolean {
  return /^claude-(opus-5|sonnet-5-5|fable-5)/.test(model);
}

const ANSWER_NOW = 'Now write your message to the customer, using what you found. No more tools.';

/** The second look is a short rewrite of a reply that is already finished: it is not kept waiting long for it. */
const SECOND_LOOK_TIMEOUT_MS = 20_000;

type ReplyBlock = { type: string; id?: string; name?: string; input?: unknown; text?: string };
const textOf = (blocks: ReadonlyArray<ReplyBlock>) => blocks.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('').trim();

/**
 * A reply that says it comes from an AI, has no name or is not Paul, or that
 * the team reads the chat, in the languages customers write in most. The owner
 * (21 Dec 2026): Paul must not bring it up. The instructions
 * say so, but a chat with older messages that said it can still set it off, so
 * such a reply is read once more before it goes (WHATSAPP_AI_CHECK) rather than
 * cut here: a customer who asked must get a straight answer. Matching too much
 * only costs that second look, and the check says to leave such a reply as it is.
 */
export const SAYS_AI = new RegExp([
  // Capitals only: "ai" is an everyday word in Romanian and Italian ("un an ai garanție"). "I'm an ai" is English.
  String.raw`(?<![\p{L}\p{N}])(?:A\.?I\.?|KI|IA|LLM|GPT)(?![\p{L}\p{N}])|(?:(?<!\p{L})(?:[Ii](?:['’]?m| am)(?: just| only| actually| really)?|[Ii]s|[Aa]s|[Bb]y|[Tt]o|[Ww]ith|[Ff]rom|[Rr]eached|[Yy]es,?)|['’]s) [Aa]n [Aa][Ii](?![\p{L}\p{N}])`,
  String.raw`(?<!\p{L})(?:[Cc]hat ?)?[Bb]ot(?:s|em|ul)?(?!\p{L})|[Rr]obot|Claude|Anthropic|ChatGPT|[Ll]anguage model|[Cc]omputer program|[Ss]oftware`,
  String.raw`(?<!\p{L})I(?:['’]?m| am) (?:just |only )?a (?:machine|computer|program)(?!\p{L})|(?:talking|speaking|chatting) to a (?:machine|computer|program)(?!\p{L})|[Aa]uto[- ]?repl(?:y|ies|ied)|[Dd]igital (?:helper|receptionist|agent)`,
  String.raw`[Aa]rtificial|[Aa]rtificiel|[Aa]rtificiale|[Kk]ünstlich|[Ss]ztuczn|[Yy]apay|[Vv]irtual|[Vv]irtuel|[Ww]irtualn`,
  // Not a car that is "an automatic".
  String.raw`[Aa]utomated|[Aa]utomatic(?:ally)? (?:repl|respon|messag|answer|system)|[Aa]utomatisch|[Aa]utomatique|[Aa]utomatyczn|(?:[Rr]espuesta|[Rr]isposta|[Rr]esposta|[Rr]ăspuns|[Mm]ensaje|[Mm]esaj) autom[aá]t`,
  // Not "assistance".
  String.raw`(?<!\p{L})[Aa](?:ssistant|ssistent|sistent|systent|sistan(?!ce|ță))`,
  String.raw`(?<!\p{L})[Hh]umans?(?!\p{L})|(?:[Nn]ot|n['’]t) (?:\p{L}+ ){0,3}(?:person|Paul)(?!\p{L})|[Rr]eal person`,
  // "I don't have a name", "Paul isn't my real name", "Paul is just a name I use", "there's no real Paul".
  String.raw`(?:[Rr]eal|[Aa]ctual) name|(?:n['’]t|[Nn]ot|[Nn]o) (?:\p{L}+ ){0,3}name(?!\p{L})`,
  String.raw`(?:just|only) (?:a|the|my) name|(?:just|only) what I go by|goe?s? by Paul(?!\p{L})|made-up name|name I(?: was|['’]ve been| have been) given|[Nn]o (?:real |actual )?Paul(?!\p{L})`,
  // "The team can see this chat", "the team reads your messages", "the team has access to this chat".
  String.raw`(?:sees?|reads?|views?|monitors?|watch(?:es|ing)?) (?:this|the|our|your|these|every|all)(?: whole)? (?:chat|conversation|messages?)(?!\p{L})`,
  String.raw`(?:sees?|reads?) (?:everything (?:you|here)|what you (?:write|send|say|type))|access to (?:this|the|our|your|these) (?:chat|conversation|messages?)|visible to the team|reading along|step in at any time|keeps? an eye on (?:this|the|your) (?:chat|conversation)`,
  String.raw`(?:team|staff|office) (?:can |also |is able to ){0,2}(?:see|read)s? (?:this|everything|it all)(?!\p{L})|(?:chat|conversation|messages?) (?:is|are|can be) (?:also )?(?:monitored|seen|read|visible)(?!\p{L})`,
  // "Not a person" where the words for it are not English.
  String.raw`(?<!\p{L})[Nn]o soy (?:\p{L}+ ){0,2}(?:persona|humano|humana)|[Nn]ie jestem (?:\p{L}+ ){0,2}(?:człowiekiem|osobą)|(?<!\p{L})[Kk]eine? (?:\p{L}+ )?(?:Mensch|Person)(?!\p{L})`,
  String.raw`(?<!\p{L})pas (?:\p{L}+ ){0,2}(?:personne|humaine?)(?!\p{L})|[Nn]u sunt (?:\p{L}+ ){0,2}(?:persoană|om|uman)(?!\p{L})|[Nn]on sono (?:\p{L}+ ){0,2}(?:persona|umano|umana)`,
  String.raw`[Nn]ão sou (?:\p{L}+ ){0,2}(?:pessoa|humano|humana)|не человек|insan değil|انسان نہیں|انسان نیستم|इंसान नहीं|不是(?:真人|人类|人(?!\p{L}))`,
  // With the article or a one-letter prefix, but not inside another word (a car's bonnet ends in the letters of "bot").
  String.raw`[اإ]صطناعي|روبوت|افتراضي|آلي|ذكاء|(?<!\p{L})(?:[وفبكل]|ال|وال|بال|لل|هال)?مساعد(?:ك|كم)?(?!\p{L})|(?<!\p{L})(?:[وفبل]|ال|وال|بال|لل|هال)?بوت(?!\p{L})|(?<!\p{L})(?:ال|وال)?ذكي(?!\p{L})|مصنوعی|اسسٹنٹ|روبوٹ|(?<!\p{L})ربات|دستیار|أنا (?:مجرد )?برنامج`,
  String.raw`(?<!\p{L})(?:لست|مش|مو|ماني) (?:\p{L}+ ){0,2}(?:[إا]نسان|شخص|بشر)|(?:ليس لدي|ما عندي|ما [إا]لي|بلا) اسم(?!\p{L})|(?:ليس|مش|مو) بول(?!\p{L})`,
  String.raw`(?:يرى|يشوف|بيشوف|يقرأ|بيقرأ|بيقرا) (?:\p{L}+ ){0,2}(?:المحادثة|الرسائل|الشات)`,
  String.raw`एआई|कृत्रिम|रोबोट|बॉट|人工智能|机器人|智能|助手|ИИ|(?<!\p{L})бот(?!\p{L})|робот|ассистент|помощник|искусственн|виртуальн`,
].join('|'), 'u');

export function claudeWhatsAppBrain(
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch } = {},
): WhatsAppBrain | undefined {
  if (!env.ANTHROPIC_API_KEY?.trim()) return undefined;
  const model = env.PHONE_AI_MODEL?.trim() || 'claude-opus-5-5';
  let client: Anthropic | null = null;
  return async (content, tools, signal) => {
    // One retry at most: the whole answer has a deadline (ANSWER_DEADLINE_MS).
    client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY!.trim(), maxRetries: 1, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const claude = client;
    const request = {
      model,
      ...(takesFallbacks(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      system: [{ type: 'text' as const, text: WHATSAPP_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } }],
      tools: TOOLS,
      output_config: { effort: 'medium' as const },
      // Room to think (it always does) and still write: a long chat with photos can use a lot.
      max_tokens: 8_000,
    };
    const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{ role: 'user', content }];
    // Token counts only: what the customer wrote stays out of the logs.
    const logReply = (round: number | 'again', message: Anthropic.Beta.Messages.BetaMessage) => console.info('[whatsapp] receptionist reply', JSON.stringify({
      round, stop: message.stop_reason, model: message.model,
      input: message.usage.input_tokens, cached: message.usage.cache_read_input_tokens ?? 0, output: message.usage.output_tokens,
    }));
    /**
     * A finished reply read once more (SAYS_AI). It only writes: nothing is looked up, sent or
     * passed on twice. The reply is a whole message already, so whatever goes wrong here it goes
     * as it was first written, and it is not kept waiting long: one short try, no retry.
     */
    const readAgain = async (draft: string, written: Anthropic.Beta.Messages.BetaContentBlockParam[]): Promise<string> => {
      console.info('[whatsapp] receptionist reply read again', JSON.stringify({ reason: 'says it is an AI' }));
      const asFirstWritten = (why: string, status?: number) => {
        console.warn('[whatsapp] receptionist second look failed', JSON.stringify({ why, ...(status ? { status } : {}) }));
        return draft;
      };
      try {
        const message = await claude.beta.messages.create({
          ...request,
          tool_choice: { type: 'none' },
          messages: [...messages, { role: 'assistant', content: written }, { role: 'user', content: WHATSAPP_AI_CHECK }],
        }, { timeout: SECOND_LOOK_TIMEOUT_MS, maxRetries: 0, ...(signal ? { signal } : {}) });
        logReply('again', message);
        if (message.stop_reason === 'refusal') return asFirstWritten('declined');
        const said = textOf(message.content);
        // Only a whole message replaces the reply: never half of one, never a tool call, and never silence.
        if (!said) return asFirstWritten('no words');
        if (message.stop_reason !== 'end_turn' || said.startsWith(WHATSAPP_NO_REPLY)) return asFirstWritten('not a whole message');
        console.info('[whatsapp] receptionist second look', JSON.stringify({ changed: said !== draft }));
        return said;
      } catch (error) {
        return asFirstWritten(
          signal?.aborted ? 'deadline' : error instanceof Anthropic.APIConnectionTimeoutError ? 'too slow' : 'error',
          error instanceof Anthropic.APIError && typeof error.status === 'number' ? error.status : undefined,
        );
      }
    };
    for (let round = 1; ; round += 1) {
      const last = round > MAX_TOOL_ROUNDS;
      const message = await claude.beta.messages.create({
        ...request,
        tool_choice: last ? { type: 'none' } : { type: 'auto' },
        messages,
      // Long enough to use that room; the whole answer's deadline (signal) still bounds it.
      }, { timeout: 55_000, ...(signal ? { signal } : {}) });
      // An empty answer (a gateway's 204, say) is a failure like any other, so the team is told.
      if (!message) throw new Error('no words');
      logReply(round, message);
      if (message.stop_reason === 'refusal') throw new Error('declined');
      const asked = (message.content as ReadonlyArray<ReplyBlock>).filter((block) => block.type === 'tool_use');
      if (asked.length === 0 || message.stop_reason !== 'tool_use' || last) {
        const said = textOf(message.content);
        if (!said) throw new Error(message.stop_reason === 'max_tokens' ? 'cut off' : 'no words');
        // Not with a tool call left unanswered in it: the chat could not be sent on as it is.
        if (asked.length === 0 && SAYS_AI.test(said)) return readAgain(said, message.content as Anthropic.Beta.Messages.BetaContentBlockParam[]);
        return said;
      }
      const results = await Promise.all(asked.map(async (block) => ({
        type: 'tool_result' as const,
        tool_use_id: block.id!,
        content: await runTool(tools, block.name, block.input),
      })));
      messages.push(
        { role: 'assistant', content: message.content as Anthropic.Beta.Messages.BetaContentBlockParam[] },
        { role: 'user', content: round + 1 > MAX_TOOL_ROUNDS ? [...results, { type: 'text' as const, text: ANSWER_NOW }] : results },
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Voice notes

const TRANSCRIBE_TIMEOUT_MS = 15_000;

/** A voice note as text (Deepgram's pre-recorded API), or null. */
export function deepgramTranscriber(
  env: Record<string, string | undefined> = process.env,
  send: typeof fetch = fetch,
): ((audio: { contentType: string; bytes: Uint8Array }) => Promise<string | null>) | undefined {
  const key = env.DEEPGRAM_API_KEY?.trim();
  if (!key) return undefined;
  return async ({ contentType, bytes }) => {
    // mip_opt_out: Deepgram keeps nothing to train on (the privacy policy says so).
    const url = 'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&language=multi&mip_opt_out=true';
    const response = await send(url, {
      method: 'POST',
      headers: { Authorization: `Token ${key}`, 'Content-Type': contentType.startsWith('audio/') ? contentType : 'audio/ogg' },
      body: Buffer.from(bytes),
      signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.info('[whatsapp] voice note not transcribed', JSON.stringify({ status: response.status }));
      return null;
    }
    const result = await response.json().catch(() => null) as { results?: { channels?: { alternatives?: { transcript?: string }[] }[] } } | null;
    const heard = result?.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim();
    return heard || null;
  };
}

// ---------------------------------------------------------------------------
// Answering a chat

export interface WhatsAppReceptionistDeps {
  mode: WhatsAppReceptionistMode;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  thread: (contact: string) => Promise<ThreadMessage[]>;
  stats: (contact: string) => Promise<ChatStats>;
  brain: WhatsAppBrain;
  /** Sends a message as the receptionist; false if it did not go. */
  send: (contact: string, text: string) => Promise<boolean>;
  link: typeof prepareWhatsAppLink;
  push: (input: AdminOpsPushInput) => Promise<unknown>;
  media: (message: ThreadMessage) => Promise<{ contentType: string; bytes: Uint8Array } | null>;
  transcribe?: (audio: { contentType: string; bytes: Uint8Array }) => Promise<string | null>;
  area?: (place: string) => Promise<string>;
  stock?: (size: string) => Promise<string>;
  bookings?: (key: string) => Promise<{ text: string; enRoute?: boolean }>;
}

export type ReplyOutcome = 'replied' | 'no reply needed' | 'failed' | string;

/**
 * Times that are no price and no arrival, said in a chat: the cancellation
 * window ("within 2 hours of the booking"), the customer's own few minutes
 * ("take a few minutes to find the size", "the link takes 2 minutes") unless a
 * fitter's journey follows, and the usual reach said as "between half an hour
 * and an hour". Taken out before soundsLikePriceOrTime looks.
 */
export const WHATSAPP_SAFE_TIMES = new RegExp([
  String.raw`\b(?:within|less than|under|later than|inside|fewer than)\s+(?:2|two)\s+hours?(?:['\u2019]s?)?\s+(?:of|before|notice|ahead)`,
  String.raw`\b(?:take|takes|taking|need|needs|spend)\s+(?:only\s+|just\s+|about\s+)?(?:a few|a couple of|couple of|\d+|one|two|three|four|five|ten)\s+(?:minutes?|mins?)\b(?![^.?!]{0,30}\b(?:get|gets|getting|reach|arrive|arrives|be with|come|comes|drive|there|to you|out)\b)`,
  String.raw`\bbetween half an hour and (?:an|one) hour\b`,
].join('|'), 'gi');

/** The task's result, or null if it fails or takes longer than ms. */
function within<T>(task: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    task.catch(() => null),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Answers a customer's WhatsApp, if the receptionist should: woken by each message, after a short wait for more. */
export async function answerWhatsApp(deps: WhatsAppReceptionistDeps, contact: string, triggerId: string): Promise<ReplyOutcome> {
  if (deps.mode === 'off') return 'off';
  const deadline = AbortSignal.timeout(ANSWER_DEADLINE_MS);
  await deps.sleep(GATHER_MS);
  const thread = await deps.thread(contact);
  const decision = decide(deps.mode, thread, triggerId, deps.now(), await deps.stats(contact));
  if (!decision.reply) return decision.why;
  const fetchMedia = (m: ThreadMessage) => within(deps.media(m), MEDIA_LIMIT_MS);

  const wanted = mediaWanted(thread);
  const extras: ChatExtras = { images: new Map(), transcripts: new Map() };
  await Promise.all([
    ...wanted.images.map(async (m) => {
      const file = await fetchMedia(m);
      if (file && CLAUDE_IMAGE_TYPES.has(file.contentType) && file.bytes.length <= MAX_IMAGE_BYTES) {
        extras.images.set(m.id, { mediaType: file.contentType, data: Buffer.from(file.bytes).toString('base64') });
      }
    }),
    ...wanted.voiceNotes.map(async (m) => {
      const file = deps.transcribe ? await fetchMedia(m) : null;
      extras.transcripts.set(m.id, file && deps.transcribe ? await deps.transcribe(file).catch(() => null) : null);
    }),
  ]);

  const customerName = cleanName([...thread].reverse().find((m) => m.contactName)?.contactName);
  let linkMessage: string | null = null;
  let enRoute = false;
  let teamReason: string | null = null;
  const tools: WhatsAppTools = {
    area: deps.area ?? (async (place) => areaAnswer(place)),
    stock: deps.stock ?? stockLookup,
    bookings: async () => {
      const key = callerPhoneKey(contact);
      if (!key) return 'No bookings can be looked up for this number. The team can check.';
      const found = await (deps.bookings ?? bookingsLookup)(key);
      // A fitter driving to them: "on the way" is then true, not a promise (as on calls).
      if (found.enRoute) enRoute = true;
      return found.text;
    },
    link: async (input, signal) => {
      if (linkMessage) return 'Done already: the link goes in a message straight after yours.';
      const made = await deps.link({
        contact, name: cleanName(input.name) ?? customerName, notes: `AI receptionist: ${input.problem}`,
        tyreSize: input.tyreSize, tyreCount: input.tyreCount,
      });
      // Too late: Claude was already told it failed (runTool's limit), so it is not sent after all.
      if (signal?.aborted) return 'Too late.';
      if (!made.ok) return "The link couldn't be made just now. Use pass_to_team so someone sends it.";
      linkMessage = made.message;
      return 'Done: the link goes in a message straight after yours. Tell them to tap it.';
    },
    team: async (reason) => {
      teamReason = reason;
      return 'Done: the team has been told and will reply here as soon as they can. Tell them so.';
    },
  };

  let said: string | null;
  try {
    said = await deps.brain(chatForClaude(thread, extras, contact), tools, deadline);
  } catch (error) {
    console.error('[whatsapp] receptionist failed', error instanceof Error ? (deadline.aborted ? 'deadline' : error.message === 'declined' || error.message === 'cut off' || error.message === 'no words' ? error.message : error.name) : 'unknown');
    said = null;
    teamReason ??= 'The AI receptionist could not answer this chat.';
  }

  // Someone wrote meanwhile (the customer again, or the team): that wins, and this answer is dropped.
  const snapshot = await deps.thread(contact);
  const after = decide(deps.mode, snapshot, triggerId, deps.now(), await deps.stats(contact));
  if (!after.reply) return `dropped: ${after.why}`;

  let text = said && said !== WHATSAPP_NO_REPLY && !said.startsWith(WHATSAPP_NO_REPLY) ? said : null;
  // As on calls: never a price or an arrival time (the usual times are fine). Held back, and the team told.
  if (text && soundsLikePriceOrTime(text.replace(WHATSAPP_SAFE_TIMES, ' '), { onTheWay: enRoute })) {
    console.info('[whatsapp] receptionist reply held back', JSON.stringify({ reason: 'price or time' }));
    text = linkMessage ? WHATSAPP_NO_PRICE_OR_TIME : WHATSAPP_NO_PRICE_OR_TIME_NO_LINK;
    teamReason ??= 'Asked about a price or a time: please reply.';
  }
  let outcome: ReplyOutcome = text ? 'replied' : 'no reply needed';
  if (text && !(await deps.send(contact, text))) outcome = 'failed';
  if (linkMessage && outcome !== 'failed' && !(await deps.send(contact, linkMessage))) {
    teamReason ??= 'The booking link could not be sent on WhatsApp.';
  }
  const who = customerName ?? (contact.startsWith('44') ? `0${contact.slice(2)}` : `+${contact}`);
  if (outcome === 'failed') teamReason ??= 'The AI receptionist could not send its reply.';
  // A message that came in as this one was sent sorts before it, so its own answer would think it answered.
  if (outcome === 'replied') {
    const seen = new Set(snapshot.map((m) => m.id));
    const latest = await deps.thread(contact).catch(() => [] as ThreadMessage[]);
    const lastOurs = latest.map((m) => m.direction).lastIndexOf('outbound');
    if (lastOurs > 0 && latest.slice(0, lastOurs).some((m) => m.direction === 'inbound' && m.kind !== 'other' && !seen.has(m.id))) {
      teamReason ??= 'A message came in as the AI receptionist replied: please check the chat.';
    }
  }
  if (teamReason) {
    await deps.push({
      kind: 'whatsapp_message',
      title: `WhatsApp: ${who} needs someone`,
      body: teamReason,
      data: { contact },
    }).catch(() => undefined);
  } else if (linkMessage) {
    await deps.push({
      kind: 'whatsapp_message',
      title: `WhatsApp: booking link sent to ${who}`,
      body: 'The AI receptionist sent the link. The price comes to you to confirm as usual.',
      data: { contact },
    }).catch(() => undefined);
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Production wiring

type Row = Record<string, unknown>;

function asNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : value === null || value === undefined ? NaN : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** The last day of one chat, oldest first. */
export async function loadThread(contact: string): Promise<ThreadMessage[]> {
  const result = await db.execute(sql`
    SELECT id, direction, kind, vonage_type, body, media_url, location_lat, location_lng, location_name, location_address,
      sent_by_id, sent_by_name, contact_name, sent_at
    FROM whatsapp_messages
    WHERE contact_number = ${contact} AND created_at > now() - interval '24 hours'
    -- In the order we got them: a customer's send time (Vonage's) and ours are different clocks.
    ORDER BY created_at DESC
    LIMIT ${THREAD_LIMIT}
  `);
  const found = (result.rows as Row[]).reverse();
  return found.map((row) => {
    const lat = asNumber(row.location_lat);
    const lng = asNumber(row.location_lng);
    return {
      id: String(row.id),
      direction: row.direction === 'outbound' ? 'outbound' : 'inbound',
      // A sticker is kept as a photo for the app; to the receptionist it is like a reaction.
      kind: row.vonage_type === 'sticker' ? 'other' : row.kind as WhatsAppKind,
      body: (row.body as string | null) ?? null,
      mediaUrl: (row.media_url as string | null) ?? null,
      location: row.kind === 'location' && lat !== null && lng !== null
        ? { lat, lng, name: (row.location_name as string | null) ?? null, address: (row.location_address as string | null) ?? null }
        : null,
      sentById: row.sent_by_id ? String(row.sent_by_id) : null,
      sentByName: (row.sent_by_name as string | null) ?? null,
      contactName: (row.contact_name as string | null) ?? null,
      at: new Date(String(row.sent_at)),
    };
  });
}

/** Counts for decide(), from the whole chat rather than the last messages. */
export async function loadStats(contact: string): Promise<ChatStats> {
  const result = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE direction = 'outbound' AND sent_by_id IS NULL AND sent_by_name = ${RECEPTIONIST_SENDER.name}
        AND created_at > now() - interval '24 hours')::int AS replies_today,
      max(created_at) FILTER (WHERE direction = 'outbound' AND sent_by_id IS NOT NULL) AS team_wrote_at,
      count(*) FILTER (WHERE direction = 'inbound' AND created_at > now() - interval '1 hour')::int AS messages_this_hour
    FROM whatsapp_messages
    WHERE contact_number = ${contact}
  `);
  const row = (result.rows as Row[])[0] ?? {};
  return {
    repliesToday: Number(row.replies_today ?? 0),
    teamWroteAt: row.team_wrote_at ? new Date(String(row.team_wrote_at)) : null,
    messagesThisHour: Number(row.messages_this_hour ?? 0),
  };
}

/** The receptionist as the WhatsApp webhook runs it, or undefined while it is off or not set up. */
export function productionWhatsAppReceptionist(
  config: PhoneConfig,
  fetchFile: (url: string) => Promise<Response>,
  push: (input: AdminOpsPushInput) => Promise<unknown>,
  env: Record<string, string | undefined> = process.env,
): ((contact: string, triggerId: string) => Promise<ReplyOutcome>) | undefined {
  const mode = whatsAppReceptionistMode(env);
  const brain = claudeWhatsAppBrain(env);
  if (mode === 'off' || !brain) return undefined;
  const api: MessagesApi = vonageMessagesApi(config);
  const deps: WhatsAppReceptionistDeps = {
    mode,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    thread: loadThread,
    stats: loadStats,
    brain,
    send: async (contact, text) => (await sendReply(config, api, contact, text, RECEPTIONIST_SENDER)).ok,
    link: prepareWhatsAppLink,
    push,
    media: async (m) => (await savedMedia(m.id)) ?? (m.mediaUrl ? copyMedia(fetchFile, m.id, m.mediaUrl) : null),
    transcribe: deepgramTranscriber(env),
  };
  return async (contact, triggerId) => {
    try {
      // The app's switch in Phone line (whatsapp-switch.ts), read for each message.
      const outcome = await answerWhatsApp({ ...deps, mode: await switchedWhatsAppMode(mode) }, contact, triggerId);
      console.info('[whatsapp] receptionist', JSON.stringify({ outcome }));
      return outcome;
    } catch (error) {
      // Only the kind of error: a database error's message carries the query, the number and the words.
      console.error('[whatsapp] receptionist stopped', error instanceof Error ? error.name : 'unknown');
      await push({ kind: 'whatsapp_message', title: 'WhatsApp: the AI receptionist stopped', body: 'It could not answer a chat: please check WhatsApp.', data: { contact } }).catch(() => undefined);
      return 'failed';
    }
  };
}
