const assert = require('node:assert/strict');
const test = require('node:test');
const { createChatHarness, settle } = require('./chat-modals.test.cjs');

// Owner (6 Dec 2026): "Fix the chat cos mixed between driver customers and admin".
// The hub keeps customers and drivers apart: driver threads are named after the
// driver, the inbox groups them in their own section, the driver picker lives on
// the Drivers tab only, a tab never shows another tab's chats, and every message
// says who wrote it.
const REF = 'TYR-2026-00777';
const thread = (id, channel, extra = {}) => ({
  id, scope: 'booking', bookingId: `booking-${id}`, bookingRef: REF, channel, status: 'open', locked: false, muted: false,
  customerName: 'Sarah Jones', driverName: channel === 'customer_admin' ? null : 'Hassan', driverId: channel === 'customer_admin' ? null : 'driver-no-job',
  lastMessageBody: 'Hello', lastMessageAt: '2026-12-06T09:00:00Z', lastMessageSenderRole: 'customer', unreadCount: 0, createdAt: '2026-12-06T08:00:00Z', ...extra,
});
const cards = (h) => h.findNodes((node) => node.type === 'Pressable' && /^(Customer chat|Customer & driver|Driver chat) with /.test(node.props?.accessibilityLabel ?? ''), h.read());
// The card's spoken label starts with who the chat is with; the rest is the last message, time and state.
const labels = (h) => cards(h).map((card) => card.props.accessibilityLabel.split('. ')[0]);

test('All: customers and drivers sit in separate sections, and a driver job thread is named after the driver', async () => {
  const h = createChatHarness('hub');
  h.state.entryMode = 'all';
  // The server sorts by activity, so the driver thread comes first.
  h.state.conversations = [thread('d1', 'admin_driver', { unreadCount: 2 }), thread('c1', 'customer_admin'), thread('x1', 'customer_driver', { lastMessageSenderRole: 'driver' })];
  h.read(); await settle();
  assert.deepEqual(labels(h), [
    'Customer chat with Sarah Jones',
    'Customer & driver with Sarah Jones',
    'Driver chat with Hassan, 2 unread',
  ]);
  const driverCard = JSON.stringify(cards(h)[2]);
  assert.ok(!driverCard.includes('Sarah'), 'a driver thread never shows the customer as its party');
  assert.ok(driverCard.includes(`Driver chat · job #${REF}`));
  // In a customer & driver thread the preview names who spoke last.
  assert.ok(JSON.stringify(cards(h)[1]).includes('Driver: '));
  // VoiceOver hears the whole card: the last message (with who wrote it) and the thread's state.
  assert.match(cards(h)[1].props.accessibilityLabel, /Driver: Hello/);
  // No driver list on the All tab.
  assert.equal(h.find((node) => node.props?.accessibilityLabel === 'Chat with Hassan'), undefined);
  h.unmount();
});

test('the driver picker appears only on the Drivers tab, and switching tabs clears the old tab at once', async () => {
  const h = createChatHarness('hub');
  h.state.entryMode = 'all';
  h.state.conversations = [thread('c1', 'customer_admin')];
  h.read(); await settle();
  assert.equal(labels(h).length, 1);
  h.press('Drivers');
  // Before the Drivers list arrives, the customer chat is already gone.
  assert.equal(labels(h).length, 0);
  assert.ok(h.find((node) => node.props?.accessibilityLabel === 'Chat with Hassan'), 'driver picker shown on Drivers');
  h.state.conversations = [thread('d1', 'admin_driver')];
  await settle();
  assert.ok(h.state.gets.some((url) => url.includes('box=drivers')));
  assert.deepEqual(labels(h), ['Driver chat with Hassan']);
  h.press('Customers');
  assert.equal(h.find((node) => node.props?.accessibilityLabel === 'Chat with Hassan'), undefined, 'no driver picker on Customers');
  h.unmount();
});

