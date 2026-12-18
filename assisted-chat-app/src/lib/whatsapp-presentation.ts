/**
 * What the WhatsApp screen shows, from the website's WhatsApp API: customers
 * who write to our line 0131 287 7618 on WhatsApp, and the staff replies.
 */
import { callTime, formatLineNumber } from './phone-line-presentation';

export type WhatsAppKind = 'text' | 'image' | 'audio' | 'video' | 'file' | 'location' | 'other';
export type WhatsAppDirection = 'inbound' | 'outbound';
export type WhatsAppStatus = 'received' | 'submitted' | 'delivered' | 'read' | 'rejected' | 'undeliverable';

export interface WhatsAppConversation {
  /** E.164 digits, e.g. "447700900001". */
  contact: string;
  name: string | null;
  lastText: string | null;
  lastKind: WhatsAppKind;
  lastDirection: WhatsAppDirection;
  lastAt: string | null;
  unread: number;
  canReply: boolean;
  replyUntil: string | null;
}

export interface WhatsAppInbox {
  /** Our WhatsApp number, E.164 digits. */
  number: string | null;
  unread: number;
  conversations: WhatsAppConversation[];
}

export interface WhatsAppLocation {
  lat: number;
  lng: number;
  name: string | null;
  address: string | null;
}

export interface WhatsAppMessage {
  id: string;
  direction: WhatsAppDirection;
  kind: WhatsAppKind;
  /** The message, or a photo's caption. */
  text: string | null;
  location: WhatsAppLocation | null;
  /** Our own server path for the photo or file; it needs the admin token. */
  mediaPath: string | null;
  status: WhatsAppStatus;
  error: string | null;
  /** The staff member who sent an outbound message. */
  sentBy: string | null;
  at: string;
}

export interface WhatsAppThread {
  contact: string;
  name: string | null;
  canReply: boolean;
  replyUntil: string | null;
  messages: WhatsAppMessage[];
}

export const WHATSAPP_INBOX_PATH = '/api/mobile/admin/phone/whatsapp';
/** Our line, for the screen's words before the website has answered. */
export const WHATSAPP_LINE_NUMBER = '441312877618';
/** WhatsApp's own limit for one text message. */
export const WHATSAPP_MAX_TEXT = 4096;

const KINDS = new Set<WhatsAppKind>(['text', 'image', 'audio', 'video', 'file', 'location', 'other']);
const STATUSES = new Set<WhatsAppStatus>(['received', 'submitted', 'delivered', 'read', 'rejected', 'undeliverable']);

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
const digits = (value: unknown): string | null => {
  const only = typeof value === 'string' ? value.replace(/\D/g, '') : '';
  return only.length >= 6 && only.length <= 15 ? only : null;
};
const kindOf = (value: unknown): WhatsAppKind => (KINDS.has(value as WhatsAppKind) ? value as WhatsAppKind : 'other');
const directionOf = (value: unknown): WhatsAppDirection => (value === 'outbound' ? 'outbound' : 'inbound');

function locationOf(value: unknown): WhatsAppLocation | null {
  const place = record(value);
  const lat = place?.lat;
  const lng = place?.lng;
  if (!place || typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)
    || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng, name: text(place.name), address: text(place.address) };
}

/** Only a path on our own server: the image loader sends it the admin token. */
function mediaPathOf(value: unknown): string | null {
  const path = text(value);
  return path && path.startsWith('/') && !path.startsWith('//') && !/\s/.test(path) ? path : null;
}

export function normalizeWhatsAppInbox(raw: unknown): WhatsAppInbox {
  const body = record(raw);
  const conversations: WhatsAppConversation[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(body?.conversations) ? body.conversations : []) {
    const row = record(item);
    const contact = digits(row?.contact);
    if (!row || !contact || seen.has(contact)) continue;
    seen.add(contact);
    conversations.push({
      contact,
      name: text(row.name),
      lastText: text(row.lastText),
      lastKind: kindOf(row.lastKind),
      lastDirection: directionOf(row.lastDirection),
      lastAt: text(row.lastAt),
      unread: count(row.unread),
      canReply: row.canReply === true,
      replyUntil: text(row.replyUntil),
    });
  }
  return { number: digits(body?.number), unread: count(body?.unread), conversations };
}

export function normalizeWhatsAppMessage(raw: unknown): WhatsAppMessage | null {
  const item = record(raw);
  const id = text(item?.id);
  const at = text(item?.at);
  if (!item || !id || !at) return null;
  const direction = directionOf(item.direction);
  const status = STATUSES.has(item.status as WhatsAppStatus) ? item.status as WhatsAppStatus
    : direction === 'inbound' ? 'received' : 'submitted';
  return {
    id,
    direction,
    kind: kindOf(item.kind),
    text: text(item.text),
    location: locationOf(item.location),
    mediaPath: mediaPathOf(item.mediaPath),
    status,
    error: text(item.error),
    sentBy: text(item.sentBy),
    at,
  };
}

