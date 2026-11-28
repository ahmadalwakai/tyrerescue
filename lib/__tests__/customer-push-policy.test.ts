import { describe, expect, it } from 'vitest';
import { buildCustomerPushMessage, customerPushEventKey, customerPushLifetimeSeconds, customerPushStatusCurrent } from '../notifications/customer-push-policy';

const booking = { id: 'booking-a', refNumber: 'TR-A', userId: 'owner-a', driverId: 'driver-a', updatedAt: '2026-10-31T12:00:00Z' };
const recipient = { id: 'device-a', token: 'ExpoPushToken[test_a]', platform: 'ios', userId: 'owner-a', notificationVersion: 1 };
const now = Date.parse('2026-10-31T12:00:00Z');
const message = (status: string, version = 1) => buildCustomerPushMessage({ bookingId: booking.id, status,
  data: { ref: 'attacker', notificationVersion: 7, token: 'never-send', conversationId: 'conversation-a' } }, booking,
{ ...recipient, notificationVersion: version }, 'event-a', now + 120_000, now)!;

describe('customer notification version and freshness policy', () => {
  it('keeps the old app system sound and tracking destination', () => {
    expect(message('completed', 0)).toMatchObject({ sound: 'default', data: { url: 'tyrerescue://track?ref=TR-A' } });
    expect(message('completed', 0).categoryId).toBeUndefined();
  });
  it('uses the approved bundled sound and correct versioned routes/categories', () => {
    expect(message('completed')).toMatchObject({ sound: 'tyre_rescue_chime.wav', categoryId: 'customer_service_complete',
      threadId: 'TR-A', data: { notificationVersion: 1, recipientCustomerId: 'owner-a', bookingId: 'booking-a', ref: 'TR-A', refNumber: 'TR-A', url: 'tyrerescue://service-report?ref=TR-A' } });
    expect(message('message')).toMatchObject({ categoryId: 'customer_chat_messages', data: { type: 'customer_chat_message', url: 'tyrerescue://chat?conversationId=conversation-a&ref=TR-A' } });
    expect(message('message').data.token).toBeUndefined();
  });
  it.each(['paid', 'driver_assigned', 'en_route', 'in_progress', 'completed', 'cancelled', 'message'])('never labels %s time-sensitive', status => {
    expect(message(status).interruptionLevel).toBe('active');
  });
  it.each(['driver_nearby', 'arrived'])('uses a two-minute lifetime and time-sensitive category only for %s', status => {
    expect(message(status)).toMatchObject({ interruptionLevel: 'time-sensitive', ttl: 120 });
    expect(customerPushLifetimeSeconds(status)).toBe(120);
  });
  it('drops expired events instead of resetting their provider TTL', () => {
    expect(buildCustomerPushMessage({ bookingId: booking.id, status: 'arrived' }, booking, recipient, 'e', now, now)).toBeNull();
    expect(buildCustomerPushMessage({ bookingId: booking.id, status: 'arrived' }, booking, recipient, 'e', now + 3_000, now)?.ttl).toBe(3);
  });
  it('deduplicates an event but permits a later legitimate transition', () => {
    const input = { bookingId: booking.id, status: 'driver_assigned' };
    expect(customerPushEventKey(input, booking)).toBe(customerPushEventKey(input, booking));
    expect(customerPushEventKey(input, booking)).not.toBe(customerPushEventKey(input, { ...booking, updatedAt: '2026-10-31T13:00:00Z' }));
    expect(customerPushEventKey({ ...input, eventKey: 'event-1' }, booking)).toBe(customerPushEventKey({ ...input, eventKey: 'event-1' }, { ...booking, updatedAt: '2026-10-31T13:00:00Z' }));
  });
  it('rejects obsolete state and reassigned driver updates', () => {
    expect(customerPushStatusCurrent('driver_nearby', 'arrived', 'a', 'a')).toBe(false);
    expect(customerPushStatusCurrent('en_route', 'en_route', 'a', 'b')).toBe(false);
    expect(customerPushStatusCurrent('en_route', 'en_route', 'a', 'a')).toBe(true);
  });
});
