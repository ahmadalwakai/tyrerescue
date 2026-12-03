import { useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { AssistedChatDraft } from '@/types/assisted-chat';
import { useNow } from '@/hooks/useNow';
import { useBookingSlots } from '@/hooks/useBookingSlots';
import { formatBookingSchedule, getBookingScheduleError, getLondonDateString, londonSlotToIso } from '@/lib/booking-schedule';
import { InlineNotice, SectionCard } from './ui';
import { colors, fontSize, radius, space } from './theme';

interface Props {
  draft: AssistedChatDraft;
  busy: boolean;
  projectId?: string | null;
  onChange: (bookingType: 'emergency' | 'scheduled', scheduledAt: string | null) => string | null;
}

const dayLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' });
const weekdayLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short' });
const dayNumberLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric' });
const monthLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', month: 'short' });

const TYPES = [
  { type: 'emergency', title: 'Emergency', helper: 'As soon as possible', label: 'Emergency, as soon as possible' },
  { type: 'scheduled', title: 'Scheduled', helper: 'Pick a day and time', label: 'Scheduled appointment' },
] as const;

/**
 * Timing for the job. A two-way switch between an emergency call-out and an
 * appointment; choosing an appointment opens a strip of the next 15 days and the
 * free times on the chosen day. The filled orange cell is always the current choice.
 */
export function BookingScheduleCard({ draft, busy, projectId, onChange }: Props) {
  const now = useNow(60_000, true);
  const today = getLondonDateString(new Date(now));
  const scheduled = draft.bookingType === 'scheduled';
  const savedDate = draft.scheduledAt && Number.isFinite(Date.parse(draft.scheduledAt))
    ? getLondonDateString(new Date(draft.scheduledAt)) : null;
  const [browsedDate, setBrowsedDate] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedDate = browsedDate && browsedDate >= today ? browsedDate : savedDate && savedDate >= today ? savedDate : today;
  const saved = Boolean(draft.bookingTimingNeedsReview || draft.dispatchedBookingId || draft.dispatchedRefNumber || draft.paymentLink);
  const disabled = busy || saved;
  const slots = useBookingSlots(selectedDate, scheduled && !saved, projectId);
  const scheduleError = !saved && scheduled ? getBookingScheduleError(draft) : null;
  const days = Array.from({ length: 15 }, (_, index) => {
    const date = new Date(`${today}T12:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + index);
    return {
      value: date.toISOString().slice(0, 10),
      top: index === 0 ? 'Today' : weekdayLabel.format(date),
      number: dayNumberLabel.format(date),
      month: monthLabel.format(date),
      full: dayLabel.format(date),
    };
  });
  const change = (type: 'emergency' | 'scheduled', at: string | null) => {
    if (disabled) return false;
    const reason = onChange(type, at);
    setError(reason);
    return !reason;
  };

  if (draft.bookingTimingNeedsReview) {
    return <SectionCard title="Booking time"><InlineNotice kind="warn">Review the saved appointment in Bookings before continuing.</InlineNotice></SectionCard>;
  }

  return (
    <View style={styles.card} testID="booking-schedule-card">
      <View style={styles.head}>
        <Text style={styles.eyebrow}>Timing</Text>
        <Text style={styles.heading}>When does the customer need us?</Text>
        {saved ? <Text style={styles.note}>The booking time is saved. Manage this booking from Bookings.</Text> : null}
      </View>

      <View style={[styles.switch, disabled && styles.dimmed]} accessibilityRole="radiogroup">
        {TYPES.map((item) => {
          const selected = scheduled === (item.type === 'scheduled');
          return (
            <Pressable
              key={item.type}
              accessibilityRole="radio"
              accessibilityLabel={item.label}
              accessibilityState={{ selected, disabled }}
              disabled={disabled}
              onPress={() => {
                if (draft.bookingType !== item.type && change(item.type, null)) setBrowsedDate(null);
              }}
              testID={`booking-type-${item.type}`}
              style={({ pressed }) => [styles.segment, selected && styles.chosen, pressed && !selected && styles.pressed]}
            >
              <Text style={[styles.segmentTitle, selected && styles.onChosen]}>{item.title}</Text>
              <Text style={[styles.segmentHelper, selected && styles.onChosenSoft]} numberOfLines={1}>{item.helper}</Text>
            </Pressable>
          );
        })}
      </View>

      {scheduled ? (
        <View style={styles.schedule}>
          <View style={styles.appointment}>
            <View style={styles.appointmentCopy}>
              <Text style={styles.eyebrow}>Appointment</Text>
              <Text style={styles.summary} testID="booking-schedule-summary">{formatBookingSchedule(draft)}</Text>
            </View>
            <Text style={styles.zone} accessibilityLabel="All appointments use UK time, Europe London">UK time</Text>
          </View>
          {!saved ? (
            <>
              <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={styles.days} accessibilityLabel="Appointment dates">
                {days.map((day) => {
                  const selected = selectedDate === day.value;
                  return (
                    <Pressable
                      key={day.value}
                      accessibilityRole="radio"
                      accessibilityLabel={day.full}
                      accessibilityState={{ selected, disabled: busy }}
                      disabled={busy}
                      onPress={() => {
                        if (day.value !== selectedDate && change('scheduled', null)) setBrowsedDate(day.value);
                      }}
                      testID={`booking-date-${day.value}`}
                      style={({ pressed }) => [styles.day, selected && styles.chosen, pressed && !selected && styles.pressed]}
                    >
                      <Text style={[styles.dayTop, selected && styles.onChosenSoft]}>{day.top}</Text>
                      <Text style={[styles.dayNumber, selected && styles.onChosen]}>{day.number}</Text>
                      <Text style={[styles.dayMonth, selected && styles.onChosenSoft]}>{day.month}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>

              <View style={styles.timesHead}>
                <Text style={styles.eyebrow}>Available times</Text>
                <Pressable accessibilityRole="button" accessibilityLabel="Refresh available times" accessibilityState={{ disabled: busy || slots.loading }}
                  disabled={busy || slots.loading} onPress={slots.refresh} hitSlop={10} style={({ pressed }) => [styles.refresh, pressed && styles.pressed]} testID="booking-slots-refresh">
                  <Text style={[styles.refreshLabel, (busy || slots.loading) && styles.refreshLabelBusy]}>{slots.loading ? 'Loading…' : 'Refresh'}</Text>
                </Pressable>
              </View>
              {slots.loading ? <View style={styles.loading}><ActivityIndicator color={colors.accent} /><Text style={styles.note}>Loading available times…</Text></View> : null}
              {slots.error ? <InlineNotice kind="warn">{slots.error}</InlineNotice> : null}
              {!slots.loading && !slots.error && slots.slots.length === 0 ? <InlineNotice kind="info">No available times on this day. Choose another date.</InlineNotice> : null}
              <View style={styles.times}>
                {slots.slots.map((slot) => {
                  const at = londonSlotToIso(slot.date, slot.timeStart);
                  const expired = !at || Date.parse(at) <= now;
                  const selected = Boolean(at && draft.scheduledAt && Date.parse(at) === Date.parse(draft.scheduledAt));
                  return (
                    <Pressable
                      key={slot.slotId}
                      accessibilityRole="radio"
                      accessibilityLabel={`Appointment ${slot.label}, UK time`}
                      accessibilityState={{ selected, disabled: busy || expired }}
                      disabled={busy || expired}
                      onPress={() => { if (at && !expired) change('scheduled', at); }}
                      testID={`booking-slot-${slot.slotId}`}
                      style={({ pressed }) => [styles.time, selected && styles.chosen, expired && styles.dimmed, pressed && !selected && styles.pressed]}
                    ><Text style={[styles.timeText, selected && styles.onChosen]}>{slot.label}</Text></Pressable>
                  );
                })}
              </View>
              <Text style={styles.note}>The appointment is reserved when the booking is created. Availability is checked again then.</Text>
              {draft.quote || draft.savedQuoteId ? <Text style={styles.note}>Changing the appointment requires a new price and quote confirmation.</Text> : null}
              {scheduleError ? <InlineNotice kind="warn">{scheduleError}</InlineNotice> : null}
            </>
          ) : null}
        </View>
      ) : null}
      {error ? <InlineNotice kind="err">{error}</InlineNotice> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: radius.lg, borderWidth: 1, borderColor: colors.borderSoft, backgroundColor: colors.card, padding: space.lg, gap: space.md },
  head: { gap: 1 },
  eyebrow: { color: colors.subtle, fontSize: 10, lineHeight: 14, fontWeight: '700', textTransform: 'uppercase' },
  heading: { color: colors.text, fontSize: fontSize.md, lineHeight: 22, fontWeight: '800' },
  note: { color: colors.muted, fontSize: fontSize.xs, lineHeight: 17 },

  // One track, two cells: the filled cell is the choice.
  switch: { flexDirection: 'row', gap: 4, padding: 4, borderRadius: radius.md, backgroundColor: colors.cardMuted },
  segment: { flex: 1, minHeight: 58, paddingHorizontal: space.md, borderRadius: radius.md - 4, justifyContent: 'center', gap: 1 },
  segmentTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '800' },
  segmentHelper: { color: colors.muted, fontSize: fontSize.xs, lineHeight: 16 },
  chosen: { backgroundColor: colors.accent },
  onChosen: { color: colors.bg },
  onChosenSoft: { color: colors.bg, opacity: 0.72 },
  pressed: { opacity: 0.6 },
  dimmed: { opacity: 0.5 },

  schedule: { gap: space.md },
  appointment: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: space.md },
  appointmentCopy: { flex: 1, minWidth: 0, gap: 1 },
  summary: { color: colors.text, fontSize: fontSize.sm, lineHeight: 20, fontWeight: '700' },
  zone: { color: colors.subtle, fontSize: 11, lineHeight: 16, fontWeight: '600' },

  days: { gap: space.xs, paddingBottom: space.xs },
  day: { width: 58, minHeight: 72, paddingVertical: space.sm, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, backgroundColor: colors.cardMuted },
  dayTop: { color: colors.muted, fontSize: 11, lineHeight: 14, fontWeight: '700' },
  dayNumber: { color: colors.text, fontSize: 20, lineHeight: 26, fontWeight: '800', fontVariant: ['tabular-nums'] },
  dayMonth: { color: colors.subtle, fontSize: 10, lineHeight: 13, fontWeight: '600' },

  timesHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md },
  refresh: { minHeight: 28, justifyContent: 'center' },
  refreshLabel: { color: colors.accent, fontSize: fontSize.xs, fontWeight: '700' },
  refreshLabelBusy: { color: colors.subtle },
  times: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
  time: { minHeight: 44, paddingHorizontal: space.md, justifyContent: 'center', borderRadius: radius.md, backgroundColor: colors.cardMuted },
  timeText: { color: colors.text, fontSize: fontSize.sm, fontWeight: '600', fontVariant: ['tabular-nums'] },
  loading: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
});
