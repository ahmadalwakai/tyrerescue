import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  execute: null as null | ((query: unknown) => Promise<unknown>),
  pushes: [] as Array<Record<string, unknown>>,
  deferred: [] as Promise<unknown>[],
  signedIn: true,
}));
vi.mock('@/lib/db', () => ({ db: { execute: (query: unknown) => state.execute!(query) } }));
vi.mock('@/lib/notifications/admin-ops-push', () => ({
  sendAdminOpsPush: async (input: Record<string, unknown>) => { state.pushes.push(input); },
}));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => { state.deferred.push(task()); },
}));
// The real sign-in check needs the whole auth stack; here an admin is signed in, or not.
vi.mock('@/lib/phone/admin', async () => {
  const { NextResponse } = await import('next/server');
  const { getPhoneConfig } = await import('@/lib/phone/config');
  const appJson = (body: unknown, status = 200) => NextResponse.json(body, { status });
  return {
    appJson,
    requirePhoneAppAdmin: async () => (state.signedIn
      ? { config: getPhoneConfig()!, adminName: 'Ahmad', userId: 'aaaaaaaa-0000-4000-8000-000000000001' }
      : appJson({ error: 'Unauthorized' }, 401)),
  };
});

import { POST as WEBHOOK } from '@/app/api/webhooks/vonage/messages/[hook]/route';
import { GET as INBOX } from '@/app/api/mobile/admin/phone/whatsapp/route';
import { GET as THREAD, POST as REPLY } from '@/app/api/mobile/admin/phone/whatsapp/[contact]/route';
import { GET as MEDIA } from '@/app/api/mobile/admin/phone/whatsapp/media/[id]/route';
import { contactNumber, parseInbound, parseStatus, previewText, replyWindow, senderLabel } from '@/lib/phone/whatsapp';
import { handleWhatsAppWebhook, productionWhatsAppDeps } from '@/lib/phone/whatsapp-webhook';

const ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const APP_ID = '11111111-2222-3333-4444-555555555555';
const SECRET = 'test-signature-secret-0123456789';
const CUSTOMER = '447700900001';
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

let pg: PGlite;
/** What the fake Vonage was sent, and how it answers the next send. */
const sent: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
const vonage = { answer: 'ok' as 'ok' | 'refuse' | 'down' | 'down-after-update' | 'busy', fileStatus: 200 };
/** Makes the next database query that matches fail, once. */
const dbFault = { match: null as null | RegExp };

async function signed(hook: string, body: unknown, secret = SECRET) {
  const raw = JSON.stringify(body);
  const token = await new SignJWT({ application_id: APP_ID, payload_hash: createHash('sha256').update(raw).digest('hex') })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().sign(new TextEncoder().encode(secret));
  return new Request(`https://www.tyrerescue.uk/api/webhooks/vonage/messages/${hook}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: raw,
  });
}

const hook = async (name: string, body: unknown, secret?: string) => {
  const response = await WEBHOOK(await signed(name, body, secret), { params: Promise.resolve({ hook: name }) });
  await Promise.all(state.deferred.splice(0));
  return response;
};

let seq = 0;
function inbound(extra: Record<string, unknown> = {}) {
  seq += 1;
  return {
    channel: 'whatsapp', message_uuid: `in-${seq}`, to: '441312877618', from: CUSTOMER,
    timestamp: new Date().toISOString(), profile: { name: 'Jane Smith' }, message_type: 'text', text: 'Hi, I have a flat tyre',
    ...extra,
  };
}

const app = (path: string, init?: RequestInit) => new Request(`https://www.tyrerescue.uk${path}`, init);
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });

