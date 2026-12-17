/**
 * Who a chat thread is with, and who wrote each message, so the hub never
 * shows a driver thread as a customer one (or the other way round).
 *
 * Channels (server): customer_admin = the customer and staff; customer_driver
 * = the customer and the assigned driver, staff can read and post;
 * admin_driver = one driver and staff (about a job, or a direct chat with no
 * booking). The customer never sees an admin_driver thread, and a driver never
 * sees a customer_admin thread.
 */

export type ChatChannel = 'customer_admin' | 'customer_driver' | 'admin_driver';
export type ChatRole = 'customer' | 'admin' | 'driver';

/** customer = customer ↔ staff, customer_driver = customer ↔ driver, driver = driver ↔ staff. */
export type ChatThreadKind = 'customer' | 'customer_driver' | 'driver';
/** The inbox groups threads by the outside party: customers or drivers. */
export type ChatThreadGroup = 'customers' | 'drivers';
/** Who wrote a message, as the admin should read it. An internal note is its own kind. */
export type ChatSenderParty = 'customer' | 'driver' | 'admin' | 'note';

export interface ChatThreadIdentity {
  channel: ChatChannel;
  scope?: 'booking' | 'direct_driver';
  bookingId: string | null;
  bookingRef: string | null;
  customerName: string | null;
  driverName: string | null;
}

export function chatThreadKind(thread: Pick<ChatThreadIdentity, 'channel'>): ChatThreadKind {
  if (thread.channel === 'admin_driver') return 'driver';
  if (thread.channel === 'customer_driver') return 'customer_driver';
  return 'customer';
}

export function chatThreadGroup(thread: Pick<ChatThreadIdentity, 'channel'>): ChatThreadGroup {
  return chatThreadKind(thread) === 'driver' ? 'drivers' : 'customers';
}

/** A private driver chat with no booking behind it. */
export function isDirectDriverThread(thread: Pick<ChatThreadIdentity, 'channel' | 'scope' | 'bookingId'>): boolean {
  return thread.channel === 'admin_driver' && (thread.scope === 'direct_driver' || !thread.bookingId);
}

function clean(value: string | null | undefined): string {
  return (value ?? '').trim();
}

