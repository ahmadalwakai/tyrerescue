import { useEffect, useState } from 'react';
import { Animated, Easing, Pressable, StyleSheet, Text, View } from 'react-native';
import { AppIcon } from './icons/AppIcon';
import { USE_NATIVE_DRIVER, useReducedMotion } from './motion';
import { colors, fontSize } from './theme';

const SWEEP_FROM = -60;
const SWEEP_TO = 190;

/**
 * Opens the bookings list from the home header. It settles in from the right when the
 * screen appears, lets one soft band of light cross it once so the eye finds it, and
 * gives under the finger: a quick press-in, a spring back, and the icon leaning into
 * the tap. Nothing loops, and with reduced motion on it simply appears.
 */
export function HeaderBookingsButton({ label, onPress }: { label: string; onPress: () => void }) {
  const reducedMotion = useReducedMotion();
  const [enter] = useState(() => new Animated.Value(0));
  const [press] = useState(() => new Animated.Value(0));
  const [sweep] = useState(() => new Animated.Value(SWEEP_FROM));

  useEffect(() => {
    if (reducedMotion) { enter.setValue(1); return undefined; }
    const run = Animated.sequence([
      Animated.delay(150),
      Animated.timing(enter, { toValue: 1, duration: 380, easing: Easing.out(Easing.cubic), useNativeDriver: USE_NATIVE_DRIVER }),
      Animated.delay(220),
      Animated.timing(sweep, { toValue: SWEEP_TO, duration: 760, easing: Easing.inOut(Easing.quad), useNativeDriver: USE_NATIVE_DRIVER }),
    ]);
    run.start();
    return () => run.stop();
  }, [enter, reducedMotion, sweep]);

  const animatePress = (toValue: number) => {
    if (reducedMotion) { press.setValue(toValue); return; }
    Animated.spring(press, { toValue, speed: toValue ? 40 : 18, bounciness: toValue ? 0 : 9, useNativeDriver: USE_NATIVE_DRIVER }).start();
  };

  return (
    <Animated.View
      style={{
        opacity: enter,
        transform: [
          { translateX: enter.interpolate({ inputRange: [0, 1], outputRange: [16, 0] }) },
          { scale: press.interpolate({ inputRange: [0, 1], outputRange: [1, 0.95] }) },
        ],
      }}
    >
      <Pressable
        onPress={onPress}
        onPressIn={() => animatePress(1)}
        onPressOut={() => animatePress(0)}
        accessibilityRole="button"
        accessibilityLabel={label}
        testID="assisted-chat-header-bookings-button"
        style={styles.button}
      >
        <Animated.View style={{ transform: [{ translateX: press.interpolate({ inputRange: [0, 1], outputRange: [0, 2] }) }] }}>
          <AppIcon name="list-alt" size={16} color={colors.accent} />
        </Animated.View>
        <Text style={styles.label} numberOfLines={1}>{label}</Text>
        <Animated.View pointerEvents="none" style={[styles.sheen, { transform: [{ translateX: sweep }, { skewX: '-18deg' }] }]} />
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  button: {
    flexShrink: 0,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.borderSoft,
    backgroundColor: colors.card,
    overflow: 'hidden',
  },
  label: { color: colors.text, fontSize: fontSize.xs, fontWeight: '800' },
  sheen: { position: 'absolute', top: 0, bottom: 0, left: 0, width: 26, backgroundColor: 'rgba(255,255,255,0.10)' },
});
