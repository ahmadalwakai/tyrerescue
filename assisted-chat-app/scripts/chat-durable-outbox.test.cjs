const assert = require('node:assert/strict');
const test = require('node:test');
const { createChatHarness, loadSource, deferred, settle, message } = require('./chat-modals.test.cjs');

const core = loadSource('lib/chat-outbox-store.ts', {});
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function memory() {
  const values = new Map();
  return { values, getItem: async (key) => values.get(key) ?? null, setItem: async (key, value) => { values.set(key, value); } };
}
function item(n, conversationId = 'room') {
  return { clientMessageId: id(n), conversationId, body: `text ${n}`, messageType: 'text', createdAt: '2026-11-28T10:00:00Z', status: 'waiting', error: null };
}
async function open(kind = 'hub', storage, files) {
  const h = createChatHarness(kind);
  if (storage) h.state.durableStorage = storage;
  if (files) h.state.files = files;
  h.read(); await settle();
  if (kind === 'hub') { h.press('Chat with Hassan'); await settle(); }
  return h;
}
const panel = (h) => h.find((node) => node.type === 'ChatOutboxPanel');
const input = (h) => h.find((node) => node.props?.accessibilityLabel === 'Message text');

test('writers from both chat surfaces preserve concurrent drafts and queue entries', async () => {
  const storage = memory();
  const first = core.createChatOutboxStore(storage, 'same-account-and-workspace');
  const second = core.createChatOutboxStore(storage, 'same-account-and-workspace');
  await Promise.all([first.saveDraft('one', 'First draft'), second.saveDraft('two', 'Second draft'), first.enqueue(item(1)), second.enqueue(item(2))]);
  const document = await first.read();
  assert.equal(document.drafts.one, 'First draft');
  assert.equal(document.drafts.two, 'Second draft');
  assert.deepEqual(Array.from(document.items, (entry) => entry.clientMessageId), [id(1), id(2)]);
  await second.remove(id(1));
  assert.equal((await first.read()).drafts.two, 'Second draft');
});

test('a queued text atomically takes ownership of its matching draft without clearing another composition', async () => {
  const storage = memory();
  const store = core.createChatOutboxStore(storage, 'draft-transfer');
  await store.saveDraft('room', 'text 1');
  await store.enqueue(item(1));
  assert.equal((await store.read()).drafts.room, undefined);
  await store.saveDraft('room', 'A later reply');
  await store.remove(id(1));
  assert.equal((await store.read()).drafts.room, 'A later reply');
  await store.enqueue(item(2));
  await store.saveDraft('room', 'text 2');
  await store.remove(id(2));
  assert.equal((await store.read()).drafts.room, 'text 2', 'a newly composed identical reply remains a draft');
});

test('corrupt metadata remains byte-for-byte intact and the queue never silently evicts older messages', async () => {
  const storage = memory();
  storage.values.set('corrupt', '{broken');
  const corrupt = core.createChatOutboxStore(storage, 'corrupt');
  await assert.rejects(corrupt.read(), /saved data has been kept/);
  await assert.rejects(corrupt.saveDraft('room', 'new'), /saved data has been kept/);
  assert.equal(storage.values.get('corrupt'), '{broken');
  const store = core.createChatOutboxStore(storage, 'bounded');
  for (let n = 1; n <= 100; n += 1) await store.enqueue(item(n));
  await assert.rejects(store.enqueue(item(101)), /outbox is full/);
  assert.equal((await store.read()).items.length, 100);
  assert.equal((await store.read()).items[0].clientMessageId, id(1));
});

