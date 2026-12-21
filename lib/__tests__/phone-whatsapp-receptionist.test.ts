import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, queue: [] as Array<Array<Record<string, unknown>>>, fail: false }));
vi.mock('@/lib/db', () => ({
  db: {
    execute: async () => {
      if (db.fail) throw new Error('Failed query: ... params: 447700900001,Hi');
      return { rows: db.queue.shift() ?? db.rows };
    },
  },
}));

import {
  WHATSAPP_AI_CHECK, WHATSAPP_NO_PRICE_OR_TIME, WHATSAPP_NO_PRICE_OR_TIME_NO_LINK, WHATSAPP_NO_REPLY, WHATSAPP_SYSTEM_PROMPT,
} from '@/lib/phone/receptionist';
import { RECEPTIONIST_SENDER } from '@/lib/phone/whatsapp';
import {
  answerWhatsApp, chatForClaude, claudeWhatsAppBrain, decide, deepgramTranscriber, GATHER_MS, loadStats, loadThread,
  MAX_MESSAGES_AN_HOUR, MAX_REPLIES_A_DAY, MAX_TOOL_ROUNDS, mediaWanted, productionWhatsAppReceptionist, runTool, SAYS_AI,
  TEAM_KEEPS_CHAT_MS, whatsAppReceptionistMode,
  type ChatStats, type ThreadMessage, type WhatsAppReceptionistDeps, type WhatsAppTools,
} from '@/lib/phone/whatsapp-receptionist';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const CONTACT = '447700900001';
let seq = 0;

function msg(over: Partial<ThreadMessage> = {}): ThreadMessage {
  seq += 1;
  return {
    id: `m${seq}`, direction: 'inbound', kind: 'text', body: 'Hi, I have a flat tyre', mediaUrl: null, location: null,
    sentById: null, sentByName: null, contactName: 'Jane Smith', at: new Date(NOW - 60_000), ...over,
  };
}
const ours = (over: Partial<ThreadMessage> = {}) => msg({ direction: 'outbound', sentByName: RECEPTIONIST_SENDER.name, contactName: null, body: 'Hi Jane', ...over });
const QUIET: ChatStats = { repliesToday: 0, teamWroteAt: null, messagesThisHour: 1 };
const staff = (over: Partial<ThreadMessage> = {}) => msg({ direction: 'outbound', sentById: 'aaaaaaaa-0000-4000-8000-000000000001', sentByName: 'Abdullah', contactName: null, body: 'On it', ...over });

describe('switching it on', () => {
  it('is off unless WHATSAPP_RECEPTIONIST says test or on', () => {
    expect(whatsAppReceptionistMode({})).toBe('off');
    expect(whatsAppReceptionistMode({ WHATSAPP_RECEPTIONIST: 'yes' })).toBe('off');
    expect(whatsAppReceptionistMode({ WHATSAPP_RECEPTIONIST: ' Test ' })).toBe('test');
    expect(whatsAppReceptionistMode({ WHATSAPP_RECEPTIONIST: 'ON' })).toBe('on');
  });
});

describe('whether it answers', () => {
  it('answers the newest message from the customer', () => {
    const last = msg();
    expect(decide('on', [msg(), last], last.id, NOW, QUIET)).toEqual({ reply: true });
  });

  it('leaves it to the answer for a later message, and to a chat already answered', () => {
    const first = msg();
    expect(decide('on', [first, msg()], first.id, NOW, QUIET)).toEqual({ reply: false, why: 'newer message' });
    const asked = msg();
    expect(decide('on', [asked, ours()], asked.id, NOW, QUIET)).toEqual({ reply: false, why: 'answered' });
    expect(decide('on', [], 'x', NOW, QUIET)).toEqual({ reply: false, why: 'answered' });
    expect(decide('off', [asked], asked.id, NOW, QUIET)).toEqual({ reply: false, why: 'off' });
  });

  it('stays out of a chat the team has written in, for twelve hours, however far back in the chat', () => {
    const last = msg();
    expect(decide('on', [last], last.id, NOW, { ...QUIET, teamWroteAt: new Date(NOW - 2 * 3600_000) })).toEqual({ reply: false, why: 'the team has the chat' });
    expect(decide('on', [last], last.id, NOW, { ...QUIET, teamWroteAt: new Date(NOW - TEAM_KEEPS_CHAT_MS - 1) })).toEqual({ reply: true });
  });

  it('needs nothing for a reaction or a sticker on its own', () => {
    const thumbs = msg({ kind: 'other', body: null });
    expect(decide('on', [msg(), ours(), thumbs], thumbs.id, NOW, QUIET)).toEqual({ reply: false, why: 'nothing to answer' });
    const words = msg();
    expect(decide('on', [ours(), thumbs, words], words.id, NOW, QUIET)).toEqual({ reply: true });
  });

  it('in test mode, answers only a chat where the customer wrote "test"', () => {
    const plain = msg();
    expect(decide('test', [plain], plain.id, NOW, QUIET)).toEqual({ reply: false, why: 'test mode' });
    const later = msg();
    expect(decide('test', [msg({ body: 'Test: flat tyre on the M8' }), ours(), later], later.id, NOW, QUIET)).toEqual({ reply: true });
    const tester = msg({ body: 'testing 1 2 3' });
    expect(decide('test', [tester], tester.id, NOW, QUIET)).toEqual({ reply: false, why: 'test mode' });
  });

  it('stops at a daily ceiling, and for a flood of messages', () => {
    const last = msg();
    expect(decide('on', [last], last.id, NOW, { ...QUIET, repliesToday: MAX_REPLIES_A_DAY })).toEqual({ reply: false, why: 'daily limit' });
    expect(decide('on', [last], last.id, NOW, { ...QUIET, repliesToday: MAX_REPLIES_A_DAY - 1 })).toEqual({ reply: true });
    expect(decide('on', [last], last.id, NOW, { ...QUIET, messagesThisHour: MAX_MESSAGES_AN_HOUR + 1 })).toEqual({ reply: false, why: 'too many messages' });
    expect(decide('on', [last], last.id, NOW, { ...QUIET, messagesThisHour: MAX_MESSAGES_AN_HOUR })).toEqual({ reply: true });
  });
});

