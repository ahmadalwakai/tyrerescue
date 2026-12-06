import React, { type ReactNode } from 'react';
import {
  Animated,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, fontSize, radius, sectionTones, space } from '../theme';
import { useFadeSlideIn, usePressScale } from '../motion';
import { ModalSafeAreaView } from './ModalSafeAreaView';

interface AdminModalShellProps {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  keyboardAvoidingEnabled?: boolean;
  chrome?: 'default' | 'plain' | 'solid';
}

interface AdminModalHeaderProps {
  title: string;
  titleNode?: ReactNode;
  subtitle?: string | null;
  actions?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  style?: StyleProp<ViewStyle>;
  /** Kept so existing callers compile; the header no longer draws an accent line. */
  accentVisible?: boolean;
  /** The area of the app this screen belongs to. Its colour (sectionTones) shows as a dot and on the subtitle. */
  area?: keyof typeof sectionTones;
}

interface AdminHeaderButtonProps {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
}

export function AdminModalShell({
  children,
  style,
  keyboardAvoidingEnabled = true,
  chrome = 'default',
}: AdminModalShellProps) {
  const entranceStyle = useFadeSlideIn({ distance: 14, duration: 280 });
  const content = (
    <Animated.View style={[styles.content, entranceStyle]}>{children}</Animated.View>
  );
  return (
    <ModalSafeAreaView
      style={[styles.shell, style]}
      edges={['left', 'right', 'bottom']}
    >
      {chrome === 'default' ? <AdminChromeBackdrop /> : chrome === 'plain' ? <PlainChromeBackdrop /> : null}
      {keyboardAvoidingEnabled ? (
        <KeyboardAvoidingView
          style={styles.keyboardAvoider}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={0}
        >
          {content}
        </KeyboardAvoidingView>
      ) : (
        content
      )}
    </ModalSafeAreaView>
  );
}

// One calm, flat backdrop behind every admin screen. It used to be layered bands,
// boxes and an orange rail; they read as stray lines behind the content.
export function PlainChromeBackdrop() {
  return <View style={[styles.backdrop, styles.noPointerEvents]} />;
}

export function AdminChromeBackdrop() {
  return <View style={[styles.backdrop, styles.noPointerEvents]} />;
}

export function AdminModalHeader({
  title,
  titleNode,
  subtitle,
  actions,
  onClose,
  closeLabel = 'Close',
  style,
  area,
}: AdminModalHeaderProps) {
  const insets = useSafeAreaInsets();
  const entranceStyle = useFadeSlideIn({ distance: 8, duration: 240 });
  const accent = area ? sectionTones[area] : null;
  return (
    <Animated.View style={[styles.header, { paddingTop: Math.max(insets.top, space.md) }, entranceStyle, style]}>
      <View style={styles.copy}>
        {titleNode ?? (
          <Text style={styles.title} numberOfLines={1} ellipsizeMode="tail">
            {title}
          </Text>
        )}
        {subtitle ? (
          <View style={styles.subtitleRow}>
            {accent ? <View style={[styles.accentDot, { backgroundColor: accent }]} /> : null}
            <Text style={[styles.subtitle, accent ? { color: accent } : null]} numberOfLines={1} ellipsizeMode="tail">
              {subtitle}
            </Text>
          </View>
        ) : null}
      </View>
      {actions ? <View style={styles.actions}>{actions}</View> : null}
      {onClose ? (
        <AdminHeaderButton
          label={closeLabel}
          onPress={onClose}
          danger={closeLabel.trim().toLowerCase() === 'close'}
        />
      ) : null}
    </Animated.View>
  );
}

export function AdminHeaderButton({ label, onPress, disabled, primary, danger }: AdminHeaderButtonProps) {
  const { pressScaleStyle, pressIn, pressOut } = usePressScale(Boolean(disabled));
  const handlePressIn = () => {
    pressIn();
  };
  const handlePressOut = () => {
    pressOut();
  };
  return (
    <Pressable
      onPress={onPress}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.button,
        primary && styles.buttonPrimary,
        danger && styles.buttonDanger,
        pressed && !disabled && styles.pressed,
        pressed && !disabled && danger && styles.buttonDangerPressed,
        disabled && styles.disabled,
      ]}
    >
      <Animated.View style={pressScaleStyle}>
        <Text
          style={[
            styles.buttonText,
            primary && styles.buttonPrimaryText,
            danger && styles.buttonDangerText,
          ]}
          numberOfLines={1}
        >
          {label}
        </Text>
      </Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  shell: {
    flex: 1,
    backgroundColor: colors.bg,
    overflow: 'hidden',
  },
  content: {
    flex: 1,
    zIndex: 1,
  },
  keyboardAvoider: {
    flex: 1,
    zIndex: 1,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.bg,
    zIndex: 0,
  },
  noPointerEvents: {
    pointerEvents: 'none',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingBottom: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.borderSoft,
    backgroundColor: colors.bg,
  },
  copy: {
    flex: 1,
    minWidth: 184,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: '900',
    letterSpacing: 0,
  },
  subtitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 3,
  },
  accentDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  subtitle: {
    flexShrink: 1,
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: space.sm,
    maxWidth: '100%',
  },
  button: {
    minHeight: 44,
    paddingHorizontal: space.lg,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.glassStrong,
  },
  buttonPrimary: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  buttonDanger: {
    borderColor: 'transparent',
    backgroundColor: colors.dangerBg,
  },
  buttonDangerPressed: {
    backgroundColor: 'rgba(255,77,99,0.22)',
    borderColor: colors.danger,
    opacity: 0.86,
  },
  buttonText: {
    color: colors.text,
    fontSize: fontSize.xs,
    fontWeight: '800',
  },
  buttonPrimaryText: {
    color: colors.accentText,
  },
  buttonDangerText: {
    color: colors.danger,
    fontWeight: '900',
  },
  pressed: {
    opacity: 0.65,
  },
  disabled: {
    opacity: 0.5,
  },
});
