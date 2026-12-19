import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { LIVE_SYSTEM_PROMPT, TEAM_CONTACT_NAME, type ReceptionistTurn } from '../receptionist';
import type { Department } from '../ncco';
import type { BrainLookups, LiveBrain, LiveCaller, LiveNotes } from './session';

/**
 * The live receptionist's replies: Claude, streamed, so the first sentence can
 * be spoken while the rest is still being written. What it knows about the
 * call comes from its call_notes tool, after the spoken words. While it writes
 * it can look things up (the area, tyre stock, the caller's bookings): those
 * tools run here and it carries on with what they found. Uses the same
 * ANTHROPIC_API_KEY, PHONE_AI and PHONE_AI_MODEL as the turn-based receptionist;
 * PHONE_AI_SPEED=standard turns fast mode off.
 */

const DEFAULT_MODEL = 'claude-opus-5-5';
/** The whole reply, words and notes. */
const REPLY_TIMEOUT_MS = 15_000;
/** Once it has started, the reply may go quiet this long before we give up on it. */
export const REPLY_IDLE_MS = 8_000;
const BUSY = new Set([429, 500, 502, 503, 504, 529]);
/** The same, when it comes in the stream (no HTTP status then). */
const BUSY_TYPES = new Set(['overloaded_error', 'rate_limit_error']);

/** The task's result, or null as soon as the signal aborts (the task is left to finish on its own). */
function untilAborted<T>(task: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const stop = () => resolve(null);
    signal.addEventListener('abort', stop, { once: true });
    task.then(
      (value) => { signal.removeEventListener('abort', stop); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', stop); reject(error); },
    );
  });
}
/**
 * Requests in one reply, at most: one go at looking things up, then the answer.
 * The answer round may not call tools, so what Claude found comes back as
 * words: on Opus 5.5, words written before a further tool call (the notes)
 * can come back as hidden progress notes, and the caller would hear nothing.
 */
export const MAX_LOOKUP_ROUNDS = 2;
/** Sent with the lookup results: the next round is the answer. */
export const ANSWER_NOW = 'Now tell the caller what you found, in spoken words, and carry on: ask the next thing you need or say what happens next. No more tools in this reply.';
/** One lookup that takes longer is given up on. */
export const LOOKUP_LIMIT_MS = 4_000;
/**
 * Said for Claude when it starts a lookup without a word first, so the caller
 * isn't left in silence while it checks and then answers. Taken in turn, so
 * the same one isn't heard twice running.
 */
export const LOOKUP_FILLERS = ['One sec, let me check.', 'Bear with me a moment.', 'Let me just have a look.'] as const;

const NotesSchema = z.object({
  send_link: z.boolean(),
  end_call: z.boolean(),
  call_back: z.boolean(),
  name: z.string().nullable(),
  problem: z.string().nullable(),
  tyre_size: z.string().nullable(),
  location: z.string().nullable(),
  // Asked for every time; a reply without them (an older shape) is still read.
  hold: z.boolean().optional(),
  put_through: z.boolean().optional(),
  tyre_count: z.number().int().nullable().optional(),
  when: z.string().nullable().optional(),
});

const nullableText = (description: string) => ({ type: ['string', 'null'], description });

export const CALL_NOTES_TOOL = {
  name: 'call_notes',
  description: 'What you know about the call so far, all of it each time. Call it once, after your spoken words, only when the notes shown to you are missing something you know or something in them is no longer right (or you have not called it yet), and always with your goodbye.',
  input_schema: {
    type: 'object' as const,
    properties: {
      send_link: { type: 'boolean', description: 'True once the caller seems to need a fitter or tyres.' },
      end_call: { type: 'boolean', description: 'True only when what you just said was your goodbye.' },
      call_back: { type: 'boolean', description: 'True when the team should ring them back.' },
      name: nullableText("The caller's name, or null."),
      problem: nullableText('A short summary of what happened, for the team, or null.'),
      tyre_size: nullableText('The tyre size if they gave it, or null.'),
      tyre_count: { type: ['integer', 'null'], description: 'How many tyres they need (1 to 6), or null.' },
      location: nullableText('Roughly where they are, or null.'),
      when: nullableText('When they want it: "now", a day and time, or "at the garage", or null.'),
      hold: { type: 'boolean', description: 'True while the caller has gone to check or fetch something (like the tyre size) and you are waiting for them.' },
      put_through: { type: 'boolean', description: `True once the caller has asked to speak to a person and you have told them you are trying ${TEAM_CONTACT_NAME} for them now.` },
    },
    required: ['send_link', 'end_call', 'call_back', 'name', 'problem', 'tyre_size', 'tyre_count', 'location', 'when', 'hold', 'put_through'],
    additionalProperties: false,
  },
  strict: true,
  eager_input_streaming: true,
};