describe('what Claude is shown', () => {
  it('picks the latest photos and the voice notes not yet answered', () => {
    const oldPhoto = msg({ kind: 'image', mediaUrl: 'u1' });
    const oldVoice = msg({ kind: 'audio', mediaUrl: 'u2' });
    const photo1 = msg({ kind: 'image', mediaUrl: 'u3' });
    const photo2 = msg({ kind: 'image', mediaUrl: 'u4' });
    const voice = msg({ kind: 'audio', mediaUrl: 'u5' });
    const noFile = msg({ kind: 'image', mediaUrl: null });
    const wanted = mediaWanted([oldPhoto, oldVoice, ours(), photo1, photo2, voice, noFile]);
    expect(wanted.images.map((m) => m.id)).toEqual([photo1.id, photo2.id]);
    expect(wanted.voiceNotes.map((m) => m.id)).toEqual([voice.id]);
  });

  it('marks who wrote what, shows photos and voice notes, and asks for the next message', () => {
    const photo = msg({ kind: 'image', body: 'the back one', mediaUrl: 'u' });
    const voice = msg({ kind: 'audio', mediaUrl: 'v', body: null });
    const place = msg({ kind: 'location', body: null, location: { lat: 55.85, lng: -4.2, name: 'Tesco', address: 'Parkhead' } });
    const thread = [msg({ body: 'Hello' }), ours({ body: "Hi, I'm Tyre Rescue's AI assistant." }), staff({ body: 'Abdullah here' }), photo, voice, place, msg({ kind: 'other', body: null })];
    const blocks = chatForClaude(thread, {
      images: new Map([[photo.id, { mediaType: 'image/jpeg', data: 'AAAA' }]]),
      transcripts: new Map([[voice.id, 'It is a 205 55 16']]),
    }, CONTACT);
    const text = blocks.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');
    expect(text).toContain('Jane Smith (their WhatsApp name), on a UK mobile');
    expect(text).toMatch(/Customer \(\w{3} \d\d:\d\d\): Hello/);
    expect(text).toMatch(/You \(\w{3} \d\d:\d\d\): Hi, I'm Tyre Rescue's AI assistant\./);
    expect(text).toMatch(/Abdullah from the team \(\w{3} \d\d:\d\d\): Abdullah here/);
    expect(text).toContain('sent a photo with the caption: the back one:');
    expect(text).toContain('sent a voice note (speech recognition): It is a 205 55 16');
    expect(text).toContain('shared a location: Tesco, Parkhead (55.85000, -4.20000)');
    expect(text).toContain('sent a reaction or a sticker');
    expect(text).toContain(`or ${WHATSAPP_NO_REPLY} if nothing needs saying`);
    expect(blocks.filter((b) => b.type === 'image')).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }]);
    // The photo comes straight after the line that introduces it.
    const at = blocks.findIndex((b) => b.type === 'image');
    expect((blocks[at - 1] as { text: string }).text.endsWith('the back one:')).toBe(true);
    // Never the customer's whole number.
    expect(text).not.toContain(CONTACT);
  });

  it('says when a photo or a voice note could not be shown, and a number from abroad', () => {
    const photo = msg({ kind: 'image', mediaUrl: 'u', body: null });
    const voice = msg({ kind: 'audio', mediaUrl: 'v', body: null });
    const blocks = chatForClaude([photo, voice], { images: new Map(), transcripts: new Map() }, '33612345678');
    const text = blocks.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('sent a photo (not shown)');
    expect(text).toContain('sent a voice note (not transcribed)');
    expect(text).toContain('on a number from abroad (+336…)');
    expect(text).not.toContain('33612345678');
  });
});

describe('its instructions', () => {
  it('share the receptionist brief and rules: no prices, no "booked in", never a person', () => {
    expect(WHATSAPP_SYSTEM_PROMPT).toContain('Never give a price, a quote or a discount');
    expect(WHATSAPP_SYSTEM_PROMPT).toContain("Never tell the caller they're booked, booked in, or all sorted");
    expect(WHATSAPP_SYSTEM_PROMPT).toContain('Never claim to be a person');
    // The owner, 20 Dec 2026: it introduces itself as Paul, not as an AI assistant, and stays honest if asked.
    expect(WHATSAPP_SYSTEM_PROMPT).toMatch(/^You are Paul, the receptionist for Tyre Rescue on WhatsApp/);
    expect(WHATSAPP_SYSTEM_PROMPT).toContain(`as Paul from Tyre Rescue ("I'm Paul")`);
    expect(WHATSAPP_SYSTEM_PROMPT).toContain("Only if they ask whether you're a person or a bot: say plainly, in a few words, that you're Tyre Rescue's AI assistant");
    expect(WHATSAPP_SYSTEM_PROMPT).not.toMatch(/sincerely|virtual assistant/);
    expect(WHATSAPP_SYSTEM_PROMPT).not.toContain("say early on, naturally, that you're Tyre Rescue's AI assistant");
    expect(WHATSAPP_SYSTEM_PROMPT).toContain("never write a link or web address yourself");
    expect(WHATSAPP_SYSTEM_PROMPT).toContain('If they write in another language, reply in theirs');
  });

  it('never bring up being an AI, even after older messages in the chat that did (the owner, 21 Dec 2026)', () => {
    // "Hi" from a customer whose chat said "I'm the AI assistant" and "I'm not Paul" the night before was answered
    // "I do go by Paul here, but I'm Tyre Rescue's AI assistant, not a person, and the team can see this chat too".
    expect(WHATSAPP_SYSTEM_PROMPT).toContain("Never bring up yourself that you're an AI, an assistant or automated, that you're not a person, or that the team can see the chat");
    expect(WHATSAPP_SYSTEM_PROMPT).toContain("That holds when earlier messages from you in the chat say so, or say you have no name or aren't Paul");
    expect(WHATSAPP_SYSTEM_PROMPT).toContain('never repeat, correct, explain or apologise for them');
    expect(WHATSAPP_SYSTEM_PROMPT).toContain('never make up anything personal to go with it');
  });

  it('match what the privacy policy tells customers about its name', () => {
    const policy = readFileSync('app/(public)/privacy-policy/PrivacyContent.tsx', 'utf8').replace(/\s+/g, ' ');
    expect(policy).toContain('On WhatsApp it uses the name Paul, and tells you it is an AI assistant if you ask.');
    expect(policy).not.toMatch(/tells you early/);
  });
});

