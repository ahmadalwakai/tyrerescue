import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, AppState, Modal, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { TrPhone, type PhoneCallEvent } from '../../modules/tr-phone';
import { api, getApiContextRevision } from '@/lib/api';
import {
  callOutcome, callTime, formatLineNumber, normalizeLineCalls, normalizeLineStatus, type LineCall, type LineStatus,
} from '@/lib/phone-line-presentation';
import { AdminModalHeader, AdminModalShell } from './layout/AdminModalShell';
import { AppButton } from './ui';
import { colors, fontSize, radius, space } from './theme';

const REFRESH_MS = 15_000;

interface Props {
  visible: boolean;
  onClose: () => void;
}

/**
 * The new phone line (owner, 17 Dec 2026): calls to it ring this iPhone like
 * a real call. Customers still call the old number; this one is for testing.
 */
export function PhoneLineModal({ visible, onClose: close }: Props) {
  const [status, setStatus] = useState<LineStatus | null>(null);
  const [calls, setCalls] = useState<LineCall[]>([]);
  const [ringingNow, setRingingNow] = useState(0);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [dial, setDial] = useState('');
  const [dialError, setDialError] = useState<string | null>(null);
  const [onCall, setOnCall] = useState<PhoneCallEvent | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(async (mode: 'load' | 'refresh' | 'quiet' = 'load') => {
    const request = ++requestRef.current;
    const revision = getApiContextRevision();
    if (mode === 'load') setLoading(true);
    if (mode === 'refresh') setRefreshing(true);
    try {
      const [rawStatus, rawCalls, live] = await Promise.all([
        api.get<unknown>('/api/mobile/admin/phone/line/status'),
        api.get<unknown>('/api/mobile/admin/phone/line/calls'),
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
  }, []);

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

  const callNumber = async (number: string) => {
    setDialError(null);
    if (!TrPhone) { setDialError('Calls from the app work on iPhone.'); return; }
    const digits = number.replace(/[^\d+]/g, '');
    if (digits.replace(/\D/g, '').length < 10) { setDialError('Type the whole number, e.g. 07911 123456.'); return; }
    try {
      await TrPhone.startCall(digits, formatLineNumber(digits));
    } catch (err) {
      setDialError(err instanceof Error ? err.message : 'The call did not start.');
    }
  };

  const onClose = () => {
    setTestResult(null);
    setDialError(null);
    close();
  };

  const ready = Boolean(status?.iphoneRingingReady && (status?.myRingingDevices ?? 0) > 0);
  const ringsText = !status ? null
    : !status.iphoneRingingReady ? 'Not yet: the website still needs its Apple push key.'
    : status.myRingingDevices > 0 ? `Yes. Calls ring here for ${status.ringSeconds} seconds, then go to voicemail.`
    : 'Not yet: this iPhone has not joined. Close Assisted Chat completely and open it again.';

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose}>
      <AdminModalShell>
        <AdminModalHeader area="people" title="Phone line" subtitle={status ? `Test line ${status.number}` : 'Test line'} onClose={onClose} />
        <ScrollView contentContainerStyle={s.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { void load('refresh'); }} tintColor={colors.accent} />}>
          {loading && !status ? <ActivityIndicator color={colors.accent} style={s.spinner} /> : null}
          {error ? <Text style={s.error}>{error}</Text> : null}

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

          <View style={s.card}>
            <Text style={s.cardTitle}>Does this iPhone ring?</Text>
            <View style={s.statusRow}>
              <View style={[s.dot, { backgroundColor: ready ? colors.success : colors.warning }]} />
              <Text style={s.statusText}>{ringsText ?? 'Checking…'}</Text>
            </View>
            <AppButton label="Ring this iPhone (test)" variant="secondary" loading={testing}
              disabled={!status?.iphoneRingingReady} onPress={() => { void ringThisIphone(); }} />
            {testResult ? <Text style={s.note} accessibilityLiveRegion="polite">{testResult}</Text> : null}
          </View>

          <View style={s.card}>
            <Text style={s.cardTitle}>Call a number</Text>
            <Text style={s.note}>The other phone sees {status?.number ?? 'the test line'}, not your own number.</Text>
            <TextInput value={dial} onChangeText={setDial} placeholder="07911 123456" placeholderTextColor={colors.subtle}
              keyboardType="phone-pad" style={s.input} accessibilityLabel="Number to call" returnKeyType="go"
              onSubmitEditing={() => { void callNumber(dial); }} />
            <AppButton label="Call" disabled={!TrPhone || Boolean(onCall)} onPress={() => { void callNumber(dial); }} />
            {dialError ? <Text style={s.error}>{dialError}</Text> : null}
          </View>

          <Text style={s.sectionTitle}>Recent calls on this line</Text>
          {calls.length === 0 && !loading ? <Text style={s.note}>No calls yet. Call {status?.number ?? 'the test line'} from another phone.</Text> : null}
          {calls.map((call) => {
            const outcome = callOutcome(call);
            const other = call.direction === 'inbound' ? call.from : call.to;
            return (
              <View key={call.id} style={s.callRow}>
                <View style={s.callCopy}>
                  <Text style={s.callNumber}>{other ? formatLineNumber(other) : 'Unknown number'}</Text>
                  <Text style={[s.callOutcome, { color: outcome.tone === 'danger' ? colors.danger : outcome.tone === 'success' ? colors.success : colors.muted }]}>
                    {callTime(call.startedAt)}  {outcome.text}
                  </Text>
                  {call.transcript ? <Text style={s.transcript} numberOfLines={3}>“{call.transcript}”</Text> : null}
                </View>
                {other && TrPhone ? (
                  <Pressable onPress={() => { void callNumber(other); }} disabled={Boolean(onCall)}
                    style={({ pressed }) => [s.callBack, pressed && s.pressed, onCall && s.disabled]}
                    accessibilityRole="button" accessibilityLabel={`Call ${formatLineNumber(other)} back`}>
                    <Text style={s.callBackText}>Call back</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      </AdminModalShell>
    </Modal>
  );
}

const s = StyleSheet.create({
  content: { padding: space.lg, gap: space.md, paddingBottom: space.xxl },
  spinner: { marginTop: space.xl },
  error: { color: colors.danger, fontSize: fontSize.sm },
  card: {
    backgroundColor: colors.card, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border,
    padding: space.lg, gap: space.sm,
  },
  liveCard: { borderColor: colors.successBorder, backgroundColor: colors.successBg },
  liveLabel: { color: colors.success, fontSize: fontSize.sm, fontWeight: '700' },
  liveNumber: { color: colors.text, fontSize: fontSize.xxl, fontWeight: '700', fontVariant: ['tabular-nums'] },
  ringingNow: { color: colors.accent, fontSize: fontSize.md, fontWeight: '700' },
  cardTitle: { color: colors.text, fontSize: fontSize.lg, fontWeight: '700' },
  statusRow: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm },
  dot: { width: 10, height: 10, borderRadius: 5, marginTop: 5 },
  statusText: { color: colors.text, fontSize: fontSize.sm, flex: 1 },
  note: { color: colors.muted, fontSize: fontSize.sm },
  input: {
    backgroundColor: colors.inputBg, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
    color: colors.text, fontSize: fontSize.lg, paddingHorizontal: space.md, paddingVertical: space.sm,
  },
  sectionTitle: { color: colors.text, fontSize: fontSize.lg, fontWeight: '700', marginTop: space.sm },
  callRow: {
    flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: space.md,
    borderTopWidth: 1, borderTopColor: colors.borderSoft,
  },
  callCopy: { flex: 1, gap: 2 },
  callNumber: { color: colors.text, fontSize: fontSize.md, fontWeight: '700', fontVariant: ['tabular-nums'] },
  callOutcome: { fontSize: fontSize.sm },
  transcript: { color: colors.muted, fontSize: fontSize.sm, fontStyle: 'italic' },
  callBack: {
    borderRadius: radius.pill, borderWidth: 1, borderColor: colors.accent, paddingHorizontal: space.md, paddingVertical: space.xs,
  },
  callBackText: { color: colors.accent, fontSize: fontSize.sm, fontWeight: '700' },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.4 },
});
