import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Linking, Modal, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { api, getApiContextRevision } from '@/lib/api';
import { buildWhatsAppUrl } from '@/lib/customer-message';
import {
  DAILY_CALLER_STAGE, callerBookingsPath, callerLine, callerTime, dayHeading, newestBookingRef, ordinal, type DailyCallerTone,
} from '@/lib/daily-callers-presentation';
import { londonToday, shiftDate } from '@/lib/routes';
import { normalizeDailyCallers, type DailyCaller, type DailyCallersResponse } from '@/types/daily-callers';
import { AdminModalHeader, AdminModalShell } from './layout/AdminModalShell';
import { AppButton } from './ui';
import { colors, fontSize, radius, space } from './theme';

const REFRESH_MS = 30_000;

const TONE_COLORS: Record<DailyCallerTone, { fg: string; bg: string }> = {
  success: { fg: colors.success, bg: colors.successBg },
  accent: { fg: colors.accent, bg: colors.accentMuted },
  info: { fg: colors.cyan, bg: colors.infoBg },
  danger: { fg: colors.danger, bg: colors.dangerBg },
  muted: { fg: colors.muted, bg: colors.cardMuted },
};

interface Props {
  visible: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  /** Opens the booking (closing this screen first). */
  onOpenBooking: (refNumber: string) => void;
  /** The number has no booking yet: start one with it (closing this screen first). */
  onStartBooking: (phone: string) => void;
}

const callerKey = (caller: DailyCaller) => `${caller.order}:${caller.phone}`;

/**
 * Owner's rule (16 Dec 2026): one list of the day's callers, first to last.
 * bOnline rings, and numbers a link went to without ringing that line (the
 * call came in on another phone).
 */
