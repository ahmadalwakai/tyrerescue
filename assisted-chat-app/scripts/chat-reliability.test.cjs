const assert = require('node:assert/strict');
const test = require('node:test');
const { createChatHarness, deferred, message, settle } = require('./chat-modals.test.cjs');

async function open(kind, configure) {
  const h = createChatHarness(kind);
  const id = kind === 'hub' ? 'direct-one' : 'one';
  const latest = `/api/chat/conversations/${id}/messages?limit=${kind === 'hub' ? 60 : 50}`;
  configure?.(h, latest);
  h.read(); await settle();
  if (kind === 'hub') { h.press('Chat with Hassan'); await settle(); }
  h.read();
  return { h, id, latest, sends: () => h.state.posts.filter((call) => call.url.endsWith('/messages')) };
}

test('hub starts on Customers and remembers a chosen filter after closing and opening the driver entry point', async () => {
  const h = createChatHarness(); h.state.entryMode = 'all'; h.read(); await settle();
  assert.ok(h.find((node) => node.props.accessibilityLabel === 'Customers').props.accessibilityState.selected);
  assert.ok(h.state.gets.some((url) => url.includes('channel=customer_admin')));
  h.press('Customer/Driver'); h.read(); await settle();
  h.state.visible = false; h.read(); h.state.visible = true; h.state.entryMode = 'drivers'; h.read(); await settle();
  h.state.visible = false; h.read(); h.state.visible = true; h.state.entryMode = 'all'; h.read(); await settle();
  assert.ok(h.find((node) => node.props.accessibilityLabel === 'Customer/Driver').props.accessibilityState.selected);
  assert.ok(h.state.gets.at(-1).includes('channel=customer_driver'));
  h.unmount();
});