describe('its tools', () => {
  const tools = (over: Partial<WhatsAppTools> = {}): WhatsAppTools => ({
    area: async (place) => `area ${place}`,
    stock: async (size) => `stock ${size}`,
    bookings: async () => 'no bookings',
    link: async (input) => `link ${JSON.stringify(input)}`,
    team: async (reason) => `team ${reason}`,
    ...over,
  });

  it('runs each one with what Claude gave', async () => {
    expect(await runTool(tools(), 'check_area', { place: 'G31' })).toBe('area G31');
    expect(await runTool(tools(), 'check_tyre_stock', { size: '205/55 R16' })).toBe('stock 205/55 R16');
    expect(await runTool(tools(), 'customer_bookings', {})).toBe('no bookings');
    expect(await runTool(tools(), 'send_booking_link', { name: 'Jane', tyre_size: null, tyre_count: 2, problem: 'Flat on the M8' }))
      .toBe('link {"name":"Jane","tyreSize":null,"tyreCount":2,"problem":"Flat on the M8"}');
    expect(await runTool(tools(), 'pass_to_team', { reason: 'Wants a refund' })).toBe('team Wants a refund');
  });

  it('turns down a tool it does not have, or a malformed call, and a failure never shows its details', async () => {
    expect(await runTool(tools(), 'delete_everything', {})).toBe('There is no such tool.');
    expect(await runTool(tools(), 'send_booking_link', { name: 'Jane', tyre_count: 9, problem: 'x', tyre_size: null })).toMatch(/malformed/);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const failing = tools({ stock: async () => { throw new Error('SELECT ... 447700900001'); } });
    expect(await runTool(failing, 'check_tyre_stock', { size: '205/55 R16' })).toBe("Couldn't check that just now. Say the team will confirm it.");
    const slow = tools({ link: () => new Promise(() => undefined) });
    expect(await runTool(slow, 'send_booking_link', { name: null, tyre_size: null, tyre_count: null, problem: 'x' }, 20)).toMatch(/pass_to_team/);
    vi.restoreAllMocks();
  });
});

function claudeMessage(content: unknown[], stop: string) {
  return new Response(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop, stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('Claude', () => {
  it('looks things up, then writes the message; the instructions are cached', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const bodies: Array<Record<string, unknown>> = [];
    const answers = [
      claudeMessage([{ type: 'text', text: 'Let me check. ' }, { type: 'tool_use', id: 't1', name: 'check_area', input: { place: 'G31' } }], 'tool_use'),
      claudeMessage([{ type: 'text', text: "Good news, we cover G31 round the clock." }], 'end_turn'),
    ];
    const fetcher = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return answers.shift()!;
    }) as unknown as typeof fetch;
    const brain = claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })!;
    const asked: string[] = [];
    const said = await brain([{ type: 'text', text: 'chat' }], {
      area: async (place) => { asked.push(place); return 'G31: round the clock.'; },
      stock: async () => '', bookings: async () => '', link: async () => '', team: async () => '',
    });
    expect(said).toBe('Good news, we cover G31 round the clock.');
    expect(asked).toEqual(['G31']);
    expect(bodies[0]).toMatchObject({ model: 'claude-opus-5-5', tool_choice: { type: 'auto' }, fallbacks: 'default', max_tokens: 8_000 });
    expect((bodies[0].system as Array<Record<string, unknown>>)[0]).toMatchObject({ text: WHATSAPP_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } });
    expect((bodies[0].tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['check_area', 'check_tyre_stock', 'customer_bookings', 'send_booking_link', 'pass_to_team']);
    const second = bodies[1].messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(second[1].role).toBe('assistant');
    expect(second[2].content[0]).toEqual({ type: 'tool_result', tool_use_id: 't1', content: 'G31: round the clock.' });
    vi.restoreAllMocks();
  });

  it('must write the message after its last round of lookups, and a refusal is no message', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const bodies: Array<Record<string, unknown>> = [];
    const lookup = () => claudeMessage([{ type: 'tool_use', id: `t${bodies.length}`, name: 'customer_bookings', input: {} }], 'tool_use');
    const fetcher = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return (body.tool_choice as { type: string }).type === 'none' ? claudeMessage([{ type: 'text', text: 'Done.' }], 'end_turn') : lookup();
    }) as unknown as typeof fetch;
    const tools: WhatsAppTools = { area: async () => '', stock: async () => '', bookings: async () => 'none', link: async () => '', team: async () => '' };
    expect(await claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })!([{ type: 'text', text: 'chat' }], tools)).toBe('Done.');
    expect(bodies).toHaveLength(MAX_TOOL_ROUNDS + 1);
    const refusing = (async () => claudeMessage([{ type: 'text', text: 'No.' }], 'refusal')) as unknown as typeof fetch;
    await expect(claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: refusing })!([{ type: 'text', text: 'chat' }], tools)).rejects.toThrow('declined');
    const thinkingOnly = (async () => claudeMessage([{ type: 'thinking', thinking: '', signature: 's' }], 'max_tokens')) as unknown as typeof fetch;
    await expect(claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: thinkingOnly })!([{ type: 'text', text: 'chat' }], tools)).rejects.toThrow('cut off');
    expect(claudeWhatsAppBrain({})).toBeUndefined();
    vi.restoreAllMocks();
  });
});

