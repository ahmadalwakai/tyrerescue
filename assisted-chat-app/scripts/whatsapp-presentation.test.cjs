const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

function loadTs(relative, dependencies = {}, globals = {}) {
  const filename = path.join(root, relative);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, { Date, Number, String, Set, Math, JSON, ...globals }, { filename })(
    (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    }, loaded, loaded.exports,
  );
  return loaded.exports;
}

/** Values made inside the test sandbox, as plain values of this realm. */
const plain = (value) => JSON.parse(JSON.stringify(value));

const view = loadTs('src/lib/whatsapp-presentation.ts', {
  './phone-line-presentation': loadTs('src/lib/phone-line-presentation.ts'),
}, { encodeURIComponent });

test('the inbox keeps whole chats, with safe defaults, and drops the malformed ones', () => {
  const inbox = view.normalizeWhatsAppInbox({
    number: '441312877618',
    unread: 3,
    conversations: [
      { contact: '447700900001', name: 'Jane Smith', lastText: 'Hi, I have a flat', lastKind: 'text', lastDirection: 'inbound',
        lastAt: '2026-12-18T22:40:00.000Z', unread: 2, canReply: true, replyUntil: '2026-12-19T22:40:00.000Z' },
      { contact: '+44 7700 900002', name: null, lastKind: 'sticker', lastDirection: 'sideways', unread: -4, canReply: 'yes' },
      { contact: '447700900001', name: 'Jane again' },
      { contact: 'not a number' },
      { name: 'No contact' },
      null,
      'junk',
    ],
  });
  assert.equal(inbox.number, '441312877618');
  assert.equal(inbox.unread, 3);
  assert.deepEqual(plain(inbox.conversations.map((chat) => chat.contact)), ['447700900001', '447700900002']);
  assert.deepEqual(plain(inbox.conversations[1]), {
    contact: '447700900002', name: null, lastText: null, lastKind: 'other', lastDirection: 'inbound',
    lastAt: null, unread: 0, canReply: false, replyUntil: null,
  });
  assert.deepEqual(plain(view.normalizeWhatsAppInbox(null)), { number: null, unread: 0, conversations: [] });
  assert.deepEqual(plain(view.normalizeWhatsAppInbox({ conversations: 'nope' }).conversations), []);
});

