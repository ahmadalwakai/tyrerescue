import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { WebView } from 'react-native-webview';
import { api } from '@/lib/api';
import { getMapboxToken } from '@/lib/mapbox';
import {
  dayLabel,
  lateMessage,
  londonTime,
  londonToday,
  moveItem,
  autoPlanMessage,
  planMiles,
  routeSummaryLine,
  routesApi,
  shiftDate,
  stopTimingLine,
  windowLabel,
  type DayRoute,
  type DayRoutes,
  type PlannedStop,
  type RouteBooking,
  type RouteDriver,
  type RoutePlannerSettings,
} from '@/lib/routes';
import { AdminModalHeader, AdminModalShell } from './layout/AdminModalShell';
import { buildRouteMapHtml, type RouteMapStop } from './routes/route-map-html';
import { colors, fontSize, radius, space } from './theme';
import { BookingTypeTag, bookingTypeEdge, isLiveBookingStatus } from './ui/BookingTypeTag';
import { customerDisplayName } from '@/lib/optional-customer-fields';

interface Props {
  visible: boolean;
  onClose: () => void;
}

const REFRESH_MS = 30_000;

const STATUS_LABELS: Record<string, string> = {
  awaiting_payment: 'Awaiting payment',
  paid: 'Paid',
  deposit_paid: 'Deposit paid',
  driver_assigned: 'Driver assigned',
  en_route: 'On the way',
  arrived: 'Arrived',
  in_progress: 'In progress',
  completed: 'Completed',
};

const PAYMENT_TONES: Record<RouteBooking['payment']['tone'], { color: string; background: string; border: string }> = {
  success: { color: colors.success, background: colors.successBg, border: colors.successBorder },
  warning: { color: colors.warning, background: colors.warningBg, border: colors.warningBorder },
  danger: { color: colors.danger, background: colors.dangerBg, border: colors.dangerBorder },
  neutral: { color: colors.muted, background: colors.cardMuted, border: colors.border },
};

const errorText = (error: unknown, fallback: string): string => (error instanceof Error && error.message ? error.message : fallback);

function Chip({ label, color, background, border }: { label: string; color: string; background: string; border: string }) {
  return (
    <View style={[styles.chip, { backgroundColor: background, borderColor: border }]}>
      <Text style={[styles.chipText, { color }]} numberOfLines={1}>{label}</Text>
    </View>
  );
}

/** The badges every booking card carries: type, payment, special order, advert source, garage. */
function BookingBadges({ booking }: { booking: RouteBooking }) {
  const payment = PAYMENT_TONES[booking.payment.tone] ?? PAYMENT_TONES.neutral;
  return (
    <View style={styles.badgeRow}>
      <BookingTypeTag bookingType={booking.bookingType} live={isLiveBookingStatus(booking.status)} label={windowLabel(booking)} />
      <Chip label={booking.payment.label} {...payment} />
      {booking.specialOrder ? <Chip label="Special order" color={colors.purple} background={colors.purpleBg} border={colors.purple} /> : null}
      {booking.adSource ? <Chip label={booking.adSource} color={colors.cyan} background={colors.cyanBg} border={colors.cyan} /> : null}
      {booking.atGarage ? <Chip label="At the garage" color={colors.warning} background={colors.warningBg} border={colors.warningBorder} /> : null}
    </View>
  );
}

function SmallButton({ label, onPress, disabled, tone = 'default', accessibilityLabel }: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: 'default' | 'primary' | 'danger';
  accessibilityLabel?: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      style={({ pressed }) => [
        styles.smallButton,
        tone === 'primary' && styles.smallButtonPrimary,
        tone === 'danger' && styles.smallButtonDanger,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.smallButtonText, tone === 'primary' && styles.smallButtonTextPrimary, tone === 'danger' && styles.smallButtonTextDanger]}>{label}</Text>
    </Pressable>
  );
}

