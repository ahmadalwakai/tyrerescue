import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppIcon, type AppIconName } from './icons/AppIcon';
import { USE_NATIVE_DRIVER, useReducedMotion } from './motion';
import { colors, fontSize, radius, sectionTones, space } from './theme';

// The More sheet: every secondary screen and shortcut, grouped into sections.
// Each section has its own colour and its own moving highlight, so the eye learns
// where things live: orange is dispatch, rose is the job in hand, cyan is people,
// green is money, violet is numbers, steel is setup. An action that belongs to no
// section still shows, under "Other", so nothing can go missing from the sheet.

export interface MoreSheetAction {
  id: string;
  label: string;
  icon?: AppIconName;
  description?: string | null;
  disabledReason?: string | null;
  destructive?: boolean;
  onPress: () => void | Promise<void>;
}

type ShimmerKind = 'sweep' | 'twin' | 'reverse' | 'pulse' | 'scan' | 'drift';

interface SectionSpec {
  key: string;
  title: string;
  hint: string;
  icon: AppIconName;
  color: string;
  shimmer: ShimmerKind;
  ids: readonly string[];
}

const SECTIONS: readonly SectionSpec[] = [
  {
    key: 'dispatch',
    title: 'Dispatch',
    hint: 'Today, jobs, routes and drivers',
    icon: 'truck',
    color: sectionTones.dispatch,
    shimmer: 'sweep',
    ids: ['today-bookings', 'active-jobs', 'admin-routes', 'driver-tracking', 'driver-journeys', 'admin-bookings'],
  },
  {
    key: 'job',
    title: 'This job',
    hint: 'Quick entry, share, navigate and take payment',
    icon: 'bolt',
    color: sectionTones.job,
    shimmer: 'twin',
    ids: [
      'quick-entry',
      'copy-location-link', 'location-whatsapp', 'location-sms', 'location-email',
      'open-maps', 'open-directions', 'open-waze', 'copy-route', 'copy-coords',
      'copy-quote-message', 'send-quote', 'copy-customer-message', 'send-customer-whatsapp', 'copy-job-details',
      'copy-payment-instructions', 'copy-payment-link', 'open-payment-link', 'whatsapp-payment-link',
      'clear-draft',
    ],
  },
  {
    key: 'people',
    title: 'Customers & calls',
    hint: 'Workspace, chats, callbacks and the phone line',
    icon: 'comments',
    color: sectionTones.people,
    shimmer: 'reverse',
    ids: ['workspace', 'recent-customers', 'chat-hub', 'message-sender', 'admin-callbacks', 'admin-contacts', 'phone-line', 'whatsapp-inbox', 'virtual-landline', 'bonline-calls'],
  },
  {
    key: 'money',
    title: 'Money & stock',
    hint: 'Quotes, invoices, tyres and payroll',
    icon: 'gbp',
    color: sectionTones.money,
    shimmer: 'pulse',
    ids: ['saved-quotes', 'admin-invoices', 'admin-revenue', 'admin-stock', 'garage', 'tax-payroll'],
  },
  {
    key: 'insights',
    title: 'Insights',
    hint: 'Visitors, traffic and demand',
    icon: 'line-chart',
    color: sectionTones.insights,
    shimmer: 'scan',
    ids: ['admin-visitors', 'admin-traffic', 'admin-demand'],
  },
  {
    key: 'setup',
    title: 'Setup',
    hint: 'Workspaces, devices and alerts',
    icon: 'sliders',
    color: sectionTones.setup,
    shimmer: 'drift',
    ids: ['project-sources', 'slipvault-app', 'admin-devices', 'add-admin', 'notification-setup', 'test-urgent-alert', 'logout'],
  },
];

const OTHER: SectionSpec = { key: 'other', title: 'Other', hint: 'Everything else', icon: 'ellipsis-h', color: '#C6D0EA', shimmer: 'drift', ids: [] };

const SHEET_BG = '#070B18';
const TILE_BG = 'rgba(255,255,255,0.045)';
const TILE_BORDER = 'rgba(255,255,255,0.07)';