test('a failed tab load shows the error, never the previous tab\'s chats', async () => {
  const h = createChatHarness('hub');
  h.state.entryMode = 'all';
  h.state.conversations = [thread('d1', 'admin_driver')];
  h.read(); await settle();
  assert.deepEqual(labels(h), ['Driver chat with Hassan']);
  h.state.handlers['/api/chat/conversations?limit=100&box=customers'] = () => { throw new Error('Network offline'); };
  h.press('Customers'); await settle();
  assert.deepEqual(labels(h), []);
  assert.match(h.find((node) => node.type === 'StatusBanner').props.message, /Network offline/);
  h.unmount();
});

test('a thread says who sees it, who wrote each message, and who the composer writes to', async () => {
  const h = createChatHarness('hub');
  h.state.entryMode = 'all';
  h.state.conversations = [thread('x1', 'customer_driver')];
  const msg = (id, body, role, name, messageType = 'text') => ({ id, body, senderId: `${role}-id`, senderName: name, senderRole: role, messageType, deliveryStatus: 'sent', attachments: [], createdAt: '2026-12-06T09:01:00Z' });
  h.state.handlers['/api/chat/conversations/x1/messages?limit=60'] = () => ({ messages: [
    msg('m1', 'Where are you?', 'customer', 'Sarah'),
    msg('m2', 'Five minutes away', 'driver', 'Hassan'),
    msg('m3', 'Customer prefers a call', 'admin', 'Ahmad', 'admin_note'),
  ], nextCursor: null });
  h.read(); await settle();
  h.select('x1'); await settle();
  const tree = JSON.stringify(h.read());
  assert.ok(tree.includes('Customer · Sarah'));
  assert.ok(tree.includes('Driver · Hassan'));
  assert.ok(tree.includes('Internal note · staff only'));
  assert.match(tree, /The customer and the driver both see this chat/);
  const shell = h.find((node) => node.type === 'ChatScreenLayout');
  assert.equal(shell.props.title, 'Sarah Jones');
  assert.equal(shell.props.subtitle, 'Customer & driver Hassan');
  assert.equal(shell.props.reference, `#${REF}`);
  assert.equal(h.find((node) => node.type === 'TextInput' && node.props.accessibilityLabel === 'Message text').props.placeholder, 'Message the customer and the driver...');
  h.unmount();
});

test('a customer & driver notification opens its thread; a different kind of thread is refused out loud', async () => {
  const id = '2b9f1c3e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
  const detail = (channel) => () => ({ id, bookingId: 'booking-n', bookingRef: REF, channel, status: 'open', locked: false, muted: false,
    participants: [{ role: 'customer', name: 'Sarah Jones' }, { role: 'driver', name: 'Hassan' }] });

  const h = createChatHarness('hub');
  h.state.entryMode = 'all';
  h.state.initialConversationId = id;
  h.state.initialConversationChannel = 'customer_driver';
  h.state.handlers[`/api/chat/conversations/${id}`] = detail('customer_driver');
  h.read(); await settle();
  const shell = h.find((node) => node.type === 'ChatScreenLayout');
  assert.equal(shell.props.title, 'Sarah Jones');
  assert.equal(shell.props.subtitle, 'Customer & driver Hassan');
  h.unmount();

  // A guest customer has no participant row: the staff-only detail name is used.
  const guest = createChatHarness('hub');
  guest.state.entryMode = 'all';
  guest.state.initialConversationId = id;
  guest.state.initialConversationChannel = 'customer_admin';
  guest.state.handlers[`/api/chat/conversations/${id}`] = () => ({ id, bookingId: 'booking-n', bookingRef: REF, channel: 'customer_admin', status: 'open',
    locked: false, muted: false, participants: [], customerName: 'Guest Gail', driverName: null });
  guest.read(); await settle();
  assert.equal(guest.find((node) => node.type === 'ChatScreenLayout').props.title, 'Guest Gail');
  guest.unmount();

  const other = createChatHarness('hub');
  other.state.entryMode = 'all';
  other.state.initialConversationId = id;
  other.state.initialConversationChannel = 'admin_driver';
  other.state.handlers[`/api/chat/conversations/${id}`] = detail('customer_admin');
  other.read(); await settle();
  assert.equal(other.find((node) => node.type === 'ChatScreenLayout').props.onBack, undefined, 'stays on the list');
  assert.match(other.find((node) => node.type === 'StatusBanner').props.message, /different kind of chat/);
  other.unmount();
});

