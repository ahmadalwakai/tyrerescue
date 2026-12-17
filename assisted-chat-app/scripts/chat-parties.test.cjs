const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Owner (6 Dec 2026): "the chat is mixed between drivers, customers and admin".
// Every thread is named after its outside party, every message after its sender,
// and the inbox groups customers and drivers apart.
function loadTs(relative) {
  const filename = path.join(__dirname, '..', 'src', relative);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, {}, { filename })((name) => {
    throw new Error(`Unexpected dependency: ${name}`);
  }, loaded, loaded.exports);
  return loaded.exports;
}

const parties = loadTs('lib/chat-parties.ts');
// Arrays built inside the vm realm compare unequal to this realm's; compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value));
const thread = (channel, extra = {}) => ({
  channel, scope: 'booking', bookingId: 'b1', bookingRef: 'TYR-2026-00001', customerName: 'Sarah Jones', driverName: 'Hassan', ...extra,
});

test('a driver thread about a booking is named after the driver, never the customer', () => {
  const driverJob = thread('admin_driver');
  assert.equal(parties.chatThreadKind(driverJob), 'driver');
  assert.equal(parties.chatThreadTitle(driverJob), 'Hassan');
  assert.equal(parties.chatThreadContext(driverJob), 'Driver chat · job #TYR-2026-00001');
  assert.ok(!parties.chatThreadContext(driverJob).includes('Sarah'));
  assert.equal(parties.chatThreadGroup(driverJob), 'drivers');
});

test('a direct driver chat has no booking reference', () => {
  const direct = thread('admin_driver', { scope: 'direct_driver', bookingId: null, bookingRef: 'Direct chat', customerName: '' });
  assert.equal(parties.isDirectDriverThread(direct), true);
  assert.equal(parties.chatThreadBookingRef(direct), null);
  assert.equal(parties.chatThreadTitle(direct), 'Hassan');
  assert.equal(parties.chatThreadContext(direct), 'Driver chat · private');
  assert.equal(parties.chatThreadTitle({ ...direct, driverName: null }), 'Driver');
});

test('customer threads are named after the customer; a customer & driver thread names the driver too', () => {
  const customer = thread('customer_admin');
  assert.equal(parties.chatThreadTitle(customer), 'Sarah Jones');
  assert.equal(parties.chatThreadContext(customer), 'Customer chat · #TYR-2026-00001');
  assert.equal(parties.chatThreadGroup(customer), 'customers');

  const shared = thread('customer_driver');
  assert.equal(parties.chatThreadKind(shared), 'customer_driver');
  assert.equal(parties.chatThreadTitle(shared), 'Sarah Jones');
  assert.equal(parties.chatThreadContext(shared), 'Customer & driver Hassan · #TYR-2026-00001');
  assert.equal(parties.chatThreadGroup(shared), 'customers');
  assert.equal(parties.chatThreadTitle(thread('customer_admin', { customerName: '  ' })), 'Customer');
});

test('the open thread says what kind it is, and the composer who it writes to', () => {
  assert.equal(parties.chatThreadHeaderSubtitle(thread('admin_driver')), 'Driver chat · about this job');
  assert.equal(parties.chatThreadHeaderSubtitle(thread('admin_driver', { scope: 'direct_driver', bookingId: null })), 'Driver chat · private');
  assert.equal(parties.chatThreadHeaderSubtitle(thread('customer_driver')), 'Customer & driver Hassan');
  assert.equal(parties.chatThreadHeaderSubtitle(thread('customer_admin')), 'Customer chat');
  assert.equal(parties.chatComposerPlaceholder(thread('admin_driver')), 'Message the driver...');
  assert.equal(parties.chatComposerPlaceholder(thread('customer_driver')), 'Message the customer and the driver...');
  assert.equal(parties.chatComposerPlaceholder(thread('customer_admin')), 'Message the customer...');
});

test('the audience line says who sees what the admin sends', () => {
  assert.match(parties.chatThreadAudience(thread('admin_driver')), /customer never sees/i);
  assert.match(parties.chatThreadAudience(thread('customer_admin')), /Drivers never see/);
  assert.match(parties.chatThreadAudience(thread('customer_driver')), /customer and the driver both see/);
});

test('every message is labelled by who wrote it; an internal note is never shown as a sent message', () => {
  assert.equal(parties.chatSenderLabel({ senderRole: 'customer', senderName: 'Sarah' }), 'Customer · Sarah');
  assert.equal(parties.chatSenderLabel({ senderRole: 'driver', senderName: 'Hassan' }), 'Driver · Hassan');
  assert.equal(parties.chatSenderLabel({ senderRole: 'driver', senderName: 'driver' }), 'Driver');
  assert.equal(parties.chatSenderLabel({ senderRole: 'customer', senderName: '' }), 'Customer');
  assert.equal(parties.chatSenderLabel({ senderRole: 'admin', senderName: 'Admin' }), 'Admin');
  assert.equal(parties.chatSenderLabel({ senderRole: 'admin', senderName: 'Ahmad' }), 'Admin · Ahmad');
  assert.equal(parties.chatSenderParty({ senderRole: 'admin', messageType: 'admin_note' }), 'note');
  assert.match(parties.chatSenderLabel({ senderRole: 'admin', senderName: 'Ahmad', messageType: 'admin_note' }), /Internal note/);
});

test('the preview names the last speaker when two outside parties share a thread', () => {
  assert.equal(parties.chatPreviewPrefix('admin', 'customer'), 'You: ');
  assert.equal(parties.chatPreviewPrefix('customer', 'customer'), '');
  assert.equal(parties.chatPreviewPrefix('driver', 'customer_driver'), 'Driver: ');
  assert.equal(parties.chatPreviewPrefix('customer', 'customer_driver'), 'Customer: ');
  assert.equal(parties.chatPreviewPrefix(null, 'driver'), '');
});

test('the inbox groups customers before drivers, keeps order and totals unread per group', () => {
  const list = [
    { id: 'd1', channel: 'admin_driver', unreadCount: 2 },
    { id: 'c1', channel: 'customer_admin', unreadCount: 1 },
    { id: 'x1', channel: 'customer_driver', unreadCount: 0 },
    { id: 'd2', channel: 'admin_driver', unreadCount: 0 },
  ];
  const sections = parties.groupChatThreads(list);
  assert.deepEqual(plain(sections.map((section) => section.key)), ['customers', 'drivers']);
  assert.deepEqual(plain(sections[0].items.map((item) => item.id)), ['c1', 'x1']);
  assert.deepEqual(plain(sections[1].items.map((item) => item.id)), ['d1', 'd2']);
  assert.equal(sections[0].unread, 1);
  assert.equal(sections[1].unread, 2);
  assert.deepEqual(plain(parties.groupChatThreads([{ id: 'd', channel: 'admin_driver' }]).map((section) => section.key)), ['drivers']);
  assert.deepEqual(plain(parties.groupChatThreads([])), []);
});

test('avatar initials never split an emoji and never join Arabic letters into a word', () => {
  assert.equal(parties.partyInitials('Sarah Jones'), 'SJ');
  assert.equal(parties.partyInitials('hassan'), 'H');
  assert.equal(parties.partyInitials('🚗 Dave'), 'D', 'an emoji word is skipped, not cut in half');
  assert.equal(parties.partyInitials('محمد علي'), 'م', 'one Arabic initial, not the word مع');
  assert.equal(parties.partyInitials('🚗'), '', 'no letter: the kind icon is shown');
  assert.equal(parties.partyInitials('  '), '');
  assert.equal(parties.partyInitials('Émile Zola'), 'ÉZ');
});