for (const kind of ['hub', 'driver']) {
  test(`${kind}: response loss and retry keep one text ID, while a later message gets a fresh ID`, async () => {
    const { h, id, sends } = await open(kind);
    const url = `/api/chat/conversations/${id}/messages`;
    h.find((node) => node.props.accessibilityLabel === 'Message text').props.onChangeText('Hello');
    h.state.handlers[url] = async () => { throw new Error('Response lost after server saved message'); };
    h.press('Send'); await settle();
    const first = sends()[0].body;
    assert.match(first.clientMessageId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    h.state.handlers[url] = async (body) => message(body.clientMessageId, body.body, 'admin');
    h.press('Send'); await settle();
    assert.deepEqual(sends()[1].body, first);
    h.find((node) => node.props.accessibilityLabel === 'Message text').props.onChangeText('Hello');
    h.press('Send'); await settle();
    assert.notEqual(sends()[2].body.clientMessageId, first.clientMessageId);
    h.unmount();
  });

  test(`${kind}: a changed failed draft has a new ID`, async () => {
    const { h, id, sends } = await open(kind);
    h.state.handlers[`/api/chat/conversations/${id}/messages`] = async () => { throw new Error('Offline'); };
    h.find((node) => node.props.accessibilityLabel === 'Message text').props.onChangeText('First');
    h.press('Send'); await settle();
    h.find((node) => node.props.accessibilityLabel === 'Message text').props.onChangeText('Edited');
    h.press('Send'); await settle();
    assert.notEqual(sends()[0].body.clientMessageId, sends()[1].body.clientMessageId);
    h.unmount();
  });

  test(`${kind}: a voice retry reuses its uploaded attachment and full message payload`, async () => {
    const { h, id, sends } = await open(kind);
    const url = `/api/chat/conversations/${id}/messages`;
    h.press('Record voice message'); await settle();
    h.state.handlers[url] = async () => { throw new Error('Lost acknowledgment'); };
    h.press('Send voice'); await settle();
    assert.equal(h.state.recordingState.phase, 'ready');
    h.state.handlers[url] = async (body) => message(body.clientMessageId, null, 'admin');
    h.press('Send voice'); await settle();
    assert.equal(h.state.voiceUploads.length, 1);
    assert.deepEqual(sends()[1].body, sends()[0].body);
    assert.equal(h.state.recordingState.phase, 'idle');
    h.unmount();
  });

  test(`${kind}: photo retry is available without reopening the picker and reuses upload and ID`, async () => {
    const { h, id, sends } = await open(kind);
    const url = `/api/chat/conversations/${id}/messages`;
    h.state.picker = deferred();
    h.state.handlers[url] = async () => { throw new Error('Lost acknowledgment'); };
    h.press('Send image'); await settle();
    h.state.picker.resolve({ canceled: false, assets: [{ uri: 'file:///one-photo.jpg' }] }); await settle();
    assert.ok(h.find((node) => node.props.label === 'Retry photo'));
    h.state.handlers[url] = async (body) => message(body.clientMessageId, null, 'admin');
    h.press('Retry photo'); await settle();
    assert.equal(h.state.uploads.length, 1);
    assert.deepEqual(sends()[1].body, sends()[0].body);
    assert.equal(h.find((node) => node.props.label === 'Retry photo'), undefined);
    h.unmount();
  });

  test(`${kind}: older pages remain visible after polling, use the next older cursor, and never trigger a sound`, async () => {
    const { h, latest } = await open(kind, (h, latest) => {
      h.state.handlers[latest] = async () => ({ messages: [message('recent')], nextCursor: 'older-page-one' });
      h.state.handlers[`${latest}&cursor=older-page-one`] = async () => ({ messages: [message('older-one')], nextCursor: 'older-page-two' });
      h.state.handlers[`${latest}&cursor=older-page-two`] = async () => ({ messages: [message('oldest')], nextCursor: null });
    });
    h.press('Load older messages'); await settle();
    assert.match(JSON.stringify(h.read()), /older-one/);
    h.state.handlers[latest] = async () => ({ messages: [message('recent'), message('fresh')], nextCursor: 'older-page-one' });
    h.state.timers.at(-1)(); await settle();
    assert.match(JSON.stringify(h.read()), /older-one/);
    h.press('Load older messages'); await settle();
    assert.ok(h.state.gets.includes(`${latest}&cursor=older-page-two`));
    assert.match(JSON.stringify(h.read()), /oldest/);
    assert.equal(h.find((node) => node.props.label === 'Load older messages'), undefined);
    assert.ok(h.state.observed.every((entry) => entry.messages.every((item) => item.id !== 'older-one' && item.id !== 'oldest')));
    assert.equal(h.state.sounds, 0);
    h.unmount();
  });

  test(`${kind}: polling bridges more than one new page instead of leaving a history gap`, async () => {
    const { h, latest } = await open(kind, (h, latest) => {
      h.state.handlers[latest] = async () => ({ messages: [message('known')], nextCursor: null });
    });
    h.state.handlers[latest] = async () => ({ messages: [message('newest')], nextCursor: 'gap' });
    h.state.handlers[`${latest}&cursor=gap`] = async () => ({ messages: [message('known'), message('between-pages')], nextCursor: null });
    h.state.timers.at(-1)(); await settle();
    assert.match(JSON.stringify(h.read()), /between-pages/);
    assert.match(JSON.stringify(h.read()), /newest/);
    h.unmount();
  });

  test(`${kind}: late historical page cannot enter a different account or closed chat`, async () => {
    const pending = deferred();
    const { h } = await open(kind, (h, latest) => {
      h.state.handlers[latest] = async () => ({ messages: [message('recent')], nextCursor: 'older' });
      h.state.handlers[`${latest}&cursor=older`] = () => pending.promise;
    });
    h.press('Load older messages'); await settle();
    h.state.visible = false; h.state.apiRevision += 1; h.read();
    pending.resolve({ messages: [message('private-old-page')], nextCursor: null }); await settle();
    assert.doesNotMatch(JSON.stringify(h.read()), /private-old-page/);
    h.unmount();
  });
}