test('a second push for the same thread opens it again, and a push for the open thread keeps the typed reply', async () => {
  const id = '3c8a2d4f-5e6b-4c7d-8e9f-0a1b2c3d4e5f';
  const h = createChatHarness('hub');
  h.state.entryMode = 'all';
  h.state.conversations = [];
  h.state.initialConversationId = id;
  h.state.initialConversationChannel = 'customer_admin';
  h.state.initialConversationNonce = 1;
  h.state.handlers[`/api/chat/conversations/${id}`] = () => ({ id, bookingId: 'booking-n', bookingRef: REF, channel: 'customer_admin', status: 'open',
    locked: false, muted: false, participants: [], customerName: 'Sarah Jones', driverName: null });
  h.read(); await settle();
  const shell = () => h.find((node) => node.type === 'ChatScreenLayout');
  assert.equal(shell().props.title, 'Sarah Jones');
  // Back to the list with the hub still open; the customer writes again and the owner taps the new push.
  shell().props.onBack(); await settle();
  assert.equal(shell().props.onBack, undefined, 'on the list');
  h.state.initialConversationNonce = 2;
  h.read(); await settle();
  assert.equal(shell().props.title, 'Sarah Jones', 'the same thread opens again');
  assert.equal(typeof shell().props.onBack, 'function');

  // A push for the thread that is already open fetches the new message and keeps the reply being typed.
  const composer = () => h.find((node) => node.type === 'TextInput' && node.props.accessibilityLabel === 'Message text');
  composer().props.onChangeText('On my way to');
  h.read();
  const fetchesBefore = h.state.gets.filter((url) => url.startsWith(`/api/chat/conversations/${id}/messages`)).length;
  h.state.initialConversationNonce = 3;
  h.read(); await settle();
  assert.equal(composer().props.value, 'On my way to');
  assert.ok(h.state.gets.filter((url) => url.startsWith(`/api/chat/conversations/${id}/messages`)).length > fetchesBefore, 'new message fetched');
  h.unmount();
});

test('an inbox error from one tab never hides another tab\'s list error, and a tab switch clears it', async () => {
  const id = '4d9b3e5a-6f7c-4d8e-9fa0-1b2c3d4e5f60';
  const h = createChatHarness('hub');
  h.state.entryMode = 'all';
  h.state.conversations = [thread('c1', 'customer_admin')];
  h.state.initialConversationId = id;
  h.state.initialConversationChannel = 'admin_driver';
  h.state.handlers[`/api/chat/conversations/${id}`] = () => ({ id, bookingId: 'booking-n', bookingRef: REF, channel: 'customer_admin', status: 'open', locked: false, muted: false, participants: [] });
  h.read(); await settle();
  const banner = () => h.find((node) => node.type === 'StatusBanner');
  assert.match(banner().props.message, /different kind of chat/);
  h.press('Drivers'); await settle();
  assert.equal(banner(), undefined, 'the old message leaves with the tab switch');
  h.state.handlers['/api/chat/conversations?limit=100&box=customers'] = () => { throw new Error('Network offline'); };
  h.press('Customers'); await settle();
  assert.match(banner().props.message, /Network offline/);
  h.unmount();
});

test('a search that matches nothing says so, and never points at a driver that is not there', async () => {
  const h = createChatHarness('hub');
  h.state.entryMode = 'all';
  h.state.conversations = [thread('c1', 'customer_admin')];
  h.read(); await settle();
  h.press('Drivers'); await settle();
  h.state.conversations = [];
  const search = () => h.find((node) => node.type === 'TextInput' && /^Search/.test(node.props.placeholder ?? ''));
  search().props.onChangeText('zzz');
  h.read(); await settle(); h.read(); await settle();
  const tree = JSON.stringify(h.read());
  assert.match(tree, /No matching chats/);
  assert.match(tree, /No chats match \\"zzz\\"/);
  assert.doesNotMatch(tree, /Tap a driver above/);
  h.unmount();
});