const CHECK_AREA_TOOL = {
  name: 'check_area',
  description: 'The area for a postcode or town: whether callouts run round the clock there, and the usual time a fitter takes to reach it.',
  input_schema: {
    type: 'object' as const,
    properties: { place: { type: 'string', description: 'The postcode (best, even just the first half like G31) or the town.' } },
    required: ['place'],
    additionalProperties: false,
  },
  strict: true,
  eager_input_streaming: true,
};

const CHECK_TYRE_STOCK_TOOL = {
  name: 'check_tyre_stock',
  description: 'Whether a tyre size is on the shelf now (budget, fitted the same day) or has to be ordered in. Never gives prices.',
  input_schema: {
    type: 'object' as const,
    properties: { size: { type: 'string', description: 'The tyre size in figures, like 205/55 R16.' } },
    required: ['size'],
    additionalProperties: false,
  },
  strict: true,
  eager_input_streaming: true,
};

const CALLER_BOOKINGS_TOOL = {
  name: 'caller_bookings',
  description: "Bookings and texted booking links made from the number the caller is ringing from, and where each is up to.",
  // No input: nothing for strict mode or input streaming to do.
  input_schema: { type: 'object' as const, properties: {}, additionalProperties: false },
};

const LookupInput = {
  check_area: z.object({ place: z.string().min(1).max(80) }),
  check_tyre_stock: z.object({ size: z.string().min(1).max(40) }),
  caller_bookings: z.object({}),
} as const;

type LookupName = keyof typeof LookupInput;

function isLookup(name: string | undefined): name is LookupName {
  return name === 'check_area' || name === 'check_tyre_stock' || name === 'caller_bookings';
}

/** One lookup Claude asked for, answered in plain sentences (or why it couldn't be). */
export async function runLookup(lookups: BrainLookups | undefined, name: LookupName, input: unknown, limitMs = LOOKUP_LIMIT_MS): Promise<string> {
  if (!lookups) return "That can't be checked on this call. Say the team will confirm it.";
  const parsed = LookupInput[name].safeParse(input);
  if (!parsed.success) return 'That lookup was cut short or malformed. Ask again if it matters.';
  const task = name === 'check_area'
    ? lookups.area((parsed.data as { place: string }).place)
    : name === 'check_tyre_stock'
      ? lookups.stock((parsed.data as { size: string }).size)
      : lookups.bookings();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('too slow')), limitMs);
  });
  try {
    return await Promise.race([task, late]);
  } catch (error) {
    // A fixed reason only: a database error's message carries the query and its values (the caller's number).
    const reason = error instanceof Error && error.message === 'too slow' ? 'too slow' : error instanceof Error ? error.name : 'unknown';
    console.info('[phone] live lookup failed', JSON.stringify({ name, reason }));
    return "Couldn't check that just now. Say the team will confirm it.";
  } finally {
    clearTimeout(timer);
  }
}

/** The notes Claude gave last, as it gives them, so it can tell whether anything has changed. */
export function notesSoFar(known: LiveNotes | null): string {
  if (!known || known.unwritten) return `You have not called call_notes yet on this call.${teamCallNews(known?.teamCall)}`;
  const notes = `Your call notes so far: ${JSON.stringify({
    // Never true while the call goes on: so a goodbye is always a change, and comes with the notes.
    end_call: false,
    send_link: known.sendLink,
    call_back: known.callBack,
    hold: known.hold ?? false,
    put_through: known.putThrough ?? false,
    name: known.name,
    problem: known.problem,
    tyre_size: known.tyreSize,
    tyre_count: known.tyreCount ?? null,
    location: known.location,
    when: known.when ?? null,
  })}`;
  return `${notes}${teamCallNews(known.teamCall)}`;
}

/** What the caller pressed at the menu, as Claude is told it. */
const PRESSED: Readonly<Record<Department, string>> = {
  emergency: 'pressed 1 at the menu, for emergency mobile fitting',
  garage: 'pressed 2 at the menu, for the garage (having tyres fitted there at a booked time)',
  enquiry: 'pressed 3 at the menu, for general enquiries',
};

