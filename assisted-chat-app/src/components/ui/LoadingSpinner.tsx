import { useEffect, useState } from 'react';
import { Animated, Easing, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { USE_NATIVE_DRIVER, useReducedMotion } from '../motion';

// A circular loader: a ring of dots whose colour runs from orange to red and whose
// opacity fades into a tail, turning smoothly. Show it while something is loading and
// remove it when the work is done. A person who asked for reduced motion still gets a
// turning loader (it is feedback, not decoration), only slower.

const DOTS = 12;
const ORANGE = [255, 138, 42];
const RED = [239, 68, 68];
const FAST_MS = 900;
const SLOW_MS = 2000;

function mix(t: number): string {
  const channel = (i: number) => Math.round(ORANGE[i] + (RED[i] - ORANGE[i]) * t);
  return `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
}

export function LoadingSpinner({ size = 36, style, label = 'Loading', color, spinning = true }: {
  size?: number;
  style?: StyleProp<ViewStyle>;
  label?: string;
  /** One colour for the whole ring (for example a booking's status colour). Default: orange to red. */
  color?: string;
  /** False holds the ring still, for something that has finished. */
  spinning?: boolean;
}) {
  const reducedMotion = useReducedMotion();
  const [turn] = useState(() => new Animated.Value(0));

  useEffect(() => {
    turn.setValue(0);
    if (!spinning) return undefined;
    const loop = Animated.loop(
      Animated.timing(turn, { toValue: 1, duration: reducedMotion ? SLOW_MS : FAST_MS, easing: Easing.linear, useNativeDriver: USE_NATIVE_DRIVER }),
    );
    loop.start();
    return () => loop.stop();
  }, [reducedMotion, spinning, turn]);

  const dot = Math.max(4, Math.round(size / 5));
  const radius = (size - dot) / 2;

  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      testID="loading-spinner"
      style={[{ width: size, height: size }, styles.center, style]}
    >
      <Animated.View
        style={[
          { width: size, height: size },
          { transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] },
        ]}
      >
        {Array.from({ length: DOTS }, (_, i) => {
          // i = 0 is the head of the tail: brightest, orange; the tail fades into red.
          const t = i / (DOTS - 1);
          const angle = (-i * 2 * Math.PI) / DOTS - Math.PI / 2;
          const d = dot * (1.15 - t * 0.45);
          return (
            <View
              key={i}
              style={{
                position: 'absolute',
                width: d,
                height: d,
                borderRadius: d / 2,
                left: size / 2 + Math.cos(angle) * radius - d / 2,
                top: size / 2 + Math.sin(angle) * radius - d / 2,
                backgroundColor: color ?? mix(t),
                opacity: 1 - t * 0.55,
              }}
            />
          );
        })}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', justifyContent: 'center', alignSelf: 'center' },
});
