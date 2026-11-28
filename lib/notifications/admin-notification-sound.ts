/** Bundled by Assisted Chat's expo-notifications plugin in native iOS builds. */
export const ASSISTED_CHAT_IOS_NOTIFICATION_SOUND = 'assisted_notification.wav';

export function resolveAdminNotificationSound(
  platform: string | null | undefined,
  sound?: string | null,
): string | null {
  // An explicitly silent notification must stay silent on either platform.
  if (sound === null) return null;
  return platform === 'ios' ? ASSISTED_CHAT_IOS_NOTIFICATION_SOUND : sound ?? 'default';
}