/**
 * Who is calling, before the conversation: what they pressed at the menu, and
 * whether a text can reach them. Only a UK mobile gets the link; a landline or
 * a number from abroad (a visitor, say) is rung back on it, and a withheld
 * number is asked for one.
 */
export function aboutTheCall(caller: LiveCaller): string {
  const pressed = caller.department ? `The caller ${PRESSED[caller.department]}. ` : '';
  const reach = caller.reach ?? (caller.textable ? 'mobile' : 'abroad');
  const words = reach === 'mobile'
    ? 'They are calling from a UK mobile, so the link can be texted to them.'
    : reach === 'withheld'
      ? 'Their number is withheld, so no text can reach them and the team has no number to ring: never offer or promise a text or a link, and keep send_link false. Find out what the team needs (what has happened, where they are, the tyre size if they have it, their name), and ask for a number the team can ring them back on. Read it back to them digit by digit to check it, then put it at the end of problem as "Call back on" and the number. Tell them the team will ring them back on it as soon as they can, and set call_back true. If they will not give a number, tell them the team cannot ring them back, so they should call again, and set call_back false.'
      : `They are calling from ${reach === 'landline' ? 'a UK landline' : 'a number abroad (perhaps a visitor)'}, so no text can reach them: never offer or promise a text or a link, and keep send_link false. Find out what the team needs (what has happened, where they are, the tyre size if they have it, their name), tell them the team will ring them back on this number as soon as they can, and set call_back true.`;
  return `About this call: ${pressed}${words}`;
}

/** Where ringing the team for the caller has got to, as Claude is told it. */
function teamCallNews(teamCall: LiveNotes['teamCall']): string {
  if (teamCall === 'ringing') {
    return `\n${TEAM_CONTACT_NAME} is being rung for the caller now, and hears your notes as they are at the moment ${TEAM_CONTACT_NAME} picks up. If ${TEAM_CONTACT_NAME} picks up, the caller is put straight through; if not, they'll be told. If they talk to you meanwhile, answer briefly, and put anything new in your notes, but don't promise ${TEAM_CONTACT_NAME} will already know it.`;
  }
  if (teamCall === 'missed') {
    return `\n${TEAM_CONTACT_NAME} couldn't be reached, and the caller has been told ${TEAM_CONTACT_NAME} will ring them back. Don't try ${TEAM_CONTACT_NAME} again on this call.`;
  }
  if (teamCall === 'off') {
    return '\nNobody from the team can be put through on this call: if they ask for a person, say you\'ll get someone from the team to ring them back, set call_back true, and leave put_through false.';
  }
  return '';
}

/**
 * The conversation as Claude reads it: one turn per block, so the part already
 * seen is read from the cache next time (the last turn carries the marker).
 * The notes so far follow it, after the cached part: they change.
 */
export function conversationBlocks(turns: ReceptionistTurn[], known?: LiveNotes | null, caller?: LiveCaller) {
  const lines = turns.map((turn) => (turn.role === 'caller'
    ? `Caller (speech recognition): ${turn.text}`
    : `You said: ${turn.text}`));
  const blocks: Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }> = [
    // The same all call, so it stays in the cached part.
    ...(caller ? [{ type: 'text' as const, text: aboutTheCall(caller) }] : []),
    { type: 'text', text: 'The call so far, after your greeting:' },
    ...lines.map((text) => ({ type: 'text' as const, text })),
  ];
  blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
  if (known !== undefined) blocks.push({ type: 'text', text: notesSoFar(known) });
  blocks.push({ type: 'text', text: 'Give your next reply.' });
  return blocks;
}

function takesFallbacks(model: string): boolean {
  return /^claude-(opus-5|sonnet-5-5|fable-5)/.test(model);
}

/** The notes from Claude's reply, checked against their shape (a cut-off tool call gives null). */
export function notesFromContent(content: ReadonlyArray<{ type: string; name?: string; input?: unknown }>): LiveNotes | null {
  const call = content.find((block) => block.type === 'tool_use' && block.name === CALL_NOTES_TOOL.name);
  const parsed = NotesSchema.safeParse(call?.input);
  if (!parsed.success) return null;
  const notes = parsed.data;
  return {
    sendLink: notes.send_link,
    endCall: notes.end_call,
    callBack: notes.call_back,
    name: notes.name,
    problem: notes.problem,
    tyreSize: notes.tyre_size,
    location: notes.location,
    hold: notes.hold ?? false,
    putThrough: notes.put_through ?? false,
    tyreCount: notes.tyre_count ?? null,
    when: notes.when ?? null,
  };
}

