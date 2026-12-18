const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

// The sources run in their own context, so their arrays are compared by value.
const same = (actual, expected) => assert.equal(JSON.stringify(actual), JSON.stringify(expected));

function loadMoreSheet() {
  return loadSource('components/MoreSheet.tsx', {
    'react/jsx-runtime': { jsx() {}, jsxs() {}, Fragment: 'Fragment' },
    react: { useEffect() {}, useMemo: (create) => create(), useRef: (current) => ({ current }), useState: (initial) => [initial, () => {}] },
    'react-native': {
      Animated: {}, Easing: {}, Modal: 'Modal', Platform: { OS: 'ios' }, Pressable: 'Pressable', ScrollView: 'ScrollView',
      StyleSheet: { create: (styles) => styles, absoluteFillObject: {} }, Text: 'Text', TextInput: 'TextInput', View: 'View',
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    './icons/AppIcon': { AppIcon: 'AppIcon' },
    './motion': { USE_NATIVE_DRIVER: false, useReducedMotion: () => true },
    './theme': {
      colors: {}, fontSize: {}, radius: {}, space: {},
      sectionTones: { dispatch: '#FF8A2A', job: '#FF6B9D', people: '#3DD7FF', money: '#3EE08A', insights: '#A78BFA', setup: '#9DB2D9' },
    },
  });
}

const action = (id, label = id, description) => ({ id, label, description, onPress() {} });

test('More groups every action into its section, in section order', () => {
  const { groupMoreActions } = loadMoreSheet();
  const sections = groupMoreActions([
    action('test-urgent-alert'), action('admin-visitors'), action('admin-invoices'), action('chat-hub'),
    action('send-quote'), action('admin-routes'), action('today-bookings'), action('brand-new-tool'),
  ]);
  same(sections.map((section) => section.spec.key), ['dispatch', 'job', 'people', 'money', 'insights', 'setup', 'other']);
  // Inside a section the order is the section's own, not the order the screen listed them in.
  same(sections[0].actions.map((item) => item.id), ['today-bookings', 'admin-routes']);
  // An action nobody filed still shows.
  same(sections[6].actions.map((item) => item.id), ['brand-new-tool']);
});

test('More gives each section its own colour and its own shimmer', () => {
  const { groupMoreActions } = loadMoreSheet();
  const specs = groupMoreActions([
    action('today-bookings'), action('send-quote'), action('chat-hub'), action('admin-invoices'), action('admin-visitors'), action('add-admin'),
  ]).map((section) => section.spec);
  assert.equal(specs.length, 6);
  assert.equal(new Set(specs.map((spec) => spec.color)).size, 6);
  assert.equal(new Set(specs.map((spec) => spec.shimmer)).size, 6);
  const ids = specs.flatMap((spec) => spec.ids);
  assert.equal(new Set(ids).size, ids.length, 'an action id belongs to one section only');
});

test('More search matches labels and descriptions and drops empty sections', () => {
  const { groupMoreActions } = loadMoreSheet();
  const actions = [action('admin-routes', 'Routes', 'Plan the day for each driver'), action('admin-stock', 'Stock'), action('chat-hub', 'Chat hub')];
  same(groupMoreActions(actions, '  DRIVER ').map((section) => section.actions.map((item) => item.id)), [['admin-routes']]);
  same(groupMoreActions(actions, 'zzz'), []);
  assert.equal(groupMoreActions(actions, '').length, 3);
});

function loadRoutes(calls = []) {
  const record = (method) => (path, body) => { calls.push({ method, path, body }); return Promise.resolve({}); };
  return loadSource('lib/routes.ts', {
    '@/lib/api': { api: { get: record('GET'), post: record('POST'), put: record('PUT'), patch: record('PATCH'), del: record('DELETE') } },
    '@/lib/optional-customer-fields': loadSource('lib/optional-customer-fields.ts', { './money': loadSource('lib/money.ts', {}) }),
  });
}

test('auto-plan and the planner switch call their endpoints', async () => {
  const calls = [];
  const { routesApi } = loadRoutes(calls);
  await routesApi.autoPlan('2026-12-03');
  await routesApi.saveSettings(true);
  await routesApi.settings();
  assert.equal(calls.map((call) => `${call.method} ${call.path}`).join(' | '),
    'POST /api/mobile/admin/routes/auto-plan | PUT /api/mobile/admin/routes/settings | GET /api/mobile/admin/routes/settings');
  assert.equal(JSON.stringify(calls[0].body), '{"date":"2026-12-03"}');
  assert.equal(JSON.stringify(calls[1].body), '{"autoPlanEnabled":true}');
});

test('the auto-plan message says what was made and what was left out', () => {
  const { autoPlanMessage } = loadRoutes();
  const none = { noLocation: 0, atGarage: 0, hasDriver: 0, underway: 0 };
  assert.equal(
    autoPlanMessage({ date: '2026-12-03', routeIds: ['a', 'b'], planned: 9, lateStops: 0, skipped: none }),
    '2 draft routes made from 9 bookings. Every stop is inside its window. Choose drivers, then assign.',
  );
  assert.equal(
    autoPlanMessage({ date: '2026-12-03', routeIds: ['a'], planned: 1, lateStops: 1, skipped: { ...none, noLocation: 1, atGarage: 2 } }),
    '1 draft route made from 1 booking. 1 stop is still outside the arrival window: move them or add a van. Choose drivers, then assign. Left out: 1 booking has no map position, 2 are fitted at the garage.',
  );
  assert.match(autoPlanMessage({ date: '2026-12-03', routeIds: [], planned: 0, lateStops: 0, skipped: { ...none, hasDriver: 3 } }), /^Nothing to plan.*3 already have a driver\.$/);
});
