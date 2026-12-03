import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

/**
 * Customer data cached by the operator screens (names, phones, addresses,
 * payment links, unsent chat). It must not outlive the admin who signed out,
 * and must not be shown to the next admin who signs in on the same phone.
 * Settings that are already scoped per user (workspace choice, preferences,
 * app lock) and diagnostics are kept.
 */
export const SIGNED_OUT_WIPE_KEY_PREFIXES = [
  'assistedChat.recentCustomers.',
  'assistedChat.todayBookings.',
  'assistedChat.draft.',
  'assistedChat.outbox.',
  'assistedChat.durableOutbox.',
  'assistedChat.lastSeenCustomerBooking.',
  'assistedChat.pendingOpenBookings.',
  'assistedChat.dismissedUrgentBookingId.',
] as const;

export function isSignedOutWipeKey(key: string): boolean {
  return SIGNED_OUT_WIPE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

async function wipeStorageKeys(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  const doomed = keys.filter(isSignedOutWipeKey);
  if (doomed.length) await AsyncStorage.multiRemove(doomed);
}

async function wipeChatOutboxFiles(): Promise<void> {
  if (Platform.OS === 'web') return;
  const fs = await import('expo-file-system/legacy');
  if (!fs.documentDirectory) return;
  await fs.deleteAsync(`${fs.documentDirectory}chat-outbox/`, { idempotent: true });
}

async function wipeUrgentWatcherAuth(): Promise<void> {
  // The Android watcher keeps its own copy of the bearer token for background
  // polling; remote sign-out paths previously left it behind.
  const watcher = await import('./urgent-watcher');
  await watcher.clearUrgentWatcherAuth();
  await watcher.stopUrgentWatcher();
}

/** Best effort: each part runs even if another fails. */
export async function wipeSignedOutLocalData(): Promise<void> {
  await Promise.allSettled([wipeStorageKeys(), wipeChatOutboxFiles(), wipeUrgentWatcherAuth()]);
}