function RouteMap({ route, stops, planned }: { route: DayRoute; stops: RouteBooking[]; planned: Map<string, PlannedStop> }) {
  const token = getMapboxToken();
  const html = useMemo(() => {
    if (!token) return null;
    const mapStops: RouteMapStop[] = stops
      .map((stop, index) => ({ stop, number: index + 1 }))
      .filter(({ stop }) => stop.lat !== null && stop.lng !== null)
      .map(({ stop, number }) => ({
        number,
        lat: stop.lat as number,
        lng: stop.lng as number,
        title: `${number}. ${customerDisplayName(stop.customerName)}`,
        detail: `${windowLabel(stop)} · ${stop.addressLine}`,
        late: (planned.get(stop.id)?.lateMinutes ?? 0) > 0,
        done: stop.status === 'completed',
      }));
    return buildRouteMapHtml(token, { start: route.start, stops: mapStops });
  }, [token, stops, planned, route.start]);

  if (!html) {
    return <Text style={styles.mapMissing}>The map needs a Mapbox token in this build. The stop order below is still correct.</Text>;
  }
  return (
    <View style={styles.mapFrame}>
      {Platform.OS === 'web'
        ? createElement('iframe', { srcDoc: html, sandbox: 'allow-scripts', title: 'Route map', style: { border: 0, width: '100%', height: '100%' } })
        : <WebView originWhitelist={['*']} source={{ html }} javaScriptEnabled domStorageEnabled scrollEnabled={false} style={styles.mapWeb} />}
    </View>
  );
}