for (const kind of ['hub', 'driver']) {
  test(`${kind}: a draft survives closing and relaunch; another account and workspace cannot restore it`, async () => {
    const first = await open(kind);
    input(first).props.onChangeText('Please confirm the tyre size'); await settle();
    const storage = first.state.durableStorage;
    first.unmount();
    const restored = await open(kind, storage);
    assert.equal(input(restored).props.value, 'Please confirm the tyre size');
    restored.state.accountId = 'another-admin'; restored.state.revision += 1;
    restored.read(); await settle();
    if (kind === 'hub') { restored.press('Chat with Hassan'); await settle(); }
    assert.equal(input(restored).props.value, '');
    restored.state.accountId = 'admin-one'; restored.state.source = 'another_project'; restored.state.apiRevision += 1;
    restored.read(); await settle();
    if (kind === 'hub') { restored.press('Chat with Hassan'); await settle(); }
    assert.equal(input(restored).props.value, '');
    restored.unmount();
  });

  test(`${kind}: a storage failure keeps the composition visible and sends nothing`, async () => {
    const h = await open(kind);
    input(h).props.onChangeText('Keep this reply'); await settle();
    h.state.failStorage = true;
    h.press('Send'); await settle();
    assert.equal(h.state.posts.filter((call) => call.url.endsWith('/messages')).length, 0);
    assert.equal(input(h).props.value, 'Keep this reply');
    assert.match(JSON.stringify(h.read()), /Disk full/);
    h.unmount();
  });

  test(`${kind}: typing the same text again queues a new intentional message, while the saved panel owns retries`, async () => {
    const h = await open(kind);
    const url = `/api/chat/conversations/${kind === 'hub' ? 'direct-one' : 'one'}/messages`;
    h.state.handlers[url] = () => { throw new Error('Offline'); };
    for (let n = 0; n < 2; n += 1) {
      input(h).props.onChangeText('Please call me');
      h.press('Send'); await settle();
      assert.equal(input(h).props.value, '');
    }
    const sends = h.state.posts.filter((call) => call.url === url);
    assert.equal(sends.length, 2);
    assert.notEqual(sends[0].body.clientMessageId, sends[1].body.clientMessageId);
    assert.equal(panel(h).props.items.length, 2);
    h.unmount();
  });
}

test('an uncertain response is replayed after relaunch with exactly the original client ID', async () => {
  const h = await open();
  const scope = h.durable.captureChatOutboxScope();
  const url = '/api/chat/conversations/direct-one/messages';
  h.state.handlers[url] = () => { throw new Error('Response lost'); };
  await assert.rejects(h.durable.sendDurableChat(scope, { clientMessageId: id(9), conversationId: 'direct-one', body: 'Help is on the way', messageType: 'text' }), /Response lost/);
  assert.equal((await scope.store.read()).items[0].status, 'waiting');
  h.unmount();
  const restored = await open('hub', h.state.durableStorage);
  const nextScope = restored.durable.captureChatOutboxScope();
  restored.state.handlers[url] = (body) => message(body.clientMessageId, body.body, 'admin');
  await restored.durable.replayChatOutbox(nextScope);
  assert.equal(restored.state.posts.filter((call) => call.url === url)[0].body.clientMessageId, id(9));
  assert.equal((await nextScope.store.read()).items.length, 0);
  restored.unmount();
});

