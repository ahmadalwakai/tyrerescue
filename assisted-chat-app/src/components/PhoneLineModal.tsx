import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, AppState, Modal, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { TrPhone, type PhoneCallEvent } from '../../modules/tr-phone';
import { api, getApiBaseUrl, getApiContextRevision } from '@/lib/api';
import {
  callLength, callRowOutcome, callTime, formatLineNumber, lineRecordingPath, lineVoicemailPath, normalizeLineCalls, normalizeLineStatus, type LineCall, type LineStatus,
} from '@/lib/phone-line-presentation';
import { LINE_DEPARTMENTS } from '@/lib/phone-wheel';
import { AdminModalHeader, AdminModalShell } from './layout/AdminModalShell';
import { DIN_NUMBERS } from './fonts';
import { AppIcon } from './icons/AppIcon';
import { AppButton } from './ui';
import { VoiceMessageBubble } from './VoiceMessageBubble';
import { WhatsAppModal } from './WhatsAppModal';
import { colors, fontSize, radius, space } from './theme';

const REFRESH_MS = 15_000;

export type PhoneLineFilter = 'all' | 'missed' | 'voicemail' | 'outbound';

const FILTERS: Array<{ value: PhoneLineFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'missed', label: 'Missed' },
  { value: 'voicemail', label: 'Voicemail' },
  { value: 'outbound', label: 'Outgoing' },
];

const DEPARTMENT_COLOURS = {
  emergency: { bar: colors.accent, bg: 'rgba(249,115,22,0.16)', text: '#FDBA8C' },
  garage: { bar: '#4F8CFF', bg: 'rgba(79,140,255,0.16)', text: '#A9C6FF' },
  enquiry: { bar: '#8A8F99', bg: 'rgba(255,255,255,0.08)', text: '#C9CCD3' },
} as const;

interface Props {
  visible: boolean;
  /** Which calls show first: the missed chip under the wheel opens Missed. */
  initialFilter?: PhoneLineFilter;
  onClose: () => void;
}

/**
 * Our phone line (owner, 17 Dec 2026): calls in and out, what each caller
 * pressed, and calling a number from the company's number.
 */