test('a chat keeps its messages oldest first, and only our own server paths for photos', () => {
  const thread = view.normalizeWhatsAppThread({
    contact: '447700900001', name: 'Jane Smith', canReply: true, replyUntil: '2026-12-19T22:40:00.000Z',
    messages: [
      { id: 'b', direction: 'outbound', kind: 'text', text: 'On our way', status: 'read', sentBy: 'Ahmad', at: '2026-12-18T22:45:00.000Z' },
      { id: 'a', direction: 'inbound', kind: 'image', text: null, mediaPath: '/api/mobile/admin/phone/whatsapp/media/a', status: 'received', at: '2026-12-18T22:40:00.000Z' },
      { id: 'c', direction: 'inbound', kind: 'image', mediaPath: 'https://evil.example/steal', at: '2026-12-18T22:46:00.000Z' },
      { id: 'd', direction: 'inbound', kind: 'image', mediaPath: '//evil.example/steal', at: '2026-12-18T22:47:00.000Z' },
      { id: 'e', direction: 'inbound', kind: 'location', location: { lat: 55.86, lng: -4.25, name: 'Tesco', address: null }, at: '2026-12-18T22:48:00.000Z' },
      { id: 'f', direction: 'inbound', kind: 'location', location: { lat: 'x', lng: -4.25 }, at: '2026-12-18T22:49:00.000Z' },
      { id: 'g', direction: 'outbound', kind: 'text', text: 'Hi', status: 'weird', at: '2026-12-18T22:50:00.000Z' },
      { direction: 'inbound', kind: 'text', text: 'no id', at: '2026-12-18T22:50:00.000Z' },
      { id: 'h', direction: 'inbound', kind: 'text', text: 'no time' },
    ],
  }, '447700900001');
  assert.equal(thread.contact, '447700900001');
  assert.equal(thread.canReply, true);
  assert.deepEqual(plain(thread.messages.map((message) => message.id)), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  const byId = Object.fromEntries(thread.messages.map((message) => [message.id, message]));
  assert.equal(byId.a.mediaPath, '/api/mobile/admin/phone/whatsapp/media/a');
  assert.equal(byId.a.status, 'received');
  assert.equal(byId.c.mediaPath, null);
  assert.equal(byId.d.mediaPath, null);
  assert.deepEqual(plain(byId.e.location), { lat: 55.86, lng: -4.25, name: 'Tesco', address: null });
  assert.equal(byId.f.location, null);
  assert.equal(byId.g.status, 'submitted');
  assert.equal(byId.b.sentBy, 'Ahmad');
  // Not a chat at all, or no number to key it by.
  assert.equal(view.normalizeWhatsAppThread('nope', '447700900001'), null);
  assert.equal(view.normalizeWhatsAppThread({ messages: [] }, ''), null);
  assert.equal(view.normalizeWhatsAppThread({ messages: [] }, '447700900001').contact, '447700900001');
});

test('a sent reply replaces the one on its way, once, and keeps the order', () => {
  const sent = view.normalizeWhatsAppSent({ message: { id: 'new', direction: 'outbound', kind: 'text', text: 'See you soon', status: 'submitted', sentBy: 'Ahmad', at: '2026-12-18T23:00:00.000Z' } });
  assert.equal(sent.id, 'new');
  assert.equal(view.normalizeWhatsAppSent({}), null);
  const older = { id: 'old', direction: 'inbound', kind: 'text', text: 'Hi', at: '2026-12-18T22:00:00.000Z' };
  const merged = view.mergeWhatsAppMessages([sent, older], [{ ...sent, status: 'delivered' }]);
  assert.deepEqual(plain(merged.map((message) => [message.id, message.status ?? null])), [['old', null], ['new', 'delivered']]);
});

test('the list shows names or numbers, a short preview by kind, and who wrote last', () => {
  assert.equal(view.formatWhatsAppContact('447700900001'), '07700 900001');
  assert.equal(view.formatWhatsAppContact('441312877618'), '0131 287 7618');
  assert.equal(view.formatWhatsAppContact('33612345678'), '+33612345678');
  assert.equal(view.whatsAppContactName({ contact: '447700900001', name: 'Jane Smith' }), 'Jane Smith');
  assert.equal(view.whatsAppContactName({ contact: '447700900001', name: null }), '07700 900001');
  const preview = (lastKind, lastText, lastDirection = 'inbound') => view.whatsAppPreview({ lastKind, lastText, lastDirection });
  assert.equal(preview('text', 'Hi,\n  I have   a flat'), 'Hi, I have a flat');
  assert.equal(preview('image', null), 'Photo');
  assert.equal(preview('image', 'My tyre'), 'Photo: My tyre');
  assert.equal(preview('audio', null), 'Voice note');
  assert.equal(preview('video', null), 'Video');
  assert.equal(preview('file', null), 'File');
  assert.equal(preview('location', null), 'Location');
  assert.equal(preview('other', null), 'Message');
  assert.equal(preview('text', 'On our way', 'outbound'), 'You: On our way');
  assert.equal(view.whatsAppMediaNote('audio'), 'Voice note (open on the website for now)');
  assert.equal(view.whatsAppMediaNote('other'), 'A message this app cannot show yet (open on the website)');
});

test('our replies say how they went, and the reply window says when it closes', () => {
  const status = (value, error = null) => plain(view.whatsAppStatusLabel({ direction: 'outbound', status: value, error }));
  assert.deepEqual(status('submitted'), { text: 'Sent', failed: false });
  assert.deepEqual(status('delivered'), { text: 'Delivered', failed: false });
  assert.deepEqual(status('read'), { text: 'Read', failed: false });
  assert.deepEqual(status('rejected', 'Outside the 24 hour window'), { text: 'Failed: Outside the 24 hour window', failed: true });
  assert.deepEqual(status('undeliverable'), { text: 'Failed: it could not be delivered', failed: true });
  assert.equal(view.whatsAppStatusLabel({ direction: 'inbound', status: 'received', error: null }), null);

  const now = new Date('2026-12-18T12:00:00.000Z');
  const open = { canReply: true, replyUntil: '2026-12-18T22:40:00.000Z' };
  assert.equal(view.canReplyNow(open, now), true);
  assert.equal(view.replyWindowLabel(open, now), 'You can reply until 22:40');
  assert.equal(view.replyWindowLabel({ canReply: true, replyUntil: '2026-12-19T09:05:00.000Z' }, now), 'You can reply until 19 Dec 09:05');
  assert.equal(view.replyWindowLabel({ canReply: true, replyUntil: null }, now), 'You can reply');
  assert.equal(view.replyWindowLabel({ canReply: false, replyUntil: null }, now), 'Over 24 h since they last wrote: call them instead');
  // The window ran out while the chat was open: closed even before the website says so.
  assert.equal(view.canReplyNow({ canReply: true, replyUntil: '2026-12-18T11:59:00.000Z' }, now), false);
  assert.equal(view.whatsAppTime(null, now), '');
  assert.equal(view.whatsAppTime('2026-12-18T09:30:00.000Z', now), '09:30');
});

test('paths, maps and pushes are built from the number alone', () => {
  assert.equal(view.WHATSAPP_INBOX_PATH, '/api/mobile/admin/phone/whatsapp');
  assert.equal(view.whatsAppThreadPath('447700900001'), '/api/mobile/admin/phone/whatsapp/447700900001');
  assert.equal(view.whatsAppThreadPath('+44 7700/900001?x'), '/api/mobile/admin/phone/whatsapp/447700900001');
  assert.equal(view.whatsAppMapsUrl({ lat: 55.86, lng: -4.25, name: 'Tesco & Co', address: 'Glasgow' }), 'https://maps.apple.com/?ll=55.86,-4.25&q=Tesco%20%26%20Co');
  assert.equal(view.whatsAppMapsUrl({ lat: 55.86, lng: -4.25, name: null, address: null }), 'https://maps.apple.com/?ll=55.86,-4.25&q=Customer%20location');
  assert.equal(view.parseWhatsAppNotification({ type: 'whatsapp_message', contact: '447700900001' }), '447700900001');
  assert.equal(view.parseWhatsAppNotification({ type: 'whatsapp_message' }), null);
  assert.equal(view.parseWhatsAppNotification({ type: 'chat_message', contact: '447700900001' }), null);
  assert.equal(view.parseWhatsAppNotification(null), null);
});

test('photos load from our own API with the admin token, and the screen is wired in', () => {
  const modal = read('src/components/WhatsAppModal.tsx');
  assert.match(modal, /return \{ uri: `\$\{getApiBaseUrl\(\)\}\$\{path\}`, headers: token \? \{ Authorization: `Bearer \$\{token\}` \} : undefined \};/);
  assert.match(modal, /const token = getAdminToken\(\);/);
  // Refreshes every 15 s only while open and in front, and drops answers from an earlier sign-in.
  assert.match(modal, /setInterval\(\(\) => \{ if \(AppState\.currentState === 'active'\) refresh\('quiet'\); \}, REFRESH_MS\)/);
  assert.match(modal, /revision !== getApiContextRevision\(\)/);
  assert.match(modal, /No WhatsApp messages yet\. Customers can write to \{lineNumber\} on WhatsApp\./);

  const screen = read('src/components/AssistedChatScreen.tsx');
  const open = screen.slice(screen.indexOf('const handleNotificationOpenData'), screen.indexOf('const insets = useSafeAreaInsets()'));
  assert.ok(open.indexOf('parseWhatsAppNotification(data)') > 0);
  assert.ok(open.indexOf('parseWhatsAppNotification(data)') < open.indexOf('getUrgentBookingNotificationOpenRequest(data)'));
  assert.match(open, /if \(whatsAppRequest\) \{\r?\n\s+if \(!api\.hasAdminToken\) return;/);
  assert.match(screen, /id: 'whatsapp-inbox',\r?\n\s+label: 'WhatsApp',\r?\n\s+description: 'Messages to 0131 287 7618 on WhatsApp\. Read and reply here\.',\r?\n\s+disabledReason: noToken,/);
  assert.match(screen, /<WhatsAppModal visible=\{whatsAppOpen\} initialContact=\{whatsAppContact\?\.contact \?\? null\}/);
  assert.match(screen, /const operatorModalActive = [\s\S]{0,800}\|\| workspaceDismissing \|\| whatsAppOpen\r?\n/);
  assert.match(read('src/components/MoreSheet.tsx'), /'phone-line', 'whatsapp-inbox',/);
  assert.match(read('src/components/PhoneLineModal.tsx'), /<WhatsAppModal visible=\{visible && whatsAppOpen\} onClose=\{\(\) => setWhatsAppOpen\(false\)\} \/>\r?\n\s+<\/Modal>/);
});
