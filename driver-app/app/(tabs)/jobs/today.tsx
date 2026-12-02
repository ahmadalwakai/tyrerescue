import { useCallback, useState } from 'react';
import { Linking, Platform, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { colors, fontSize, radius, spacing } from '@/constants/theme';
import { driverApi, type DayRoute, type DayRouteStop } from '@/api/client';
import { useRefreshOnFocus } from '@/hooks/useRefreshOnFocus';
import { useLivePolling } from '@/hooks/useLivePolling';
import { AnimatedPressable } from '@/components/AnimatedPressable';
import { EmptyState } from '@/components/EmptyState';
import { LoadingScreen } from '@/components/LoadingScreen';
import { lightHaptic } from '@/services/haptics';
import { useI18n } from '@/i18n';
import { buildAppleMapsNavigationUrl } from '@/lib/navigation/apple-maps';
import { buildGoogleMapsNavigationUrl, buildGoogleMapsSearchUrl } from '@/lib/navigation/google-maps';

// The driver's route for one day: the stops the office assigned, in the office's
// order. The next stop is the first one not yet completed.

const LONDON_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
const LONDON_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
const ROUTE_DATE = /^\d{4}-\d{2}-\d{2}$/;

function londonDay(offsetDays: number): string {
  const [year, month, day] = LONDON_DATE.format(new Date()).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + offsetDays)).toISOString().slice(0, 10);
}

function time(value: string | null): string {
  if (!value) return '--:--';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '--:--' : LONDON_TIME.format(date);
}

function navigationUrl(stop: DayRouteStop): string | null {
  const hasPoint = stop.lat !== null && stop.lng !== null;
  if (Platform.OS === 'ios') {
    return buildAppleMapsNavigationUrl(hasPoint ? { lat: stop.lat, lng: stop.lng } : null, stop.addressLine);
  }
  if (hasPoint) return buildGoogleMapsNavigationUrl({ lat: stop.lat as number, lng: stop.lng as number });
  return stop.addressLine.trim() ? buildGoogleMapsSearchUrl(stop.addressLine) : null;
}

