const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

const { quickBookingCode } = loadSource('lib/quick-booking-code.ts', {});
const source = (file) => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');

test('a quick booking gets one short code, and none before it exists', () => {
  assert.equal(quickBookingCode('a1b2c3d4-0000-4000-8000-000000000001'), '#A1B2C3');
  assert.equal(quickBookingCode('A1B2C3D4-0000-4000-8000-000000000001'), '#A1B2C3');
  for (const none of [null, undefined, '', 'abc', '----']) assert.equal(quickBookingCode(none), null);
});

test('the location card and the price pop-up show the same booking code', () => {
  const card = source('components/LocationSection.tsx');
  assert.match(card, /bookingCode=\{quickBookingCode\(draft\.quickBookingId\)\}/);
  assert.match(card, /testID="location-booking-code">Booking \{bookingCode\}/);
  const modal = source('components/alerts/PriceConfirmModal.tsx');
  assert.match(modal, /quickBookingCode\(item\.quickBookingId\)/);
  assert.match(modal, /testID="price-confirm-booking"/);
});

test('a Virtual Landline draft never replaces a booking in progress unasked', () => {
  const screen = source('components/AssistedChatScreen.tsx');
  const start = screen.indexOf('const handleCreateVirtualLandlineDraft = useCallback(');
  assert.ok(start > 0);
  const body = screen.slice(start, screen.indexOf('replace(nextDraft);', start));
  assert.match(body, /if \(hasDraftContent\(draftRef\.current\) && !\(await confirmClearDraft\(\)\)\) return false;/);
});

test('the Virtual Landline window stays open when the admin keeps the booking on screen', () => {
  const modal = source('components/VirtualLandlineModal.tsx');
  const start = modal.indexOf('const handleCreateDraft = useCallback(');
  const body = modal.slice(start, modal.indexOf('}, [onClose, onCreateDraft]);', start));
  assert.match(body, /if \(!\(await onCreateDraft\(response\.draft\)\)\) \{[\s\S]*?return;\s*\}/);
  assert.ok(body.indexOf('onClose();') > body.indexOf('await onCreateDraft('), 'closes only after the draft is accepted');
});

test('a waiting caller keeps the window from its own call, however often it moves', () => {
  const phone = loadSource('lib/incoming-phone-call.ts', {});
  const waiting = loadSource('lib/waiting-callers.ts', { './incoming-phone-call': phone });
  const now = Date.parse('2026-12-16T12:10:00Z');
  const caller = (id, at, number) => ({ id, callId: id, phone: number, createdAt: at, receivedAt: at });
  const early = caller('A', '2026-12-16T12:04:00Z', '+447700900111');
  const late = caller('B', '2026-12-16T12:09:30Z', '07700900222');
  const future = caller('C', '2026-12-16T12:30:00Z', '07700900333');
  const list = waiting.addWaitingCallers([], [early, late, future], 'scope', now);
  assert.deepEqual(Array.from(list, (entry) => entry.at), [Date.parse(early.receivedAt), Date.parse(late.receivedAt), now]);
  // A called 6 minutes ago: past the 5-minute window, gone at the next prune.
  assert.deepEqual(Array.from(waiting.pruneWaitingCallers(list, now, 5 * 60_000), (entry) => entry.call.callId), ['B', 'C']);
  // Twelve callers fit; the thirteenth pushes out the oldest.
  const many = Array.from({ length: 13 }, (_, i) => caller(`m${i}`, '2026-12-16T12:09:00Z', `0770090${String(1000 + i)}`));
  const full = waiting.addWaitingCallers([], many, 'scope', now);
  assert.equal(full.length, 12);
  assert.equal(full[0].call.callId, 'm1');
});
