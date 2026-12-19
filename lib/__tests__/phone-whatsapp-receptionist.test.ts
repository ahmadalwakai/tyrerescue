import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: { execute: async () => ({ rows: [] }) } }));

import { WHATSAPP_NO_REPLY, WHATSAPP_SYSTEM_PROMPT } from '@/lib/phone/receptionist';
import { RECEPTIONIST_SENDER } from '@/lib/phone/whatsapp';
import {
  answerWhatsApp, chatForClaude, claudeWhatsAppBrain, decide, deepgramTranscriber, GATHER_MS, MAX_REPLIES_A_DAY,
  MAX_TOOL_ROUNDS, mediaWanted, runTool, TEAM_KEEPS_CHAT_MS, whatsAppReceptionistMode,
  type ThreadMessage, type WhatsAppReceptionistDeps, type WhatsAppTools,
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
    expect(decide('on', [msg(), last], last.id, NOW)).toEqual({ reply: true });
  });

  it('leaves it to the answer for a later message, and to a chat already answered', () => {
    const first = msg();
    expect(decide('on', [first, msg()], first.id, NOW)).toEqual({ reply: false, why: 'newer message' });
    const asked = msg();
    expect(decide('on', [asked, ours()], asked.id, NOW)).toEqual({ reply: false, why: 'answered' });
    expect(decide('on', [], 'x', NOW)).toEqual({ reply: false, why: 'answered' });
    expect(decide('off', [asked], asked.id, NOW)).toEqual({ reply: false, why: 'off' });
  });

  it('stays out of a chat the team has written in, for twelve hours', () => {
    const last = msg();
    expect(decide('on', [staff({ at: new Date(NOW - 2 * 3600_000) }), last], last.id, NOW)).toEqual({ reply: false, why: 'the team has the chat' });
    const later = msg();
    expect(decide('on', [staff({ at: new Date(NOW - TEAM_KEEPS_CHAT_MS - 1) }), later], later.id, NOW)).toEqual({ reply: true });
  });

  it('needs nothing for a reaction or a sticker on its own', () => {
    const thumbs = msg({ kind: 'other', body: null });
    expect(decide('on', [msg(), ours(), thumbs], thumbs.id, NOW)).toEqual({ reply: false, why: 'nothing to answer' });
    const words = msg();
    expect(decide('on', [ours(), thumbs, words], words.id, NOW)).toEqual({ reply: true });
  });

  it('in test mode, answers only a chat where the customer wrote "test"', () => {
    const plain = msg();
    expect(decide('test', [plain], plain.id, NOW)).toEqual({ reply: false, why: 'test mode' });
    const later = msg();
    expect(decide('test', [msg({ body: 'Test: flat tyre on the M8' }), ours(), later], later.id, NOW)).toEqual({ reply: true });
    const tester = msg({ body: 'testing 1 2 3' });
    expect(decide('test', [tester], tester.id, NOW)).toEqual({ reply: false, why: 'test mode' });
  });

  it('stops at a daily ceiling', () => {
    const thread: ThreadMessage[] = [];
    for (let i = 0; i < MAX_REPLIES_A_DAY; i += 1) thread.push(msg(), ours());
    const last = msg();
    expect(decide('on', [...thread, last], last.id, NOW)).toEqual({ reply: false, why: 'daily limit' });
    expect(decide('on', [...thread.slice(2), last], last.id, NOW)).toEqual({ reply: true });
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
    expect(WHATSAPP_SYSTEM_PROMPT).toContain("never write a link or web address yourself");
    expect(WHATSAPP_SYSTEM_PROMPT).toContain('If they write in another language, reply in theirs');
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
    expect(bodies[0]).toMatchObject({ model: 'claude-opus-5-5', tool_choice: { type: 'auto' }, fallbacks: 'default' });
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
    expect(await claudeWhatsAppBrain({ ANTHROPIC_API_KEY: 'k' }, { fetch: refusing })!([{ type: 'text', text: 'chat' }], tools)).toBeNull();
    expect(claudeWhatsAppBrain({})).toBeUndefined();
    vi.restoreAllMocks();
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
    expect(calls[0].url).toBe('https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&language=multi');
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