function DriverPicker({ visible, drivers, currentRouteId, onPick, onClose }: {
  visible: boolean;
  drivers: RouteDriver[];
  currentRouteId: string | null;
  onPick: (driver: RouteDriver | null) => void;
  onClose: () => void;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.pickerBackdrop} onPress={onClose} accessibilityLabel="Close driver list">
        <Pressable style={styles.pickerCard} onPress={() => undefined}>
          <Text style={styles.pickerTitle}>Driver for this route</Text>
          <ScrollView style={styles.pickerList}>
            {drivers.map((driver) => {
              const busy = driver.routeId !== null && driver.routeId !== currentRouteId;
              return (
                <Pressable
                  key={driver.id}
                  disabled={busy}
                  onPress={() => onPick(driver)}
                  accessibilityRole="button"
                  accessibilityLabel={`${driver.name}${busy ? ', already has a route this day' : ''}`}
                  style={({ pressed }) => [styles.pickerRow, pressed && styles.pressed, busy && styles.disabled]}
                >
                  <View style={[styles.onlineDot, { backgroundColor: driver.isOnline ? colors.success : colors.subtle }]} />
                  <View style={styles.pickerRowCopy}>
                    <Text style={styles.pickerRowName}>{driver.name}</Text>
                    <Text style={styles.pickerRowMeta}>
                      {busy ? 'Already has a route this day' : driver.isOnline ? 'Online' : 'Offline'}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
            {drivers.length === 0 ? <Text style={styles.pickerRowMeta}>No drivers found.</Text> : null}
          </ScrollView>
          <View style={styles.pickerActions}>
            <SmallButton label="No driver yet" onPress={() => onPick(null)} />
            <SmallButton label="Cancel" onPress={onClose} />
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export function RoutesModal({ visible, onClose }: Props) {
  const [date, setDate] = useState(() => londonToday());
  const [day, setDay] = useState<DayRoutes | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [pickerRouteId, setPickerRouteId] = useState<string | null>(null);
  const [mapRouteId, setMapRouteId] = useState<string | null>(null);
  const [planner, setPlanner] = useState<RoutePlannerSettings | null>(null);
  const [plannerSaving, setPlannerSaving] = useState(false);
  const requestId = useRef(0);
  const busyRef = useRef(false);

  const load = useCallback(async (target: string, quiet = false) => {
    const id = ++requestId.current;
    if (!quiet) setLoading(true);
    try {
      const next = await routesApi.day(target);
      if (id !== requestId.current) return;
      setDay(next);
      setError(null);
    } catch (err) {
      if (id !== requestId.current) return;
      if (!quiet) setError(errorText(err, 'Failed to load routes.'));
    } finally {
      if (id === requestId.current && !quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!visible) return undefined;
    void load(date);
    const timer = setInterval(() => {
      if (!busyRef.current) void load(date, true);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [visible, date, load]);

  useEffect(() => {
    if (!visible) return undefined;
    const controller = new AbortController();
    // The planner card stays hidden when this fails: the rest of the screen does not depend on it.
    routesApi.settings(controller.signal).then(setPlanner).catch(() => undefined);
    return () => controller.abort();
  }, [visible]);

  const changeDate = useCallback((next: string) => {
    setDate(next);
    setDay(null);
    setSelected([]);
    setNotice(null);
    setMapRouteId(null);
  }, []);

  /** Runs one change against the server and redraws from the day it returns. */
  const run = useCallback(async (key: string, task: () => Promise<{ day: DayRoutes } | void>, fallback: string): Promise<boolean> => {
    busyRef.current = true;
    setBusy(key);
    setError(null);
    try {
      const result = await task();
      if (result?.day) {
        requestId.current += 1;
        setDay(result.day);
      }
      return true;
    } catch (err) {
      setError(errorText(err, fallback));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }, []);

  const bookingById = useMemo(() => new Map((day?.bookings ?? []).map((booking) => [booking.id, booking])), [day]);
  const unrouted = useMemo(() => (day?.bookings ?? []).filter((booking) => booking.routeId === null), [day]);
  const lateTotal = useMemo(() => (day?.routes ?? []).reduce((total, route) => total + route.plan.lateStops, 0), [day]);
  const today = londonToday();

  const toggleSelected = (bookingId: string) => {
    setSelected((current) => (current.includes(bookingId) ? current.filter((id) => id !== bookingId) : [...current, bookingId]));
  };

  const createFromSelection = async () => {
    const ids = unrouted.filter((booking) => selected.includes(booking.id)).map((booking) => booking.id);
    if (ids.length === 0) return;
    const ok = await run('create', () => routesApi.create({ date, bookingIds: ids }), 'Failed to create the route.');
    if (ok) {
      setSelected([]);
      setNotice(`Route created with ${ids.length} ${ids.length === 1 ? 'stop' : 'stops'}. Choose a driver, check the order, then assign it.`);
    }
  };

  const addSelectionTo = async (route: DayRoute) => {
    const ids = unrouted.filter((booking) => selected.includes(booking.id)).map((booking) => booking.id);
    if (ids.length === 0) return;
    const ok = await run(`add:${route.id}`, () => routesApi.update(route.id, { bookingIds: [...route.stopIds, ...ids] }), 'Failed to add the stops.');
    if (ok) setSelected([]);
  };

  const autoPlan = async () => {
    await run('auto-plan', async () => {
      const response = await routesApi.autoPlan(date);
      setSelected([]);
      setNotice(autoPlanMessage(response.result));
      return response;
    }, 'Failed to plan the day.');
  };

  const setAutomatic = async (enabled: boolean) => {
    if (!planner || plannerSaving) return;
    const previous = planner;
    setPlannerSaving(true);
    setPlanner({ ...planner, autoPlanEnabled: enabled });
    try {
      setPlanner(await routesApi.saveSettings(enabled));
    } catch (err) {
      setPlanner(previous);
      setError(errorText(err, 'Failed to save the planner setting.'));
    } finally {
      setPlannerSaving(false);
    }
  };

  const saveOrder = (route: DayRoute, stopIds: string[]) => run(`order:${route.id}`, () => routesApi.update(route.id, { bookingIds: stopIds }), 'Failed to save the order.');

  const suggest = async (route: DayRoute) => {
    await run(`suggest:${route.id}`, async () => {
      const suggestion = await routesApi.suggest(route.id);
      if (suggestion.unchanged) {
        setNotice('This order is already the best the planner can find.');
        return undefined;
      }
      const result = await routesApi.update(route.id, { bookingIds: suggestion.stopIds });
      setNotice(suggestion.plan.lateStops > 0
        ? `Order updated. ${suggestion.plan.lateStops} ${suggestion.plan.lateStops === 1 ? 'stop is' : 'stops are'} still outside the window: move a stop to another driver.`
        : `Order updated: every stop inside its window, about ${planMiles(suggestion.plan)} miles of driving.`);
      return result;
    }, 'Failed to suggest an order.');
  };

  const pickDriver = async (driver: RouteDriver | null) => {
    const routeId = pickerRouteId;
    setPickerRouteId(null);
    if (!routeId) return;
    await run(`driver:${routeId}`, () => routesApi.update(routeId, { driverId: driver?.id ?? null }), 'Failed to set the driver.');
  };

  const assign = (route: DayRoute) => {
    if (!route.driverId) {
      setPickerRouteId(route.id);
      return;
    }
    const stops = route.stopIds.map((id) => bookingById.get(id)).filter((stop): stop is RouteBooking => Boolean(stop));
    const unpaid = stops.filter((stop) => stop.status === 'awaiting_payment').length;
    const lines = [
      `${stops.length} ${stops.length === 1 ? 'stop' : 'stops'} will be assigned to ${route.driverName ?? 'this driver'}.`,
      'Each customer gets the "driver assigned" email. The driver gets one notification with the route.',
      unpaid > 0 ? `${unpaid} ${unpaid === 1 ? 'booking is' : 'bookings are'} still awaiting payment.` : null,
      route.plan.lateStops > 0 ? `${route.plan.lateStops} ${route.plan.lateStops === 1 ? 'stop is' : 'stops are'} planned outside the arrival window.` : null,
    ].filter(Boolean).join('\n\n');
    Alert.alert('Assign this route?', lines, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Assign',
        onPress: () => {
          void run(`assign:${route.id}`, async () => {
            const response = await routesApi.assign(route.id);
            const { result } = response;
            const skipped = result.results.filter((entry) => entry.outcome === 'skipped');
            setNotice([
              `${result.assigned} ${result.assigned === 1 ? 'stop' : 'stops'} assigned to ${result.driverName}.`,
              result.driverNotified ? 'The driver has been notified.' : 'The driver could not be notified by push: tell them directly.',
              ...skipped.map((entry) => `#${entry.refNumber} skipped: ${entry.reason ?? 'not assignable'}.`),
            ].join(' '));
            return response;
          }, 'Failed to assign the route.');
        },
      },
    ]);
  };

  const removeRoute = (route: DayRoute) => {
    Alert.alert('Delete this route?', 'The stops go back to the unrouted list. Bookings keep the driver they have.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => { void run(`delete:${route.id}`, () => routesApi.remove(route.id), 'Failed to delete the route.'); } },
    ]);
  };

  const textLateCustomer = (booking: RouteBooking, planned: PlannedStop) => {
    const message = lateMessage(booking, planned.arriveAtMs);
    Alert.alert(`Text ${customerDisplayName(booking.customerName, booking.customerPhone)}?`, message, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Send SMS',
        onPress: () => {
          void run(`sms:${booking.id}`, async () => {
            await api.post('/api/mobile/admin/sms', { to: booking.customerPhone, message });
            setNotice(`Text sent to ${customerDisplayName(booking.customerName, booking.customerPhone)} for #${booking.refNumber}.`);
          }, 'Failed to send the text.');
        },
      },
    ]);
  };

  const renderStop = (route: DayRoute, booking: RouteBooking, index: number, planned: Map<string, PlannedStop>, fixed: Map<string, PlannedStop>) => {
    const plan = planned.get(booking.id);
    const late = (plan?.lateMinutes ?? 0) > 0;
    const working = busy !== null;
    const done = booking.status === 'completed';
    const timing = stopTimingLine({ fixed: fixed.get(booking.id), live: plan, done, completedAt: booking.completedAt });
    // A job under way is timed first even when open stops sit above it in the list.
    const timedFirst = booking.locked && !done && route.stopIds.slice(0, index).some((id) => bookingById.get(id)?.locked === false);
    const otherDriver = booking.driverId !== null && route.driverId !== null && booking.driverId !== route.driverId;
    return (
      <View key={booking.id} style={[styles.stop, bookingTypeEdge(booking.bookingType), late && styles.stopLate, done && styles.stopDone]}>
        <View style={styles.stopHead}>
          <View style={[styles.stopNumber, late && styles.stopNumberLate, done && styles.stopNumberDone]}>
            <Text style={styles.stopNumberText}>{index + 1}</Text>
          </View>
          <View style={styles.stopCopy}>
            <Text style={styles.stopTitle} numberOfLines={1}>#{booking.refNumber} · {customerDisplayName(booking.customerName, booking.customerPhone)}</Text>
            <Text style={styles.stopMeta} numberOfLines={2}>{booking.addressLine}</Text>
          </View>
        </View>
        <BookingBadges booking={booking} />
        <Text style={styles.stopMeta}>
          {STATUS_LABELS[booking.status] ?? booking.status}
          {booking.tyreSize ? ` · ${booking.quantity ?? 1} x ${booking.tyreSize}` : ''}
          {booking.sourceApp !== 'tyre_rescue' ? ` · ${booking.sourceLabel}` : ''}
        </Text>
        {otherDriver ? <Text style={styles.stopWarn}>Currently with {booking.driverName ?? 'another driver'}</Text> : null}
        {booking.lat === null || booking.lng === null ? <Text style={styles.stopWarn}>No map position: this stop is not in the plan.</Text> : null}
        {timedFirst ? <Text style={styles.stopWarn}>Under way now: timed first, ahead of the stops above it.</Text> : null}
        {timing ? <Text style={[styles.stopPlan, late && styles.stopPlanLate]}>{timing}</Text> : null}
        <View style={styles.stopActions}>
          <SmallButton label="Up" accessibilityLabel={`Move ${booking.refNumber} earlier`} disabled={working || index === 0} onPress={() => { void saveOrder(route, moveItem(route.stopIds, index, -1)); }} />
          <SmallButton label="Down" accessibilityLabel={`Move ${booking.refNumber} later`} disabled={working || index === route.stopIds.length - 1} onPress={() => { void saveOrder(route, moveItem(route.stopIds, index, 1)); }} />
          <SmallButton label="Remove" accessibilityLabel={`Remove ${booking.refNumber} from this route`} disabled={working} onPress={() => { void saveOrder(route, route.stopIds.filter((id) => id !== booking.id)); }} />
          <SmallButton label="Call" accessibilityLabel={`Call ${customerDisplayName(booking.customerName, booking.customerPhone)}`} onPress={() => { void Linking.openURL(`tel:${booking.customerPhone}`).catch(() => undefined); }} />
          {late && plan && !done ? <SmallButton label="Text new time" tone="danger" disabled={working} onPress={() => textLateCustomer(booking, plan)} /> : null}
        </View>
      </View>
    );
  };

  const renderRoute = (route: DayRoute) => {
    const stops = route.stopIds.map((id) => bookingById.get(id)).filter((stop): stop is RouteBooking => Boolean(stop));
    const planned = new Map(route.plan.stops.map((stop) => [stop.id, stop]));
    const fixed = new Map((route.schedule?.stops ?? []).map((stop) => [stop.id, stop]));
    const working = busy !== null;
    const selectedCount = unrouted.filter((booking) => selected.includes(booking.id)).length;
    return (
      <View key={route.id} style={styles.routeCard}>
        <View style={styles.routeHead}>
          <View style={styles.routeHeadCopy}>
            <Text style={styles.routeTitle} numberOfLines={1}>{route.driverName ?? 'No driver yet'}</Text>
            <Text style={styles.routeMeta}>{routeSummaryLine(route.plan, stops.length)}</Text>
            <Text style={styles.routeMeta}>
              Starts from: {route.start.label}{route.plan.startAtMs ? `, leaving about ${londonTime(route.plan.startAtMs)}` : ''}
            </Text>
          </View>
          <Chip
            label={route.status === 'assigned' ? 'Assigned' : 'Draft'}
            color={route.status === 'assigned' ? colors.success : colors.warning}
            background={route.status === 'assigned' ? colors.successBg : colors.warningBg}
            border={route.status === 'assigned' ? colors.successBorder : colors.warningBorder}
          />
        </View>
        {route.plan.lateStops > 0 ? (
          <Text style={styles.routeLate}>
            {route.plan.lateStops} {route.plan.lateStops === 1 ? 'stop' : 'stops'} outside the arrival window. Reorder, or move a stop to another driver.
          </Text>
        ) : null}
        <View style={styles.routeActions}>
          <SmallButton label={route.driverId ? 'Change driver' : 'Choose driver'} disabled={working} onPress={() => setPickerRouteId(route.id)} />
          <SmallButton label="Suggest order" disabled={working || stops.length < 2} onPress={() => { void suggest(route); }} />
          <SmallButton label={mapRouteId === route.id ? 'Hide map' : 'Map'} disabled={stops.length === 0} onPress={() => setMapRouteId(mapRouteId === route.id ? null : route.id)} />
          {selectedCount > 0 ? <SmallButton label={`Add ${selectedCount} selected`} disabled={working} onPress={() => { void addSelectionTo(route); }} /> : null}
          <SmallButton label="Delete" tone="danger" disabled={working} onPress={() => removeRoute(route)} />
        </View>
        {mapRouteId === route.id ? <RouteMap route={route} stops={stops} planned={planned} /> : null}
        {stops.length === 0 ? <Text style={styles.empty}>No stops yet. Select bookings above and add them.</Text> : stops.map((stop, index) => renderStop(route, stop, index, planned, fixed))}
        <SmallButton
          label={busy === `assign:${route.id}` ? 'Assigning...' : route.status === 'assigned' ? 'Assign again (after changes)' : route.driverId ? `Assign route to ${route.driverName ?? 'driver'}` : 'Choose a driver to assign'}
          tone="primary"
          disabled={working || stops.length === 0}
          onPress={() => assign(route)}
        />
      </View>
    );
  };

  const pickerRoute = day?.routes.find((route) => route.id === pickerRouteId) ?? null;

  return (
    <Modal visible={visible} animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <AdminModalShell keyboardAvoidingEnabled={false}>
        <AdminModalHeader area="dispatch" title="Routes" subtitle="Scheduled jobs by driver and day" onClose={onClose} />

        <View style={styles.dateRow}>
          <SmallButton label="<" accessibilityLabel="Previous day" onPress={() => changeDate(shiftDate(date, -1))} />
          <View style={styles.dateCopy}>
            <Text style={styles.dateTitle}>{dayLabel(date, today)}</Text>
            <Text style={styles.dateSub}>{date}</Text>
          </View>
          <SmallButton label=">" accessibilityLabel="Next day" onPress={() => changeDate(shiftDate(date, 1))} />
          <SmallButton label="Today" disabled={date === today} onPress={() => changeDate(today)} />
          <SmallButton label="Tomorrow" disabled={date === shiftDate(today, 1)} onPress={() => changeDate(shiftDate(today, 1))} />
        </View>

        <View style={styles.summaryRow}>
          <Text style={styles.summaryText}>
            {day ? `${day.bookings.length} scheduled · ${unrouted.length} unrouted · ${day.routes.length} ${day.routes.length === 1 ? 'route' : 'routes'}${lateTotal > 0 ? ` · ${lateTotal} late` : ''}` : loading ? 'Loading...' : ''}
          </Text>
          {loading || busy ? <ActivityIndicator color={colors.accent} /> : <SmallButton label="Refresh" onPress={() => { void load(date); }} />}
        </View>

        {error ? (
          <View style={styles.errorBanner} accessibilityRole="alert">
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        {notice ? (
          <Pressable style={styles.noticeBanner} onPress={() => setNotice(null)} accessibilityRole="button" accessibilityLabel={`${notice} Dismiss`}>
            <Text style={styles.noticeText}>{notice}</Text>
          </Pressable>
        ) : null}

        <ScrollView contentContainerStyle={styles.body}>
          {day ? (
            <>
              <View style={styles.planner}>
                <View style={styles.plannerHead}>
                  <View style={styles.plannerCopy}>
                    <Text style={styles.plannerTitle}>Route planner</Text>
                    <Text style={styles.plannerText}>
                      {planner?.autoPlanEnabled
                        ? 'Automatic: every evening at 6pm tomorrow\'s bookings are drafted into routes and you are notified.'
                        : 'On demand: routes are drafted only when you press the button.'}
                    </Text>
                  </View>
                  {planner ? (
                    <View style={styles.plannerSwitch}>
                      <Text style={[styles.plannerMode, planner.autoPlanEnabled && styles.plannerModeOn]}>{planner.autoPlanEnabled ? 'AUTO' : 'MANUAL'}</Text>
                      <Switch
                        value={planner.autoPlanEnabled}
                        disabled={plannerSaving}
                        onValueChange={(value) => { void setAutomatic(value); }}
                        accessibilityLabel="Draft tomorrow's routes automatically every evening"
                        trackColor={{ false: colors.borderStrong, true: colors.accent }}
                        thumbColor={colors.text}
                        ios_backgroundColor={colors.borderStrong}
                      />
                    </View>
                  ) : null}
                </View>
                <SmallButton
                  label={busy === 'auto-plan' ? 'Planning...' : unrouted.length > 0 ? `Auto-plan ${dayLabel(date, today).toLowerCase()} (${unrouted.length} unrouted)` : 'Nothing left to plan'}
                  tone="primary"
                  disabled={unrouted.length === 0 || busy !== null}
                  onPress={() => { void autoPlan(); }}
                />
                <Text style={styles.plannerNote}>Drafts have no driver. Nothing reaches a driver or a customer until you assign a route.</Text>
              </View>

              <Text style={styles.sectionTitle}>Not on a route ({unrouted.length})</Text>
              {unrouted.length === 0 ? (
                <Text style={styles.empty}>{day.bookings.length === 0 ? 'No scheduled bookings on this day.' : 'Every scheduled booking is on a route.'}</Text>
              ) : unrouted.map((booking) => {
                const isSelected = selected.includes(booking.id);
                return (
                  <Pressable
                    key={booking.id}
                    onPress={() => toggleSelected(booking.id)}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: isSelected }}
                    accessibilityLabel={`${booking.refNumber}, ${customerDisplayName(booking.customerName, booking.customerPhone)}, ${windowLabel(booking)}`}
                    style={({ pressed }) => [styles.stop, bookingTypeEdge(booking.bookingType), isSelected && styles.stopSelected, pressed && styles.pressed]}
                  >
                    <View style={styles.stopHead}>
                      <View style={[styles.check, isSelected && styles.checkOn]}>
                        {isSelected ? <Text style={styles.checkMark}>✓</Text> : null}
                      </View>
                      <View style={styles.stopCopy}>
                        <Text style={styles.stopTitle} numberOfLines={1}>#{booking.refNumber} · {customerDisplayName(booking.customerName, booking.customerPhone)}</Text>
                        <Text style={styles.stopMeta} numberOfLines={2}>{booking.addressLine}</Text>
                      </View>
                    </View>
                    <BookingBadges booking={booking} />
                    <Text style={styles.stopMeta}>
                      {STATUS_LABELS[booking.status] ?? booking.status}
                      {booking.driverName ? ` · with ${booking.driverName}` : ' · no driver'}
                      {booking.sourceApp !== 'tyre_rescue' ? ` · ${booking.sourceLabel}` : ''}
                    </Text>
                  </Pressable>
                );
              })}
              {unrouted.length > 0 ? (
                <View style={styles.routeActions}>
                  <SmallButton
                    label={selected.length > 0 ? `New route from ${selected.length} selected` : 'Select bookings to build a route'}
                    tone="primary"
                    disabled={selected.length === 0 || busy !== null}
                    onPress={() => { void createFromSelection(); }}
                  />
                  <SmallButton
                    label={selected.length === unrouted.length ? 'Clear selection' : 'Select all'}
                    onPress={() => setSelected(selected.length === unrouted.length ? [] : unrouted.map((booking) => booking.id))}
                  />
                </View>
              ) : null}

              <Text style={styles.sectionTitle}>Routes ({day.routes.length})</Text>
              {day.routes.length === 0 ? <Text style={styles.empty}>No routes yet for this day.</Text> : day.routes.map(renderRoute)}
              <Text style={styles.footnote}>
                Times are estimates from straight-line distance at town speeds, for ordering stops. The arrival window is two hours from the booked time.
              </Text>
            </>
          ) : !loading && !error ? <Text style={styles.empty}>Nothing to show.</Text> : null}
        </ScrollView>

        <DriverPicker
          visible={pickerRouteId !== null}
          drivers={day?.drivers ?? []}
          currentRouteId={pickerRoute?.id ?? null}
          onPick={(driver) => { void pickDriver(driver); }}
          onClose={() => setPickerRouteId(null)}
        />
      </AdminModalShell>
    </Modal>
  );
}

const styles = StyleSheet.create({
  dateRow: { flexDirection: 'row', alignItems: 'center', gap: space.xs, paddingHorizontal: space.md, paddingTop: space.sm, flexWrap: 'wrap' },
  dateCopy: { minWidth: 96, alignItems: 'center' },
  dateTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '800' },
  dateSub: { color: colors.muted, fontSize: fontSize.xs },
  summaryRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, minHeight: 52 },
  summaryText: { color: colors.muted, fontSize: fontSize.sm, flex: 1 },
  errorBanner: { marginHorizontal: space.md, marginBottom: space.sm, padding: space.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.dangerBorder, backgroundColor: colors.dangerBg },
  errorText: { color: colors.danger, fontSize: fontSize.sm },
  noticeBanner: { marginHorizontal: space.md, marginBottom: space.sm, padding: space.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.infoBorder, backgroundColor: colors.infoBg },
  noticeText: { color: colors.text, fontSize: fontSize.sm },
  body: { paddingHorizontal: space.md, paddingBottom: space.xxl, gap: space.sm },
  sectionTitle: { color: colors.text, fontSize: fontSize.lg, fontWeight: '800', marginTop: space.md },
  planner: { borderRadius: radius.lg, borderWidth: 1, borderColor: colors.accentSoft, backgroundColor: colors.accentMuted, padding: space.md, gap: space.sm },
  plannerHead: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  plannerCopy: { flex: 1, gap: 2 },
  plannerTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '800' },
  plannerText: { color: colors.muted, fontSize: fontSize.sm, lineHeight: 19 },
  plannerSwitch: { alignItems: 'center', gap: space.xxs },
  plannerMode: { color: colors.subtle, fontSize: 10, fontWeight: '900', letterSpacing: 1 },
  plannerModeOn: { color: colors.accent },
  plannerNote: { color: colors.subtle, fontSize: fontSize.xs },
  empty: { color: colors.muted, fontSize: fontSize.sm, paddingVertical: space.sm },
  footnote: { color: colors.subtle, fontSize: fontSize.xs, marginTop: space.md },
  stop: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface, padding: space.sm, gap: space.xs },
  stopSelected: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  stopLate: { borderColor: colors.dangerBorder },
  stopDone: { opacity: 0.6 },
  stopHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  stopCopy: { flex: 1, gap: 2 },
  stopTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '700' },
  stopMeta: { color: colors.muted, fontSize: fontSize.sm },
  stopWarn: { color: colors.warning, fontSize: fontSize.sm, fontWeight: '600' },
  stopPlan: { color: colors.text, fontSize: fontSize.sm },
  stopPlanLate: { color: colors.danger, fontWeight: '700' },
  stopActions: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
  stopNumber: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.accent },
  stopNumberLate: { backgroundColor: colors.danger },
  stopNumberDone: { backgroundColor: colors.subtle },
  stopNumberText: { color: colors.bg, fontSize: fontSize.sm, fontWeight: '900' },
  check: { width: 26, height: 26, borderRadius: 8, borderWidth: 2, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  checkOn: { borderColor: colors.accent, backgroundColor: colors.accent },
  checkMark: { color: colors.bg, fontSize: fontSize.sm, fontWeight: '900' },
  badgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs, alignItems: 'center' },
  chip: { borderWidth: 1, borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 },
  chipText: { fontSize: fontSize.xs, fontWeight: '700' },
  routeCard: { borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.md, backgroundColor: colors.card, padding: space.sm, gap: space.sm },
  routeHead: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm },
  routeHeadCopy: { flex: 1, gap: 2 },
  routeTitle: { color: colors.text, fontSize: fontSize.lg, fontWeight: '800' },
  routeMeta: { color: colors.muted, fontSize: fontSize.sm },
  routeLate: { color: colors.danger, fontSize: fontSize.sm, fontWeight: '700' },
  routeActions: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
  smallButton: { minHeight: 44, minWidth: 44, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceElevated, alignItems: 'center', justifyContent: 'center' },
  smallButtonPrimary: { backgroundColor: colors.accent, borderColor: colors.accent },
  smallButtonDanger: { borderColor: colors.dangerBorder, backgroundColor: colors.dangerBg },
  smallButtonText: { color: colors.text, fontSize: fontSize.sm, fontWeight: '700' },
  smallButtonTextPrimary: { color: colors.accentText },
  smallButtonTextDanger: { color: colors.danger },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.45 },
  mapFrame: { height: 280, borderRadius: radius.sm, overflow: 'hidden', borderWidth: 1, borderColor: colors.border, backgroundColor: colors.bgDeep },
  mapWeb: { flex: 1, backgroundColor: colors.bgDeep },
  mapMissing: { color: colors.muted, fontSize: fontSize.sm },
  pickerBackdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: 'center', padding: space.lg },
  pickerCard: { borderRadius: radius.md, borderWidth: 1, borderColor: colors.borderStrong, backgroundColor: colors.surface, padding: space.md, gap: space.sm, maxHeight: '80%' },
  pickerTitle: { color: colors.text, fontSize: fontSize.lg, fontWeight: '800' },
  pickerList: { flexGrow: 0 },
  pickerRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 52, paddingVertical: space.xs },
  pickerRowCopy: { flex: 1 },
  pickerRowName: { color: colors.text, fontSize: fontSize.md, fontWeight: '700' },
  pickerRowMeta: { color: colors.muted, fontSize: fontSize.sm },
  pickerActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: space.xs },
  onlineDot: { width: 10, height: 10, borderRadius: 5 },
});
