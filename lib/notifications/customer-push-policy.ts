import { createHash, randomUUID } from 'node:crypto';

export const CUSTOMER_PUSH_SOUND = 'tyre_rescue_chime.wav';
export const CUSTOMER_PUSH_SEND_LIMIT = 6;
export const CUSTOMER_PUSH_RECEIPT_LIMIT = 8;
export const CUSTOMER_PUSH_LEASE_SECONDS = 90;
export const CUSTOMER_PUSH_RECEIPT_DELAY_SECONDS = 60;

export interface CustomerPushInput {
  bookingId: string;
  status: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
  /** A stable domain-event ID, e.g. a chat message ID. Never a device token. */
  eventKey?: string;
}

export interface CustomerPushBooking {
  id: string;
  refNumber: string;
  userId: string | null;
  status?: string;
  driverId?: string | null;
  updatedAt?: Date | string | null;
}

export interface CustomerPushRecipient {
  id: string;
  token: string;
  platform?: string;
  userId?: string | null;
  notificationVersion?: number;
}

export interface CustomerExpoMessage {
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  sound: string;
  channelId: string;
  priority: 'high';
  ttl: number;
  expiration: number;
  collapseId: string;
  threadId: string;
  categoryId?: string;
  badge?: number;
  interruptionLevel?: 'active' | 'time-sensitive';
}

export const customerPushOutboxEnabled = () => process.env.CUSTOMER_PUSH_OUTBOX_ENABLED === 'true';
export const isCustomerExpoToken = (value: string) => /^(?:ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/.test(value);

export function customerPushLifetimeSeconds(status: string): number {
  if (status === 'driver_nearby' || status === 'arrived') return 120;
  if (status === 'message') return 600;
  if (status === 'completed' || status === 'cancelled') return 3600;
  return 600;
}

export function customerPushEventKey(input: CustomerPushInput, booking: CustomerPushBooking) {
  // Status transitions may legitimately recur after reassignment/backtracking.
  // updatedAt distinguishes those events; explicit IDs distinguish chat messages.
  const fallback = input.status === 'message' ? randomUUID()
    : `${booking.driverId ?? ''}:${booking.updatedAt ? new Date(booking.updatedAt).toISOString() : 'initial'}`;
  return createHash('sha256').update(`${booking.id}:${input.status}:${input.eventKey ?? fallback}`).digest('hex');
}

export function customerPushCopy(status: string, ref: string) {
  switch (status) {
    case 'paid': case 'deposit_paid': return { title: 'Payment received', body: `Booking ${ref} is confirmed. We will update you when a driver is assigned.` };
    case 'driver_assigned': return { title: 'Driver assigned', body: `Your Tyre Rescue driver has been assigned for booking ${ref}.` };
    case 'en_route': return { title: 'Driver on the way', body: `Your driver is heading to your location for booking ${ref}.` };
    case 'driver_nearby': return { title: 'Your driver is nearby', body: `Your Tyre Rescue driver is close to your location for booking ${ref}.` };
    case 'arrived': return { title: 'Driver arrived', body: `Your driver has arrived for booking ${ref}.` };
    case 'in_progress': return { title: 'Work started', body: `Work is now in progress for booking ${ref}.` };
    case 'completed': return { title: 'Job completed', body: `Booking ${ref} has been completed. Your service report is ready to view.` };
    case 'cancelled': return { title: 'Booking cancelled', body: `Booking ${ref} has been cancelled.` };
    case 'message': return { title: 'Message from Tyre Rescue', body: 'You have a new message about your booking.' };
    default: return { title: 'Booking updated', body: `Booking ${ref} status changed to ${status.replace(/_/g, ' ')}.` };
  }
}

/** Persist only routing/evidence fields, never arbitrary credentials or private chat text. */
export function customerPushData(input: CustomerPushInput): Record<string, string> {
  const data: Record<string, string> = {};
  for (const key of ['conversationId', 'driverId', 'driverLocationAt']) {
    const value = input.data?.[key];
    if (typeof value === 'string' && value.length <= 100) data[key] = value;
  }
  return data;
}

export function buildCustomerPushMessage(input: CustomerPushInput, booking: CustomerPushBooking,
  recipient: CustomerPushRecipient, eventKey: string, expiresAt: number, now = Date.now()): CustomerExpoMessage | null {
  const ttl = Math.floor((expiresAt - now) / 1000);
  if (ttl <= 0 || !isCustomerExpoToken(recipient.token)) return null;
  const v1 = recipient.notificationVersion === 1;
  const ref = encodeURIComponent(booking.refNumber);
  const routing = customerPushData(input);
  const chat = input.status === 'message';
  const completed = input.status === 'completed';
  const url = chat && routing.conversationId
    ? `tyrerescue://chat?conversationId=${encodeURIComponent(routing.conversationId)}&ref=${ref}`
    : v1 && completed ? `tyrerescue://service-report?ref=${ref}` : `tyrerescue://track?ref=${ref}`;
  const copy = customerPushCopy(input.status, booking.refNumber);
  return {
    to: recipient.token, title: input.title ?? copy.title, body: input.body ?? copy.body,
    // Clients advertise the bundled sound/category version. Old installations
    // retain the system sound and their existing tracking destination.
    sound: v1 && recipient.platform === 'ios' ? CUSTOMER_PUSH_SOUND : 'default',
    channelId: 'booking_updates', priority: 'high', ttl, expiration: Math.floor(expiresAt / 1000),
    collapseId: eventKey, threadId: booking.refNumber,
    ...(v1 ? {
      categoryId: chat ? 'customer_chat_messages' : completed ? 'customer_service_complete' : 'customer_booking_updates',
      interruptionLevel: input.status === 'driver_nearby' || input.status === 'arrived' ? 'time-sensitive' as const : 'active' as const,
    } : {}),
    data: { ...routing, type: chat ? 'customer_chat_message' : 'booking_update', bookingId: booking.id,
      ref: booking.refNumber, refNumber: booking.refNumber, status: input.status, url,
      ...(v1 ? { notificationVersion: 1, recipientCustomerId: recipient.userId ?? null } : {}) },
  };
}

/** The backoff is bounded; an expired notification is never made fresh again. */
export function customerPushRetryDelaySeconds(attempt: number): number {
  return Math.min(1800, 30 * 2 ** Math.min(6, Math.max(0, attempt - 1)));
}

export function customerPushStatusCurrent(status: string, current: string, expectedDriverId: string | null, currentDriverId: string | null) {
  if (status === 'message') return true;
  if (expectedDriverId !== currentDriverId && ['driver_assigned', 'en_route', 'driver_nearby', 'arrived', 'in_progress'].includes(status)) return false;
  if (status === 'driver_nearby') return current === 'en_route';
  return status === current || (status === 'deposit_paid' && current === 'paid');
}
