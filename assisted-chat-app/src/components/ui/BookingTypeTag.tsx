import { useEffect, useState } from 'react';
import { Animated, Easing, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { colors, fontSize, radius } from '../theme';
import { USE_NATIVE_DRIVER, useReducedMotion } from '../motion';

// One visual language for the type of a booking, used on every booking list:
// emergency is red, scheduled is orange. The tag shimmers while the booking is
// still live, so the eye finds work that needs attention; a finished or
// cancelled booking keeps the colour without the movement, and nothing moves
// when the device asks for reduced motion.

export type BookingTypeKind = 'emergency' | 'scheduled';

/** Anything that is not explicitly scheduled is treated as an emergency, as the rest of the app does. */
export function bookingTypeKind(bookingType: string | null | undefined): BookingTypeKind {
  return bookingType === 'scheduled' ? 'scheduled' : 'emergency';
}

export interface BookingTypeTone {
  kind: BookingTypeKind;
  label: string;
  color: string;
  background: string;
  border: string;
}

const TONES: Record<BookingTypeKind, BookingTypeTone> = {
  emergency: { kind: 'emergency', label: 'Emergency', color: colors.danger, background: colors.dangerBg, border: colors.dangerBorder },
  scheduled: { kind: 'scheduled', label: 'Scheduled', color: colors.accent, background: colors.accentMuted, border: colors.accent },
};

export function bookingTypeTone(bookingType: string | null | undefined): BookingTypeTone {
  return TONES[bookingTypeKind(bookingType)];
}

/** Statuses after which a booking no longer needs anyone's attention. */
const SETTLED_STATUSES = new Set(['completed', 'cancelled', 'cancelled_refund_pending', 'refunded', 'refunded_partial', 'payment_failed']);

export function isLiveBookingStatus(status: string | null | undefined): boolean {
  return !SETTLED_STATUSES.has((status ?? '').toLowerCase());
}

/** A coloured left edge for a booking card. */
export function bookingTypeEdge(bookingType: string | null | undefined): ViewStyle {
  return { borderLeftWidth: 4, borderLeftColor: bookingTypeTone(bookingType).color };
}

const SHIMMER_WIDTH = 46;
const SHIMMER_MS = 1700;

interface Props {
  bookingType: string | null | undefined;
  /** False stops the shimmer (a settled booking). Default true. */
  live?: boolean;
  /** Overrides the label, for example with a time. */
  label?: string;
  style?: StyleProp<ViewStyle>;
}

export function BookingTypeTag({ bookingType, live = true, label, style }: Props) {
  const tone = bookingTypeTone(bookingType);
  const reducedMotion = useReducedMotion();
  const animate = live && !reducedMotion;
  const [shimmer] = useState(() => new Animated.Value(0));
  const [width, setWidth] = useState(0);

  useEffect(() => {
    shimmer.setValue(0);
    if (!animate) return undefined;
    const loop = Animated.loop(
      Animated.timing(shimmer, { toValue: 1, duration: SHIMMER_MS, easing: Easing.inOut(Easing.ease), useNativeDriver: USE_NATIVE_DRIVER }),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, shimmer]);

  const translateX = shimmer.interpolate({ inputRange: [0, 1], outputRange: [-SHIMMER_WIDTH, Math.max(width, 80) + SHIMMER_WIDTH] });

  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={`${tone.label} booking`}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={[styles.tag, { backgroundColor: tone.background, borderColor: tone.border }, style]}
    >
      <View style={[styles.dot, { backgroundColor: tone.color }]} />
      <Text style={[styles.label, { color: tone.color }]} numberOfLines={1}>
        {label ?? tone.label}
      </Text>
      {animate ? <Animated.View style={[styles.shimmer, { transform: [{ translateX }, { skewX: '-18deg' }] }]} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  tag: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
    overflow: 'hidden',
    position: 'relative',
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  label: { fontSize: fontSize.xs, fontWeight: '800', letterSpacing: 0.4, textTransform: 'uppercase' },
  shimmer: {
    position: 'absolute',
    top: -6,
    bottom: -6,
    left: 0,
    width: SHIMMER_WIDTH,
    backgroundColor: 'rgba(255,255,255,0.34)',
    pointerEvents: 'none',
  },
});