export function DailyCallersModal({ visible, onClose, onDismiss, onOpenBooking, onStartBooking }: Props) {
  const [day, setDay] = useState(() => londonToday());
  const [data, setData] = useState<DailyCallersResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  /** The list was showing today when last looked at: it follows the day over midnight. */
  const followsTodayRef = useRef(true);
  /** The caller whose booking is being looked up, and why that failed. */
  const [lookup, setLookup] = useState<{ key: string; error: string | null } | null>(null);
  const lookupRef = useRef(0);

  // Owner (16 Dec 2026): tapping a caller goes to that number's booking.
  // The booking made from today's link wins; otherwise the newest booking for
  // the number; with none, a new booking starts with the number filled in.
  const openCaller = useCallback(async (caller: DailyCaller) => {
    if (caller.bookingRef) { onOpenBooking(caller.bookingRef); return; }
    const request = ++lookupRef.current;
    const revision = getApiContextRevision();
    const key = callerKey(caller);
    setLookup({ key, error: null });
    try {
      const refNumber = newestBookingRef(await api.get<unknown>(callerBookingsPath(caller.phone)));
      if (request !== lookupRef.current || revision !== getApiContextRevision()) return;
      setLookup(null);
      if (refNumber) onOpenBooking(refNumber);
      else onStartBooking(caller.phone);
    } catch {
      if (request !== lookupRef.current) return;
      setLookup({ key, error: "Couldn't look up this number's bookings. Check the connection and tap again." });
    }
  }, [onOpenBooking, onStartBooking]);

  useEffect(() => {
    if (visible) return;
    lookupRef.current += 1;
    setLookup(null);
  }, [visible]);

  const load = useCallback(async (target: string, mode: 'load' | 'refresh' | 'quiet' = 'load') => {
    const request = ++requestRef.current;
    const revision = getApiContextRevision();
    if (mode === 'load') setLoading(true);
    if (mode === 'refresh') setRefreshing(true);
    try {
      const raw = await api.get<unknown>(`/api/mobile/admin/phone/daily-callers?date=${encodeURIComponent(target)}`);
      if (request !== requestRef.current || revision !== getApiContextRevision()) return;
      const next = normalizeDailyCallers(raw);
      if (!next) throw new Error('The calls list came back in an unexpected shape.');
      setData(next);
      setError(null);
    } catch (err) {
      if (request !== requestRef.current) return;
      setError(err instanceof Error ? err.message : 'The calls list could not load.');
    } finally {
      if (request === requestRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  // Opens on today every time.
  useEffect(() => {
    if (!visible) return;
    const today = londonToday();
    followsTodayRef.current = true;
    setDay(today);
    setData(null);
    void load(today);
  }, [visible, load]);

  // Today keeps itself current, and moves to the new day at midnight.
  useEffect(() => {
    if (!visible) return undefined;
    const tick = () => {
      const today = londonToday();
      if (day === today) { void load(day, 'quiet'); return; }
      if (followsTodayRef.current) {
        setDay(today);
        setData(null);
        void load(today);
      }
    };
    const timer = setInterval(() => { if (AppState.currentState === 'active') tick(); }, REFRESH_MS);
    const subscription = AppState.addEventListener('change', (state) => { if (state === 'active') tick(); });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [visible, day, load]);

  const today = londonToday();
  const changeDay = (next: string) => {
    if (next > today) return;
    followsTodayRef.current = next === today;
    setDay(next);
    setData(null);
    void load(next);
  };
  const callers = data?.date === day ? data.callers : [];
  const summary = data?.date === day ? data.summary : null;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose} onDismiss={onDismiss}>
      <AdminModalShell>
        <AdminModalHeader area="people" title={day === today ? "Today's calls" : 'Calls'} subtitle="Every caller, first to last" onClose={onClose} />
        <View style={s.dayRow}>
          <Pressable onPress={() => changeDay(shiftDate(day, -1))} style={({ pressed }) => [s.dayButton, pressed && s.pressed]}
            accessibilityRole="button" accessibilityLabel="Previous day" testID="daily-callers-previous-day">
            <Text style={s.dayButtonText}>‹</Text>
          </Pressable>
          <Pressable onPress={() => changeDay(today)} disabled={day === today} style={s.dayLabelWrap}
            accessibilityRole="button" accessibilityLabel={day === today ? 'Showing today' : 'Back to today'}>
            <Text style={s.dayLabel}>{day === today ? `Today · ${dayHeading(day)}` : dayHeading(day)}</Text>
            {day !== today ? <Text style={s.dayHint}>Tap for today</Text> : null}
          </Pressable>
          <Pressable onPress={() => changeDay(shiftDate(day, 1))} disabled={day >= today}
            style={({ pressed }) => [s.dayButton, day >= today && s.dayButtonOff, pressed && s.pressed]}
            accessibilityRole="button" accessibilityLabel="Next day" accessibilityState={{ disabled: day >= today }} testID="daily-callers-next-day">
            <Text style={[s.dayButtonText, day >= today && s.dayButtonTextOff]}>›</Text>
          </Pressable>
        </View>
        {summary ? (
          <View style={s.summaryRow}>
            <SummaryFigure value={summary.callers} label={summary.callers === 1 ? 'caller' : 'callers'} />
            <SummaryFigure value={summary.booked} label="booked" tone="success" />
            <SummaryFigure value={summary.callBack} label="to call back" tone={summary.callBack > 0 ? 'danger' : 'muted'} />
          </View>
        ) : null}
        <ScrollView contentContainerStyle={s.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { void load(day, 'refresh'); }} tintColor={colors.accent} />}>
          {loading && !summary ? <ActivityIndicator color={colors.accent} style={s.spinner} /> : null}
          {error ? (
            <View style={s.errorCard}>
              <Text style={s.error}>{error}</Text>
              <AppButton label="Try again" variant="secondary" onPress={() => { void load(day); }} />
            </View>
          ) : null}
          {data && data.date === day && !data.bonlineEnabled ? (
            <Text style={s.caption}>bOnline calls are not shown for this account: only numbers a link was sent to.</Text>
          ) : null}
          {summary && callers.length === 0 && !error ? (
            <Text style={s.empty}>{day === today ? 'No calls yet today.' : 'No calls that day.'}</Text>
          ) : null}
          {callers.map((caller) => (
            <CallerRow key={callerKey(caller)} caller={caller}
              busy={lookup?.key === callerKey(caller) && !lookup.error}
              lookupError={lookup?.key === callerKey(caller) ? lookup.error : null}
              onOpen={(row) => { if (!lookup || lookup.error) void openCaller(row); }} />
          ))}
        </ScrollView>
      </AdminModalShell>
    </Modal>
  );
}

function SummaryFigure({ value, label, tone = 'muted' }: { value: number; label: string; tone?: DailyCallerTone }) {
  return (
    <View style={s.summaryFigure}>
      <Text style={[s.summaryValue, tone !== 'muted' && { color: TONE_COLORS[tone].fg }]}>{value}</Text>
      <Text style={s.summaryLabel}>{label}</Text>
    </View>
  );
}

function CallerRow({ caller, busy, lookupError, onOpen }: {
  caller: DailyCaller;
  busy: boolean;
  lookupError: string | null;
  onOpen: (caller: DailyCaller) => void;
}) {
  const stage = DAILY_CALLER_STAGE[caller.stage];
  const tone = TONE_COLORS[stage.tone];
  const whatsapp = buildWhatsAppUrl(caller.phone, '')?.replace(/\?text=$/, '') ?? null;
  const time = callerTime(caller.firstAt);
  const lastTime = callerTime(caller.lastAt);
  return (
    <Pressable onPress={() => onOpen(caller)} disabled={busy} testID="daily-caller-row"
      accessibilityRole="button" accessibilityHint="Opens this caller's booking"
      accessibilityLabel={`${ordinal(caller.order)} caller, ${caller.name ?? caller.phone}, ${time}, ${stage.label}`}
      style={({ pressed }) => [s.card, caller.stage === 'missed' && s.cardMissed, pressed && s.pressed]}>
      <View style={s.cardTop}>
        <View style={[s.order, caller.stage === 'missed' && s.orderMissed]}>
          <Text style={[s.orderText, caller.stage === 'missed' && s.orderTextMissed]}>{caller.order}</Text>
        </View>
        <View style={s.cardMain}>
          <Text style={s.phone} numberOfLines={1}>{caller.name ?? caller.phone}</Text>
          {caller.name ? <Text style={s.subPhone} numberOfLines={1}>{caller.phone}</Text> : null}
          <Text style={s.caption} numberOfLines={1}>
            {time}{lastTime && lastTime !== time ? `–${lastTime}` : ''} · {callerLine(caller)}
          </Text>
        </View>
        <View style={[s.stage, { backgroundColor: tone.bg }]}>
          <Text style={[s.stageText, { color: tone.fg }]} numberOfLines={2}>{stage.label}</Text>
        </View>
      </View>
      <View style={s.actions}>
        <AppButton label="Call" variant={caller.stage === 'missed' ? 'primary' : 'secondary'}
          onPress={() => { void Linking.openURL(`tel:${caller.phone.replace(/[^+\d]/g, '')}`); }} style={s.action} />
        {whatsapp ? (
          <AppButton label="WhatsApp" variant="secondary" onPress={() => { void Linking.openURL(whatsapp); }} style={s.action} />
        ) : null}
        <AppButton label="Booking" variant={caller.stage === 'missed' ? 'secondary' : 'primary'} loading={busy}
          onPress={() => onOpen(caller)} style={s.action} testID="daily-caller-booking" />
      </View>
      {lookupError ? <Text style={s.error}>{lookupError}</Text> : null}
    </Pressable>
  );
}

const s = StyleSheet.create({
  dayRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginHorizontal: space.lg, marginBottom: space.sm },
  dayButton: {
    width: 48, height: 48, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
    alignItems: 'center', justifyContent: 'center', backgroundColor: colors.card,
  },
  dayButtonOff: { opacity: 0.4 },
  dayButtonText: { color: colors.text, fontSize: 26, fontWeight: '700', marginTop: -2 },
  dayButtonTextOff: { color: colors.muted },
  dayLabelWrap: { flex: 1, alignItems: 'center' },
  dayLabel: { color: colors.text, fontSize: fontSize.md, fontWeight: '900' },
  dayHint: { color: colors.accent, fontSize: fontSize.xs, fontWeight: '700', marginTop: 2 },
  pressed: { opacity: 0.7 },
  summaryRow: { flexDirection: 'row', gap: space.sm, marginHorizontal: space.lg, marginBottom: space.sm },
  summaryFigure: {
    flex: 1, backgroundColor: colors.card, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
    paddingVertical: space.sm, alignItems: 'center',
  },
  summaryValue: { color: colors.text, fontSize: fontSize.xl, fontWeight: '900', fontVariant: ['tabular-nums'] },
  summaryLabel: { color: colors.muted, fontSize: fontSize.xs, fontWeight: '700' },
  content: { padding: space.lg, paddingTop: space.sm, gap: space.md, paddingBottom: space.xxl },
  spinner: { marginTop: space.xl },
  card: { backgroundColor: colors.card, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, padding: space.md, gap: space.sm },
  cardMissed: { borderColor: colors.dangerBorder },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  order: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: colors.accentMuted,
    alignItems: 'center', justifyContent: 'center',
  },
  orderMissed: { backgroundColor: colors.dangerBg },
  orderText: { color: colors.accent, fontSize: fontSize.md, fontWeight: '900', fontVariant: ['tabular-nums'] },
  orderTextMissed: { color: colors.danger },
  cardMain: { flex: 1, minWidth: 0, gap: 2 },
  phone: { color: colors.text, fontSize: fontSize.lg, fontWeight: '800' },
  subPhone: { color: colors.muted, fontSize: fontSize.sm, fontWeight: '700' },
  caption: { color: colors.subtle, fontSize: fontSize.xs, lineHeight: 18 },
  stage: { maxWidth: 112, borderRadius: radius.pill, paddingVertical: 4, paddingHorizontal: space.sm },
  stageText: { fontSize: fontSize.xs, fontWeight: '800', textAlign: 'center' },
  actions: { flexDirection: 'row', gap: space.sm },
  action: { flex: 1, minHeight: 44 },
  errorCard: { backgroundColor: colors.dangerBg, borderRadius: radius.sm, padding: space.md, gap: space.sm },
  error: { color: colors.danger, fontSize: fontSize.sm, lineHeight: 20 },
  empty: { color: colors.muted, fontSize: fontSize.md, textAlign: 'center', paddingVertical: space.xxl },
});
