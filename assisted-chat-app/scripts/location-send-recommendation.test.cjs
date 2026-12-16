const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

const lib = loadSource('lib/location-send-recommendation.ts', {});
const source = (file) => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');

test('a caller\'s number filled in recommends WhatsApp and says so', () => {
  const pick = lib.recommendLocationSend({ phone: '07700 900123', email: '', incomingCallPhone: '+447700900123' });
  assert.equal(pick.method, 'whatsapp');
  assert.equal(pick.phoneFromCall, true);
  assert.match(pick.note, /Caller's number/);
});

test('a typed phone still recommends WhatsApp; then email; then copy', () => {
  assert.deepEqual(
    [
      lib.recommendLocationSend({ phone: '07700900123', email: 'a@b.com', incomingCallPhone: null }),
      lib.recommendLocationSend({ phone: '  ', email: 'a@b.com', incomingCallPhone: '07700900123' }),
      lib.recommendLocationSend({ phone: '', email: ' ', incomingCallPhone: undefined }),
    ].map((pick) => [pick.method, pick.phoneFromCall]),
    [['whatsapp', false], ['email', false], ['copy', false]],
  );
});

test('the main button and the send sheet use the same recommendation', () => {
  const screen = source('components/AssistedChatScreen.tsx');
  assert.equal((screen.match(/recommendLocationSend\(\{/g) || []).length, 2);
  assert.doesNotMatch(screen, /draft\.customer\.phone\.trim\(\)\s*\?\s*'whatsapp'/);
  const sheet = source('components/LocationSection.tsx');
  assert.match(sheet, /recommendation=\{recommendLocationSend\(/);
  assert.match(sheet, /recommended && styles\.sendOptionPrimary/);
});

test('an enabled option never shows its "add ... first" reason', () => {
  const sheet = source('components/LocationSection.tsx');
  assert.doesNotMatch(sheet, /option\.disabledReason \?\? option\.detail/);
  assert.match(sheet, /option\.disabled && option\.disabledReason\s*\n?\s*\? option\.disabledReason/);
});