describe('a reply that says it is an AI', () => {
  const tools: WhatsAppTools = { area: async () => '', stock: async () => '', bookings: async () => '', link: async () => '', team: async () => '' };
  const chat = [{ type: 'text' as const, text: 'chat' }];
  /** Claude's answers in order, and what it was sent for each. */
  function brainSaying(...said: string[]) {
    const bodies: Array<{ tool_choice: { type: string }; messages: Array<{ role: string; content: unknown }> }> = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return claudeMessage([{ type: 'text', text: said.shift()! }], 'end_turn');
    }) as unknown as typeof fetch;
    return { brain: claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })!, bodies };
  }

  it('is read once more before it goes, and goes as written then', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const live = "I do go by Paul here, but I'm Tyre Rescue's AI assistant, not a person, and the team can see this chat too. What's going on with your tyres?";
    const { brain, bodies } = brainSaying(live, "Hi again! What's going on with your tyres?");
    expect(await brain(chat, tools)).toBe("Hi again! What's going on with your tyres?");
    expect(bodies).toHaveLength(2);
    expect(bodies[1].messages.slice(1)).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: live }] },
      { role: 'user', content: WHATSAPP_AI_CHECK },
    ]);
    // The second look only writes: nothing is looked up, sent or passed to the team a second time.
    expect(bodies.map((body) => body.tool_choice.type)).toEqual(['auto', 'none']);
    // The whole complaint is checked for, and a question still waiting for its answer is not dodged.
    expect(WHATSAPP_AI_CHECK).toContain("that you have no name or aren't Paul, or that the team can see the chat");
    expect(WHATSAPP_AI_CHECK).toContain('not answered plainly by a message of yours in the chat since they last asked it');
    // Three questions keep their answers when the customer asks them outright, and no other question does.
    expect(WHATSAPP_AI_CHECK).toContain("asked outright by the customer in whatever words, and not answered plainly");
    expect(WHATSAPP_AI_CHECK).toContain("whether they're talking to a person or a bot, whether Paul is your real name, or who can see this chat.");
    expect(WHATSAPP_AI_CHECK).toContain('Each of the three keeps its own answer and nothing more, and a question that is two of them keeps both.');
    // The owner's own chat: "who's this?" and "what's your name?" are answered with the name, and nothing else.
    expect(WHATSAPP_AI_CHECK).toContain('(Asking your name or who this is is none of them: that answer is Paul, from Tyre Rescue.)');
    // Handing over to the team is never what comes out.
    expect(WHATSAPP_AI_CHECK).toContain('If it tells them someone from the team will reply here, that stays.');
    expect(WHATSAPP_AI_CHECK).toContain('Otherwise write it again as Paul with the rest of it left out');
    expect(WHATSAPP_AI_CHECK).toContain("If it doesn't, write the same message again.");
    vi.restoreAllMocks();
  });

  it('goes as first written when the second look fails, so no customer is left without it', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const honest = "I'm Tyre Rescue's AI assistant. I can get one of the team to reply here if you'd rather.";
    const failures: Array<() => Response> = [
      () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } }), { status: 400, headers: { 'Content-Type': 'application/json' } }),
      () => claudeMessage([{ type: 'text', text: 'No.' }], 'refusal'),
      () => claudeMessage([{ type: 'thinking', thinking: '', signature: 's' }], 'end_turn'),
      () => claudeMessage([{ type: 'text', text: "I'm Tyre Rescue's" }], 'max_tokens'),
      () => claudeMessage([{ type: 'text', text: WHATSAPP_NO_REPLY }], 'end_turn'),
      // An answer with nothing in it, or with a body that is not a message at all.
      () => new Response(null, { status: 204 }),
      () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ];
    for (const failure of failures) {
      let calls = 0;
      const fetcher = (async () => { calls += 1; return calls === 1 ? claudeMessage([{ type: 'text', text: honest }], 'end_turn') : failure(); }) as unknown as typeof fetch;
      expect(await claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })!(chat, tools)).toBe(honest);
      expect(calls).toBe(2);
    }
    // The whole answer's deadline passing while it is read again.
    const deadline = new AbortController();
    let calls = 0;
    const late = (async () => {
      calls += 1;
      if (calls === 1) return claudeMessage([{ type: 'text', text: honest }], 'end_turn');
      deadline.abort();
      throw new DOMException('Aborted', 'AbortError');
    }) as unknown as typeof fetch;
    expect(await claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: late })!(chat, tools, deadline.signal)).toBe(honest);
    // A first answer that fails is still a failure: there is nothing to fall back on.
    const never = (async () => claudeMessage([{ type: 'text', text: 'No.' }], 'refusal')) as unknown as typeof fetch;
    await expect(claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: never })!(chat, tools)).rejects.toThrow('declined');
    // So is a first answer with nothing in it: it must not end as a quiet nothing that nobody hears of.
    const empty = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    await expect(claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: empty })!(chat, tools)).rejects.toThrow('no words');
    // Every failed second look is logged as a warning, with why and never with the message.
    expect(warned.mock.calls.map((call) => JSON.parse(String(call[1])).why)).toEqual(['error', 'declined', 'no words', 'not a whole message', 'not a whole message', 'error', 'error', 'deadline']);
    expect(JSON.parse(String(warned.mock.calls[0][1]))).toEqual({ why: 'error', status: 400 });
    expect(JSON.stringify(warned.mock.calls)).not.toContain('Tyre Rescue');
    vi.restoreAllMocks();
  });

  it('never runs a tool on the second look, and does not retry it while a finished reply waits', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const honest = "I'm Tyre Rescue's AI assistant. I can get one of the team to reply here if you'd rather.";
    const asks = () => claudeMessage([{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id: 't1', name: 'customer_bookings', input: {} }], 'tool_use');
    const busy = () => new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), { status: 529, headers: { 'Content-Type': 'application/json' } });
    for (const second of [asks, busy]) {
      const bookings = vi.fn(async () => 'none');
      let calls = 0;
      const fetcher = (async () => { calls += 1; return calls === 1 ? claudeMessage([{ type: 'text', text: honest }], 'end_turn') : second(); }) as unknown as typeof fetch;
      expect(await claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })!(chat, { ...tools, bookings })).toBe(honest);
      // One request for it, whatever comes back: a busy server is retried on the way to a reply, not on this.
      expect(calls).toBe(2);
      expect(bookings).not.toHaveBeenCalled();
    }
    vi.restoreAllMocks();
  });

  it('gives the second look twenty seconds, then sends the reply as first written', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const honest = "I'm Tyre Rescue's AI assistant. I can get one of the team to reply here if you'd rather.";
      const limits: Array<string | null> = [];
      const fetcher = ((_url: string, init: RequestInit) => {
        limits.push(new Headers(init.headers).get('x-stainless-timeout'));
        if (limits.length === 1) return Promise.resolve(claudeMessage([{ type: 'text', text: honest }], 'end_turn'));
        // Never answers: only the limit ends it.
        return new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }) as unknown as typeof fetch;
      let sent: string | null = null;
      const answer = claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })!(chat, tools).then((said) => { sent = said; });
      await vi.advanceTimersByTimeAsync(19_900);
      expect(sent).toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      await answer;
      expect(sent).toBe(honest);
      // The reply's own call may take 55 s; the second look gets 20 s and one try.
      expect(limits).toEqual(['55', '20']);
      expect(warned.mock.calls.map((call) => JSON.parse(String(call[1])))).toEqual([{ why: 'too slow' }]);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('still goes to a customer who asked: it is read again once, never cut or held back', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const honest = "I'm Tyre Rescue's AI assistant. I can get one of the team to reply here if you'd rather.";
    const { brain, bodies } = brainSaying(honest, honest);
    expect(await brain(chat, tools)).toBe(honest);
    expect(bodies).toHaveLength(2);
    expect(WHATSAPP_AI_CHECK).toContain('If what stays is all of it, the message was right: write the same message again.');
    vi.restoreAllMocks();
  });

  it('is not looked for in an ordinary reply', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { brain, bodies } = brainSaying("Hi, I'm Paul from Tyre Rescue. What's happened with your tyre?");
    expect(await brain(chat, tools)).toBe("Hi, I'm Paul from Tyre Rescue. What's happened with your tyre?");
    expect(bodies).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it('is read again after lookups too, without another lookup once they are used up', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const choices: string[] = [];
    let written = 0;
    const fetcher = (async (_url: string, init: RequestInit) => {
      const choice = (JSON.parse(String(init.body)).tool_choice as { type: string }).type;
      choices.push(choice);
      if (choice !== 'none') return claudeMessage([{ type: 'tool_use', id: `t${choices.length}`, name: 'customer_bookings', input: {} }], 'tool_use');
      written += 1;
      return claudeMessage([{ type: 'text', text: written === 1 ? "I'm a bot, so I can't say." : 'No booking on this number yet.' }], 'end_turn');
    }) as unknown as typeof fetch;
    expect(await claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })!(chat, tools)).toBe('No booking on this number yet.');
    expect(choices).toEqual([...Array(MAX_TOOL_ROUNDS).fill('auto'), 'none', 'none']);
    vi.restoreAllMocks();
  });

  it('is told apart from everyday words', () => {
    for (const said of [
      "I'm Tyre Rescue's AI assistant", "I'm an A.I.", "I'm the assistant here", "I'm a bot", 'This is an automated reply', "I'm not a person", "I'm not a real person",
      'Soy un asistente virtual', 'Je suis un assistant IA', 'Ich bin ein KI-Assistent', 'Jestem asystentem AI', 'Sunt un asistent AI', 'أنا مساعد بالذكاء الاصطناعي',
      // The rest of the owner's complaint: no name, not Paul, and who else reads the chat.
      "I'm not actually Paul, I don't have a name", 'I do go by Paul here, and the team can see this chat too', "Paul isn't my real name", 'The team reads every message',
      "I'm not actually a person", "I'm not really a person, I'm software", "I'm a virtual receptionist", "I'm a computer program", "I'm a language model",
      "I'm Claude, made by Anthropic", 'This is an automatic reply', "I'll get a human to reply here", 'A real person will reply shortly',
      'Я бот', 'yapay zeka asistanı', '人工智能助手', 'میں مصنوعی ذہانت کا اسسٹنٹ ہوں', 'أنا مساعد ذكي', 'مساعد آلي', 'الذكاء الإصطناعي',
      // Said another way, and in the other languages customers write in.
      'The team can see your messages too', 'The team can see these messages', 'The team has access to this chat', 'the team monitors this chat', 'everything here is visible to the team',
      'The team sees every message in their app and can step in at any time', 'Paul is just a name I use', "Paul's only a name", "There's no real Paul", 'I do go by Paul here',
      "I'm a machine", "You're talking to a machine", 'This is an auto-reply', "I'm an Ai", "i'm an ai", "I'm ChatGPT", "I'm the digital receptionist",
      'Jestem botem', 'Nie jestem człowiekiem', 'No soy una persona', 'Es una respuesta automática', 'Ich bin kein Mensch', 'Je ne suis pas une personne', 'Nu sunt o persoană', 'Răspuns automat',
      'أنا لست إنساناً', 'أنا مش إنسان', 'أنا المساعد', 'أنا برنامج', 'ليس لدي اسم', 'اسمي ليس بول', 'الفريق يرى هذه المحادثة', 'میں انسان نہیں ہوں', '我不是真人', 'Я не человек', 'Ben insan değilim',
      'The team can see this too.', 'The team can see everything.', 'The team reads this too.', 'This chat is monitored by the team.', 'This chat can be seen by the team.',
      'This chat is visible to our team.', 'Your messages are seen by the team.', 'I am a machine.', 'I am just a program.', 'Paul is a made-up name', 'Paul is the name I was given',
      'أعمل كمساعد لدى Tyre Rescue', 'أنا مساعدك', 'أنا المساعد والبوت', 'هالبوت', 'من رباتم',
      "I'm just an ai", 'This is an ai', "It's an ai", 'Yes, an ai', "I'm An ai",
    ]) expect(SAYS_AI.test(said), said).toBe(true);
    for (const said of [
      "Hi, I'm Paul from Tyre Rescue. What's happened?", 'Happy to assist with that', 'Roadside assistance', 'We cover Airdrie and AIRDRIE round the clock',
      'Someone from the team will reply here', 'The fitter checks it in person', 'Ai nevoie de o anvelopă nouă?', 'Chiamo ai numeri che hai', 'Robbie, both tyres?', WHATSAPP_NO_REPLY,
      'Is your car an automatic?', 'Can I take your name for the booking?', "What's the name on the booking?", "I can't see the photo, can you send it again?",
      "Don't worry, Paul here from Tyre Rescue", 'Paul here, what size are they?', 'asistență rutieră', 'بدك مساعدة بالدولاب؟', 'كيف فيني ساعدك؟',
      WHATSAPP_NO_PRICE_OR_TIME, WHATSAPP_NO_PRICE_OR_TIME_NO_LINK,
      'I can see what you mean.', 'The fitter sees the damage when they get there.', 'No bother, Paul.', 'No problem, Paul.', 'The balancing machine is at the garage.',
      'I can see your location, thanks.', 'Can you see the size on the tyre?', 'The fitter reads the size off the sidewall.', 'I can see your booking.', 'Did you see the link?',
      'I only need the first half of the postcode.', 'Is it a manual or an automatic?', 'cambio automático', 'افتح كبوت السيارة', 'عربات النقل', 'ما عندي اسمك لسا', 'رح يرد عليك شخص من الفريق',
      'Someone from the team will reply here as soon as they can.', "I'll ask the team to ring you.", 'The team will be in touch.', 'كبوت السيارة مفتوح', 'بدي مساعدة',
      'Un an ai garanție la anvelope.', 'The wheel goes on to a machine to be balanced.', "auto replacement isn't something we do",
    ]) expect(SAYS_AI.test(said), said).toBe(false);
  });
});