test('voice and photo retries survive relaunch with a durable copy and reuse the saved upload', async () => {
  for (const messageType of ['audio', 'image']) {
    const h = await open();
    const scope = h.durable.captureChatOutboxScope();
    const url = '/api/chat/conversations/direct-one/messages';
    h.state.handlers[url] = () => { throw new Error('Saved by server; reply lost'); };
    await assert.rejects(h.durable.sendDurableChat(scope, {
      clientMessageId: id(messageType === 'audio' ? 10 : 11), conversationId: 'direct-one', body: null, messageType,
      asset: { uri: messageType === 'audio' ? 'file:///cache/voice.m4a' : 'file:///cache/photo.jpg' },
    }));
    const saved = (await scope.store.read()).items[0];
    assert.match(saved.asset.uri, /^file:\/\/\/documents\/chat-outbox\//);
    assert.ok(h.state.files.has(saved.asset.uri));
    assert.ok(saved.attachment);
    h.unmount();
    const restored = await open('hub', h.state.durableStorage, h.state.files);
    const nextScope = restored.durable.captureChatOutboxScope();
    restored.state.handlers[url] = (body) => message(body.clientMessageId, body.body, 'admin');
    await restored.durable.replayChatOutbox(nextScope);
    assert.equal(restored.state.uploads.length + restored.state.voiceUploads.length, 0);
    assert.equal(restored.state.posts.filter((call) => call.url === url)[0].body.clientMessageId, saved.clientMessageId);
    assert.equal((await nextScope.store.read()).items.length, 0);
    assert.equal(restored.state.files.has(saved.asset.uri), false);
    restored.unmount();
  }
});

test('backgrounding and account changes pause replay, and permanent permissions failures need an explicit retry', async () => {
  const h = await open();
  const scope = h.durable.captureChatOutboxScope();
  await scope.store.enqueue(item(12, 'direct-one'));
  const native = h.dependencies['react-native'];
  native.AppState.currentState = 'background';
  await h.durable.replayChatOutbox(scope);
  assert.equal(h.state.posts.filter((call) => call.url.endsWith('/messages')).length, 0);
  native.AppState.currentState = 'active';
  const url = '/api/chat/conversations/direct-one/messages';
  h.state.handlers[url] = () => { throw new h.dependencies['@/lib/api'].ApiError('Conversation access removed', 403); };
  await h.durable.replayChatOutbox(scope);
  assert.equal((await scope.store.read()).items[0].status, 'failed');
  await h.durable.replayChatOutbox(scope);
  assert.equal(h.state.posts.filter((call) => call.url === url).length, 1);
  h.state.revision += 1; h.state.token = 'different-session';
  await assert.rejects(h.durable.retryDurableChat(scope, (await scope.store.read()).items[0]), /Sending paused/);
  assert.equal(h.state.posts.filter((call) => call.url === url).length, 1);
  h.unmount();
});

test('a workspace switch while persisting sending state cannot upload old media under new credentials', async () => {
  const h = await open();
  const scope = h.durable.captureChatOutboxScope();
  const originalPatch = scope.store.patch;
  scope.store.patch = async (id, changes) => {
    const result = await originalPatch(id, changes);
    if (changes.status === 'sending') { h.state.apiRevision += 1; h.state.source = 'changed_project'; }
    return result;
  };
  await assert.rejects(h.durable.sendDurableChat(scope, {
    clientMessageId: id(15), conversationId: 'direct-one', body: null, messageType: 'image', asset: { uri: 'file:///cache/private.jpg' },
  }), /Sending paused/);
  assert.equal(h.state.uploads.length, 0);
  assert.equal(h.state.posts.filter((call) => call.url.endsWith('/messages')).length, 0);
  assert.equal((await scope.store.read()).items.length, 1);
  h.unmount();
});

test('an upload finishing after sign-out cannot post or replay into a later account', async () => {
  const h = await open();
  const scope = h.durable.captureChatOutboxScope();
  h.state.upload = deferred();
  const pending = h.durable.sendDurableChat(scope, {
    clientMessageId: id(16), conversationId: 'direct-one', body: null, messageType: 'image', asset: { uri: 'file:///cache/private.jpg' },
  });
  await settle();
  h.state.token = null; h.state.revision += 1;
  h.state.upload.resolve({ url: 'https://example.invalid/private.jpg', mimeType: 'image/jpeg', fileSize: 24 });
  await assert.rejects(pending, /Sending paused/);
  await h.durable.replayChatOutbox(scope);
  assert.equal(h.state.posts.filter((call) => call.url.endsWith('/messages')).length, 0);
  assert.equal((await scope.store.read()).items.length, 1);
  h.unmount();
});

test('recovered missing media is retained as a failed item instead of retrying forever', async () => {
  const h = await open();
  const scope = h.durable.captureChatOutboxScope();
  await scope.store.enqueue({ ...item(17, 'direct-one'), body: null, messageType: 'image', asset: { uri: 'file:///documents/chat-outbox/missing.jpg' } });
  await h.durable.replayChatOutbox(scope);
  assert.equal((await scope.store.read()).items[0].status, 'failed');
  assert.match((await scope.store.read()).items[0].error, /saved attachment is unavailable/);
  assert.equal(h.state.uploads.length, 0);
  h.unmount();
});
