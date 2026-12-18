import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { LIVE_SYSTEM_PROMPT, conversationForClaude, type ReceptionistTurn } from '../receptionist';
import type { LiveBrain, LiveNotes } from './session';

/**
 * The live receptionist's replies: Claude, streamed, so the first sentence can
 * be spoken while the rest is still being written. What it knows about the
 * call comes from its call_notes tool, after the spoken words. Uses the same
 * ANTHROPIC_API_KEY, PHONE_AI and PHONE_AI_MODEL as the turn-based receptionist.
 */

const DEFAULT_MODEL = 'claude-opus-5-5';
/** The whole reply, words and notes. */
const REPLY_TIMEOUT_MS = 15_000;
/** Once it has started, the reply may go quiet this long before we give up on it. */
export const REPLY_IDLE_MS = 8_000;
const BUSY = new Set([429, 500, 502, 503, 504, 529]);

const NotesSchema = z.object({
  send_link: z.boolean(),
  end_call: z.boolean(),
  call_back: z.boolean(),
  name: z.string().nullable(),
  problem: z.string().nullable(),
  tyre_size: z.string().nullable(),
  location: z.string().nullable(),
});

const nullableText = (description: string) => ({ type: ['string', 'null'], description });

export const CALL_NOTES_TOOL = {
  name: 'call_notes',
  description: 'What you know about the call so far. Call it once at the end of every reply, after your spoken words.',
  input_schema: {
    type: 'object' as const,
    properties: {
      send_link: { type: 'boolean', description: 'True once the caller seems to need a fitter or tyres.' },
      end_call: { type: 'boolean', description: 'True only when what you just said was your goodbye.' },
      call_back: { type: 'boolean', description: 'True when the team should ring them back.' },
      name: nullableText("The caller's name, or null."),
      problem: nullableText('A short summary of what happened, for the team, or null.'),
      tyre_size: nullableText('The tyre size if they gave it, or null.'),
      location: nullableText('Roughly where they are, or null.'),
    },
    required: ['send_link', 'end_call', 'call_back', 'name', 'problem', 'tyre_size', 'location'],
    additionalProperties: false,
  },
  strict: true,
  eager_input_streaming: true,
};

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
  };
}

export function claudeLiveBrain(
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch; idleMs?: number } = {},
): LiveBrain | undefined {
  if (!env.ANTHROPIC_API_KEY?.trim()) return undefined;
  if (/^(off|false|0|no|disabled)$/i.test(env.PHONE_AI?.trim() ?? '')) return undefined;
  const model = env.PHONE_AI_MODEL?.trim() || DEFAULT_MODEL;
  const idleMs = options.idleMs ?? REPLY_IDLE_MS;
  let client: Anthropic | null = null;

  const once = async (turns: ReceptionistTurn[], onText: (delta: string) => void, signal: AbortSignal, said: { any: boolean }) => {
    client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY!.trim(), maxRetries: 0, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const started = Date.now();
    let firstText: number | null = null;
    // The SDK's own timeout stops at the first byte: a stream that stalls after
    // that would leave the caller in silence. Until it starts, the usual limit.
    const idle = new AbortController();
    let idleTimer = setTimeout(() => idle.abort(), REPLY_TIMEOUT_MS);
    const stillGoing = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), idleMs);
    };
    const stream = client.beta.messages.stream({
      model,
      max_tokens: 1_500,
      ...(takesFallbacks(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      system: [{ type: 'text', text: LIVE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      tools: [CALL_NOTES_TOOL],
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: conversationForClaude(turns) }],
      // A phone call: answering quickly matters more than a long think.
      output_config: { effort: 'low' },
    }, { signal: AbortSignal.any([signal, idle.signal]), timeout: REPLY_TIMEOUT_MS });
    stream.on('streamEvent', stillGoing);
    stream.on('text', (delta) => {
      firstText ??= Date.now() - started;
      said.any = true;
      onText(delta);
    });
    // The words are done (the notes follow): the last sentence can be spoken now.
    stream.on('contentBlock', (block) => {
      if (block.type === 'text') onText('\n');
    });
    let message: Awaited<ReturnType<typeof stream.finalMessage>>;
    try {
      message = await stream.finalMessage();
    } catch (error) {
      if (idle.signal.aborted && !signal.aborted) throw new Error('the reply stalled');
      throw error;
    } finally {
      clearTimeout(idleTimer);
    }
    // Timings and token counts only: what the caller said stays out of the logs.
    console.info('[phone] live reply', JSON.stringify({
      firstTextMs: firstText,
      ms: Date.now() - started,
      model: message.model,
      stop: message.stop_reason,
      input: message.usage.input_tokens,
      cached: message.usage.cache_read_input_tokens ?? 0,
      output: message.usage.output_tokens,
    }));
    if (message.stop_reason === 'refusal') throw new Error('declined');
    return notesFromContent(message.content as ReadonlyArray<{ type: string; name?: string; input?: unknown }>);
  };

  return async (turns, onText, signal) => {
    const said = { any: false };
    try {
      return await once(turns, onText, signal, said);
    } catch (error) {
      // Turned away at once (busy, overloaded): one more try, if nothing was said yet.
      const busy = error instanceof Anthropic.APIError && BUSY.has(error.status ?? 0);
      if (!busy || said.any || signal.aborted) throw error;
      console.info('[phone] live reply retry', JSON.stringify({ status: (error as InstanceType<typeof Anthropic.APIError>).status }));
      return once(turns, onText, signal, said);
    }
  };
}
