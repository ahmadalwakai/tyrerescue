const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

function load(reducedMotion = false) {
  const log = { timings: [], springs: [], set: [], started: 0, stopped: 0 };
  class Value {
    constructor(value) { this.value = value; }
    setValue(value) { this.value = value; log.set.push(value); }
    interpolate(config) { return { interpolate: config }; }
  }
  const effects = [];
  const node = (type, props) => ({ type, props });
  const module = loadSource('components/HeaderBookingsButton.tsx', {
    'react/jsx-runtime': { jsx: node, jsxs: node },
    react: { useEffect: (effect) => { effects.push(effect); }, useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}] },
    'react-native': {
      Animated: {
        Value, View: 'Animated.View', delay: () => ({ delay: true }),
        timing: (_, config) => { log.timings.push(config); return { timing: config }; },
        spring: (_, config) => { log.springs.push(config); return { start() {} }; },
        sequence: (steps) => ({ steps, start() { log.started += 1; }, stop() { log.stopped += 1; } }),
      },
      Easing: { out: () => 'out', inOut: () => 'inOut', cubic: 'cubic', quad: 'quad' },
      Pressable: 'Pressable', Text: 'Text', View: 'View', StyleSheet: { create: (styles) => styles },
    },
    './icons/AppIcon': { AppIcon: 'AppIcon' },
    './motion': { USE_NATIVE_DRIVER: false, useReducedMotion: () => reducedMotion },
    './theme': { colors: {}, fontSize: {} },
  });
  const render = (onPress = () => {}) => {
    effects.length = 0;
    const tree = module.HeaderBookingsButton({ label: 'All bookings', onPress });
    const cleanups = effects.map((effect) => effect());
    return { tree, button: tree.props.children, cleanups };
  };
  return { render, log };
}

test('the button settles in once, sweeps a band of light once, and never loops', () => {
  const { render, log } = load();
  const { cleanups } = render();
  assert.equal(log.started, 1);
  assert.equal(log.timings.length, 2, 'one entrance and one sweep');
  cleanups.forEach((cleanup) => cleanup?.());
  assert.equal(log.stopped, 1, 'leaving the screen stops the animation');
});

test('with reduced motion it just appears: no entrance, no sweep, no spring', () => {
  const { render, log } = load(true);
  const { button } = render();
  assert.equal(log.started, 0);
  assert.equal(log.timings.length, 0);
  assert.ok(log.set.includes(1), 'shown immediately');
  button.props.onPressIn();
  assert.equal(log.springs.length, 0);
});

test('pressing springs in quickly, springs back with a little bounce, and still opens bookings', () => {
  const { render, log } = load();
  let opened = 0;
  const { button } = render(() => { opened += 1; });
  assert.equal(button.props.accessibilityLabel, 'All bookings');
  assert.equal(button.props.testID, 'assisted-chat-header-bookings-button');
  button.props.onPressIn();
  button.props.onPressOut();
  assert.equal(log.springs[0].bounciness, 0);
  assert.ok(log.springs[1].bounciness > 0);
  assert.ok(log.springs[0].speed > log.springs[1].speed);
  button.props.onPress();
  assert.equal(opened, 1);
});
