import { useEffect, useState } from 'react';
import { Animated, Easing, StyleSheet } from 'react-native';
import { USE_NATIVE_DRIVER, useReducedMotion } from '../motion';

/**
 * A soft pulse of colour laid over a tile to pull the admin's eye to it. It breathes
 * (fades in and out) until the tile leaves the screen. With reduced motion on, it holds
 * a steady tint instead of moving.
 */
export function FlashOverlay({ color }: { color: string }) {
  const reducedMotion = useReducedMotion();
  const [pulse] = useState(() => new Animated.Value(reducedMotion ? 0.5 : 0));

  useEffect(() => {
    if (reducedMotion) { pulse.setValue(0.5); return undefined; }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 650, easing: Easing.inOut(Easing.quad), useNativeDriver: USE_NATIVE_DRIVER }),
        Animated.timing(pulse, { toValue: 0, duration: 650, easing: Easing.inOut(Easing.quad), useNativeDriver: USE_NATIVE_DRIVER }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, reducedMotion]);

  return (
    <Animated.View
      pointerEvents="none"
      testID="booking-key-flash"
      style={[
        StyleSheet.absoluteFill,
        { backgroundColor: color, opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.04, 0.38] }) },
      ]}
    />
  );
}
