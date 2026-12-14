import { describe, expect, it } from 'vitest';
import {
  ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND,
  ASSISTED_CHAT_IOS_NOTIFICATION_SOUND,
  resolveAdminNotificationSound,
} from '@/lib/notifications/admin-notification-sound';

describe('the sound a staff phone plays', () => {
  it('plays the Assisted Chat sound on an iPhone for any alert without a sound of its own', () => {
    expect(resolveAdminNotificationSound('ios')).toBe(ASSISTED_CHAT_IOS_NOTIFICATION_SOUND);
    expect(resolveAdminNotificationSound('ios', 'default')).toBe(ASSISTED_CHAT_IOS_NOTIFICATION_SOUND);
    expect(resolveAdminNotificationSound('ios', 'urgent_booking.mp3')).toBe(ASSISTED_CHAT_IOS_NOTIFICATION_SOUND);
  });

  it('plays the location sound on an iPhone when a customer shares their location', () => {
    expect(ASSISTED_CHAT_IOS_LOCATION_SHARED_SOUND).toBe('location_shared.wav');
    expect(resolveAdminNotificationSound('ios', 'location_shared.wav')).toBe('location_shared.wav');
  });

  it('never asks Android for a sound only the iPhone app has', () => {
    expect(resolveAdminNotificationSound('android', 'location_shared.wav')).toBe('default');
    expect(resolveAdminNotificationSound('android', 'urgent_booking.mp3')).toBe('urgent_booking.mp3');
    expect(resolveAdminNotificationSound('android')).toBe('default');
  });

  it('keeps a silent alert silent everywhere', () => {
    expect(resolveAdminNotificationSound('ios', null)).toBeNull();
    expect(resolveAdminNotificationSound('android', null)).toBeNull();
  });
});
