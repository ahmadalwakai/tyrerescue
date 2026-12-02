const assert = require('node:assert/strict');
const test = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');
const { parseUrgentBookingNotificationOpenRequest } = loadSource('lib/notification-safety.ts');

for (const type of ['urgent_booking', 'booking_escalation', 'booking_responsibility', 'scheduled_driver_assignment']) {
  test(`${type} notification selects the booking reference for authenticated loading`, () => {
    const parsed = parseUrgentBookingNotificationOpenRequest({ type, bookingId: 'test-booking', refNumber: 'TR-TEST' });
    assert.equal(parsed.bookingId, 'test-booking');
    assert.equal(parsed.refNumber, 'TR-TEST');
    assert.equal(parseUrgentBookingNotificationOpenRequest({ type, refNumber: 'TR-TEST' }), null);
  });
}
test('a different or malformed notification does not open the booking modal', () => {
  for (const data of [null, [], {}, { type: 'chat_message', bookingId: 'a' }, { type: 'booking_escalation', bookingId: ' ' }]) {
    assert.equal(parseUrgentBookingNotificationOpenRequest(data), null);
  }
});
