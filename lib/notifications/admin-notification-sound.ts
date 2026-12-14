/** Bundled by Assisted Chat's expo-notifications plugin in native iOS builds. */
export const ASSISTED_CHAT_IOS_NOTIFICATION_SOUND = 'assisted_notification.wav';

/**
 * Played when a customer shares their location through the link an admin sent.
 * The first Assisted Chat iOS build to bundle it is 1.0.25 (69). An older build
 * does not have the file, and iOS then plays its default sound.
 */
export const ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND = 'location_shared.wav';

/** Sounds an alert may ask for by name. Each one exists only in the iOS app. */
const IOS_ONLY_ALERT_SOUNDS = new Set<string>([ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND]);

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
