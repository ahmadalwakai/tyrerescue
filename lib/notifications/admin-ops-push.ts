import { after } from 'next/server';
import { ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND, ASSISTED_CHAT_IOS_PRICE_CONFIRM_SOUND } from './admin-notification-sound';
import { sendAdminExpoPushWithResult, type ExpoPushSendResult } from './expo-admin-push';

/**
 * Operational alerts, sent to the staff iPhones.
 *
 * An admin notification is saved to the inbox on the admin site and pushed to
 * browsers that have push turned on. None has, and the inbox is rarely opened,
 * so an alert sent only that way is not seen by anyone. The staff phones do
 * receive pushes, through the relay the booking alerts use. The few alerts
 * that ask someone to act (a scheduled job failed, the daily stock check, a
 * booking whose tyres did not come off stock, a customer who has just shared
 * their location, a customer's price waiting to be confirmed, money taken for
 * a cancelled booking, a job completed with no payment recorded, a phone call
 * nobody answered and the voicemail it left, a staff edit refused because the
 * customer chose another service on their link) go there as well.
 *
 * The released Assisted Chat app shows a push of a type it does not know as an
 * ordinary banner, and a tap on it just opens the app.
 */

/** The relay keeps trying a phone that is off or out of signal for this long. */
const OPS_PUSH_TTL_SECONDS = 6 * 60 * 60;
const MAX_TITLE_LENGTH = 80;
/** A lock screen shows about four lines; the rest is in the admin inbox. */
const MAX_BODY_LENGTH = 320;

export type AdminOpsPushKind =
  | 'cron_failed' | 'stock_watchdog' | 'booking_stock_alert'
  | 'location_shared' | 'customer_tyre_size' | 'customer_paying' | 'customer_needs_price'
  | 'payment_needs_review' | 'job_completed_unpaid'
  | 'price_needs_confirm' | 'price_confirm_reminder'
  | 'phone_missed' | 'phone_voicemail'
  | 'customer_service_choice'
  | 'whatsapp_message';

/** An alert kind with a sound of its own, so staff know what it is without looking. */
const KIND_SOUNDS: Partial<Record<AdminOpsPushKind, string>> = {
  location_shared: ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND,
  // The second answer from the same customer link.
  customer_tyre_size: ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND,
  // The price step after it.
  customer_paying: ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND,
  customer_needs_price: ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND,
  // A price for staff to confirm before the customer sees it.
  price_needs_confirm: ASSISTED_CHAT_IOS_PRICE_CONFIRM_SOUND,
  price_confirm_reminder: ASSISTED_CHAT_IOS_PRICE_CONFIRM_SOUND,
};

export interface AdminOpsPushInput {
  kind: AdminOpsPushKind;
  title: string;
  body: string;
  /** No sound: for an alert that can fire at any hour and can wait until someone looks. */
  silent?: boolean;
  /** Extra values for the push data. Strings only. */
  data?: Record<string, string>;
  /** Only these admins' phones; every staff iPhone when left out. */
  recipientUserIds?: string[];
}

/** Best effort: never throws. Reports what the relay accepted. */
export async function sendAdminOpsPush(input: AdminOpsPushInput): Promise<ExpoPushSendResult> {
  try {
    const result = await sendAdminExpoPushWithResult({
      title: clip(input.title, MAX_TITLE_LENGTH),
      body: clip(input.body, MAX_BODY_LENGTH),
      data: { ...input.data, type: input.kind },
      platforms: ['ios'],
      channelId: 'booking_updates',
      ttl: OPS_PUSH_TTL_SECONDS,
      ...(input.silent ? { sound: null } : KIND_SOUNDS[input.kind] ? { sound: KIND_SOUNDS[input.kind] } : {}),
      ...(input.recipientUserIds ? { recipientUserIds: input.recipientUserIds } : {}),
    });
    // The relay is silent when no phone is signed in. An alert that reached
    // nobody must at least leave a line in the logs.
    if (result.accepted === 0) {
      console.warn('[admin-ops-push] no phone accepted the alert', { kind: input.kind, failed: result.failed });
    }
    return result;
  } catch {
    console.error('[admin-ops-push] send failed', { kind: input.kind });
    return { accepted: 0, failed: 0, unavailable: true };
  }
}

/**
 * Send without making the caller wait. Inside a request the platform is asked
 * to keep the function alive until the push has gone; outside one (a script, a
 * test) the push is simply started.
 */
export function sendAdminOpsPushInBackground(input: AdminOpsPushInput): void {
  try {
    after(() => sendAdminOpsPush(input).then(() => undefined));
  } catch {
    // Not in a request scope.
    void sendAdminOpsPush(input);
  }
}

/** Counted in whole characters, so an emoji is never cut in half. */
function clip(text: string, max: number): string {
  const characters = [...text.replace(/\s+/g, ' ').trim()];
  if (characters.length <= max) return characters.join('');
  return `${characters.slice(0, max - 1).join('').trimEnd()}…`;
}
