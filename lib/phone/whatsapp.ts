import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { createAppJwt } from './auth';
import { formatUkNumber, type PhoneConfig } from './config';

/**
 * WhatsApp on our number (0131 287 7618), through the Vonage Messages API
 * (owner, 18 Dec 2026). Customers write in; Vonage passes each message to our
 * inbound webhook, we keep it (scripts/vonage-whatsapp.sql) and tell the staff
 * iPhones, and staff answer from Assisted Chat. WhatsApp lets a business write
 * freely only within 24 hours of the customer's last message; after that it
 * takes an approved template, which we do not send yet.
 */

export type WhatsAppKind = 'text' | 'image' | 'audio' | 'video' | 'file' | 'location' | 'other';
export type WhatsAppStatus = 'received' | 'submitted' | 'delivered' | 'read' | 'rejected' | 'undeliverable';

/** WhatsApp's customer care window: free replies until this long after the customer last wrote. */
export const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_TEXT_LENGTH = 4096;
/** What we keep of a customer's text: WhatsApp allows long ones; this is far past any real message. */
const MAX_INBOUND_TEXT = 20_000;
/** The biggest photo, voice note or file we copy from Vonage (it deletes them after 48 hours). */
export const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const THREAD_LIMIT = 100;
const CONVERSATION_LIMIT = 50;

export interface InboundWhatsApp {
  messageUuid: string;
  /** The customer's number, E.164 digits. */
  contact: string;
  name: string | null;
  kind: WhatsAppKind;
  vonageType: string;
  body: string | null;
  mediaUrl: string | null;
  location: { lat: number; lng: number; name: string | null; address: string | null } | null;
  sentAt: Date;
}

export interface WhatsAppStatusUpdate {
  messageUuid: string;
  /** Our row id, sent to Vonage as client_ref, so an update can find a message whose id we have not saved yet. */
  clientRef: string | null;
  status: Exclude<WhatsAppStatus, 'received'>;
  error: string | null;
  at: Date;
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
}

/** Trimmed, and cut to at most max whole characters (never half an emoji). */
function str(value: unknown, max = 4096): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : [...trimmed].slice(0, max).join('');
}

