import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import {
  RECEPTIONIST_SYSTEM_PROMPT, TEAM_CONTACT_NAME, conversationForClaude, type ReceptionistBrain, type ReceptionistTurn,
} from './receptionist';

/**
 * The AI receptionist's replies come from Claude. ANTHROPIC_API_KEY switches it
 * on; PHONE_AI=off switches it off again (the scripted assistant takes over),
 * and PHONE_AI_MODEL picks another model.
 */

const DEFAULT_MODEL = 'claude-opus-5-5';
/**
 * Vonage waits about 10 s for the next steps and then asks again: the reply
 * has to be back well before, or the caller falls back to the link and goodbye.
 */
const CLAUDE_TIMEOUT_MS = 7_000;
/** Both tries together, when the first is turned away at once (busy, overloaded). */
const CLAUDE_DEADLINE_MS = 8_000;
/** Time a second try needs to be worth making. */
const RETRY_NEEDS_MS = 4_000;
const BUSY = new Set([429, 500, 502, 503, 504, 529]);

const ReplySchema = z.object({
  say: z.string(),
  action: z.enum(['listen', 'finish']),
  send_link: z.boolean(),
  call_back: z.boolean(),
  name: z.string().nullable(),
  problem: z.string().nullable(),
  tyre_size: z.string().nullable(),
  location: z.string().nullable(),
});

/** Models that take the server-side fallback when one declines a request. */
function takesFallbacks(model: string): boolean {
  return /^claude-(opus-5|sonnet-5-5|fable-5)/.test(model);
}

export function claudeReceptionist(
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch } = {},
): ReceptionistBrain | undefined {
  if (!env.ANTHROPIC_API_KEY?.trim()) return undefined;
  if (/^(off|false|0|no|disabled)$/i.test(env.PHONE_AI?.trim() ?? '')) return undefined;
  const model = env.PHONE_AI_MODEL?.trim() || DEFAULT_MODEL;
  let client: Anthropic | null = null;

  const ask = async (turns: ReceptionistTurn[], timeout: number) => {
    client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY!.trim(), maxRetries: 0, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const started = Date.now();
    const response = await client.beta.messages.parse({
      model,
      max_tokens: 2_000,
      ...(takesFallbacks(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      system: [{ type: 'text', text: RECEPTIONIST_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: conversationForClaude(turns) }],
      // A phone call: a quick answer matters more than a long think.
      output_config: { effort: 'low', format: betaZodOutputFormat(ReplySchema) },
    }, { timeout });
    // Timings and token counts only: what the caller said stays out of the logs.
    console.info('[phone] ai receptionist reply', JSON.stringify({
      ms: Date.now() - started,
      model: response.model,
      stop: response.stop_reason,
      input: response.usage.input_tokens,
      cached: response.usage.cache_read_input_tokens ?? 0,
      output: response.usage.output_tokens,
    }));
    const reply = response.parsed_output;
    if (response.stop_reason === 'refusal' || !reply) throw new Error(`no usable reply (${response.stop_reason ?? 'unknown'})`);
    return {
      say: reply.say,
      action: reply.action,
      sendLink: reply.send_link,
      callBack: reply.call_back,
      name: reply.name,
      problem: reply.problem,
      tyreSize: reply.tyre_size,
      location: reply.location,
    };
  };

  return async (turns: ReceptionistTurn[]) => {
    const started = Date.now();
    try {
      return await ask(turns, CLAUDE_TIMEOUT_MS);
    } catch (error) {
      // Turned away at once (busy or overloaded): one more try if there is time.
      const left = CLAUDE_DEADLINE_MS - (Date.now() - started);
      if (!(error instanceof Anthropic.APIError) || !BUSY.has(error.status ?? 0) || left < RETRY_NEEDS_MS) throw error;
      console.warn('[phone] ai receptionist retry', JSON.stringify({ status: error.status }));
      return ask(turns, left);
    }
  };
}

// ---------------------------------------------------------------------------
// After a call, the team member rung with what the receptionist did can ask
// about it: Claude answers from the call as it was kept.

/** The call as kept and the caller's number in, a short spoken answer out. */
export type BriefAnswerer = (call: { transcript: string; callerNumber: string }, question: string) => Promise<string>;

export const BRIEF_SYSTEM_PROMPT = `You are the Tyre Rescue AI receptionist. You took a call from a customer, and now ${TEAM_CONTACT_NAME}, from the Tyre Rescue team, is on the phone asking you about it.
Answer from the call as it was kept, which you are given, and nothing else. If it doesn't say, say you didn't catch that on the call.
Your answer is read out on the phone: one to three short sentences, plain spoken words, no lists, symbols or markdown. Say phone numbers digit by digit.`;

export function claudeBriefAnswerer(
  env: Record<string, string | undefined> = process.env,
  options: { fetch?: typeof fetch } = {},
): BriefAnswerer | undefined {
  if (!env.ANTHROPIC_API_KEY?.trim()) return undefined;
  if (/^(off|false|0|no|disabled)$/i.test(env.PHONE_AI?.trim() ?? '')) return undefined;
  const model = env.PHONE_AI_MODEL?.trim() || DEFAULT_MODEL;
  let client: Anthropic | null = null;

  return async (call, question) => {
    client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY!.trim(), maxRetries: 0, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const started = Date.now();
    const response = await client.beta.messages.create({
      model,
      max_tokens: 1_000,
      ...(takesFallbacks(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      system: BRIEF_SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: `The call, as kept:\n${call.transcript}\n\nThe caller's number: ${call.callerNumber}\n\n${TEAM_CONTACT_NAME} asks: ${question}`,
      }],
      // A phone call: a quick answer matters more than a long think.
      output_config: { effort: 'low' },
    }, { timeout: CLAUDE_TIMEOUT_MS });
    console.info('[phone] brief answer', JSON.stringify({
      ms: Date.now() - started, model: response.model, stop: response.stop_reason, output: response.usage.output_tokens,
    }));
    if (response.stop_reason === 'refusal') throw new Error('no usable answer (refusal)');
    const text = response.content.map((block) => (block.type === 'text' ? block.text : '')).join(' ').trim();
    if (!text) throw new Error(`no usable answer (${response.stop_reason ?? 'unknown'})`);
    return text;
  };
}
