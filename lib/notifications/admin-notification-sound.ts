/** Bundled by Assisted Chat's expo-notifications plugin in native iOS builds. */
export const ASSISTED_CHAT_IOS_NOTIFICATION_SOUND = 'assisted_notification.wav';

/**
 * Played when a customer shares their location through the link an admin sent.
 * The first Assisted Chat iOS build to bundle it is 1.0.25 (69). An older build
 * does not have the file, and iOS then plays its default sound.
 */
export const ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND = 'location_shared.wav';

/**
 * Played when a customer's price waits for staff to confirm it (sound 3 of the
 * ten the owner heard on 2026-12-15). First bundled in Assisted Chat 1.0.28;
 * an older build plays the iOS default sound.
 */
export const ASSISTED_CHAT_IOS_PRICE_CONFIRM_SOUND = 'price_confirm.wav';

/** Sounds an alert may ask for by name. Each one exists only in the iOS app. */
const IOS_ONLY_ALERT_SOUNDS = new Set<string>([ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND, ASSISTED_CHAT_IOS_PRICE_CONFIRM_SOUND]);

export function resolveAdminNotificationSound(
  platform: string | null | undefined,
  sound?: string | null,
): string | null {
  // An explicitly silent notification must stay silent on either platform.
  if (sound === null) return null;
  const iosOnly = Boolean(sound && IOS_ONLY_ALERT_SOUNDS.has(sound));
  if (platform === 'ios') return iosOnly ? sound! : ASSISTED_CHAT_IOS_NOTIFICATION_SOUND;
  // Android has no copy of an iOS-only sound.
  return iosOnly ? 'default' : sound ?? 'default';
}
