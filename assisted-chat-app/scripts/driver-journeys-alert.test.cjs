const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

const NOW = Date.parse('2026-12-02T12:00:00Z');
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n, extra = {}) => ({
  id: id(n), eventId: id(100 + n), driverId: id(200 + n), driverName: `Driver ${n}`, bookingId: id(300 + n), refNumber: `TYR-${n}`,
  customerName: 'Customer', locationLabel: 'Glasgow', status: 'pending', kind: 'confirmation',
  createdAt: '2026-12-02T11:50:00Z', expiresAt: '2026-12-02T12:10:00Z', etaSeconds: null, distanceMeters: null, lastLocationAt: null, isRead: false, ...extra,
});
const types = loadSource('types/driver-journeys.ts', {});

test('arrival notices, read stops, finished journeys and expired questions need nothing from the operator', () => {
  const summary = types.summariseDriverJourneys([
    item(1, { kind: 'near' }),
    item(2, { kind: 'stopped', isRead: true }),
    item(3, { kind: 'stopped', status: 'ended' }),
    item(4, { expiresAt: '2026-12-02T11:59:00Z' }),
    item(5, { status: 'confirmed' }),
  ], NOW);
  assert.equal(summary.level, 'none');
  assert.equal(summary.firstEventId, null);
});

test('an open confirmation asks for attention and names the driver and booking', () => {
  const one = types.summariseDriverJourneys([item(1, { kind: 'near' }), item(2)], NOW);
  assert.equal(one.level, 'attention');
  assert.equal(one.headline, '1 journey to confirm');
  assert.equal(one.detail, 'Driver 2 · #TYR-2');
  assert.equal(one.firstEventId, id(102));
  assert.equal(types.summariseDriverJourneys([item(1), item(2)], NOW).headline, '2 journeys to confirm');
});

test('a stopped driver is urgent, comes first, and still mentions journeys waiting for an answer', () => {
  const summary = types.summariseDriverJourneys([item(1), item(2, { kind: 'stopped', status: 'confirmed' })], NOW);
  assert.equal(summary.level, 'urgent');
  assert.equal(summary.headline, 'Driver 2 stopped on the way');
  assert.equal(summary.detail, 'Booking #TYR-2 · 1 journey to confirm');
  assert.equal(summary.firstEventId, id(102));
  const two = types.summariseDriverJourneys([item(2, { kind: 'stopped' }), item(3, { kind: 'stopped' })], NOW);
  assert.equal(two.headline, '2 drivers stopped on the way');
  assert.equal(two.detail, null);
});

function loadAlert(reducedMotion = false) {
  const animations = { started: 0, stopped: 0 };
  const node = (type, props) => ({ type, props });
  const effects = [];
  const module = loadSource('components/alerts/DriverJourneysAlert.tsx', {
    'react/jsx-runtime': { jsx: node, jsxs: node },
    react: { useEffect: (effect) => { effects.push(effect); }, useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}] },
    'react-native': {
      Animated: {
        Value: function Value() { this.setValue = () => {}; }, View: 'Animated.View',
        timing: () => ({}), delay: () => ({}), sequence: (steps) => steps,
        loop: () => ({ start() { animations.started += 1; }, stop() { animations.stopped += 1; } }),
      },
      Easing: { linear: 'linear' }, Pressable: 'Pressable', Text: 'Text', View: 'View', StyleSheet: { create: (styles) => styles },
    },
    '@/hooks/useNow': { useNow: () => NOW },
    '@/types/driver-journeys': types,
    '../icons/AppIcon': { AppIcon: 'AppIcon' },
    '../motion': { USE_NATIVE_DRIVER: false, useReducedMotion: () => reducedMotion },
    '../theme': { colors: { danger: 'red', accent: 'orange', bg: 'bg', text: 'text', muted: 'muted', dangerBg: 'red-bg', dangerBorder: 'red-border', accentSoft: 'orange-bg' }, fontSize: {}, radius: {}, space: {} },
  });
  const render = (items, onOpen = () => {}) => {
    effects.length = 0;
    const tree = module.DriverJourneysAlert({ items, onOpen });
    const cleanups = effects.map((effect) => effect());
    return { tree, cleanups, button: tree?.props.children };
  };
  return { render, animations };
}

test('the home screen line is absent when nothing needs the operator', () => {
  assert.equal(loadAlert().render([item(1, { kind: 'near' })]).tree, null);
});

test('a waiting confirmation shows in orange, does not shake, and opens that journey', () => {
  const alert = loadAlert();
  const opened = [];
  const { button } = alert.render([item(1)], (eventId) => opened.push(eventId));
  assert.equal(JSON.stringify(button.props.style({ pressed: false })).includes('orange-bg'), true);
  assert.equal(alert.animations.started, 0);
  button.props.onPress();
  assert.equal(opened[0], id(101));
  assert.match(button.props.accessibilityLabel, /^1 journey to confirm\. Driver 1 · #TYR-1\. Open driver journeys$/);
});

test('a stopped driver shows in red and shakes, unless the phone asks for reduced motion', () => {
  const alert = loadAlert();
  const { button, cleanups } = alert.render([item(1, { kind: 'stopped' })]);
  assert.equal(JSON.stringify(button.props.style({ pressed: false })).includes('red-bg'), true);
  assert.equal(alert.animations.started, 1);
  cleanups.forEach((cleanup) => cleanup?.());
  assert.equal(alert.animations.stopped, 1);
  const calm = loadAlert(true);
  calm.render([item(1, { kind: 'stopped' })]);
  assert.equal(calm.animations.started, 0);
});