/** "#RRGGBB" with an alpha, as rgba(). */
function tint(hex: string, alpha: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(value >> 16) & 255},${(value >> 8) & 255},${value & 255},${alpha})`;
}

export interface MoreSheetSection {
  spec: SectionSpec;
  actions: MoreSheetAction[];
}

/** Sorts actions into their sections, in section order; unknown ids land in "Other". */
export function groupMoreActions(actions: readonly MoreSheetAction[], query = ''): MoreSheetSection[] {
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? actions.filter((action) => `${action.label} ${action.description ?? ''}`.toLowerCase().includes(needle))
    : actions;
  const claimed = new Set<string>();
  const sections: MoreSheetSection[] = [];
  for (const spec of SECTIONS) {
    const order = new Map(spec.ids.map((id, index) => [id, index]));
    const mine = visible.filter((action) => order.has(action.id)).sort((a, b) => (order.get(a.id) as number) - (order.get(b.id) as number));
    mine.forEach((action) => claimed.add(action.id));
    if (mine.length > 0) sections.push({ spec, actions: mine });
  }
  const rest = visible.filter((action) => !claimed.has(action.id));
  if (rest.length > 0) sections.push({ spec: OTHER, actions: rest });
  return sections;
}

/** The moving highlight on a section header. One look per section; still when motion is reduced. */
function SectionShimmer({ kind, color, width }: { kind: ShimmerKind; color: string; width: number }) {
  const reducedMotion = useReducedMotion();
  const [progress] = useState(() => new Animated.Value(0));

  useEffect(() => {
    progress.setValue(0);
    if (reducedMotion || width === 0) return undefined;
    const duration = { sweep: 2200, twin: 1500, reverse: 2800, pulse: 1900, scan: 2400, drift: 4200 }[kind];
    const forward = Animated.timing(progress, { toValue: 1, duration, easing: Easing.inOut(Easing.ease), useNativeDriver: USE_NATIVE_DRIVER });
    const back = Animated.timing(progress, { toValue: 0, duration, easing: Easing.inOut(Easing.ease), useNativeDriver: USE_NATIVE_DRIVER });
    // Pulse and scan go there and back; the others run one way and start again.
    const loop = Animated.loop(kind === 'pulse' || kind === 'scan' ? Animated.sequence([forward, back]) : forward);
    loop.start();
    return () => loop.stop();
  }, [kind, progress, reducedMotion, width]);

  if (reducedMotion || width === 0) return null;

  if (kind === 'pulse') {
    return <Animated.View style={[styles.shimmerFill, { backgroundColor: tint(color, 0.2), opacity: progress }]} />;
  }
  if (kind === 'scan') {
    const translateX = progress.interpolate({ inputRange: [0, 1], outputRange: [0, width - 3] });
    return <Animated.View style={[styles.shimmerBand, { width: 3, backgroundColor: tint(color, 0.9), transform: [{ translateX }] }]} />;
  }

  const band = { sweep: 54, twin: 16, reverse: 120, drift: 180 }[kind];
  const skew = { sweep: '-20deg', twin: '-28deg', reverse: '16deg', drift: '-8deg' }[kind];
  const alpha = { sweep: 0.3, twin: 0.42, reverse: 0.16, drift: 0.1 }[kind];
  const range = kind === 'reverse' ? [width + band, -band * 2] : [-band * 2, width + band];
  const translateX = progress.interpolate({ inputRange: [0, 1], outputRange: range });
  return (
    <>
      <Animated.View style={[styles.shimmerBand, { width: band, backgroundColor: tint(color, alpha), transform: [{ translateX }, { skewX: skew }] }]} />
      {kind === 'twin' ? (
        <Animated.View style={[styles.shimmerBand, { left: 34, width: band / 2, backgroundColor: tint('#FFFFFF', 0.3), transform: [{ translateX }, { skewX: skew }] }]} />
      ) : null}
    </>
  );
}

function SectionHeader({ spec, count }: { spec: SectionSpec; count: number }) {
  const [width, setWidth] = useState(0);
  return (
    <View
      accessibilityRole="header"
      accessibilityLabel={`${spec.title}, ${count} ${count === 1 ? 'item' : 'items'}`}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={[styles.sectionHeader, { backgroundColor: tint(spec.color, 0.11) }]}
    >
      <SectionShimmer kind={spec.shimmer} color={spec.color} width={width} />
      <View style={[styles.sectionIcon, { backgroundColor: spec.color }]}>
        <AppIcon name={spec.icon} size={15} color={SHEET_BG} />
      </View>
      <View style={styles.sectionCopy}>
        <Text style={[styles.sectionTitle, { color: spec.color }]} numberOfLines={1}>{spec.title}</Text>
        <Text style={styles.sectionHint} numberOfLines={1}>{spec.hint}</Text>
      </View>
      <View style={[styles.sectionCount, { borderColor: tint(spec.color, 0.5) }]}>
        <Text style={[styles.sectionCountText, { color: spec.color }]}>{count}</Text>
      </View>
    </View>
  );
}

function Tile({ action, icon, color, onPress }: { action: MoreSheetAction; icon: AppIconName; color: string; onPress: () => void }) {
  const disabled = Boolean(action.disabledReason);
  const tone = action.destructive ? colors.danger : color;
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      accessibilityRole="button"
      accessibilityLabel={action.label}
      accessibilityHint={action.disabledReason ?? action.description ?? undefined}
      accessibilityState={{ disabled }}
      style={({ pressed }) => [
        styles.tile,
        pressed && !disabled && { backgroundColor: tint(tone, 0.16), borderColor: tint(tone, 0.6) },
        disabled && styles.tileDisabled,
      ]}
    >
      <View style={[styles.tileIcon, { backgroundColor: tint(tone, disabled ? 0.08 : 0.16) }]}>
        <AppIcon name={icon} size={16} color={disabled ? colors.subtle : tone} />
      </View>
      <View style={styles.tileCopy}>
        <Text style={[styles.tileLabel, action.destructive && { color: colors.danger }]} numberOfLines={2}>{action.label}</Text>
        {action.disabledReason ? (
          <Text style={styles.tileReason} numberOfLines={2}>{action.disabledReason}</Text>
        ) : action.description ? (
          <Text style={styles.tileDescription} numberOfLines={2}>{action.description}</Text>
        ) : null}
      </View>
    </Pressable>
  );
}

interface Props {
  visible: boolean;
  actions: readonly MoreSheetAction[];
  /** The icon for an action that does not carry its own. */
  iconFor: (action: MoreSheetAction) => AppIconName;
  onClose: () => void;
  onDismiss?: () => void;
}

export function MoreSheet({ visible, actions, iconFor, onClose, onDismiss }: Props) {
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState('');
  const pendingAction = useRef<MoreSheetAction['onPress'] | null>(null);
  const closing = useRef(false);
  const scroll = useRef<ScrollView>(null);
  const offsets = useRef(new Map<string, number>());

  useEffect(() => { if (visible) closing.current = false; }, [visible]);
  useEffect(() => () => { pendingAction.current = null; }, []);

  const sections = useMemo(() => groupMoreActions(actions, query), [actions, query]);

  const runPendingAction = () => {
    const action = pendingAction.current;
    pendingAction.current = null;
    if (action) void action();
  };

  const choose = (action: MoreSheetAction) => {
    if (closing.current) return;
    closing.current = true;
    pendingAction.current = action.onPress;
    setQuery('');
    onClose();
    // iOS must finish dismissing More before presenting its destination.
    if (Platform.OS !== 'ios') runPendingAction();
  };

  return (
    <Modal visible={visible} animationType="slide" transparent statusBarTranslucent onRequestClose={onClose} onDismiss={() => { runPendingAction(); onDismiss?.(); }}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close More">
        <Pressable style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, space.md) }]} onPress={() => {}} accessible={false}>
          <View style={styles.grabber} />
          <View style={styles.header}>
            <View style={styles.headerCopy}>
              <Text style={styles.title}>More</Text>
              <Text style={styles.subtitle}>{actions.length} tools in {groupMoreActions(actions).length} groups</Text>
            </View>
            <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" hitSlop={8} style={({ pressed }) => [styles.close, pressed && styles.closePressed]}>
              <AppIcon name="times" size={18} color={colors.text} />
            </Pressable>
          </View>

          <View style={styles.search}>
            <AppIcon name="search" size={14} color={colors.subtle} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Find a tool"
              placeholderTextColor={colors.disabledText}
              style={styles.searchInput}
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              accessibilityLabel="Find a tool"
            />
            {query ? (
              <Pressable onPress={() => setQuery('')} accessibilityRole="button" accessibilityLabel="Clear search" hitSlop={10}>
                <AppIcon name="times-circle" size={16} color={colors.subtle} />
              </Pressable>
            ) : null}
          </View>

          {!query && sections.length > 1 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.jumpBar} contentContainerStyle={styles.jumpRow} keyboardShouldPersistTaps="handled">
              {sections.map(({ spec }) => (
                <Pressable
                  key={spec.key}
                  onPress={() => scroll.current?.scrollTo({ y: offsets.current.get(spec.key) ?? 0, animated: true })}
                  accessibilityRole="button"
                  accessibilityLabel={`Jump to ${spec.title}`}
                  style={({ pressed }) => [styles.jump, { borderColor: tint(spec.color, 0.45), backgroundColor: tint(spec.color, pressed ? 0.24 : 0.1) }]}
                >
                  <View style={[styles.jumpDot, { backgroundColor: spec.color }]} />
                  <Text style={[styles.jumpText, { color: spec.color }]}>{spec.title}</Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}

          <ScrollView ref={scroll} contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            {sections.length === 0 ? <Text style={styles.empty}>Nothing matches “{query.trim()}”.</Text> : null}
            {sections.map(({ spec, actions: sectionActions }) => (
              <View key={spec.key} style={styles.section} onLayout={(event) => { offsets.current.set(spec.key, event.nativeEvent.layout.y); }}>
                <SectionHeader spec={spec} count={sectionActions.length} />
                <View style={styles.grid}>
                  {sectionActions.map((action) => (
                    <Tile key={action.id} action={action} icon={action.icon ?? iconFor(action)} color={spec.color} onPress={() => choose(action)} />
                  ))}
                </View>
              </View>
            ))}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '92%',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    backgroundColor: SHEET_BG,
    paddingHorizontal: space.md,
    paddingTop: space.sm,
  },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.22)', marginBottom: space.sm },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginBottom: space.sm },
  headerCopy: { flex: 1 },
  title: { color: colors.text, fontSize: fontSize.xxl, fontWeight: '900', letterSpacing: -0.4 },
  subtitle: { color: colors.subtle, fontSize: fontSize.xs, fontWeight: '600', marginTop: 1 },
  close: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.08)' },
  closePressed: { backgroundColor: 'rgba(255,255,255,0.18)' },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 44,
    borderRadius: radius.md,
    backgroundColor: 'rgba(255,255,255,0.06)',
    paddingHorizontal: space.md,
  },
  searchInput: { flex: 1, color: colors.text, fontSize: fontSize.sm, paddingVertical: 10, ...(Platform.OS === 'web' ? { outlineStyle: 'none' as never } : null) },
  jumpBar: { flexGrow: 0, flexShrink: 0, minHeight: 34, marginTop: space.sm },
  jumpRow: { gap: space.xs, paddingRight: space.md, alignItems: 'center' },
  jump: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: radius.pill, paddingHorizontal: 12, minHeight: 34 },
  jumpDot: { width: 7, height: 7, borderRadius: 4 },
  jumpText: { fontSize: fontSize.xs, fontWeight: '800' },
  list: { paddingTop: space.md, paddingBottom: space.lg, gap: space.lg },
  empty: { color: colors.muted, fontSize: fontSize.sm, textAlign: 'center', paddingVertical: space.xl },
  section: { gap: space.sm },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderRadius: 16,
    paddingHorizontal: space.sm,
    paddingVertical: 9,
    overflow: 'hidden',
    position: 'relative',
  },
  sectionIcon: { width: 32, height: 32, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  sectionCopy: { flex: 1, minWidth: 0 },
  sectionTitle: { fontSize: fontSize.md, fontWeight: '900', letterSpacing: 0.2 },
  sectionHint: { color: colors.subtle, fontSize: 11, fontWeight: '600', marginTop: 1 },
  sectionCount: { minWidth: 28, height: 24, borderRadius: 12, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 7 },
  sectionCountText: { fontSize: 11, fontWeight: '900' },
  shimmerFill: { ...StyleSheet.absoluteFillObject, pointerEvents: 'none' },
  shimmerBand: { position: 'absolute', top: -10, bottom: -10, left: 0, pointerEvents: 'none' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: space.xs },
  tile: {
    width: '49%',
    minHeight: 66,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderWidth: 1,
    borderColor: TILE_BORDER,
    borderRadius: 16,
    backgroundColor: TILE_BG,
    paddingHorizontal: space.sm,
    paddingVertical: 9,
  },
  tileDisabled: { opacity: 0.5 },
  tileIcon: { width: 34, height: 34, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  tileCopy: { flex: 1, minWidth: 0 },
  tileLabel: { color: colors.text, fontSize: 13, lineHeight: 17, fontWeight: '800' },
  tileDescription: { color: colors.subtle, fontSize: 10.5, lineHeight: 14, fontWeight: '600', marginTop: 2 },
  tileReason: { color: colors.warning, fontSize: 10.5, lineHeight: 14, fontWeight: '700', marginTop: 2 },
});
