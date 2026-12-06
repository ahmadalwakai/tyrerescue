import type { ReactNode } from 'react';
import { Animated, Pressable, StyleSheet, Text, View, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors, fontSize, radius } from '../theme';
import { useFadeSlideIn, useLoopingPulse, usePressScale } from '../motion';
import { partyInitials, type ChatSenderParty, type ChatThreadKind } from '@/lib/chat-parties';

/**
 * One colour per party, used everywhere in the hub, so a customer and a driver
 * never look alike: customers cyan, drivers purple, the admin orange (the app
 * accent) and internal notes yellow.
 */
export interface PartyTone { color: string; bg: string; border: string }

export const PARTY_TONES: Record<ChatSenderParty, PartyTone> = {
  customer: { color: colors.cyan, bg: 'rgba(61,215,255,0.10)', border: 'rgba(61,215,255,0.38)' },
  driver: { color: colors.purple, bg: 'rgba(167,139,250,0.12)', border: 'rgba(167,139,250,0.42)' },
  admin: { color: colors.accent, bg: colors.accentSoft, border: colors.glowBorder },
  note: { color: colors.warning, bg: colors.warningBg, border: colors.warningBorder },
};

export function threadTone(kind: ChatThreadKind): PartyTone {
  return kind === 'driver' ? PARTY_TONES.driver : PARTY_TONES.customer;
}

const KIND_ICON: Record<ChatThreadKind, keyof typeof Ionicons.glyphMap> = {
  customer: 'person',
  customer_driver: 'people',
  driver: 'car-sport',
};

/** Fades and slides its content in once, when it mounts (instant with Reduce Motion). */
export function FadeSlideIn({ delay = 0, distance = 10, duration = 240, style, children }: {
  delay?: number;
  distance?: number;
  duration?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const entrance = useFadeSlideIn({ delay, distance, duration });
  return <Animated.View style={[style, entrance]}>{children}</Animated.View>;
}

/** A Pressable that dips slightly while pressed. */
export function PressableScale({ style, disabled, children, ...props }: Omit<PressableProps, 'style' | 'children'> & {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const { pressScaleStyle, pressIn, pressOut } = usePressScale(Boolean(disabled), 0.98);
  return (
    <Animated.View style={pressScaleStyle}>
      <Pressable {...props} disabled={disabled} onPressIn={pressIn} onPressOut={pressOut} style={style}>
        {children}
      </Pressable>
    </Animated.View>
  );
}

/** The thread's avatar: the outside party's initials in its colour, with a small kind icon. */
export function PartyAvatar({ kind, name }: { kind: ChatThreadKind; name: string }) {
  const tone = threadTone(kind);
  const initials = partyInitials(name);
  return (
    <View style={[styles.avatar, { backgroundColor: tone.bg, borderColor: tone.border }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {initials ? <Text style={[styles.avatarText, { color: tone.color }]}>{initials}</Text>
        : <Ionicons name={KIND_ICON[kind]} size={20} color={tone.color} />}
      <View style={[styles.avatarKind, { borderColor: colors.bg, backgroundColor: tone.color }]}>
        <Ionicons name={KIND_ICON[kind]} size={10} color={colors.accentText} />
      </View>
    </View>
  );
}

/** A small coloured label such as "Driver chat". */
export function KindChip({ kind, label }: { kind: ChatThreadKind; label: string }) {
  const tone = threadTone(kind);
  return (
    <View style={[styles.chip, { backgroundColor: tone.bg, borderColor: tone.border }]}>
      <Ionicons name={KIND_ICON[kind]} size={11} color={tone.color} />
      <Text style={[styles.chipText, { color: tone.color }]} numberOfLines={1}>{label}</Text>
    </View>
  );
}

/** The unread count, with a soft pulsing halo (still with Reduce Motion). */
export function UnreadBadge({ count }: { count: number }) {
  const pulse = useLoopingPulse({ active: count > 0, duration: 1800, min: 0, max: 1 });
  if (count <= 0) return null;
  const haloStyle = {
    opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.0, 0.45] }),
    transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.45] }) }],
  };
  return (
    <View style={styles.badgeWrap} accessibilityLabel={`${count} unread`}>
      <Animated.View style={[styles.badgeHalo, haloStyle]} />
      <View style={styles.badge}>
        <Text style={styles.badgeText}>{count > 99 ? '99+' : count}</Text>
      </View>
    </View>
  );
}

/** An inbox tab or section icon. */
export function HubIcon({ name, color, size = 16 }: { name: keyof typeof Ionicons.glyphMap; color: string; size?: number }) {
  return <Ionicons name={name} size={size} color={color} />;
}

/** A dot that pulses while something is live (recording, sending). */
export function PulseDot({ color, active = true }: { color: string; active?: boolean }) {
  const pulse = useLoopingPulse({ active, duration: 1200, min: 0.35, max: 1 });
  return <Animated.View style={[styles.dot, { backgroundColor: color, opacity: pulse }]} />;
}

const styles = StyleSheet.create({
  avatar: {
    width: 46, height: 46, borderRadius: 23, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center',
  },
  avatarText: { fontSize: fontSize.md, fontWeight: '900', letterSpacing: 0.5 },
  avatarKind: {
    position: 'absolute', right: -2, bottom: -2, width: 18, height: 18, borderRadius: 9, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center',
  },
  chip: {
    flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start',
    borderRadius: radius.pill, borderWidth: 1, paddingHorizontal: 8, paddingVertical: 2, maxWidth: '100%',
  },
  chipText: { fontSize: 11, fontWeight: '800', flexShrink: 1 },
  badgeWrap: { minWidth: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
  badgeHalo: { position: 'absolute', width: 24, height: 24, borderRadius: 12, backgroundColor: colors.accent },
  badge: {
    minWidth: 24, height: 24, borderRadius: 12, backgroundColor: colors.accent,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6,
  },
  badgeText: { color: colors.accentText, fontSize: fontSize.xs, fontWeight: '900' },
  dot: { width: 10, height: 10, borderRadius: 5 },
});