/** The booking reference to show, or null for a direct chat or a missing ref. */
export function chatThreadBookingRef(thread: ChatThreadIdentity): string | null {
  if (isDirectDriverThread(thread)) return null;
  const ref = clean(thread.bookingRef).replace(/^#/, '');
  return ref ? `#${ref}` : null;
}

/** The thread's name is always the outside party: the driver for a driver chat, otherwise the customer. */
export function chatThreadTitle(thread: ChatThreadIdentity): string {
  if (chatThreadKind(thread) === 'driver') return clean(thread.driverName) || 'Driver';
  return clean(thread.customerName) || 'Customer';
}

export const CHAT_THREAD_KIND_LABEL: Record<ChatThreadKind, string> = {
  customer: 'Customer chat',
  customer_driver: 'Customer & driver',
  driver: 'Driver chat',
};

/** One short line under the title: what kind of chat it is, and with whom. */
export function chatThreadContext(thread: ChatThreadIdentity): string {
  const kind = chatThreadKind(thread);
  const ref = chatThreadBookingRef(thread);
  if (kind === 'driver') {
    if (isDirectDriverThread(thread)) return 'Driver chat · private';
    return ref ? `Driver chat · job ${ref}` : 'Driver chat · job';
  }
  if (kind === 'customer_driver') {
    const driver = clean(thread.driverName);
    const base = driver ? `Customer & driver ${driver}` : 'Customer & driver';
    return ref ? `${base} · ${ref}` : base;
  }
  return ref ? `Customer chat · ${ref}` : 'Customer chat';
}

/** The open thread's header line. The booking reference has its own row, so it is not repeated here. */
export function chatThreadHeaderSubtitle(thread: ChatThreadIdentity): string {
  const kind = chatThreadKind(thread);
  if (kind === 'driver') return isDirectDriverThread(thread) ? 'Driver chat · private' : 'Driver chat · about this job';
  if (kind === 'customer_driver') {
    const driver = clean(thread.driverName);
    return driver ? `Customer & driver ${driver}` : 'Customer & driver';
  }
  return 'Customer chat';
}

/** What the composer says it is writing to, so the admin never posts to the wrong party. */
export function chatComposerPlaceholder(thread: Pick<ChatThreadIdentity, 'channel'>): string {
  switch (chatThreadKind(thread)) {
    case 'driver': return 'Message the driver...';
    case 'customer_driver': return 'Message the customer and the driver...';
    default: return 'Message the customer...';
  }
}

/** Who can read what the admin sends in this thread (shown above the messages). */
export function chatThreadAudience(thread: Pick<ChatThreadIdentity, 'channel'>): string {
  switch (chatThreadKind(thread)) {
    case 'driver': return 'Only staff and this driver see this chat. The customer never sees it.';
    case 'customer_driver': return 'The customer and the driver both see this chat, and anything you send here.';
    default: return 'Only staff and this customer see this chat. Drivers never see it.';
  }
}

export function chatSenderParty(message: { senderRole: ChatRole | string; messageType?: string | null }): ChatSenderParty {
  if (message.messageType === 'admin_note') return 'note';
  if (message.senderRole === 'customer') return 'customer';
  if (message.senderRole === 'driver') return 'driver';
  return 'admin';
}

const ROLE_WORD: Record<Exclude<ChatSenderParty, 'note'>, string> = {
  customer: 'Customer',
  driver: 'Driver',
  admin: 'Admin',
};

/** "Customer · Sarah", "Driver · Hassan", "Admin" or "Internal note". A name equal to the role is not repeated. */
export function chatSenderLabel(message: { senderRole: ChatRole | string; senderName?: string | null; messageType?: string | null }): string {
  const party = chatSenderParty(message);
  if (party === 'note') return 'Internal note · staff only';
  const word = ROLE_WORD[party];
  const name = clean(message.senderName);
  if (!name || name.toLocaleLowerCase() === word.toLocaleLowerCase() || name.toLocaleLowerCase() === String(message.senderRole).toLocaleLowerCase()) {
    return word;
  }
  return `${word} · ${name}`;
}

/** The list preview's prefix, so the admin can tell who spoke last. */
export function chatPreviewPrefix(role: ChatRole | null | undefined, kind: ChatThreadKind): string {
  if (role === 'admin') return 'You: ';
  // In a customer & driver thread two outside parties speak, so name the one who did.
  if (kind === 'customer_driver') {
    if (role === 'customer') return 'Customer: ';
    if (role === 'driver') return 'Driver: ';
  }
  return '';
}

export interface ChatThreadSection<T> {
  key: ChatThreadGroup;
  title: string;
  unread: number;
  items: T[];
}

/** Customers first, then drivers; each keeps the server's newest-first order. Empty groups are left out. */
export function groupChatThreads<T extends Pick<ChatThreadIdentity, 'channel'> & { unreadCount?: number }>(
  threads: T[],
): ChatThreadSection<T>[] {
  const sections: ChatThreadSection<T>[] = [
    { key: 'customers', title: 'Customers', unread: 0, items: [] },
    { key: 'drivers', title: 'Drivers', unread: 0, items: [] },
  ];
  for (const thread of threads) {
    const section = sections[chatThreadGroup(thread) === 'customers' ? 0 : 1];
    section.items.push(thread);
    section.unread += Math.max(0, thread.unreadCount ?? 0);
  }
  return sections.filter((section) => section.items.length > 0);
}

// Joining script (Arabic and the like): two initials would join into a word, so one is shown.
const JOINING_SCRIPT = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;

/**
 * Up to two initials from the words that start with a letter, taken as whole
 * code points so an emoji or a surrogate pair is never split. Empty when no
 * word starts with a letter (the avatar then shows the kind icon).
 */
export function partyInitials(name: string): string {
  const letters = name.trim().split(/\s+/)
    .map((part) => Array.from(part)[0] ?? '')
    .filter((first) => /\p{L}/u.test(first));
  if (letters.length === 0) return '';
  if (JOINING_SCRIPT.test(letters[0])) return letters[0];
  return letters.slice(0, 2).join('').toLocaleUpperCase();
}
