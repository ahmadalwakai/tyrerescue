const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

function load(reducedMotion) {
  const log = { loops: 0, started: 0, stopped: 0, set: [] };
  class Value {
    constructor(value) { this.value = value; }
    setValue(value) { this.value = value; log.set.push(value); }
    interpolate(config) { return { interpolate: config }; }
  }
  const effects = [];
  const mod = loadSource('components/ui/FlashOverlay.tsx', {
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    react: { useEffect: (effect) => { effects.push(effect); }, useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}] },
    'react-native': {
      Animated: {
        Value, View: 'Animated.View',
        timing: () => ({ timing: true }),
        sequence: (steps) => ({ steps }),
        loop: () => { log.loops += 1; return { start() { log.started += 1; }, stop() { log.stopped += 1; } }; },
      },
      Easing: { inOut: () => 'inOut', quad: 'quad' },
      StyleSheet: { absoluteFill: { position: 'absolute' } },
    },
    '../motion': { USE_NATIVE_DRIVER: false, useReducedMotion: () => reducedMotion },
  });
  const tree = mod.FlashOverlay({ color: '#f00' });
  const cleanups = effects.map((effect) => effect());
  return { tree, cleanups, log };
}

test('the flash pulses on a loop and stops when the tile leaves the screen', () => {
  const { tree, cleanups, log } = load(false);
  assert.equal(tree.props.pointerEvents, 'none');
  assert.equal(log.started, 1);
  cleanups.forEach((cleanup) => cleanup?.());
  assert.equal(log.stopped, 1);
});

test('with reduced motion the tile holds a steady tint and nothing animates', () => {
  const { log } = load(true);
  assert.equal(log.loops, 0);
  assert.ok(log.set.includes(0.5));
});
