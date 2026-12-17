import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { TrPhone, type PhoneCallEvent } from '../../modules/tr-phone';
import { LINE_DEPARTMENTS, phoneHeroView, type PhoneLineSummary } from '@/lib/phone-wheel';
import { DIN_NUMBERS } from './fonts';
import { AppIcon, type AppIconName } from './icons/AppIcon';
import { PhoneWheel } from './PhoneWheel';
import { colors } from './theme';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

interface Props {
  live: PhoneCallEvent | null;
  summary: PhoneLineSummary | null;
  lineNumber: string;
  /** The Phone line screen: today's calls on our line, and calling out. */
  onOpenLine: () => void;
  onOpenMissed?: () => void;
  /** Every caller today, old number included. */
  onOpenTodaysCalls?: () => void;
  /** The send-location sheet, with the caller's number already in. */
  onSendLink?: () => void;
  /** A screenshot preview without an iPhone: buttons do nothing. */
  preview?: boolean;
}

/**
 * The phone line where "New Customer" used to be (owner, 17 Dec 2026): a
 * wheel that rings, with the call's own buttons under it.
 */
export function PhoneLineHero({ live, summary, lineNumber, onOpenLine, onOpenMissed, onOpenTodaysCalls, onSendLink, preview = false }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [keypadOpen, setKeypadOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const connected = live?.state === 'connected';

  useEffect(() => {
    if (!connected) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [connected]);

  const [wasLive, setWasLive] = useState(Boolean(live));
  if (wasLive !== Boolean(live)) {
    setWasLive(Boolean(live));
    if (!live) {
      setKeypadOpen(false);
      setTyped('');
    }
  }

  const view = phoneHeroView(live, summary, lineNumber, now);
  const phone = preview ? null : TrPhone;
  const run = (action: (() => Promise<unknown>) | undefined) => { void action?.().catch(() => undefined); };
  const press = (digit: string) => {
    setTyped((value) => `${value}${digit}`.slice(-24));
    run(phone ? () => phone.sendDigits(digit) : undefined);
  };
  const menu = view.department ? LINE_DEPARTMENTS[view.department] : null;
  const label = !live ? `Phone line ${lineNumber}. Open today's calls and call a number.`
    : `${view.top.toLowerCase()}, ${view.number ?? ''}`;

  return (
    <View style={s.wrap} testID="assisted-chat-phone-line">
      <PhoneWheel
        state={view.wheel}
        top={view.top}
        bottom={view.bottom}
        size={220}
        onPress={onOpenLine}
        accessibilityLabel={label}
        testID="assisted-chat-phone-wheel"
      />

      {!live ? (
        <View style={s.chips}>
          <View style={[s.chip, summary?.ready === false && s.chipWarn]} testID="assisted-chat-phone-line-status">
            <View style={[s.dot, { backgroundColor: summary?.ready ? colors.success : summary?.ready === false ? colors.warning : colors.disabledText }]} />
            <Text style={[s.chipText, summary?.ready && s.chipTextReady]}>
              {summary?.ready ? 'Line ready' : summary?.ready === false ? 'Not ringing here' : 'Checking…'}
            </Text>
          </View>
          {onOpenTodaysCalls ? (
            <Pressable onPress={onOpenTodaysCalls} accessibilityRole="button" accessibilityLabel="Today's calls"
              testID="assisted-chat-header-todays-calls" style={({ pressed }) => [s.chip, pressed && s.pressed]}>
              <Text style={s.chipText}>Today&apos;s calls</Text>
              <AppIcon name="chevron-right" size={10} color={colors.muted} />
            </Pressable>
          ) : null}
          {summary && summary.missedToday > 0 ? (
            <Pressable onPress={onOpenMissed ?? onOpenLine} accessibilityRole="button"
              accessibilityLabel={`${summary.missedToday} missed on our line today`}
              style={({ pressed }) => [s.chip, s.chipMissed, pressed && s.pressed]}>
              <Text style={[s.chipText, s.chipTextMissed]}>{summary.missedToday} missed</Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <View style={s.call}>
          {menu ? (
            <View style={s.department}>
              <View style={s.departmentKey}><Text style={s.departmentKeyText}>{menu.key}</Text></View>
              <Text style={s.departmentText}>{menu.label}</Text>
            </View>
          ) : null}
          <Text style={[s.number, connected && s.numberConnected]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}
            testID="assisted-chat-phone-line-number">{view.number}</Text>
          <Text style={s.detail} numberOfLines={1}>{view.detail}</Text>

          {live.state === 'ringing' ? (
            <View style={s.ringRow}>
              <Pressable onPress={() => run(phone ? () => phone.endCall() : undefined)} accessibilityRole="button" accessibilityLabel="Decline"
                style={({ pressed }) => [s.decline, pressed && s.pressed]}>
                <AppIcon name="phone" size={24} color="#FFFFFF" style={s.hangUpIcon} />
              </Pressable>
              {onSendLink && live.direction !== 'test' ? (
                <Pressable onPress={onSendLink} accessibilityRole="button" accessibilityLabel="Send the caller a location link"
                  style={({ pressed }) => [s.sendLink, pressed && s.pressed]}>
                  <AppIcon name="map-marker" size={17} color="#FDBA8C" />
                  <Text style={s.sendLinkText}>Send link</Text>
                </Pressable>
              ) : null}
              <Pressable onPress={() => run(phone ? () => phone.answerCall() : undefined)} accessibilityRole="button" accessibilityLabel="Answer"
                testID="assisted-chat-phone-line-answer" style={({ pressed }) => [s.answer, pressed && s.pressed]}>
                <AppIcon name="phone" size={19} color="#03210E" />
                <Text style={s.answerText}>Answer</Text>
              </Pressable>
            </View>
          ) : (
            <View style={s.controls}>
              {connected ? (
                <CallControl icon="microphone-slash" label="Mute" on={Boolean(live.muted)}
                  onPress={() => run(phone ? () => phone.setMuted(!live.muted) : undefined)} />
              ) : null}
              <CallControl icon="volume-up" label="Speaker" on={Boolean(live.speaker)}
                onPress={() => run(phone ? () => phone.setSpeaker(!live.speaker) : undefined)} />
              {connected ? (
                <CallControl icon="th" label="Keypad" on={keypadOpen} onPress={() => setKeypadOpen((open) => !open)} />
              ) : null}
              <CallControl icon="phone" label="End" danger onPress={() => run(phone ? () => phone.endCall() : undefined)} />
            </View>
          )}

          {connected && keypadOpen ? (
            <View style={s.keypad} testID="assisted-chat-phone-line-keypad">
              <Text style={s.typed} numberOfLines={1}>{typed || ' '}</Text>
              <View style={s.keys}>
                {KEYS.map((key) => (
                  <Pressable key={key} onPress={() => press(key)} accessibilityRole="button" accessibilityLabel={`Press ${key}`}
                    style={({ pressed }) => [s.key, pressed && s.keyPressed]}>
                    <Text style={s.keyText}>{key}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

function CallControl({ icon, label, on = false, danger = false, onPress }: {
  icon: AppIconName; label: string; on?: boolean; danger?: boolean; onPress: () => void;
}) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }}
      style={({ pressed }) => [s.control, pressed && s.pressed]}>
      <View style={[s.controlRound, on && s.controlOn, danger && s.controlDanger]}>
        <AppIcon name={icon} size={22} color={danger ? '#FFFFFF' : on ? '#141518' : colors.text} style={danger ? s.hangUpIcon : undefined} />
      </View>
      <Text style={s.controlText}>{label}</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  wrap: { alignItems: 'center', paddingTop: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 12 },
  chip: {
    flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7,
    backgroundColor: '#1B1C20', borderWidth: 1, borderColor: '#2A2C31',
  },
  chipWarn: { borderColor: 'rgba(255,209,102,0.35)' },
  chipMissed: { borderColor: 'rgba(255,90,106,0.38)' },
  chipText: { color: '#C9CCD3', fontSize: 13.5, fontWeight: '700' },
  chipTextReady: { color: '#7EE2A2' },
  chipTextMissed: { color: '#FF8A95' },
  dot: { width: 7, height: 7, borderRadius: 4 },
  call: { alignSelf: 'stretch', alignItems: 'center', marginTop: 8 },
  department: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  departmentKey: { width: 24, height: 24, borderRadius: 7, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
  departmentKeyText: { color: '#1B0B00', fontSize: 15, fontWeight: '900' },
  departmentText: { color: '#FDBA8C', fontSize: 15, fontWeight: '700' },
  number: { color: colors.text, fontFamily: DIN_NUMBERS, fontSize: 44, marginTop: 4, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  numberConnected: { fontSize: 36 },
  detail: { color: '#9A9EA8', fontSize: 13.5, fontWeight: '600', marginTop: 2 },
  ringRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14, alignSelf: 'stretch' },
  decline: { width: 58, height: 58, borderRadius: 29, backgroundColor: '#EF4444', alignItems: 'center', justifyContent: 'center' },
  hangUpIcon: { transform: [{ rotate: '135deg' }] },
  sendLink: {
    flex: 1, height: 58, borderRadius: 29, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    borderWidth: 1, borderColor: 'rgba(249,115,22,0.6)', backgroundColor: 'rgba(249,115,22,0.08)',
  },
  sendLinkText: { color: '#FDBA8C', fontSize: 15, fontWeight: '800' },
  answer: {
    flex: 1.2, height: 58, borderRadius: 29, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: '#22C55E',
  },
  answerText: { color: '#03210E', fontSize: 16, fontWeight: '900' },
  controls: { flexDirection: 'row', justifyContent: 'space-evenly', alignSelf: 'stretch', marginTop: 14 },
  control: { alignItems: 'center', gap: 6, minWidth: 64 },
  controlRound: {
    width: 60, height: 60, borderRadius: 30, backgroundColor: '#1E1F24', borderWidth: 1, borderColor: '#2C2E34',
    alignItems: 'center', justifyContent: 'center',
  },
  controlOn: { backgroundColor: '#EDEAE2', borderColor: '#EDEAE2' },
  controlDanger: { backgroundColor: '#EF4444', borderColor: '#EF4444' },
  controlText: { color: '#B4B8C1', fontSize: 12.5, fontWeight: '700' },
  keypad: { alignSelf: 'stretch', marginTop: 12, alignItems: 'center' },
  typed: { color: colors.text, fontFamily: DIN_NUMBERS, fontSize: 24, letterSpacing: 2, minHeight: 30 },
  keys: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10, width: 3 * 64 + 2 * 10, marginTop: 6 },
  key: {
    width: 64, height: 48, borderRadius: 14, backgroundColor: '#1E1F24', borderWidth: 1, borderColor: '#2C2E34',
    alignItems: 'center', justifyContent: 'center',
  },
  keyPressed: { backgroundColor: '#2C2E34' },
  keyText: { color: colors.text, fontFamily: DIN_NUMBERS, fontSize: 22 },
  pressed: { opacity: 0.75 },
});
