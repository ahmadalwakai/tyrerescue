import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet, Text } from 'react-native';
import { formatGbp } from '@/lib/money';
import { USE_NATIVE_DRIVER, useReducedMotion } from './motion';
import { DIN_NUMBERS } from './fonts';
import { colors } from './theme';

const COUNT_MS = 900;

/** £ and the amount, as the header shows it ("£432.94"). */
export function formatTakings(pence: number): string {
  return formatGbp(Math.max(0, pence) / 100);
}

/** Ease-out: fast at first, settling on the figure. */
export function countUpValue(from: number, to: number, progress: number): number {
  const t = Math.min(1, Math.max(0, progress));
  return Math.round(from + (to - from) * (1 - Math.pow(1 - t, 3)));
}

/**
 * The owner's figure under the bell: money received today, in red, nothing
 * else. It counts up from the last figure (from £0 when the screen opens),
 * and pops once when a new payment raises it.
 */
export function HeaderTodayTakings({ pence, size = 'header' }: { pence: number; size?: 'header' | 'hero' }) {
  const reducedMotion = useReducedMotion();
  const [shown, setShown] = useState(reducedMotion ? pence : 0);
  const shownRef = useRef(shown);
  const [scale] = useState(() => new Animated.Value(1));

  useEffect(() => {
    const from = shownRef.current;
    if (from === pence) return undefined;
    if (pence > from && from > 0 && !reducedMotion) {
      Animated.sequence([
        Animated.timing(scale, { toValue: 1.12, duration: 160, easing: Easing.out(Easing.quad), useNativeDriver: USE_NATIVE_DRIVER }),
        Animated.timing(scale, { toValue: 1, duration: 260, easing: Easing.inOut(Easing.quad), useNativeDriver: USE_NATIVE_DRIVER }),
      ]).start();
    }
    let frame = 0;
    const started = Date.now();
    const step = () => {
      const progress = reducedMotion ? 1 : (Date.now() - started) / COUNT_MS;
      const value = countUpValue(from, pence, progress);
      shownRef.current = value;
      setShown(value);
      if (progress < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [pence, reducedMotion, scale]);

  return (
    <Animated.View style={[styles.wrap, size === 'hero' && styles.wrapHero, { transform: [{ scale }] }]}>
      <Text
        style={[styles.amount, size === 'hero' && styles.amountHero]}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.6}
        accessibilityRole="text"
        accessibilityLabel={`Payments received today: ${formatTakings(pence)}`}
        testID="assisted-chat-header-today-takings"
      >
        {formatTakings(shown)}
      </Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    alignItems: 'flex-end',
    maxWidth: 132,
  },
  amount: {
    color: colors.danger,
    fontSize: 24,
    fontWeight: '900',
    fontVariant: ['tabular-nums'],
    letterSpacing: -0.4,
    textAlign: 'right',
  },
  // Under the phone wheel (owner, 17 Dec 2026): big road-sign figures.
  wrapHero: { alignItems: 'flex-start', maxWidth: 220 },
  amountHero: { fontFamily: DIN_NUMBERS, fontSize: 40, fontWeight: 'normal', letterSpacing: 0, textAlign: 'left' },
});
