const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

function load(reducedMotion = false) {
  const log = { started: 0, stopped: 0, timings: [] };
  class Value {
    constructor(value) { this.value = value; }
    setValue(value) { this.value = value; }
    interpolate(config) { return { interpolate: config }; }
  }
  const effects = [];
  const node = (type, props) => ({ type, props });
  const mod = loadSource('components/ui/LoadingSpinner.tsx', {
    'react/jsx-runtime': { jsx: node, jsxs: node },
    react: { useEffect: (effect) => { effects.push(effect); }, useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}] },
    'react-native': {
      Animated: {
        Value, View: 'Animated.View',
        timing: (_, config) => { log.timings.push(config); return {}; },
        loop: () => ({ start() { log.started += 1; }, stop() { log.stopped += 1; } }),
      },
      Easing: { linear: 'linear' },
      StyleSheet: { create: (styles) => styles },
      View: 'View',
    },
    '../motion': { USE_NATIVE_DRIVER: false, useReducedMotion: () => reducedMotion },
  });
  const render = (props = {}) => {
    effects.length = 0;
    const tree = mod.LoadingSpinner(props);
    const cleanups = effects.map((effect) => effect());
    return { tree, cleanups };
  };
  return { render, log };
}

test('the spinner turns smoothly and linearly, and stops when removed', () => {
  const { render, log } = load();
  const { tree, cleanups } = render({ label: 'Loading bookings' });
  assert.equal(tree.props.accessibilityRole, 'progressbar');
  assert.equal(tree.props.accessibilityLabel, 'Loading bookings');
  assert.equal(log.started, 1);
  assert.equal(log.timings[0].easing, 'linear');
  cleanups.forEach((cleanup) => cleanup?.());
  assert.equal(log.stopped, 1);
});

test('the tail runs from orange to red and fades out', () => {
  const { render } = load();
  const { tree } = render({ size: 40 });
  const dots = tree.props.children.props.children;
  assert.equal(dots.length, 12);
  assert.equal(dots[0].props.style.backgroundColor, 'rgb(255, 138, 42)');
  assert.equal(dots[11].props.style.backgroundColor, 'rgb(239, 68, 68)');
  assert.ok(dots[0].props.style.opacity > dots[11].props.style.opacity);
});

test('reduced motion keeps the loader turning, only more slowly', () => {
  const normal = load();
  normal.render();
  const reduced = load(true);
  reduced.render();
  assert.ok(reduced.log.timings[0].duration > normal.log.timings[0].duration);
});

test('a given colour (a booking status) tints the whole ring, and a finished one holds still', () => {
  const { render, log } = load();
  const { tree } = render({ size: 28, color: '#22c55e', spinning: false });
  const dots = tree.props.children.props.children;
  assert.ok(dots.every((dot) => dot.props.style.backgroundColor === '#22c55e'));
  assert.equal(log.started, 0, 'a settled booking does not spin');
});