/** One customer's messages, oldest first; null when the answer is not a chat at all. */
export function normalizeWhatsAppThread(raw: unknown, fallbackContact: string): WhatsAppThread | null {
  const body = record(raw);
  const contact = digits(body?.contact) ?? digits(fallbackContact);
  if (!body || !contact) return null;
  const messages: WhatsAppMessage[] = [];
  for (const item of Array.isArray(body.messages) ? body.messages : []) {
    const message = normalizeWhatsAppMessage(item);
    if (message) messages.push(message);
  }
  return {
    contact,
    name: text(body.name),
    canReply: body.canReply === true,
    replyUntil: text(body.replyUntil),
    messages: mergeWhatsAppMessages([], messages),
  };
}

/** The message the website saved after a reply was sent. */
export function normalizeWhatsAppSent(raw: unknown): WhatsAppMessage | null {
  return normalizeWhatsAppMessage(record(raw)?.message);
}

/** Adds messages to a thread once each (the newer copy wins, e.g. its status), oldest first. */
export function mergeWhatsAppMessages(current: readonly WhatsAppMessage[], incoming: readonly WhatsAppMessage[]): WhatsAppMessage[] {
  const byId = new Map<string, WhatsAppMessage>();
  for (const message of current) byId.set(message.id, message);
  for (const message of incoming) byId.set(message.id, message);
  const time = (message: WhatsAppMessage) => Date.parse(message.at) || 0;
  return Array.from(byId.values()).sort((a, b) => time(a) - time(b));
}

export function whatsAppThreadPath(contact: string): string {
  return `${WHATSAPP_INBOX_PATH}/${encodeURIComponent(contact.replace(/\D/g, ''))}`;
}

/** A push from the website: { type: 'whatsapp_message', contact: '447700900001' } → the customer to open. */
export function parseWhatsAppNotification(data: unknown): string | null {
  const body = record(data);
  return body?.type === 'whatsapp_message' ? digits(body.contact) : null;
}

/** UK numbers the way people read them ("07700 900001"); any other country as +digits. */
export function formatWhatsAppContact(contact: string): string {
  const only = contact.replace(/\D/g, '');
  if (!only) return contact;
  const uk = formatLineNumber(only);
  return uk !== only ? uk : `+${only}`;
}

export function whatsAppContactName(chat: { contact: string; name: string | null }): string {
  return chat.name ?? formatWhatsAppContact(chat.contact);
}

const KIND_LABEL: Partial<Record<WhatsAppKind, string>> = {
  image: 'Photo',
  audio: 'Voice note',
  video: 'Video',
  file: 'File',
  location: 'Location',
};

/** One line under a chat in the list: "Photo", "Voice note", "Location: Tesco car park", or the words. */
export function whatsAppPreview(chat: { lastKind: WhatsAppKind; lastText: string | null; lastDirection: WhatsAppDirection }): string {
  const words = chat.lastText ? chat.lastText.replace(/\s+/g, ' ').trim() : '';
  const label = KIND_LABEL[chat.lastKind];
  const body = label ? (words ? `${label}: ${words}` : label) : words || 'Message';
  return chat.lastDirection === 'outbound' ? `You: ${body}` : body;
}

/** What a message the app cannot show (a voice note, video, file, or a photo or place that did not come through) says instead. */
export function whatsAppMediaNote(kind: WhatsAppKind): string {
  const label = KIND_LABEL[kind];
  return label ? `${label} (open on the website for now)` : 'A message this app cannot show yet (open on the website)';
}

/** "14:05" today, "16 Dec 14:05" before, in UK time. */
export function whatsAppTime(iso: string | null, now = new Date()): string {
  return iso ? callTime(iso, now) : '';
}

/** Under one of our replies: Sent, Delivered, Read, or Failed with the reason. */
export function whatsAppStatusLabel(message: Pick<WhatsAppMessage, 'direction' | 'status' | 'error'>): { text: string; failed: boolean } | null {
  if (message.direction !== 'outbound') return null;
  switch (message.status) {
    case 'delivered': return { text: 'Delivered', failed: false };
    case 'read': return { text: 'Read', failed: false };
    case 'rejected': return { text: `Failed: ${message.error ?? 'WhatsApp refused it'}`, failed: true };
    case 'undeliverable': return { text: `Failed: ${message.error ?? 'it could not be delivered'}`, failed: true };
    default: return { text: 'Sent', failed: false };
  }
}

/** WhatsApp lets us reply freely only within 24 h of the customer's last message. */
export function canReplyNow(chat: { canReply: boolean; replyUntil: string | null }, now = new Date()): boolean {
  if (!chat.canReply) return false;
  const until = chat.replyUntil ? Date.parse(chat.replyUntil) : Number.NaN;
  return Number.isNaN(until) || until > now.getTime();
}

export function replyWindowLabel(chat: { canReply: boolean; replyUntil: string | null }, now = new Date()): string {
  if (!canReplyNow(chat, now)) return 'Over 24 h since they last wrote: call them instead';
  const until = whatsAppTime(chat.replyUntil, now);
  return until ? `You can reply until ${until}` : 'You can reply';
}

/** Apple Maps at the place the customer shared. */
export function whatsAppMapsUrl(location: WhatsAppLocation): string {
  const label = location.name ?? location.address ?? 'Customer location';
  return `https://maps.apple.com/?ll=${location.lat},${location.lng}&q=${encodeURIComponent(label)}`;
}