export default function DayRouteScreen() {
  const router = useRouter();
  const { t } = useI18n();
  const params = useLocalSearchParams<{ date?: string }>();
  const today = londonDay(0);
  const tomorrow = londonDay(1);
  const [date, setDate] = useState(() => (params.date && ROUTE_DATE.test(params.date) ? params.date : today));
  const [route, setRoute] = useState<DayRoute | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setRoute(await driverApi.getDayRoute(date));
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [date]);

  useRefreshOnFocus(load);
  useLivePolling(load, true, 30_000);

  const pickDate = (next: string) => {
    if (next === date) return;
    lightHaptic();
    setRoute(null);
    setLoading(true);
    setDate(next);
  };

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const navigate = (stop: DayRouteStop) => {
    lightHaptic();
    const url = navigationUrl(stop);
    if (url) void Linking.openURL(url).catch(() => undefined);
  };

  const stops = route?.stops ?? [];
  const done = stops.filter((stop) => stop.status === 'completed').length;

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ title: t('dayRoute.title') }} />
      <View style={styles.dayRow}>
        {[{ value: today, label: t('dayRoute.today') }, { value: tomorrow, label: t('dayRoute.tomorrow') }].map((option) => (
          <AnimatedPressable
            key={option.value}
            style={[styles.dayChip, date === option.value && styles.dayChipActive]}
            onPress={() => pickDate(option.value)}
            pressScale={0.96}
          >
            <Text style={[styles.dayChipText, date === option.value && styles.dayChipTextActive]}>{option.label}</Text>
          </AnimatedPressable>
        ))}
        {date !== today && date !== tomorrow ? <Text style={styles.dayOther}>{date}</Text> : null}
      </View>

      {loading && !route ? <LoadingScreen /> : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
        >
          {failed && !route ? (
            <EmptyState icon="cloud-offline-outline" title={t('dayRoute.loadFailed')} message={t('dayRoute.pullToRetry')} />
          ) : stops.length === 0 ? (
            <EmptyState icon="map-outline" title={t('dayRoute.empty')} message={t('dayRoute.emptyHint')} />
          ) : (
            <>
              <Text style={styles.summary}>
                {t('dayRoute.summary', { count: stops.length, done, miles: route?.totalMiles ?? 0 })}
              </Text>
              {stops.map((stop) => {
                const isNext = stop.refNumber === route?.nextStopRef;
                const isDone = stop.status === 'completed';
                const late = stop.lateMinutes > 0 && !isDone;
                return (
                  <View key={stop.bookingId} style={[styles.stop, isNext && styles.stopNext, isDone && styles.stopDone]}>
                    <View style={styles.stopHead}>
                      <View style={[styles.number, isNext && styles.numberNext, isDone && styles.numberDone]}>
                        {isDone
                          ? <Ionicons name="checkmark" size={16} color="#0B0F1A" />
                          : <Text style={styles.numberText}>{stop.position}</Text>}
                      </View>
                      <View style={styles.stopCopy}>
                        <Text style={styles.window}>{time(stop.scheduledAt)}-{time(stop.windowEndAt)}</Text>
                        <Text style={styles.customer} numberOfLines={1}>{stop.customerName} · #{stop.refNumber}</Text>
                      </View>
                      {isNext ? <Text style={styles.nextBadge}>{t('dayRoute.next')}</Text> : null}
                    </View>
                    <Text style={styles.address}>{stop.addressLine}</Text>
                    {stop.tyreSize ? (
                      <Text style={styles.meta}>
                        {stop.quantity ?? 1} x {stop.tyreSize}{stop.specialOrder ? ` · ${t('dayRoute.specialOrder')}` : ''}
                      </Text>
                    ) : null}
                    {stop.plannedArrivalAt && !isDone ? (
                      <Text style={[styles.meta, late && styles.late]}>
                        {late
                          ? t('dayRoute.plannedLate', { time: time(stop.plannedArrivalAt), minutes: stop.lateMinutes })
                          : t('dayRoute.planned', { time: time(stop.plannedArrivalAt) })}
                      </Text>
                    ) : null}
                    <View style={styles.actions}>
                      {!isDone ? (
                        <AnimatedPressable style={[styles.action, isNext && styles.actionPrimary]} onPress={() => navigate(stop)} pressScale={0.96}>
                          <Ionicons name="navigate" size={16} color={isNext ? '#0B0F1A' : colors.accent} />
                          <Text style={[styles.actionText, isNext && styles.actionTextPrimary]}>{t('dayRoute.navigate')}</Text>
                        </AnimatedPressable>
                      ) : null}
                      <AnimatedPressable
                        style={styles.action}
                        onPress={() => { lightHaptic(); router.push(`/(tabs)/jobs/${stop.refNumber}`); }}
                        pressScale={0.96}
                      >
                        <Ionicons name="document-text-outline" size={16} color={colors.accent} />
                        <Text style={styles.actionText}>{t('dayRoute.openJob')}</Text>
                      </AnimatedPressable>
                    </View>
                  </View>
                );
              })}
              <Text style={styles.footnote}>{t('dayRoute.footnote')}</Text>
            </>
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  dayRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.md },
  dayChip: { minHeight: 44, paddingHorizontal: spacing.lg, borderRadius: radius.full, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
  dayChipActive: { backgroundColor: colors.accent, borderColor: colors.accent },
  dayChipText: { color: colors.text, fontSize: fontSize.sm, fontFamily: 'Inter_600SemiBold' },
  dayChipTextActive: { color: '#0B0F1A' },
  dayOther: { color: colors.muted, fontSize: fontSize.sm },
  content: { padding: spacing.lg, gap: spacing.md, flexGrow: 1 },
  summary: { color: colors.muted, fontSize: fontSize.sm },
  stop: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.card, padding: spacing.md, gap: spacing.sm },
  stopNext: { borderColor: colors.accent, borderWidth: 2 },
  stopDone: { opacity: 0.55 },
  stopHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  stopCopy: { flex: 1, gap: 2 },
  number: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.border },
  numberNext: { backgroundColor: colors.accent },
  numberDone: { backgroundColor: colors.success },
  numberText: { color: colors.text, fontSize: fontSize.sm, fontFamily: 'Inter_700Bold' },
  window: { color: colors.text, fontSize: fontSize.lg, fontFamily: 'Inter_700Bold' },
  customer: { color: colors.muted, fontSize: fontSize.sm },
  nextBadge: { color: colors.accent, fontSize: fontSize.xs, fontFamily: 'Inter_700Bold', textTransform: 'uppercase' },
  address: { color: colors.text, fontSize: fontSize.base },
  meta: { color: colors.muted, fontSize: fontSize.sm },
  late: { color: colors.danger, fontFamily: 'Inter_600SemiBold' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  action: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  actionPrimary: { backgroundColor: colors.accent, borderColor: colors.accent },
  actionText: { color: colors.text, fontSize: fontSize.sm, fontFamily: 'Inter_600SemiBold' },
  actionTextPrimary: { color: '#0B0F1A' },
  footnote: { color: colors.muted, fontSize: fontSize.xs },
});