export function claudeLiveBrain(
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch; idleMs?: number; lookupMs?: number } = {},
): LiveBrain | undefined {
  if (!env.ANTHROPIC_API_KEY?.trim()) return undefined;
  if (/^(off|false|0|no|disabled)$/i.test(env.PHONE_AI?.trim() ?? '')) return undefined;
  const model = env.PHONE_AI_MODEL?.trim() || DEFAULT_MODEL;
  const idleMs = options.idleMs ?? REPLY_IDLE_MS;
  // Fast mode writes several times quicker (at a higher price per word): a caller is waiting.
  const fastWanted = !/^standard$/i.test(env.PHONE_AI_SPEED?.trim() ?? '') && /^claude-opus-5-5/.test(model);
  let client: Anthropic | null = null;
  let fillers = 0;

  type Content = ReadonlyArray<{ type: string; id?: string; name?: string; input?: unknown }>;

  // The same for every request on the call, so the cached part is shared (the warm-up's too).
  const shared = (fast: boolean) => ({
    model,
    ...(takesFallbacks(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    ...(fast ? { speed: 'fast' as const } : {}),
    system: [{ type: 'text' as const, text: LIVE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } }],
    tools: [CHECK_AREA_TOOL, CHECK_TYRE_STOCK_TOOL, CALLER_BOOKINGS_TOOL, CALL_NOTES_TOOL],
    // A phone call: answering quickly matters more than a long think.
    output_config: { effort: 'low' as const },
  });

  const once = async (
    turns: ReceptionistTurn[], onText: (delta: string) => void, signal: AbortSignal,
    lookups: BrainLookups | undefined, known: LiveNotes | null, caller: LiveCaller | undefined,
  ) => {
    client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY!.trim(), maxRetries: 0, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const started = Date.now();
    let firstText: number | null = null;
    let notes: LiveNotes | null = null;
    let fast = fastWanted;
    // Claude's words handed on for the caller: a request is asked again only if none came from it.
    // (The fixed words for a lookup don't count: they are said once a reply, whatever happens.)
    let delivered = 0;
    const say = (delta: string) => {
      delivered += 1;
      onText(delta);
    };
    const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{ role: 'user', content: conversationBlocks(turns, known, caller) }];

    // One request; turned away (busy, overloaded, or fast mode refused) before any of its
    // words were handed on, the same request once more at standard speed.
    const ask = async (round: number, onEvent: (event: Anthropic.Beta.Messages.BetaRawMessageStreamEvent) => void, onWords: (delta: string) => void) => {
      for (let attempt = 1; ; attempt += 1) {
        const before = delivered;
        // The SDK's own timeout stops at the first byte: a stream that stalls after
        // that would leave the caller in silence. Until it starts, the usual limit.
        const idle = new AbortController();
        let idleTimer = setTimeout(() => idle.abort(), REPLY_TIMEOUT_MS);
        const stream = client!.beta.messages.stream({
          ...shared(fast),
          max_tokens: 1_500,
          // The answer round: no tools, so the answer is spoken words.
          tool_choice: round >= MAX_LOOKUP_ROUNDS ? { type: 'none' } : { type: 'auto' },
          messages,
        }, { signal: AbortSignal.any([signal, idle.signal]), timeout: REPLY_TIMEOUT_MS });
        stream.on('streamEvent', (event) => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => idle.abort(), idleMs);
          onEvent(event);
        });
        stream.on('text', onWords);
        // The words are done (the notes or a lookup follow): the last sentence can be spoken now.
        stream.on('contentBlock', (block) => {
          if (block.type === 'text') onText('\n');
        });
        try {
          return await stream.finalMessage();
        } catch (error) {
          if (idle.signal.aborted && !signal.aborted) throw new Error('the reply stalled');
          const status = error instanceof Anthropic.APIError ? error.status ?? 0 : 0;
          const busy = BUSY.has(status) || (error instanceof Anthropic.APIError && BUSY_TYPES.has(error.type ?? ''));
          const again = attempt === 1 && delivered === before && !signal.aborted && (busy || (fast && status === 400));
          if (!again) throw error;
          console.info('[phone] live reply retry', JSON.stringify({ status, round }));
          fast = false;
        } finally {
          clearTimeout(idleTimer);
        }
      }
    };

    try {
      for (let round = 1; ; round += 1) {
        let roundSpoke = false;
        let filler = false;
        const message = await ask(round, (event) => {
          // A lookup with nothing said first: a few words now, so the caller isn't
          // left in silence while it runs and the answer is written.
          if (round === 1 && !roundSpoke && !filler && event.type === 'content_block_start'
            && event.content_block.type === 'tool_use' && isLookup(event.content_block.name)) {
            filler = true;
            onText(`${LOOKUP_FILLERS[fillers % LOOKUP_FILLERS.length]}\n`);
            fillers += 1;
          }
        }, (delta) => {
          firstText ??= Date.now() - started;
          if (delta.trim()) roundSpoke = true;
          say(delta);
        });
        // Timings and token counts only: what the caller said stays out of the logs.
        console.info('[phone] live reply', JSON.stringify({
          round,
          spoke: roundSpoke,
          filler,
          notes: notesFromContent(message.content as Content) !== null,
          firstTextMs: firstText,
          ms: Date.now() - started,
          model: message.model,
          speed: fast ? 'fast' : 'standard',
          stop: message.stop_reason,
          input: message.usage.input_tokens,
          cached: message.usage.cache_read_input_tokens ?? 0,
          output: message.usage.output_tokens,
        }));
        if (message.stop_reason === 'refusal') throw new Error('declined');
        const content = message.content as Content;
        notes = notesFromContent(content) ?? notes;
        const asked = content.filter((block) => block.type === 'tool_use' && isLookup(block.name));
        // The fixed words were said for a lookup that never came (cut short): the caller hears so, not silence.
        if (filler && (asked.length === 0 || message.stop_reason !== 'tool_use') && !signal.aborted) throw new Error('lookups ran out');
        // After a lookup Claude must say what it found: nothing said is a failure, so the caller hears so, not silence.
        if (round > 1 && !roundSpoke && !signal.aborted) throw new Error('no answer after lookup');
        // Done: no lookup asked for, or cut short.
        if (asked.length === 0 || message.stop_reason !== 'tool_use' || signal.aborted) return notes;
        // Still looking things up after the last round: a failure, so the caller hears so, not silence.
        if (round >= MAX_LOOKUP_ROUNDS) throw new Error('lookups ran out');
        // Every tool call is answered, the notes too; the reply carries on from there.
        // Talked over meanwhile: done at once, not after the lookup's own limit.
        const results = await untilAborted(Promise.all(content
          .filter((block) => block.type === 'tool_use')
          .map(async (block) => ({
            type: 'tool_result' as const,
            tool_use_id: block.id!,
            content: isLookup(block.name) ? await runLookup(lookups, block.name, block.input, options.lookupMs) : 'Noted.',
          }))), signal);
        if (signal.aborted || !results) return notes;
        const answerNext = round + 1 >= MAX_LOOKUP_ROUNDS;
        messages.push(
          { role: 'assistant', content: message.content as Anthropic.Beta.Messages.BetaContentBlockParam[] },
          {
            role: 'user',
            content: answerNext ? [...results, { type: 'text' as const, text: ANSWER_NOW }] : results,
          },
        );
      }
    } catch (error) {
      // What Claude noted before it failed still stands (the session keeps it, never as a goodbye).
      if (notes && error instanceof Error) Object.assign(error, { notes });
      throw error;
    }
  };

  // Writes the cached part (instructions and tools) and opens the connection
  // while the greeting plays, so the first reply is as quick as the rest.
  const warm = () => {
    client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY!.trim(), maxRetries: 0, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const started = Date.now();
    client.beta.messages.create({
      ...shared(fastWanted),
      max_tokens: 16,
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'The call has just connected and the caller has not spoken yet. Reply with one word.' }] }],
    }, { timeout: REPLY_TIMEOUT_MS }).then(
      (message) => console.info('[phone] live warm', JSON.stringify({
        ms: Date.now() - started,
        written: message.usage.cache_creation_input_tokens ?? 0,
        cached: message.usage.cache_read_input_tokens ?? 0,
      })),
      (error: unknown) => console.info('[phone] live warm failed', JSON.stringify({
        status: error instanceof Anthropic.APIError ? error.status ?? 0 : 0,
      })),
    );
  };

  const brain = (
    turns: ReceptionistTurn[], onText: (delta: string) => void, signal: AbortSignal, lookups?: BrainLookups, known: LiveNotes | null = null,
    caller?: LiveCaller,
  ) => once(turns, onText, signal, lookups, known, caller);
  return Object.assign(brain, { warm });
}