async function reply(text: unknown, contact = CUSTOMER) {
  return REPLY(app(`/api/mobile/admin/phone/whatsapp/${contact}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  }), params({ contact }));
}

async function messages() {
  const result = await pg.query<Record<string, unknown>>('SELECT * FROM whatsapp_messages ORDER BY created_at');
  return result.rows;
}

beforeAll(async () => {
  pg = new PGlite();
  const database = drizzle(pg);
  state.execute = (q) => {
    if (dbFault.match && dbFault.match.test(JSON.stringify(q))) {
      dbFault.match = null;
      return Promise.reject(new Error('connection lost'));
    }
    return database.execute(q as Parameters<typeof database.execute>[0]);
  };
  const migration = readFileSync(resolve('scripts/vonage-whatsapp.sql'), 'utf8');
  // Must be safely repeatable.
  await pg.exec(migration);
  await pg.exec(migration);
  vi.stubEnv('VONAGE_APPLICATION_ID', APP_ID);
  vi.stubEnv('VONAGE_PRIVATE_KEY', privateKey);
  vi.stubEnv('VONAGE_SIGNATURE_SECRET', SECRET);
  vi.stubEnv('VONAGE_NUMBER', '441312877618');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.includes('/v3/media/')) {
      if (vonage.fileStatus !== 200) return new Response(null, { status: vonage.fileStatus });
      if (url.endsWith('/page')) return new Response('<script>alert(1)</script>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      if (url.endsWith('/huge')) return new Response(new Uint8Array(4), { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(9 * 1024 * 1024) } });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '3' } });
    }
    sent.push({ url, body: JSON.parse(String(init?.body)), auth: headers.get('authorization') });
    if (vonage.answer === 'down') throw new TypeError('fetch failed');
    if (vonage.answer === 'down-after-update') {
      // The message went and Vonage's update came in, but its answer to us never did.
      const ref = JSON.parse(String(init?.body)).client_ref;
      await pg.query(`UPDATE whatsapp_messages SET message_uuid = 'early-1', status = 'delivered' WHERE id = $1`, [ref]);
      throw new TypeError('fetch failed');
    }
    if (vonage.answer === 'busy') return new Response(JSON.stringify({ title: 'Too Many Requests' }), { status: 429 });
    if (vonage.answer === 'refuse') {
      return new Response(JSON.stringify({ title: 'Invalid params', detail: 'The value of the to parameter is invalid.' }), { status: 422 });
    }
    return new Response(JSON.stringify({ message_uuid: `out-${sent.length}` }), { status: 202 });
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await pg.close();
});

beforeEach(async () => {
  await pg.exec('DELETE FROM whatsapp_media; DELETE FROM whatsapp_messages;');
  dbFault.match = null;
  state.pushes.length = 0;
  state.signedIn = true;
  sent.length = 0;
  vonage.answer = 'ok';
  vonage.fileStatus = 200;
});

describe('reading what Vonage sends', () => {
  it('reads each kind of message a customer can send', () => {
    expect(parseInbound(inbound())).toMatchObject({ contact: CUSTOMER, name: 'Jane Smith', kind: 'text', body: 'Hi, I have a flat tyre' });
    expect(parseInbound(inbound({ message_type: 'image', image: { url: 'https://api-eu.nexmo.com/v3/media/abc', caption: 'my tyre' } })))
      .toMatchObject({ kind: 'image', body: 'my tyre', mediaUrl: 'https://api-eu.nexmo.com/v3/media/abc' });
    expect(parseInbound(inbound({ message_type: 'sticker', sticker: { url: 'https://api-eu.nexmo.com/v3/media/s' } })))
      .toMatchObject({ kind: 'image', vonageType: 'sticker' });
    expect(parseInbound(inbound({ message_type: 'audio', audio: { url: 'https://api-eu.nexmo.com/v3/media/v' } }))).toMatchObject({ kind: 'audio', body: null });
    expect(parseInbound(inbound({ message_type: 'file', file: { url: 'https://api-eu.nexmo.com/v3/media/f', name: 'invoice.pdf' } })))
      .toMatchObject({ kind: 'file', body: 'invoice.pdf' });
    expect(parseInbound(inbound({ message_type: 'location', location: { lat: 55.85, long: -4.2, name: 'Parkhead' } })))
      .toMatchObject({ kind: 'location', location: { lat: 55.85, lng: -4.2, name: 'Parkhead', address: null } });
    expect(parseInbound(inbound({ message_type: 'location', location: { lat: 'x' } }))).toMatchObject({ kind: 'other', body: 'A location' });
    expect(parseInbound(inbound({ message_type: 'reaction', reaction: { action: 'react', emoji: '👍' } }))).toMatchObject({ kind: 'other', body: 'Reacted 👍' });
    expect(parseInbound(inbound({ message_type: 'reply', reply: { id: 'b1', title: 'Yes please' } }))).toMatchObject({ kind: 'text', body: 'Yes please' });
    expect(parseInbound(inbound({ message_type: 'order' }))).toMatchObject({ kind: 'other', body: null });
  });

  it('keeps a long text whole to the last character, never half an emoji', () => {
    const long = parseInbound(inbound({ text: '😀'.repeat(20_005) }));
    expect([...long!.body!]).toHaveLength(20_000);
    expect(long!.body!.endsWith('😀')).toBe(true);
  });

  it('ignores what is not a WhatsApp message from a real number', () => {
    expect(parseInbound(inbound({ channel: 'sms' }))).toBeNull();
    expect(parseInbound(inbound({ from: 'not-a-number' }))).toBeNull();
    expect(parseInbound(inbound({ message_uuid: undefined }))).toBeNull();
    expect(contactNumber('+447700900001')).toBe(CUSTOMER);
    expect(contactNumber('0123')).toBeNull();
  });

  it('reads status updates, with the reason a message failed', () => {
    const ref = 'bbbbbbbb-0000-4000-8000-000000000002';
    expect(parseStatus({ channel: 'whatsapp', message_uuid: 'u1', status: 'rejected', client_ref: ref, error: { title: '1340', detail: 'Outside the allowed window' } }))
      .toMatchObject({ messageUuid: 'u1', clientRef: ref, status: 'rejected', error: 'Outside the allowed window' });
    expect(parseStatus({ channel: 'whatsapp', message_uuid: 'u1', status: 'delivered', client_ref: 'mine' })).toMatchObject({ clientRef: null, error: null });
    expect(parseStatus({ channel: 'whatsapp', message_uuid: 'u1', status: 'accepted' })).toBeNull();
  });

  it('says who wrote and what they sent, for the push', () => {
    expect(senderLabel({ name: null, contact: CUSTOMER })).toBe('07700 900001');
    expect(senderLabel({ name: null, contact: '33612345678' })).toBe('+33612345678');
    expect(previewText({ kind: 'image', body: null })).toBe('Sent a photo');
    expect(previewText({ kind: 'location', body: null })).toBe('Sent their location');
  });

  it('allows free replies for 24 hours after the customer last wrote', () => {
    const now = Date.parse('2026-12-18T22:00:00Z');
    expect(replyWindow('2026-12-18T10:00:00Z', now)).toEqual({ canReply: true, replyUntil: '2026-12-19T10:00:00.000Z' });
    expect(replyWindow('2026-12-17T21:59:00Z', now)).toMatchObject({ canReply: false });
    expect(replyWindow(null, now)).toEqual({ canReply: false, replyUntil: null });
  });
});

describe('the webhook', () => {
  it('keeps a customer message and tells the iPhones once, however often Vonage sends it', async () => {
    const message = inbound();
    expect((await hook('inbound', message)).status).toBe(200);
    expect((await hook('inbound', message)).status).toBe(200);
    expect(await messages()).toHaveLength(1);
    expect((await messages())[0]).toMatchObject({ direction: 'inbound', contact_number: CUSTOMER, contact_name: 'Jane Smith', status: 'received', read_at: null });
    expect(state.pushes).toEqual([{
      kind: 'whatsapp_message', title: 'WhatsApp from Jane Smith', body: 'Hi, I have a flat tyre', data: { contact: CUSTOMER },
    }]);
  });

  it('wakes the AI receptionist once for each new customer message, never for a repeat or a status', async () => {
    const woken: Array<[string, string]> = [];
    const deps = { ...productionWhatsAppDeps(), receptionist: async (contact: string, id: string) => { woken.push([contact, id]); } };
    const send = async (name: 'inbound' | 'status', body: unknown) => {
      const response = await handleWhatsAppWebhook(name, await signed(name, body), deps);
      await Promise.all(state.deferred.splice(0));
      return response;
    };
    const message = inbound();
    expect((await send('inbound', message)).status).toBe(200);
    expect((await send('inbound', message)).status).toBe(200);
    expect((await send('status', { channel: 'whatsapp', message_uuid: 'out-x', status: 'delivered', timestamp: new Date().toISOString() })).status).toBe(200);
    const [saved] = await messages();
    expect(woken).toEqual([[CUSTOMER, String(saved.id)]]);
  });

  it('has no AI receptionist unless WHATSAPP_RECEPTIONIST and the Claude key say so', () => {
    expect(productionWhatsAppDeps().receptionist).toBeUndefined();
    vi.stubEnv('WHATSAPP_RECEPTIONIST', 'test');
    expect(productionWhatsAppDeps().receptionist).toBeUndefined();
    vi.stubEnv('ANTHROPIC_API_KEY', 'k');
    expect(productionWhatsAppDeps().receptionist).toBeTypeOf('function');
    vi.stubEnv('WHATSAPP_RECEPTIONIST', 'off');
    expect(productionWhatsAppDeps().receptionist).toBeUndefined();
    vi.stubEnv('WHATSAPP_RECEPTIONIST', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
  });

  it('turns away anything not signed by Vonage, and asks again for an unsigned one', async () => {
    expect((await hook('inbound', inbound(), 'someone-elses-secret-0123456789')).status).toBe(401);
    const unsigned = await WEBHOOK(new Request('https://www.tyrerescue.uk/api/webhooks/vonage/messages/inbound', {
      method: 'POST', body: JSON.stringify(inbound()),
    }), params({ hook: 'inbound' }));
    expect(unsigned.status).toBe(503);
    expect((await WEBHOOK(await signed('other', {}), params({ hook: 'other' }))).status).toBe(404);
    expect(await messages()).toHaveLength(0);
    expect(state.pushes).toHaveLength(0);
  });

  it('takes, and ignores, messages on other channels or to another number', async () => {
    expect((await hook('inbound', inbound({ channel: 'sms' }))).status).toBe(200);
    expect((await hook('inbound', inbound({ to: '447700900999' }))).status).toBe(200);
    expect(await messages()).toHaveLength(0);
    expect(state.pushes).toHaveLength(0);
  });

  it('copies a photo as it comes in, as Vonage deletes it after 48 hours', async () => {
    await hook('inbound', inbound({ message_type: 'image', image: { url: 'https://api-eu.nexmo.com/v3/media/abc' } }));
    const copied = await pg.query<{ content_type: string; size_bytes: number }>('SELECT content_type, size_bytes FROM whatsapp_media');
    expect(copied.rows).toEqual([{ content_type: 'image/jpeg', size_bytes: 3 }]);
  });

  it('asks Vonage to send it again when the database is down', async () => {
    const execute = state.execute;
    state.execute = async () => { throw new Error('connection lost'); };
    try {
      expect((await hook('inbound', inbound())).status).toBe(500);
    } finally {
      state.execute = execute;
    }
  });
});

describe('replying from the app', () => {
  it('sends a reply from our number and keeps who sent it', async () => {
    await hook('inbound', inbound());
    const response = await reply('  Hi Jane, we can be with you in 40 minutes.  ');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.message).toMatchObject({ direction: 'outbound', kind: 'text', text: 'Hi Jane, we can be with you in 40 minutes.', status: 'submitted', sentBy: 'Ahmad' });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://api-eu.vonage.com/v1/messages');
    expect(sent[0].auth).toMatch(/^Bearer /);
    expect(sent[0].body).toMatchObject({ channel: 'whatsapp', message_type: 'text', to: CUSTOMER, from: '441312877618', client_ref: body.message.id });
    const outbound = (await messages()).find((row) => row.direction === 'outbound')!;
    expect(outbound).toMatchObject({ message_uuid: 'out-1', sent_by_id: ADMIN, sent_by_name: 'Ahmad' });
  });

  it('will not write to someone who has not written in the last 24 hours', async () => {
    expect((await reply('Hello')).status).toBe(409);
    await hook('inbound', inbound({ timestamp: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }));
    const late = await reply('Hello');
    expect(late.status).toBe(409);
    expect((await late.json()).error).toMatch(/over 24 hours/);
    expect(sent).toHaveLength(0);
    expect((await messages()).filter((row) => row.direction === 'outbound')).toHaveLength(0);
  });

  it('refuses an empty or too long message, or a bad number', async () => {
    await hook('inbound', inbound());
    expect((await reply('   ')).status).toBe(400);
    expect((await reply('x'.repeat(4097))).status).toBe(400);
    expect((await reply(42)).status).toBe(400);
    expect((await reply('Hi', 'abc')).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it('keeps what was typed and says why when WhatsApp turns it down', async () => {
    await hook('inbound', inbound());
    vonage.answer = 'refuse';
    const response = await reply('Hi');
    expect(response.status).toBe(502);
    expect((await response.json()).error).toBe('WhatsApp did not take it: The value of the to parameter is invalid.');
    expect((await messages()).find((row) => row.direction === 'outbound')).toMatchObject({ body: 'Hi', status: 'rejected' });
  });

  it('says it went when it went, even if saving Vonage\'s id fails', async () => {
    await hook('inbound', inbound());
    dbFault.match = /COALESCE\(message_uuid, /;
    const response = await reply('Hi');
    expect(response.status).toBe(200);
    expect((await response.json()).message).toMatchObject({ status: 'submitted' });
    expect((await messages()).find((row) => row.direction === 'outbound')).toMatchObject({ status: 'submitted', message_uuid: null });
  });

  it('does not blame WhatsApp when Vonage is busy', async () => {
    await hook('inbound', inbound());
    vonage.answer = 'busy';
    const response = await reply('Hi');
    expect(response.status).toBe(502);
    expect((await response.json()).error).toMatch(/Too many messages at once/);
    expect((await messages()).find((row) => row.direction === 'outbound')).toMatchObject({ status: 'undeliverable' });
  });

  it('says it may not have gone when Vonage does not answer, and lets Vonage correct that', async () => {
    await hook('inbound', inbound());
    vonage.answer = 'down';
    const response = await reply('Hi');
    expect(response.status).toBe(502);
    const outbound = (await messages()).find((row) => row.direction === 'outbound')!;
    expect(outbound).toMatchObject({ status: 'undeliverable', message_uuid: null });
    // It had gone after all: Vonage's update, found by our row id, wins.
    await hook('status', { channel: 'whatsapp', message_uuid: 'late-1', status: 'delivered', client_ref: outbound.id, timestamp: new Date().toISOString() });
    expect((await messages()).find((row) => row.direction === 'outbound')).toMatchObject({ status: 'delivered', message_uuid: 'late-1', error: null });
  });

  it('keeps what Vonage said over our own guess when its answer to us was lost', async () => {
    await hook('inbound', inbound());
    vonage.answer = 'down-after-update';
    expect((await reply('Hi')).status).toBe(502);
    expect((await messages()).find((row) => row.direction === 'outbound')).toMatchObject({ status: 'delivered', message_uuid: 'early-1', error: null });
  });

  it('moves a message forward only, whatever order the updates come in', async () => {
    await hook('inbound', inbound());
    const { message } = await (await reply('Hi')).json();
    const update = (status: string, extra: Record<string, unknown> = {}) =>
      hook('status', { channel: 'whatsapp', message_uuid: 'out-1', status, timestamp: new Date().toISOString(), ...extra });
    expect((await update('read')).status).toBe(200);
    await update('delivered');
    await update('submitted');
    expect((await messages()).find((row) => row.id === message.id)).toMatchObject({ status: 'read' });
    await update('rejected', { error: { title: '1340', detail: 'Outside the allowed window' } });
    expect((await messages()).find((row) => row.id === message.id)).toMatchObject({ status: 'rejected', error: 'Outside the allowed window' });
    // An update for someone else's message changes nothing.
    await hook('status', { channel: 'whatsapp', message_uuid: 'unknown', status: 'read', client_ref: ADMIN });
    expect(await messages()).toHaveLength(2);
  });

  it('only for a signed-in admin', async () => {
    state.signedIn = false;
    expect((await reply('Hi')).status).toBe(401);
    expect((await INBOX(app('/api/mobile/admin/phone/whatsapp'))).status).toBe(401);
  });
});

describe('the inbox', () => {
  it('lists each customer once, newest first, with what is unread, and opening one marks it read', async () => {
    const older = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await hook('inbound', inbound({ from: '447700900002', profile: {}, timestamp: older, message_type: 'location', location: { lat: 55.8, long: -4.3 } }));
    await hook('inbound', inbound({ text: 'First' }));
    await hook('inbound', inbound({ message_type: 'image', image: { url: 'https://api-eu.nexmo.com/v3/media/abc' } }));

    const inbox = await (await INBOX(app('/api/mobile/admin/phone/whatsapp'))).json();
    expect(inbox).toMatchObject({ number: '441312877618', unread: 3 });
    expect(inbox.conversations).toHaveLength(2);
    expect(inbox.conversations[0]).toMatchObject({ contact: CUSTOMER, name: 'Jane Smith', lastKind: 'image', lastDirection: 'inbound', unread: 2, canReply: true });
    expect(inbox.conversations[1]).toMatchObject({ contact: '447700900002', name: null, lastKind: 'location', unread: 1 });

    const thread = await (await THREAD(app(`/api/mobile/admin/phone/whatsapp/${CUSTOMER}`), params({ contact: CUSTOMER }))).json();
    expect(thread).toMatchObject({ contact: CUSTOMER, name: 'Jane Smith', canReply: true });
    expect(thread.messages.map((m: { text: string | null; kind: string }) => m.text ?? m.kind)).toEqual(['First', 'image']);
    expect(thread.messages[1].mediaPath).toBe(`/api/mobile/admin/phone/whatsapp/media/${thread.messages[1].id}`);

    const after = await (await INBOX(app('/api/mobile/admin/phone/whatsapp'))).json();
    expect(after.unread).toBe(1);
    expect(after.conversations[0].unread).toBe(0);

    const place = await (await THREAD(app('/api/mobile/admin/phone/whatsapp/447700900002'), params({ contact: '447700900002' }))).json();
    expect(place.messages[0]).toMatchObject({ kind: 'location', location: { lat: 55.8, lng: -4.3, name: null, address: null }, mediaPath: null });
  });

  it('shows a photo from our copy after Vonage has deleted it, and only fetches from Vonage', async () => {
    await hook('inbound', inbound({ message_type: 'image', image: { url: 'https://api-eu.nexmo.com/v3/media/abc' } }));
    await hook('inbound', inbound({ message_type: 'image', image: { url: 'https://evil.example.com/steal' } }));
    const [good, bad] = await messages();
    vonage.fileStatus = 404;
    const photo = await MEDIA(app(`/api/mobile/admin/phone/whatsapp/media/${good.id}`), params({ id: String(good.id) }));
    expect(photo.status).toBe(200);
    expect(photo.headers.get('content-type')).toBe('image/jpeg');
    expect(photo.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect((await MEDIA(app('/x'), params({ id: String(bad.id) }))).status).toBe(502);
    expect((await MEDIA(app('/x'), params({ id: 'not-an-id' }))).status).toBe(404);
  });

  it('copies on first look a file that could not be copied when it came in', async () => {
    vonage.fileStatus = 500;
    await hook('inbound', inbound({ message_type: 'audio', audio: { url: 'https://api-eu.nexmo.com/v3/media/v' } }));
    expect((await pg.query('SELECT 1 FROM whatsapp_media')).rows).toHaveLength(0);
    vonage.fileStatus = 200;
    const [note] = await messages();
    expect((await MEDIA(app('/x'), params({ id: String(note.id) }))).status).toBe(200);
    expect((await pg.query('SELECT 1 FROM whatsapp_media')).rows).toHaveLength(1);
  });

  it('serves the byte ranges a player asks for', async () => {
    await hook('inbound', inbound({ message_type: 'image', image: { url: 'https://api-eu.nexmo.com/v3/media/abc' } }));
    const [photo] = await messages();
    const part = await MEDIA(app('/x', { headers: { Range: 'bytes=0-1' } }), params({ id: String(photo.id) }));
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 0-1/3');
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  });

  it('never serves a customer\'s file as a page that could run on our site', async () => {
    await hook('inbound', inbound({ message_type: 'file', file: { url: 'https://api-eu.nexmo.com/v3/media/page', name: 'invoice.html' } }));
    const [file] = await messages();
    const response = await MEDIA(app('/x'), params({ id: String(file.id) }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('does not copy or serve a file over 8 MB', async () => {
    await hook('inbound', inbound({ message_type: 'video', video: { url: 'https://api-eu.nexmo.com/v3/media/huge' } }));
    const [video] = await messages();
    expect((await pg.query('SELECT 1 FROM whatsapp_media')).rows).toHaveLength(0);
    expect((await MEDIA(app('/x'), params({ id: String(video.id) }))).status).toBe(413);
  });
});