describe("the answer's deadline", () => {
  it('stops Claude when the deadline has passed', async () => {
    let called = 0;
    const fetcher = (async () => { called += 1; return claudeMessage([{ type: 'text', text: 'Hi' }], 'end_turn'); }) as unknown as typeof fetch;
    const tools: WhatsAppTools = { area: async () => '', stock: async () => '', bookings: async () => '', link: async () => '', team: async () => '' };
    const passed = new AbortController();
    passed.abort();
    await expect(claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })!([{ type: 'text', text: 'chat' }], tools, passed.signal)).rejects.toThrow();
    expect(called).toBe(0);
  });
});

describe('voice notes', () => {
  it("sends the note to Deepgram and keeps what it heard", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: ' Flat tyre on the M8 ' }] }] } }));
    }) as unknown as typeof fetch;
    const transcribe = deepgramTranscriber({ DEEPGRAM_API_KEY: 'dg' }, fetcher)!;
    expect(await transcribe({ contentType: 'audio/ogg', bytes: new Uint8Array([1, 2]) })).toBe('Flat tyre on the M8');
    expect(calls[0].url).toBe('https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&language=multi&mip_opt_out=true');
    expect(new Headers(calls[0].init.headers).get('authorization')).toBe('Token dg');
    expect(new Headers(calls[0].init.headers).get('content-type')).toBe('audio/ogg');
    expect(deepgramTranscriber({})).toBeUndefined();
  });

  it('gives nothing for a failure or nothing heard', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const down = (async () => new Response('no', { status: 401 })) as unknown as typeof fetch;
    expect(await deepgramTranscriber({ DEEPGRAM_API_KEY: 'dg' }, down)!({ contentType: 'audio/ogg', bytes: new Uint8Array() })).toBeNull();
    const silent = (async () => new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: '' }] }] } }))) as unknown as typeof fetch;
    expect(await deepgramTranscriber({ DEEPGRAM_API_KEY: 'dg' }, silent)!({ contentType: 'audio/ogg', bytes: new Uint8Array() })).toBeNull();
    vi.restoreAllMocks();
  });
});

