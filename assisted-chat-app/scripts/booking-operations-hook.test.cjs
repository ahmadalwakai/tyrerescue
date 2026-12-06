const assert = require('node:assert/strict');
const test = require('node:test');
const { loadSource, deferred, settle } = require('./chat-modals.test.cjs');

function feed(ownerUserId = null, version = 0) {
  return { bookingId: 'booking-one', refNumber: 'TR-ONE', status: 'paid', canManage: true, currentUserId: 'admin-one',
    defaultResponseMinutes: 2, operation: { ownerUserId, ownerName: ownerUserId ? 'Admin' : null, claimedAt: null, responseDueAt: null, escalatedAt: null, version }, admins: [] };
}

function harness() {
  const state = { token: 'isolated-token', apiRevision: 1, sessionRevision: 1, gets: [], posts: [], nextGet: null, nextPost: null };
  let cursor = 0; const slots = []; let pendingEffects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = {
    useState(initial) { const index = cursor++; slots[index] ??= { value: typeof initial === 'function' ? initial() : initial }; return [slots[index].value, (next) => { slots[index].value = typeof next === 'function' ? next(slots[index].value) : next; }]; },
    useRef(initial) { const index = cursor++; slots[index] ??= { value: { current: initial } }; return slots[index].value; },
    useMemo(create, deps) { const index = cursor++; if (!same(slots[index]?.deps, deps)) slots[index] = { value: create(), deps }; return slots[index].value; },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps); },
    useEffect(effect, deps) { const index = cursor++; if (!same(slots[index]?.deps, deps)) pendingEffects.push(() => { slots[index]?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; }); },
  };
  const { useBookingOperations } = loadSource('hooks/useBookingOperations.ts', {
    react,
    '@/hooks/useLatestRef': { useLatestRef: (value) => { const ref = react.useRef(value); react.useEffect(() => { ref.current = value; }); return ref; } },
    'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } },
    '@/hooks/useAdminSession': { getAdminSessionRevision: () => state.sessionRevision },
    '@/lib/api': { getAdminToken: () => state.token, getApiContextRevision: () => state.apiRevision,
      api: {
        get: async (path, options) => { state.gets.push({ path, signal: options.signal }); return state.nextGet ? state.nextGet.promise : feed(); },
        post: async (path, body, options) => { state.posts.push({ path, body, signal: options.signal }); return state.nextPost ? state.nextPost.promise : feed('admin-one', body.version + 1); },
      } },
  }, { AbortController, setInterval: () => 0, clearInterval() {} });
  return { state, render(ref = 'TR-ONE', enabled = true) { cursor = 0; pendingEffects = []; const result = useBookingOperations(ref, enabled); pendingEffects.forEach((effect) => effect()); return result; },
    unmount() { for (const slot of slots) slot.cleanup?.(); } };
}

test('booking responsibility uses a server version, prevents double actions and shows conflict errors', async () => {
  const h = harness(); h.render(); await settle();
  const first = h.render(); assert.equal(first.feed.operation.ownerUserId, null);
  h.state.nextPost = deferred();
  const pending = first.update('claim');
  await first.update('claim'); assert.equal(h.state.posts.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.state.posts[0].body)), { action: 'claim', version: 0 });
  h.state.nextPost.reject(new Error('This booking changed. Refresh and try again.')); await pending;
  const failed = h.render(); assert.match(failed.error, /booking changed/); assert.equal(failed.feed.operation.ownerUserId, null);
  assert.equal(failed.busy, false); h.unmount();
});

test('late booking data cannot enter another workspace or account and stale action handlers cannot send', async () => {
  for (const key of ['token', 'apiRevision', 'sessionRevision']) {
    const h = harness(); h.state.nextGet = deferred(); const old = h.render();
    h.state[key] = key === 'token' ? 'other-isolated-token' : 2;
    h.state.nextGet.resolve(feed('old-private-owner')); await settle();
    h.state.nextGet = deferred(); const current = h.render();
    assert.equal(current.feed, null); await old.update('claim'); assert.equal(h.state.posts.length, 0);
    h.unmount();
  }
});

test('changing the booking hides prior responsibility immediately and aborts the previous request', async () => {
  const h = harness(); h.render(); await settle(); const old = h.render();
  h.state.nextPost = deferred(); const pending = old.update('claim');
  assert.equal(h.render('TR-TWO').feed, null);
  assert.equal(h.state.posts[0].signal.aborted, true);
  h.state.nextPost.resolve(feed('admin-one', 1)); await pending;
  assert.notEqual(h.render('TR-TWO').feed?.operation.ownerUserId, 'admin-one');
  h.unmount();
});

test('closing and reopening cannot let an aborted request clear the new loading lock', async () => {
  const h = harness(); const oldGet = deferred(); h.state.nextGet = oldGet;
  h.render(); h.render('TR-ONE', false);
  assert.equal(h.state.gets[0].signal.aborted, true);
  const newGet = deferred(); h.state.nextGet = newGet; h.render();
  oldGet.resolve(feed('obsolete-owner')); await settle();
  assert.equal(h.render().loading, true); assert.equal(h.render().feed, null);
  newGet.resolve(feed()); await settle();
  assert.equal(h.render().loading, false); assert.equal(h.render().feed.operation.ownerUserId, null);
  h.unmount();
});