export function PhoneLineModal({ visible, initialFilter = 'all', onClose: close }: Props) {
  const [status, setStatus] = useState<LineStatus | null>(null);
  const [calls, setCalls] = useState<LineCall[]>([]);
  const [ringingNow, setRingingNow] = useState(0);
  const [filter, setFilter] = useState<PhoneLineFilter>(initialFilter);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [dialOpen, setDialOpen] = useState(false);
  const [dial, setDial] = useState('');
  const [dialError, setDialError] = useState<string | null>(null);
  const [onCall, setOnCall] = useState<PhoneCallEvent | null>(null);
  const [whatsAppOpen, setWhatsAppOpen] = useState(false);
  const requestRef = useRef(0);

  // Every opening starts on the list it was opened for.
  const [wasVisible, setWasVisible] = useState(visible);
  if (wasVisible !== visible) {
    setWasVisible(visible);
    if (visible) setFilter(initialFilter);
  }

  const load = useCallback(async (mode: 'load' | 'refresh' | 'quiet' = 'load') => {
    const request = ++requestRef.current;
    const revision = getApiContextRevision();
    if (mode === 'load') setLoading(true);
    if (mode === 'refresh') setRefreshing(true);
    try {
      const [rawStatus, rawCalls, live] = await Promise.all([
        api.get<unknown>('/api/mobile/admin/phone/line/status'),
        api.get<unknown>(`/api/mobile/admin/phone/line/calls${filter === 'all' ? '' : `?filter=${filter}`}`),
        TrPhone ? TrPhone.currentCall().catch(() => null) : Promise.resolve(null),
      ]);
      if (request !== requestRef.current || revision !== getApiContextRevision()) return;
      setOnCall(live);
      setStatus(normalizeLineStatus(rawStatus));
      const list = normalizeLineCalls(rawCalls);
      setCalls(list.calls);
      setRingingNow(list.ringing);
      setError(null);
    } catch (err) {
      if (request !== requestRef.current) return;
      const message = err instanceof Error ? err.message : '';
      setError(/503|not set up/i.test(message)
        ? 'The phone line is not switched on on the website yet.'
        : 'The phone line could not load. Pull down to try again.');
    } finally {
      if (request === requestRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [filter]);

  useEffect(() => {
    if (!visible) return undefined;
    void load();
    // Asked once; afterwards this answers at once with what was chosen.
    void TrPhone?.requestMicrophone().catch(() => false);
    const timer = setInterval(() => { if (AppState.currentState === 'active') void load('quiet'); }, REFRESH_MS);
    const callState = TrPhone?.addListener('onCallState', (event) => {
      setOnCall(event.state === 'ended' ? null : event);
      if (event.state === 'ended') void load('quiet');
    });
    return () => {
      clearInterval(timer);
      callState?.remove();
    };
  }, [visible, load]);

  const ringThisIphone = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.post<{ devices?: number; delivered?: number; reasons?: string[] }>('/api/mobile/admin/phone/line/test-ring', {});
      if (!result.devices) setTestResult('This iPhone is not set up to ring yet. Close Assisted Chat completely, open it again, and try once more.');
      else if (!result.delivered) setTestResult(`Apple did not accept the ring (${result.reasons?.join(', ') || 'no reason given'}).`);
      else setTestResult('Ringing now: you should see "Tyre Rescue test call". Answer it; it hangs up by itself.');
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : 'The test ring did not go out.');
    } finally {
      setTesting(false);
    }
  };

  const onClose = () => {
    setTestResult(null);
    setDialError(null);
    setDialOpen(false);
    setWhatsAppOpen(false);
    close();
  };

  const callNumber = async (number: string) => {
    setDialError(null);
    if (!TrPhone) { setDialError('Calls from the app work on iPhone.'); return; }
    const digits = number.replace(/[^\d+]/g, '');
    if (digits.replace(/\D/g, '').length < 10) { setDialError('Type the whole number, e.g. 07911 123456.'); return; }
    try {
      await TrPhone.startCall(digits, formatLineNumber(digits));
      // The call shows on the wheel, with its own buttons.
      setDial('');
      onClose();
    } catch (err) {
      setDialError(err instanceof Error ? err.message : 'The call did not start.');
    }
  };

  const ready = Boolean(status?.iphoneRingingReady && (status?.myRingingDevices ?? 0) > 0);
  const ringsText = !status ? null
    : !status.iphoneRingingReady ? 'Not yet: the website still needs its Apple push key.'
    : status.myRingingDevices > 0 ? `Yes. Calls ring here for ${status.ringSeconds} seconds, then go to voicemail.`
    : 'Not yet: this iPhone has not joined. Close Assisted Chat completely and open it again.';
  const lineNumber = status ? formatLineNumber(status.number) : null;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose}>
      <AdminModalShell>
        <AdminModalHeader area="people" title="Phone line" subtitle={lineNumber ? `Our line ${lineNumber}` : 'Our line'} onClose={onClose} />
        <ScrollView contentContainerStyle={s.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { void load('refresh'); }} tintColor={colors.accent} />}>
          {onCall ? (
            <View style={[s.card, s.liveCard]}>
              <Text style={s.liveLabel}>{onCall.state === 'connected' ? 'On a call' : onCall.state === 'ringing' ? 'Ringing' : 'Connecting'}</Text>
              <Text style={s.liveNumber}>{onCall.number ? formatLineNumber(onCall.number) : onCall.caller}</Text>
              <AppButton label="End call" variant="danger" onPress={() => { void TrPhone?.endCall().catch(() => undefined); }} />
            </View>
          ) : null}

          {ringingNow > 0 ? (
            <Text style={s.ringingNow}>{ringingNow === 1 ? 'A call is ringing now.' : `${ringingNow} calls are ringing now.`}</Text>
          ) : null}

          <Pressable onPress={() => setDialOpen((open) => !open)} accessibilityRole="button" accessibilityState={{ expanded: dialOpen }}
            testID="phone-line-call-out" style={({ pressed }) => [s.callOut, pressed && s.pressed]}>
            <AppIcon name="th" size={18} color={colors.accentText} />
            <Text style={s.callOutText}>Call a number from our line</Text>
          </Pressable>
          {dialOpen ? (
            <View style={s.card}>
              <Text style={s.note}>The other phone sees {lineNumber ?? 'our line'}, not your own number.</Text>
              <TextInput value={dial} onChangeText={setDial} placeholder="07911 123456" placeholderTextColor={colors.subtle}
                keyboardType="phone-pad" style={s.input} accessibilityLabel="Number to call" returnKeyType="go" autoFocus
                onSubmitEditing={() => { void callNumber(dial); }} />
              <AppButton label="Call" disabled={!TrPhone || Boolean(onCall)} onPress={() => { void callNumber(dial); }} />
              {dialError ? <Text style={s.error}>{dialError}</Text> : null}
            </View>
          ) : null}
          <Pressable onPress={() => setWhatsAppOpen(true)} accessibilityRole="button" testID="phone-line-whatsapp"
            style={({ pressed }) => [s.whatsApp, pressed && s.pressed]}>
            <AppIcon name="whatsapp" size={18} color="#25D366" />
            <Text style={s.whatsAppText}>WhatsApp messages</Text>
          </Pressable>

          <View style={s.tabs}>
            {FILTERS.map((option) => (
              <Pressable key={option.value} onPress={() => setFilter(option.value)} accessibilityRole="button"
                accessibilityState={{ selected: filter === option.value }} testID={`phone-line-filter-${option.value}`}
                style={({ pressed }) => [s.tab, filter === option.value && s.tabOn, pressed && s.pressed]}>
                <Text style={[s.tabText, filter === option.value && s.tabTextOn]}>{option.label}</Text>
              </Pressable>
            ))}
          </View>

          {loading && calls.length === 0 ? <ActivityIndicator color={colors.accent} style={s.spinner} /> : null}
          {error ? <Text style={s.error}>{error}</Text> : null}
          {calls.length === 0 && !loading && !error ? (
            <Text style={s.note}>{filter === 'all' ? `No calls yet. Call ${lineNumber ?? 'our line'} from another phone.` : 'None here.'}</Text>
          ) : null}
          <View>
            {calls.map((call) => (
              <PhoneLineCallRow key={call.id} call={call} disabled={Boolean(onCall)}
                onCall={TrPhone ? (number) => { void callNumber(number); } : undefined} />
            ))}
          </View>

          <View style={[s.card, s.iphoneCard]}>
            <Text style={s.cardTitle}>Does this iPhone ring?</Text>
            <View style={s.statusRow}>
              <View style={[s.dot, { backgroundColor: ready ? colors.success : colors.warning }]} />
              <Text style={s.statusText}>{ringsText ?? 'Checking…'}</Text>
            </View>
            <AppButton label="Ring this iPhone (test)" variant="secondary" loading={testing}
              disabled={!status?.iphoneRingingReady} onPress={() => { void ringThisIphone(); }} />
            {testResult ? <Text style={s.note} accessibilityLiveRegion="polite">{testResult}</Text> : null}
          </View>
        </ScrollView>
      </AdminModalShell>
      {/* Inside this screen's modal, so iOS shows it on top and closing it comes back here. */}
      <WhatsAppModal visible={visible && whatsAppOpen} onClose={() => setWhatsAppOpen(false)} />
    </Modal>
  );
}