function num(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function when(value: unknown): Date {
  const date = typeof value === 'string' ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : new Date();
}

/** A WhatsApp number as E.164 digits, or null. WhatsApp customers can be anywhere, not only the UK. */
export function contactNumber(value: unknown): string | null {
  const digits = typeof value === 'string' ? value.trim().replace(/^\+/, '') : '';
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isMessageId(value: string): boolean {
  return UUID.test(value);
}

function media(body: Json, key: string): { url: string | null; caption: string | null; name: string | null } {
  const part = obj(body[key]);
  return { url: str(part?.url, 2048), caption: str(part?.caption), name: str(part?.name, 240) };
}

/** What a customer sent, from Vonage's inbound webhook (Messages API v1). Null for anything that is not a WhatsApp message to us. */
export function parseInbound(body: Json): InboundWhatsApp | null {
  if (body.channel !== 'whatsapp') return null;
  const messageUuid = str(body.message_uuid, 64);
  const contact = contactNumber(body.from);
  if (!messageUuid || !contact) return null;
  const type = str(body.message_type, 32) ?? 'unknown';
  const base = {
    messageUuid, contact, vonageType: type, sentAt: when(body.timestamp),
    name: str(obj(body.profile)?.name, 120),
    mediaUrl: null as string | null, location: null as InboundWhatsApp['location'], body: null as string | null,
  };
  switch (type) {
    case 'text':
      return { ...base, kind: 'text', body: str(body.text, MAX_INBOUND_TEXT) };
    case 'image':
    case 'sticker': {
      const part = media(body, type);
      return { ...base, kind: 'image', body: part.caption, mediaUrl: part.url };
    }
    case 'audio':
      return { ...base, kind: 'audio', mediaUrl: media(body, 'audio').url };
    case 'video': {
      const part = media(body, 'video');
      return { ...base, kind: 'video', body: part.caption, mediaUrl: part.url };
    }
    case 'file': {
      const part = media(body, 'file');
      return { ...base, kind: 'file', body: part.caption ?? part.name, mediaUrl: part.url };
    }
    case 'location': {
      const place = obj(body.location);
      const lat = num(place?.lat);
      const lng = num(place?.long ?? place?.lng);
      if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { ...base, kind: 'other', body: 'A location' };
      return { ...base, kind: 'location', location: { lat, lng, name: str(place?.name, 240), address: str(place?.address, 500) } };
    }
    case 'reply':
      return { ...base, kind: 'text', body: str(obj(body.reply)?.title) };
    case 'button':
      return { ...base, kind: 'text', body: str(obj(body.button)?.text) };
    case 'reaction': {
      const reaction = obj(body.reaction);
      const emoji = str(reaction?.emoji, 16);
      return { ...base, kind: 'other', body: reaction?.action === 'unreact' ? 'Took back a reaction' : `Reacted ${emoji ?? ''}`.trim() };
    }
    case 'vcard':
      return { ...base, kind: 'file', body: 'A contact card', mediaUrl: media(body, 'vcard').url };
    default:
      return { ...base, kind: 'other', body: null };
  }
}

const OUTBOUND_STATUSES = new Set(['submitted', 'delivered', 'read', 'rejected', 'undeliverable']);

/** A status update for one of our messages, from Vonage's status webhook. Null for anything else. */
export function parseStatus(body: Json): WhatsAppStatusUpdate | null {
  if (body.channel !== 'whatsapp') return null;
  const messageUuid = str(body.message_uuid, 64);
  const status = str(body.status, 16);
  if (!messageUuid || !status || !OUTBOUND_STATUSES.has(status)) return null;
  const clientRef = str(body.client_ref, 64);
  const error = obj(body.error);
  return {
    messageUuid,
    clientRef: clientRef && isMessageId(clientRef) ? clientRef : null,
    status: status as WhatsAppStatusUpdate['status'],
    error: error ? str(error.detail, 500) ?? str(error.title, 120) : null,
    at: when(body.timestamp),
  };
}

type Row = Record<string, unknown>;

async function rows<T = Row>(query: ReturnType<typeof sql>): Promise<T[]> {
  const result = await db.execute(query);
  return result.rows as T[];
}

/** Keeps a customer's message. Its id, or null when we already had it (Vonage sent it again). */
export async function saveInbound(message: InboundWhatsApp): Promise<string | null> {
  const inserted = await rows<{ id: string }>(sql`
    INSERT INTO whatsapp_messages (
      message_uuid, direction, contact_number, contact_name, kind, vonage_type, body, media_url,
      location_lat, location_lng, location_name, location_address, status, sent_at
    ) VALUES (
      ${message.messageUuid}, 'inbound', ${message.contact}, ${message.name}, ${message.kind}, ${message.vonageType},
      ${message.body}, ${message.mediaUrl}, ${message.location?.lat ?? null}, ${message.location?.lng ?? null},
      ${message.location?.name ?? null}, ${message.location?.address ?? null}, 'received', ${message.sentAt.toISOString()}::timestamptz
    )
    ON CONFLICT (message_uuid) DO NOTHING
    RETURNING id
  `);
  return inserted[0] ? String(inserted[0].id) : null;
}

/** Reads a download whole, or null once it passes max bytes (the rest is not fetched). */
async function readCapped(file: Response, max: number): Promise<Uint8Array | null> {
  const length = Number(file.headers.get('content-length'));
  if (Number.isFinite(length) && length > max) {
    await file.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!file.body) return new Uint8Array(await file.arrayBuffer());
  const reader = file.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

function contentTypeOf(file: Response): string {
  const type = (file.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  return /^[a-z]+\/[a-z0-9.+-]+$/.test(type) ? type.slice(0, 120) : 'application/octet-stream';
}

/**
 * Copies a customer's photo, voice note or file from Vonage, which deletes it
 * after 48 hours. Best effort: if it fails, it is fetched from Vonage when
 * someone opens it (and copied then) until Vonage has deleted it.
 */
export async function copyMedia(fetchFile: (url: string) => Promise<Response>, messageId: string, url: string): Promise<{ contentType: string; bytes: Uint8Array } | null> {
  const file = await fetchFile(url);
  const bytes = await readCapped(file, MAX_MEDIA_BYTES);
  if (!bytes) return null;
  const contentType = contentTypeOf(file);
  await db.execute(sql`
    INSERT INTO whatsapp_media (message_id, content_type, size_bytes, bytes)
    VALUES (${messageId}::uuid, ${contentType}, ${bytes.length}, decode(${Buffer.from(bytes).toString('base64')}, 'base64'))
    ON CONFLICT (message_id) DO NOTHING
  `);
  return { contentType, bytes };
}

/** A copied file, if we have it. */
export async function savedMedia(messageId: string): Promise<{ contentType: string; bytes: Uint8Array } | null> {
  if (!isMessageId(messageId)) return null;
  const [row] = await rows<{ content_type: string; data: string }>(sql`
    SELECT content_type, encode(bytes, 'base64') AS data FROM whatsapp_media WHERE message_id = ${messageId}::uuid
  `);
  return row ? { contentType: row.content_type, bytes: new Uint8Array(Buffer.from(row.data.replace(/\s+/g, ''), 'base64')) } : null;
}

/**
 * What the app may be shown as what. A customer chooses a file's type, and an
 * admin's browser could open it on our site, so only photos (not SVG, which can
 * carry script), audio, video and PDF keep theirs; anything else is a download.
 */
export function servedType(contentType: string): { type: string; download: boolean } {
  const type = contentType.toLowerCase();
  if (/^image\/(jpeg|png|gif|webp|heic|heif)$/.test(type)) return { type, download: false };
  if (/^(audio|video)\/[a-z0-9.+-]+$/.test(type) || type === 'application/pdf') return { type, download: false };
  return { type: 'application/octet-stream', download: true };
}

/**
 * Records what Vonage says happened to one of our messages. Updates come in any
 * order, so a message only moves forward (submitted, delivered, read; rejected
 * or undeliverable last). The first update for a message we sent is matched by
 * the row id we gave Vonage, in case it arrives before we saved Vonage's id.
 */
export async function applyStatus(update: WhatsAppStatusUpdate): Promise<void> {
  await db.execute(sql`
    UPDATE whatsapp_messages SET
      message_uuid = COALESCE(message_uuid, ${update.messageUuid}),
      status = ${update.status},
      error = ${update.error},
      status_at = ${update.at.toISOString()}::timestamptz
    WHERE direction = 'outbound'
      AND (
        message_uuid = ${update.messageUuid}
        OR (message_uuid IS NULL AND ${update.clientRef}::uuid IS NOT NULL AND id = ${update.clientRef}::uuid)
      )
      AND (
        message_uuid IS NULL
        OR (CASE ${update.status} WHEN 'submitted' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 4 END)
         > (CASE status WHEN 'submitted' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 4 END)
      )
  `);
}

export interface WhatsAppMessageView {
  id: string;
  direction: 'inbound' | 'outbound';
  kind: WhatsAppKind;
  text: string | null;
  location: { lat: number; lng: number; name: string | null; address: string | null } | null;
  mediaPath: string | null;
  status: WhatsAppStatus;
  error: string | null;
  sentBy: string | null;
  at: string;
}

export interface WhatsAppConversation {
  contact: string;
  name: string | null;
  lastText: string | null;
  lastKind: WhatsAppKind;
  lastDirection: 'inbound' | 'outbound';
  lastAt: string;
  unread: number;
  canReply: boolean;
  replyUntil: string | null;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Until when WhatsApp lets us write freely, from when the customer last wrote. */
export function replyWindow(lastInbound: string | null, now = Date.now()): { canReply: boolean; replyUntil: string | null } {
  if (!lastInbound) return { canReply: false, replyUntil: null };
  const until = new Date(lastInbound).getTime() + REPLY_WINDOW_MS;
  return { canReply: now < until, replyUntil: new Date(until).toISOString() };
}

export function mediaPath(id: string): string {
  return `/api/mobile/admin/phone/whatsapp/media/${id}`;
}

function view(row: Row): WhatsAppMessageView {
  const id = String(row.id);
  const kind = row.kind as WhatsAppKind;
  const lat = num(row.location_lat);
  const lng = num(row.location_lng);
  return {
    id,
    direction: row.direction as 'inbound' | 'outbound',
    kind,
    text: (row.body as string | null) ?? null,
    location: kind === 'location' && lat !== null && lng !== null
      ? { lat, lng, name: (row.location_name as string | null) ?? null, address: (row.location_address as string | null) ?? null }
      : null,
    mediaPath: row.media_url ? mediaPath(id) : null,
    status: row.status as WhatsAppStatus,
    error: (row.error as string | null) ?? null,
    sentBy: (row.sent_by_name as string | null) ?? null,
    at: iso(row.sent_at) ?? new Date().toISOString(),
  };
}

const MESSAGE_COLUMNS = sql`
  id, direction, kind, body, media_url, location_lat, location_lng, location_name, location_address,
  status, error, sent_by_name, sent_at
`;

/** The inbox: each customer once, the newest conversation first. */
export async function listConversations(now = Date.now()): Promise<{ conversations: WhatsAppConversation[]; unread: number }> {
  const found = await rows(sql`
    WITH latest AS (
      SELECT DISTINCT ON (contact_number) contact_number, kind, body, direction, sent_at
      FROM whatsapp_messages
      ORDER BY contact_number, sent_at DESC, created_at DESC
    ), customer AS (
      SELECT contact_number,
        max(sent_at) AS last_inbound,
        count(*) FILTER (WHERE read_at IS NULL)::int AS unread,
        (array_agg(contact_name ORDER BY sent_at DESC) FILTER (WHERE contact_name IS NOT NULL))[1] AS contact_name
      FROM whatsapp_messages
      WHERE direction = 'inbound'
      GROUP BY contact_number
    )
    SELECT l.contact_number, l.kind, l.body, l.direction, l.sent_at,
      c.last_inbound, COALESCE(c.unread, 0) AS unread, c.contact_name
    FROM latest l LEFT JOIN customer c USING (contact_number)
    ORDER BY l.sent_at DESC
    LIMIT ${CONVERSATION_LIMIT}
  `);
  const conversations = found.map((row): WhatsAppConversation => ({
    contact: String(row.contact_number),
    name: (row.contact_name as string | null) ?? null,
    lastText: (row.body as string | null) ?? null,
    lastKind: row.kind as WhatsAppKind,
    lastDirection: row.direction as 'inbound' | 'outbound',
    lastAt: iso(row.sent_at) ?? new Date(now).toISOString(),
    unread: Number(row.unread ?? 0),
    ...replyWindow(iso(row.last_inbound), now),
  }));
  const [total] = await rows<{ unread: number }>(sql`
    SELECT count(*)::int AS unread FROM whatsapp_messages WHERE direction = 'inbound' AND read_at IS NULL
  `);
  return { conversations, unread: Number(total?.unread ?? 0) };
}

async function lastInbound(contact: string): Promise<{ at: string | null; name: string | null }> {
  const [row] = await rows(sql`
    SELECT max(sent_at) AS at,
      (array_agg(contact_name ORDER BY sent_at DESC) FILTER (WHERE contact_name IS NOT NULL))[1] AS name
    FROM whatsapp_messages WHERE contact_number = ${contact} AND direction = 'inbound'
  `);
  return { at: iso(row?.at), name: (row?.name as string | null) ?? null };
}

/** One customer's messages, oldest first, and marks what they sent as read. */
export async function openThread(contact: string, now = Date.now()) {
  // Marked first, then read: a message that comes in between is shown, and stays
  // unread until the next look, rather than marked read without being shown.
  await db.execute(sql`
    UPDATE whatsapp_messages SET read_at = clock_timestamp()
    WHERE contact_number = ${contact} AND direction = 'inbound' AND read_at IS NULL
  `);
  const found = await rows(sql`
    SELECT ${MESSAGE_COLUMNS} FROM whatsapp_messages
    WHERE contact_number = ${contact}
    ORDER BY sent_at DESC, created_at DESC
    LIMIT ${THREAD_LIMIT}
  `);
  const last = await lastInbound(contact);
  return { contact, name: last.name, ...replyWindow(last.at, now), messages: found.reverse().map(view) };
}

export async function mediaUrl(id: string): Promise<string | null> {
  if (!isMessageId(id)) return null;
  const [row] = await rows<{ media_url: string | null }>(sql`SELECT media_url FROM whatsapp_messages WHERE id = ${id}::uuid`);
  return row?.media_url ?? null;
}

/** The one Messages API call we make: sending a text. An interface so tests can stand in for Vonage. */
export interface MessagesApi {
  /** Returns Vonage's id for the message. */
  sendText(body: { to: string; from: string; text: string; clientRef: string }): Promise<string>;
}

export class MessagesApiError extends Error {
  constructor(readonly status: number, readonly detail: string | null) {
    super(`Vonage Messages failed with HTTP ${status}`);
  }
}

const SEND_TIMEOUT_MS = 10_000;

export function vonageMessagesApi(config: PhoneConfig): MessagesApi {
  return {
    async sendText({ to, from, text, clientRef }) {
      const token = await createAppJwt(config);
      const response = await fetch(new URL('/v1/messages', config.apiBase), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ channel: 'whatsapp', message_type: 'text', to, from, text, client_ref: clientRef }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        cache: 'no-store',
      });
      const result = obj(await response.json().catch(() => null));
      if (!response.ok) throw new MessagesApiError(response.status, str(result?.detail, 500) ?? str(result?.title, 120));
      const uuid = str(result?.message_uuid, 64);
      if (!uuid) throw new MessagesApiError(response.status, 'Vonage did not say it took the message.');
      return uuid;
    },
  };
}

export type SendResult =
  | { ok: true; message: WhatsAppMessageView }
  | { ok: false; status: 400 | 409 | 502; error: string };

/** Who a message from us is shown as sent by: a staff member, or the AI receptionist (no user). */
export interface WhatsAppSender {
  userId: string | null;
  name: string;
}

/** The AI receptionist, as its messages are shown in the app. */
export const RECEPTIONIST_SENDER: WhatsAppSender = { userId: null, name: 'AI receptionist' };

/** Sends a staff member's reply. Saved first, so what was typed is kept whatever Vonage says. */
export async function sendReply(
  config: PhoneConfig,
  api: MessagesApi,
  contact: string,
  rawText: unknown,
  admin: WhatsAppSender,
  now = Date.now(),
): Promise<SendResult> {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) return { ok: false, status: 400, error: 'Type a message first.' };
  if ([...text].length > MAX_TEXT_LENGTH) return { ok: false, status: 400, error: 'That message is too long for WhatsApp.' };
  const last = await lastInbound(contact);
  if (!replyWindow(last.at, now).canReply) {
    return {
      ok: false, status: 409,
      error: last.at
        ? 'It is over 24 hours since they last wrote, so WhatsApp will not take a message from us. Call them instead.'
        : 'They have not written to us on WhatsApp, so WhatsApp will not take a message from us. Call them instead.',
    };
  }
  const [saved] = await rows(sql`
    INSERT INTO whatsapp_messages (direction, contact_number, kind, body, status, sent_by_id, sent_by_name)
    VALUES ('outbound', ${contact}, 'text', ${text}, 'submitted', ${admin.userId}::uuid, ${admin.name.slice(0, 120)})
    RETURNING ${MESSAGE_COLUMNS}
  `);
  const id = String(saved.id);
  let uuid: string;
  try {
    uuid = await api.sendText({ to: contact, from: config.number, text, clientRef: id });
  } catch (error) {
    const status = error instanceof MessagesApiError ? error.status : 0;
    // Turned down for sure (nothing went), or no clear answer (it may have gone).
    const refused = status >= 400 && status < 500 && status !== 429;
    const reason = status === 401 || status === 403
      ? 'Vonage turned down our settings, so it did not go. Tell Ahmad.'
      : status === 429
        ? 'Too many messages at once. It may not have gone: wait a minute and look again.'
        : refused
          ? `WhatsApp did not take it${error instanceof MessagesApiError && error.detail ? `: ${error.detail}` : '.'}`
          : 'Vonage did not confirm it was sent. It may not have gone.';
    // Only while Vonage has said nothing about it: an update that did come wins.
    await db.execute(sql`
      UPDATE whatsapp_messages SET status = ${refused ? 'rejected' : 'undeliverable'}, error = ${reason}, status_at = clock_timestamp()
      WHERE id = ${id}::uuid AND message_uuid IS NULL
    `);
    console.error('[whatsapp] send failed', status || 'no answer');
    return { ok: false, status: 502, error: reason };
  }
  // It went. Saving Vonage's id can fail without harm: its first update finds the
  // message by our row id (client_ref) and saves it then.
  try {
    await db.execute(sql`UPDATE whatsapp_messages SET message_uuid = COALESCE(message_uuid, ${uuid}) WHERE id = ${id}::uuid`);
  } catch (error) {
    // Only the kind of error: a database error's message carries the query, the number and the words.
    console.error('[whatsapp] could not save the sent message id', error instanceof Error ? error.name : 'unknown error');
  }
  return { ok: true, message: view(saved) };
}

/** Who wrote, for a push: their WhatsApp name, else their number. */
export function senderLabel(message: Pick<InboundWhatsApp, 'name' | 'contact'>): string {
  if (message.name) return message.name;
  return message.contact.startsWith('44') ? formatUkNumber(message.contact) : `+${message.contact}`;
}

/** What a push says a message is. */
export function previewText(message: Pick<InboundWhatsApp, 'kind' | 'body'>): string {
  switch (message.kind) {
    case 'image': return message.body ? `Photo: ${message.body}` : 'Sent a photo';
    case 'audio': return 'Sent a voice note';
    case 'video': return message.body ? `Video: ${message.body}` : 'Sent a video';
    case 'file': return message.body ? `File: ${message.body}` : 'Sent a file';
    case 'location': return 'Sent their location';
    default: return message.body ?? 'Sent a message';
  }
}