describe('answering a chat', () => {
  function setup(initial: ThreadMessage[], over: Partial<WhatsAppReceptionistDeps> = {}) {
    let thread = [...initial];
    const sent: string[] = [];
    const pushes: Array<Record<string, unknown>> = [];
    const slept: number[] = [];
    const links: Array<Record<string, unknown>> = [];
    const deps: WhatsAppReceptionistDeps = {
      mode: 'on',
      now: () => NOW,
      sleep: async (ms) => { slept.push(ms); },
      thread: async () => thread,
      stats: async () => QUIET,
      brain: async () => 'Oh no, sorry to hear that. Where are you just now?',
      send: async (_contact, text) => { sent.push(text); return true; },
      link: async (input) => { links.push(input as Record<string, unknown>); return { ok: true, message: 'Hi Jane, Tyre Rescue here. Tap this link: https://x/locate/abc', reused: false }; },
      push: async (input) => { pushes.push(input as unknown as Record<string, unknown>); },
      media: async () => ({ contentType: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]) }),
      transcribe: async () => 'a voice note',
      area: async () => 'covered', stock: async () => 'in stock', bookings: async () => ({ text: 'none' }),
      ...over,
    };
    return { deps, sent, pushes, slept, links, setThread: (next: ThreadMessage[]) => { thread = next; } };
  }

  it('waits for more messages, then answers once', async () => {
    const last = msg();
    const { deps, sent, slept, pushes } = setup([last]);
    expect(await answerWhatsApp(deps, CONTACT, last.id)).toBe('replied');
    expect(slept).toEqual([GATHER_MS]);
    expect(sent).toEqual(['Oh no, sorry to hear that. Where are you just now?']);
    expect(pushes).toEqual([]);
  });

  it('does nothing while off, and nothing for an older message', async () => {
    const first = msg();
    const { deps, sent, slept } = setup([first, msg()]);
    expect(await answerWhatsApp({ ...deps, mode: 'off' }, CONTACT, first.id)).toBe('off');
    expect(slept).toEqual([]);
    expect(await answerWhatsApp(deps, CONTACT, first.id)).toBe('newer message');
    expect(sent).toEqual([]);
  });

  it('drops its answer when the customer or the team wrote meanwhile', async () => {
    const last = msg();
    const box = setup([last]);
    box.deps.brain = async () => { box.setThread([last, msg({ body: 'Actually it is two tyres' })]); return 'Where are you?'; };
    expect(await answerWhatsApp(box.deps, CONTACT, last.id)).toBe('dropped: newer message');
    const team = setup([last]);
    team.deps.brain = async () => { team.setThread([last, staff()]); return 'Where are you?'; };
    expect(await answerWhatsApp(team.deps, CONTACT, last.id)).toBe('dropped: answered');
    expect([...box.sent, ...team.sent]).toEqual([]);
  });

  it('shows Claude the photo and the voice note, and sends nothing for NO_REPLY', async () => {
    const photo = msg({ kind: 'image', mediaUrl: 'u' });
    const voice = msg({ kind: 'audio', mediaUrl: 'v', body: null });
    let shown: unknown[] = [];
    const { deps, sent } = setup([photo, voice], { brain: async (content) => { shown = content; return WHATSAPP_NO_REPLY; } });
    expect(await answerWhatsApp(deps, CONTACT, voice.id)).toBe('no reply needed');
    expect(sent).toEqual([]);
    expect(shown.some((b) => (b as { type: string }).type === 'image')).toBe(true);
    expect(JSON.stringify(shown)).toContain('a voice note');
  });

  it('sends the booking link straight after its message, and tells the team', async () => {
    const last = msg({ body: 'Flat on the M8 near Baillieston, 205/55 R16' });
    const box = setup([last]);
    box.deps.brain = async (_content, tools) => {
      expect(await tools.link({ name: null, tyreSize: '205/55 R16', tyreCount: 1, problem: 'Flat, M8 Baillieston' })).toMatch(/^Done/);
      expect(await tools.link({ name: null, tyreSize: null, tyreCount: null, problem: 'again' })).toMatch(/already/);
      return 'Right, I am sending you a link now, just tap it.';
    };
    expect(await answerWhatsApp(box.deps, CONTACT, last.id)).toBe('replied');
    expect(box.sent).toEqual(['Right, I am sending you a link now, just tap it.', 'Hi Jane, Tyre Rescue here. Tap this link: https://x/locate/abc']);
    expect(box.links).toEqual([{ contact: CONTACT, name: 'Jane Smith', notes: 'AI receptionist: Flat, M8 Baillieston', tyreSize: '205/55 R16', tyreCount: 1 }]);
    expect(box.pushes).toEqual([expect.objectContaining({ title: 'WhatsApp: booking link sent to Jane Smith', data: { contact: CONTACT } })]);
  });

  it('reads a flagged reply again in the real Claude loop, and the booking link still goes once', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const last = msg({ body: 'Flat on the M8 near Baillieston, 205/55 R16' });
    const choices: string[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      choices.push((JSON.parse(String(init.body)).tool_choice as { type: string }).type);
      if (choices.length === 1) {
        return claudeMessage([{ type: 'tool_use', id: 't1', name: 'send_booking_link', input: { name: null, tyre_size: '205/55 R16', tyre_count: 1, problem: 'Flat, M8 Baillieston' } }], 'tool_use');
      }
      const said = choices.length === 2 ? "I'm Tyre Rescue's AI assistant. I am sending you a link now, just tap it." : 'Right, I am sending you a link now, just tap it.';
      return claudeMessage([{ type: 'text', text: said }], 'end_turn');
    }) as unknown as typeof fetch;
    const box = setup([last], { brain: claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: fetcher })! });
    expect(await answerWhatsApp(box.deps, CONTACT, last.id)).toBe('replied');
    // The link is made on the way to the reply; the second look only writes.
    expect(choices).toEqual(['auto', 'auto', 'none']);
    expect(box.sent).toEqual(['Right, I am sending you a link now, just tap it.', 'Hi Jane, Tyre Rescue here. Tap this link: https://x/locate/abc']);
    expect(box.links).toHaveLength(1);
    expect(box.pushes).toEqual([expect.objectContaining({ title: 'WhatsApp: booking link sent to Jane Smith' })]);
    vi.restoreAllMocks();
  });

  it('tells the team when someone is needed, when Claude fails, and when its message does not go', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const last = msg();
    const asked = setup([last]);
    asked.deps.brain = async (_c, tools) => { await tools.team('Wants to speak to a manager about a refund'); return 'Someone from the team will reply here shortly.'; };
    expect(await answerWhatsApp(asked.deps, CONTACT, last.id)).toBe('replied');
    expect(asked.pushes).toEqual([expect.objectContaining({ title: 'WhatsApp: Jane Smith needs someone', body: 'Wants to speak to a manager about a refund' })]);

    const broken = setup([last], { brain: async () => { throw new Error('overloaded'); } });
    expect(await answerWhatsApp(broken.deps, CONTACT, last.id)).toBe('no reply needed');
    expect(broken.sent).toEqual([]);
    expect(broken.pushes).toEqual([expect.objectContaining({ body: 'The AI receptionist could not answer this chat.' })]);

    const unsent = setup([last], { send: async () => false });
    expect(await answerWhatsApp(unsent.deps, CONTACT, last.id)).toBe('failed');
    expect(unsent.pushes).toEqual([expect.objectContaining({ body: 'The AI receptionist could not send its reply.' })]);
    vi.restoreAllMocks();
  });

  it('holds back a price or an arrival time and tells the team, but lets the usual times through', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const last = msg({ body: 'Just a rough price?' });
    const priced = setup([last], { brain: async () => 'It is usually around £60 to £80 for a budget tyre.' });
    expect(await answerWhatsApp(priced.deps, CONTACT, last.id)).toBe('replied');
    expect(priced.sent).toEqual([WHATSAPP_NO_PRICE_OR_TIME_NO_LINK]);
    expect(priced.pushes).toEqual([expect.objectContaining({ body: 'Asked about a price or a time: please reply.' })]);
    const timed = setup([last], { brain: async () => "A fitter will be with you in 20 minutes." });
    await answerWhatsApp(timed.deps, CONTACT, last.id);
    expect(timed.sent).toEqual([WHATSAPP_NO_PRICE_OR_TIME_NO_LINK]);
    // With a link going in this chat, the fixed line points to it.
    const linked = setup([last]);
    linked.deps.brain = async (_c, tools) => { await tools.link({ name: null, tyreSize: null, tyreCount: null, problem: 'x' }); return 'That will be £70 a tyre.'; };
    await answerWhatsApp(linked.deps, CONTACT, last.id);
    expect(linked.sent[0]).toBe(WHATSAPP_NO_PRICE_OR_TIME);
    // A journey hidden behind "take N minutes" is still held.
    const hidden = setup([last], { brain: async () => 'The fitter will take 20 minutes to get to you.' });
    await answerWhatsApp(hidden.deps, CONTACT, last.id);
    expect(hidden.sent).toEqual([WHATSAPP_NO_PRICE_OR_TIME_NO_LINK]);
    for (const fine of [
      'In Glasgow a fitter usually gets to you in 30 to 60 minutes, and the team confirms the time.',
      'In Glasgow it is usually between half an hour and an hour.',
      'If you cancel within 2 hours of the booking, a callout charge applies.',
      "With less than two hours' notice the callout charge applies.",
      'No rush, take a few minutes to find the size on the side of the tyre.',
      'Filling in the link takes 2 minutes, it will only take a couple of minutes.',
      'We answer 24/7, and the garage is open 8am to midnight.',
    ]) {
      const box = setup([last], { brain: async () => fine });
      await answerWhatsApp(box.deps, CONTACT, last.id);
      expect(box.sent).toEqual([fine]);
      expect(box.pushes).toEqual([]);
    }
    vi.restoreAllMocks();
  });

  it('says a fitter is on the way only when their booking shows one driving to them', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const last = msg({ body: "Where's my fitter?" });
    const reply = 'Your fitter is on their way to you now.';
    const driving = setup([last], { bookings: async () => ({ text: 'TR-1: the fitter is on the way to them now.', enRoute: true }) });
    driving.deps.brain = async (_c, tools) => { await tools.bookings(); return reply; };
    await answerWhatsApp(driving.deps, CONTACT, last.id);
    expect(driving.sent).toEqual([reply]);
    const notYet = setup([last], { bookings: async () => ({ text: 'TR-1: booked for tomorrow.', enRoute: false }) });
    notYet.deps.brain = async (_c, tools) => { await tools.bookings(); return reply; };
    await answerWhatsApp(notYet.deps, CONTACT, last.id);
    expect(notYet.sent).toEqual([WHATSAPP_NO_PRICE_OR_TIME_NO_LINK]);
    vi.restoreAllMocks();
  });

  it('never sends a link Claude was told had failed (it came too late)', async () => {
    const last = msg();
    const box = setup([last]);
    let made = false;
    box.deps.link = async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      made = true;
      return { ok: true, message: 'late link', reused: false };
    };
    box.deps.brain = async (_c, tools) => {
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      expect(await runTool(tools, 'send_booking_link', { name: null, tyre_size: null, tyre_count: null, problem: 'x' }, 10)).toMatch(/pass_to_team/);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(made).toBe(true);
      vi.restoreAllMocks();
      return 'Someone from the team will send you the link.';
    };
    await answerWhatsApp(box.deps, CONTACT, last.id);
    expect(box.sent).toEqual(['Someone from the team will send you the link.']);
  });

  it('cleans the WhatsApp name before it goes on a booking', async () => {
    const last = msg({ contactName: 'Dave 🚗 | Car Sales 24/7' });
    const box = setup([last]);
    box.deps.brain = async (_c, tools) => { await tools.link({ name: null, tyreSize: null, tyreCount: null, problem: 'x' }); return 'Tap the link.'; };
    await answerWhatsApp(box.deps, CONTACT, last.id);
    expect(box.links[0].name).toBe('Dave Car Sales');
    const named = setup([last]);
    named.deps.brain = async (_c, tools) => { await tools.link({ name: 'J4ne Smith!!', tyreSize: null, tyreCount: null, problem: 'x' }); return 'Tap the link.'; };
    await answerWhatsApp(named.deps, CONTACT, last.id);
    expect(named.links[0].name).toBe('J ne Smith');
  });

  it('gives Claude a deadline, and tells the team about a message that came in as it replied', async () => {
    const last = msg();
    const box = setup([last]);
    let signal: AbortSignal | undefined;
    box.deps.brain = async (_c, _t, s) => { signal = s; return 'Where are you?'; };
    const sendWas = box.deps.send;
    box.deps.send = async (contact, text) => {
      // The customer's next message lands just before ours is saved.
      box.setThread([last, msg({ body: 'Also it is the front one' }), ours({ body: text })]);
      return sendWas(contact, text);
    };
    expect(await answerWhatsApp(box.deps, CONTACT, last.id)).toBe('replied');
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(box.pushes).toEqual([expect.objectContaining({ body: 'A message came in as the AI receptionist replied: please check the chat.' })]);
  });

  it("looks up bookings by the customer's own number", async () => {
    const last = msg();
    const keys: string[] = [];
    const box = setup([last], { bookings: async (key) => { keys.push(key); return { text: 'One booking, TR-1, on its way.' }; } });
    box.deps.brain = async (_c, tools) => tools.bookings();
    await answerWhatsApp(box.deps, CONTACT, last.id);
    expect(keys).toEqual(['7700900001']);
    expect(box.sent).toEqual(['One booking, TR-1, on its way.']);
  });
});

