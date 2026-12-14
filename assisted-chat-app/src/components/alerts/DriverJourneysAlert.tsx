import { useEffect, useState } from 'react';
import { Animated, Easing, Pressable, StyleSheet, Text, View } from 'react-native';
import { useNow } from '@/hooks/useNow';
import { summariseDriverJourneys, type DriverJourneyItem } from '@/types/driver-journeys';
import { AppIcon } from '../icons/AppIcon';
import { USE_NATIVE_DRIVER, useReducedMotion } from '../motion';
import { colors, fontSize, radius, space } from '../theme';

const SHAKE = [-6, 6, -5, 5, -3, 3, 0];

/**
 * The home screen's line about drivers on the road. It is there only when the operator
 * has something to do: red, and shaking every few seconds, while a driver has stopped
 * on the way; orange while an inferred journey is waiting for a yes or no. "Driver
 * arriving soon" notices need nothing from the operator, so they never show it. The
 * full list stays in More.
 */
export function DriverJourneysAlert({ items, onOpen }: { items: DriverJourneyItem[]; onOpen: (eventId?: string) => void }) {
  const now = useNow(30_000, true);
  const summary = summariseDriverJourneys(items, now);
  const urgent = summary.level === 'urgent';
  const reducedMotion = useReducedMotion();
  const [offset] = useState(() => new Animated.Value(0));

  useEffect(() => {
    if (!urgent || reducedMotion) { offset.setValue(0); return undefined; }
    const shake = Animated.loop(Animated.sequence([
      ...SHAKE.map((toValue) => Animated.timing(offset, { toValue, duration: 60, easing: Easing.linear, useNativeDriver: USE_NATIVE_DRIVER })),
      Animated.delay(2600),
    ]));
    shake.start();
    return () => { shake.stop(); offset.setValue(0); };
  }, [offset, reducedMotion, urgent]);

  if (summary.level === 'none') return null;
  const tone = urgent ? colors.danger : colors.accent;
  return (
    <Animated.View style={{ transform: [{ translateX: offset }] }}>
      <Pressable
        onPress={() => onOpen(summary.firstEventId ?? undefined)}
        accessibilityRole="button"
        accessibilityLabel={`${summary.headline}${summary.detail ? `. ${summary.detail}` : ''}. Open driver journeys`}
        testID="assisted-chat-driver-journeys-button"
        style={({ pressed }) => [styles.row, urgent ? styles.urgent : styles.attention, pressed && styles.pressed]}
      >
        <View style={[styles.icon, { backgroundColor: tone }]}>
          <AppIcon name={urgent ? 'exclamation-triangle' : 'truck'} size={15} color={colors.bg} />
        </View>
        <View style={styles.copy}>
          <Text style={[styles.headline, { color: urgent ? colors.text : colors.text }]} numberOfLines={1}>{summary.headline}</Text>
          {summary.detail ? <Text style={styles.detail} numberOfLines={1}>{summary.detail}</Text> : null}
        </View>
        <Text style={[styles.action, { color: tone }]}>{urgent ? 'Check now' : 'Review'}</Text>
        <AppIcon name="chevron-right" size={13} color={tone} />
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  row: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.lg, borderWidth: 1 },
  urgent: { backgroundColor: colors.dangerBg, borderColor: colors.dangerBorder },
  attention: { backgroundColor: colors.accentSoft, borderColor: 'transparent' },
  pressed: { opacity: 0.7 },
  icon: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  copy: { flex: 1, minWidth: 0, gap: 1 },
  headline: { fontSize: fontSize.sm, lineHeight: 19, fontWeight: '800' },
  detail: { color: colors.muted, fontSize: fontSize.xs, lineHeight: 16 },
  action: { fontSize: fontSize.xs, fontWeight: '800' },
});
