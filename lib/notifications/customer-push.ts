import { and, eq, or, sql } from 'drizzle-orm';
import { after } from 'next/server';
import { customerLiveActivitiesConfigured } from '@/lib/live-activities/apns';
import { dispatchCustomerLiveActivity } from '@/lib/live-activities/dispatch';
import { db } from '@/lib/db';
import { bookings, customerPushSubscriptions, customerPushTokens } from '@/lib/db/schema';
import { buildCustomerPushMessage, customerPushEventKey, customerPushLifetimeSeconds, customerPushOutboxEnabled,
  isCustomerExpoToken, type CustomerPushBooking, type CustomerPushInput } from './customer-push-policy';
import { sendCustomerExpoMessages } from './customer-push-transport';
import { enqueueCustomerPush } from './customer-push-store';
import { dispatchCustomerPushOutbox } from './customer-push-dispatch';

async function getBookingForPush(bookingId: string): Promise<CustomerPushBooking | null> {
  const [booking] = await db.select({ id: bookings.id, refNumber: bookings.refNumber, userId: bookings.userId,
    status: bookings.status, driverId: bookings.driverId, updatedAt: bookings.updatedAt })
    .from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  return booking ?? null;
}

async function getCustomerTokens(booking: CustomerPushBooking) {
  const filters = [and(eq(customerPushSubscriptions.bookingId, booking.id),
    or(sql`${customerPushSubscriptions.ownerUserId} = ${customerPushTokens.userId}`,
      and(sql`${customerPushTokens.userId} IS NULL`, sql`${customerPushSubscriptions.ownerUserId} IS NULL`)))];
  if (booking.userId) filters.push(eq(customerPushTokens.userId, booking.userId));
  const rows = await db.select({ id: customerPushTokens.id, token: customerPushTokens.token,
    userId: customerPushTokens.userId, platform: customerPushTokens.platform,
    // Direct compatibility mode must work before migration 0041 is applied.
    notificationVersion: sql<number>`0`,
  }).from(customerPushTokens)
    .leftJoin(customerPushSubscriptions, eq(customerPushSubscriptions.pushTokenId, customerPushTokens.id))
    .where(and(eq(customerPushTokens.isActive, true), or(...filters),
      sql`(${customerPushTokens.userId} IS NULL OR EXISTS (SELECT 1 FROM users u
        WHERE u.id = ${customerPushTokens.userId} AND u.role = 'customer' AND u.customer_suspended_at IS NULL
          AND u.customer_session_version = COALESCE(${customerPushTokens.customerSessionVersion}, 0)))`,
      sql`(${booking.userId}::uuid IS NULL OR EXISTS (SELECT 1 FROM users owner
        WHERE owner.id = ${booking.userId}::uuid AND owner.role = 'customer' AND owner.customer_suspended_at IS NULL))`,
    ));
  const seen = new Set<string>();
  return rows.filter(row => {
    if (!isCustomerExpoToken(row.token) || seen.has(row.token)) return false;
    seen.add(row.token); return true;
  });
}

export async function notifyCustomerChatMessage(input: { bookingId: string; conversationId: string; eventKey?: string }): Promise<boolean> {
  return notifyCustomerBookingStatus({ bookingId: input.bookingId, status: 'message', eventKey: input.eventKey,
    data: { conversationId: input.conversationId } });
}

/** True means queued durably or accepted by Expo, never delivered/read by a person. */
export async function notifyCustomerBookingStatus(input: CustomerPushInput): Promise<boolean> {
  try {
    if (input.status !== 'message' && customerLiveActivitiesConfigured()) {
      try { after(() => dispatchCustomerLiveActivity(input.bookingId)); }
      catch { console.error('[customer-live-activity] immediate refresh unavailable'); }
    }
    const booking = await getBookingForPush(input.bookingId);
    if (!booking) return false;
    const eventKey = customerPushEventKey(input, booking);
    if (customerPushOutboxEnabled()) {
      const queued = await enqueueCustomerPush(input, eventKey);
      if (queued) {
        try { after(async () => {
          try { await dispatchCustomerPushOutbox(eventKey); }
          catch { console.error('[customer-push] immediate dispatch deferred to cron'); }
        }); } catch { /* The durable cron worker will recover this event. */ }
      }
      return queued;
    }
    const tokens = await getCustomerTokens(booking);
    const expiresAt = Date.now() + customerPushLifetimeSeconds(input.status) * 1000;
    const messages = tokens.map(token => buildCustomerPushMessage(input, booking, token, eventKey, expiresAt));
    const eligible = tokens.flatMap((token, index) => messages[index] ? [{ token, message: messages[index]! }] : []);
    const results = await sendCustomerExpoMessages(eligible.map(item => item.message));
    for (let index = 0; index < results.length; index++) {
      const result = results[index];
      if ('code' in result) console.error('[customer-push] relay rejected or unavailable', { code: result.code });
      if ('code' in result && result.code === 'DeviceNotRegistered') {
        const token = eligible[index].token;
        try {
          await db.update(customerPushTokens).set({ isActive: false, updatedAt: new Date() }).where(and(
            eq(customerPushTokens.id, token.id), eq(customerPushTokens.token, token.token),
            sql`${customerPushTokens.userId} IS NOT DISTINCT FROM ${token.userId ?? null}::uuid`,
          ));
        } catch { console.error('[customer-push] stale device cleanup unavailable'); }
      }
    }
    return results.some(result => result.state === 'accepted');
  } catch {
    console.error('[customer-push] notification unavailable');
    return false;
  }
}