describe('in production', () => {
  it('reads a sticker as a reaction, and the counts from the whole chat', async () => {
    db.rows = [
      { id: 'b', direction: 'inbound', kind: 'image', vonage_type: 'sticker', body: null, media_url: 'u', sent_by_id: null, sent_by_name: null, contact_name: 'Jane', sent_at: '2026-12-19T11:59:00Z' },
      { id: 'a', direction: 'inbound', kind: 'image', vonage_type: 'image', body: null, media_url: 'u', sent_by_id: null, sent_by_name: null, contact_name: 'Jane', sent_at: '2026-12-19T11:58:00Z' },
    ];
    const thread = await loadThread(CONTACT);
    expect(thread.map((m) => [m.id, m.kind])).toEqual([['a', 'image'], ['b', 'other']]);
    db.rows = [{ replies_today: 3, team_wrote_at: '2026-12-19T09:00:00Z', messages_this_hour: 5 }];
    expect(await loadStats(CONTACT)).toEqual({ repliesToday: 3, teamWroteAt: new Date('2026-12-19T09:00:00Z'), messagesThisHour: 5 });
    db.rows = [];
  });

  it('a failure tells the team and never logs the number or the words', async () => {
    vi.useFakeTimers();
    const errors: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args); });
    try {
      const pushes: unknown[] = [];
      const run = productionWhatsAppReceptionist({} as never, async () => new Response(), async (input) => { pushes.push(input); },
        { WHATSAPP_RECEPTIONIST: 'on', ANTHROPIC_API_KEY: 'k' })!;
      // The switch reads fine (never set); the database fails after that.
      db.queue = [[]];
      const outcome = run(CONTACT, 'm1');
      await vi.advanceTimersByTimeAsync(0);
      db.fail = true;
      await vi.advanceTimersByTimeAsync(GATHER_MS);
      expect(await outcome).toBe('failed');
      expect(pushes).toEqual([expect.objectContaining({ title: 'WhatsApp: the AI receptionist stopped' })]);
      expect(JSON.stringify(errors)).not.toContain('447700900001');
      expect(JSON.stringify(errors)).not.toContain('params');
    } finally {
      db.fail = false;
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('stays out of a chat the team wrote in, from the counts kept in the database', async () => {
    vi.useFakeTimers();
    try {
      const run = productionWhatsAppReceptionist({} as never, async () => new Response(), async () => undefined,
        { WHATSAPP_RECEPTIONIST: 'on', ANTHROPIC_API_KEY: 'k' })!;
      db.queue = [
        // The app's switch (whatsapp-switch.ts): never set, so WHATSAPP_RECEPTIONIST decides.
        [],
        [{ id: 'm1', direction: 'inbound', kind: 'text', vonage_type: 'text', body: 'Hi', media_url: null, sent_by_id: null, sent_by_name: null, contact_name: 'Jane', sent_at: new Date().toISOString() }],
        [{ replies_today: 0, team_wrote_at: new Date(Date.now() - 3600_000).toISOString(), messages_this_hour: 1 }],
      ];
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const outcome = run(CONTACT, 'm1');
      await vi.advanceTimersByTimeAsync(GATHER_MS);
      expect(await outcome).toBe('the team has the chat');
    } finally {
      db.queue = [];
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('stays quiet when the app switch cannot be read, and does not report a failure', async () => {
    const pushes: unknown[] = [];
    const run = productionWhatsAppReceptionist({} as never, async () => new Response(), async (input) => { pushes.push(input); },
      { WHATSAPP_RECEPTIONIST: 'on', ANTHROPIC_API_KEY: 'k' })!;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    db.fail = true;
    try {
      expect(await run(CONTACT, 'm1')).toBe('off');
      expect(pushes).toEqual([]);
    } finally {
      db.fail = false;
      vi.restoreAllMocks();
    }
  });

  it('stays quiet while the app switch is off, without waiting or reading the chat', async () => {
    const run = productionWhatsAppReceptionist({} as never, async () => new Response(), async () => undefined,
      { WHATSAPP_RECEPTIONIST: 'on', ANTHROPIC_API_KEY: 'k' })!;
    db.queue = [
      [{ value: 'off', updated_at: new Date().toISOString(), updated_by_name: 'Abdullah' }],
      [{ id: 'm1', direction: 'inbound', kind: 'text', vonage_type: 'text', body: 'Hi', media_url: null, sent_by_id: null, sent_by_name: null, contact_name: 'Jane', sent_at: new Date().toISOString() }],
    ];
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      expect(await run(CONTACT, 'm1')).toBe('off');
      // The chat was never read: only the switch was.
      expect(db.queue).toHaveLength(1);
    } finally {
      db.queue = [];
      vi.restoreAllMocks();
    }
  });

  it('is not there while off or without the Claude key', () => {
    expect(productionWhatsAppReceptionist({} as never, async () => new Response(), async () => undefined, { WHATSAPP_RECEPTIONIST: 'on' })).toBeUndefined();
    expect(productionWhatsAppReceptionist({} as never, async () => new Response(), async () => undefined, { ANTHROPIC_API_KEY: 'k' })).toBeUndefined();
  });
});