/** One call: in ↙, out ↗ or missed ✕, what the caller pressed, its voicemail or recording to play, and a call-back button. */
export function PhoneLineCallRow({ call, disabled, onCall }: { call: LineCall; disabled: boolean; onCall?: (number: string) => void }) {
  const outgoing = call.direction === 'outbound';
  const outcome = callRowOutcome(call);
  const other = outgoing ? call.to : call.from;
  const menu = call.department ? LINE_DEPARTMENTS[call.department] : null;
  const tone = call.department ? DEPARTMENT_COLOURS[call.department] : null;
  const length = callLength(call.durationSeconds);
  return (
    <View style={s.row} testID="phone-line-call">
      <View style={[s.bar, { backgroundColor: tone?.bar ?? (outgoing ? '#5A5E66' : '#3A3C42') }]} />
      <View style={[s.direction, outgoing ? s.directionOut : outcome.missed ? s.directionMissed : s.directionIn]}>
        <AppIcon name={outcome.missed ? 'times' : outgoing ? 'arrow-up' : 'arrow-down'} size={13}
          color={outgoing ? '#7FA8FF' : outcome.missed ? '#F87171' : '#4ADE80'}
          style={outcome.missed ? undefined : s.arrowTilt} />
      </View>
      <View style={s.rowCopy}>
        <Text style={s.rowNumber} numberOfLines={1}>{other ? formatLineNumber(other) : 'Unknown number'}</Text>
        <View style={s.rowMeta}>
          {menu && tone ? <Text style={[s.tag, { backgroundColor: tone.bg, color: tone.text }]}>{menu.short}</Text> : null}
          <Text style={s.metaText}>{callTime(call.startedAt)}</Text>
          {length ? <Text style={s.metaText}>{length}</Text> : null}
          <Text style={[s.metaText, outcome.missed && s.metaMissed]} numberOfLines={1}>{outcome.text}</Text>
        </View>
        {call.hasVoicemail ? (
          // Not during a call: the player takes over the iPhone's audio and the customer would stop hearing us.
          <View style={[s.voicemail, disabled && s.disabled]} pointerEvents={disabled ? 'none' : 'auto'} testID="phone-line-voicemail">
            <VoiceMessageBubble uri={`${getApiBaseUrl()}${lineVoicemailPath(call.id)}`} mine={false} scopeKey={call.id} active={!disabled} />
          </View>
        ) : null}
        {call.transcript ? <Text style={s.transcript} numberOfLines={3}>“{call.transcript}”</Text> : null}
        {call.hasRecording ? (
          // The same rule as the voicemail: never during a call, or the customer would stop hearing us.
          <View style={[s.voicemail, disabled && s.disabled]} pointerEvents={disabled ? 'none' : 'auto'} testID="phone-line-recording">
            <Text style={s.recordingLabel}>Call recording</Text>
            <VoiceMessageBubble uri={`${getApiBaseUrl()}${lineRecordingPath(call.id)}`} mine={false} scopeKey={`recording:${call.id}`} active={!disabled} label="call recording" />
          </View>
        ) : null}
      </View>
      {other && onCall ? (
        <Pressable onPress={() => onCall(other)} disabled={disabled}
          style={({ pressed }) => [s.callBack, pressed && s.pressed, disabled && s.disabled]}
          accessibilityRole="button" accessibilityLabel={`Call ${formatLineNumber(other)} ${outgoing ? 'again' : 'back'}`}>
          <AppIcon name="phone" size={18} color="#4ADE80" />
        </Pressable>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create({
  content: { padding: space.lg, gap: space.md, paddingBottom: space.xxl },
  spinner: { marginTop: space.lg },
  error: { color: colors.danger, fontSize: fontSize.sm },
  card: {
    backgroundColor: colors.card, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border,
    padding: space.lg, gap: space.sm,
  },
  iphoneCard: { marginTop: space.md },
  liveCard: { borderColor: colors.successBorder, backgroundColor: colors.successBg },
  liveLabel: { color: colors.success, fontSize: fontSize.sm, fontWeight: '700' },
  liveNumber: { color: colors.text, fontFamily: DIN_NUMBERS, fontSize: 30, fontVariant: ['tabular-nums'] },
  ringingNow: { color: colors.accent, fontSize: fontSize.md, fontWeight: '700' },
  callOut: {
    minHeight: 56, borderRadius: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
    backgroundColor: colors.accent,
  },
  callOutText: { color: colors.accentText, fontSize: 17, fontWeight: '800' },
  whatsApp: {
    minHeight: 48, borderRadius: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
    backgroundColor: 'rgba(37,211,102,0.12)', borderWidth: 1, borderColor: 'rgba(37,211,102,0.34)',
  },
  whatsAppText: { color: colors.text, fontSize: 16, fontWeight: '800' },
  tabs: { flexDirection: 'row', gap: 6, flexWrap: 'wrap' },
  tab: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12, backgroundColor: '#1E1F24' },
  tabOn: { backgroundColor: '#EDEAE2' },
  tabText: { color: '#9A9EA8', fontSize: 14, fontWeight: '700' },
  tabTextOn: { color: '#141518' },
  cardTitle: { color: colors.text, fontSize: fontSize.lg, fontWeight: '700' },
  statusRow: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm },
  dot: { width: 10, height: 10, borderRadius: 5, marginTop: 5 },
  statusText: { color: colors.text, fontSize: fontSize.sm, flex: 1 },
  note: { color: colors.muted, fontSize: fontSize.sm },
  input: {
    backgroundColor: colors.inputBg, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
    color: colors.text, fontSize: fontSize.lg, paddingHorizontal: space.md, paddingVertical: space.sm,
  },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 11, paddingVertical: 11,
    borderBottomWidth: 1, borderBottomColor: colors.borderSoft,
  },
  bar: { width: 4, alignSelf: 'stretch', borderRadius: 2 },
  direction: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  directionIn: { backgroundColor: 'rgba(34,197,94,0.14)' },
  directionOut: { backgroundColor: 'rgba(79,140,255,0.14)' },
  directionMissed: { backgroundColor: 'rgba(239,68,68,0.14)' },
  // ↓ and ↑ turned 45°: in ↙, out ↗.
  arrowTilt: { transform: [{ rotate: '45deg' }] },
  rowCopy: { flex: 1, minWidth: 0 },
  rowNumber: { color: colors.text, fontFamily: DIN_NUMBERS, fontSize: 21, fontVariant: ['tabular-nums'] },
  rowMeta: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 3, flexWrap: 'wrap' },
  tag: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1, fontSize: 11.5, fontWeight: '800', overflow: 'hidden' },
  metaText: { color: '#8C909A', fontSize: 12.5, fontWeight: '600' },
  metaMissed: { color: '#F87171' },
  voicemail: { marginTop: 6 },
  recordingLabel: { color: '#8C909A', fontSize: 11.5, fontWeight: '700', marginBottom: 2 },
  transcript: { color: colors.muted, fontSize: fontSize.sm, fontStyle: 'italic', marginTop: 4 },
  callBack: {
    width: 42, height: 42, borderRadius: 13, backgroundColor: '#1E1F24', borderWidth: 1, borderColor: '#2C2E34',
    alignItems: 'center', justifyContent: 'center',
  },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.4 },
});
