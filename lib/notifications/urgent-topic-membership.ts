import 'server-only';
import { and, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { adminPushTokens } from '@/lib/db/schema';
import { activeAdminPushSession } from '@/lib/notifications/admin-device-push';

/**
 * Membership of the `urgent_bookings` FCM topic follows the admin's device
 * registration. A raw Android FCM token joins when its device registers for
 * direct alerts. A token linked to an app device session leaves when that
 * registration is removed (sign-out, device removal, password change or
 * reset, suspension). Registrations of older builds that belong to no device
 * session can't be tied to a device, so only a suspension removes them.
 * Expo tokens never join the topic.
 */
export const URGENT_BOOKINGS_TOPIC = 'urgent_bookings';

function rawFcmTokens(tokens: readonly unknown[] | null | undefined): string[] {
  return [...new Set((tokens ?? []).filter((token): token is string => typeof token === 'string' && token.length > 0
    && !token.startsWith('ExponentPushToken[') && !token.startsWith('ExpoPushToken[')))];
}

/** Best effort after the commit; never throws. A token that is still
 * registered to an active administrator (the same device signing back in, or
 * a phone another admin uses) keeps its membership; a leftover registration of
 * a suspended or signed-out account does not. */
export async function releaseRemovedAdminPushTokens(tokens: readonly unknown[] | null | undefined): Promise<void> {
  const raw = rawFcmTokens(tokens);
  if (raw.length === 0) return;
  try {
    const { isFcmConfigured, unsubscribeTokensFromFcmTopic } = await import('@/lib/notifications/fcm');
    if (!isFcmConfigured()) return;
    const stillRegistered = await db.selectDistinct({ token: adminPushTokens.token }).from(adminPushTokens)
      .where(and(inArray(adminPushTokens.token, raw), activeAdminPushSession()));
    const kept = new Set(stillRegistered.map((row) => row.token));
    const removable = raw.filter((token) => !kept.has(token));
    if (removable.length === 0) return;
    const result = await unsubscribeTokensFromFcmTopic(removable, URGENT_BOOKINGS_TOPIC);
    if (result.error || result.failureCount > 0) {
      console.warn('[urgent-topic] topic removal incomplete', { failed: result.failureCount, error: result.error });
    }
  } catch (error) {
    console.warn('[urgent-topic] topic removal failed', error instanceof Error ? error.message : error);
  }
}

/** Best effort; never throws. Restores topic membership for a device that
 * registered its direct alert token, e.g. after signing back in. */
export async function joinUrgentBookingsTopic(token: string): Promise<void> {
  const raw = rawFcmTokens([token]);
  if (raw.length === 0) return;
  try {
    const { isFcmConfigured, subscribeTokensToFcmTopic } = await import('@/lib/notifications/fcm');
    if (!isFcmConfigured()) return;
    const result = await subscribeTokensToFcmTopic(raw, URGENT_BOOKINGS_TOPIC);
    if (result.error || result.failureCount > 0) {
      console.warn('[urgent-topic] topic join incomplete', { failed: result.failureCount, error: result.error });
    }
  } catch (error) {
    console.warn('[urgent-topic] topic join failed', error instanceof Error ? error.message : error);
  }
  // A sign-out, password change or suspension that ended this registration
  // while the join was in flight may have left the topic before the join
  // landed. Check again now that it has, and leave if it is no longer active.
  await releaseRemovedAdminPushTokens(raw);
}
