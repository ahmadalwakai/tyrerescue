import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import {
  RECEPTIONIST_SYSTEM_PROMPT, conversationForClaude, type ReceptionistBrain, type ReceptionistTurn,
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

export function claudeReceptionist(env: Record<string, string | undefined> = process.env): ReceptionistBrain | undefined {
  if (!env.ANTHROPIC_API_KEY?.trim()) return undefined;
  if (/^(off|false|0|no|disabled)$/i.test(env.PHONE_AI?.trim() ?? '')) return undefined;
  const model = env.PHONE_AI_MODEL?.trim() || DEFAULT_MODEL;
  let client: Anthropic | null = null;

  return async (turns: ReceptionistTurn[]) => {
    client ??= new Anthropic({ timeout: CLAUDE_TIMEOUT_MS, maxRetries: 0 });
    const started = Date.now();
    const response = await client.beta.messages.parse({
      model,
      max_tokens: 2_000,
      ...(takesFallbacks(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      system: [{ type: 'text', text: RECEPTIONIST_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: conversationForClaude(turns) }],
      // A phone call: a quick answer matters more than a long think.
      output_config: { effort: 'low', format: betaZodOutputFormat(ReplySchema) },
    });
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
}
