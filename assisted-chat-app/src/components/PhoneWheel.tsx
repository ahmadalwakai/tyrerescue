import { useEffect, useId, useState } from 'react';
import { Animated, Easing, Pressable, StyleSheet, View } from 'react-native';
import Svg, {
  Circle, Defs, G, Line, LinearGradient, Path, Polygon, RadialGradient, Stop, Text as SvgText, TextPath,
} from 'react-native-svg';
import {
  SIDEWALL_BOTTOM_ARC, SIDEWALL_TOP_ARC, WHEEL_BOX, caliperPath, discHoles, spokePolygons, treadGrooves,
  type WheelState,
} from '@/lib/phone-wheel';
import { DIN_CONDENSED } from './fonts';
import { USE_NATIVE_DRIVER, useReducedMotion } from './motion';
import { colors } from './theme';

const C = WHEEL_BOX / 2;
// Room round the tyre for its glow.
const PAD = 8;
const BOX = `${-PAD} ${-PAD} ${WHEEL_BOX + 2 * PAD} ${WHEEL_BOX + 2 * PAD}`;
const PHONE_PATH = 'M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.6 21 3 13.4 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1L6.6 10.8z';

const GROOVES = treadGrooves();
const HOLES = discHoles();
const CALIPER = caliperPath();
const SPOKES = spokePolygons();
const SPOKE_GHOSTS = [spokePolygons(7), spokePolygons(14)];

const ACCENT: Record<WheelState, string | null> = {
  idle: null,
  offline: null,
  ringing: colors.accent,
  connecting: colors.accent,
  connected: colors.success,
};
const SIDEWALL_TEXT: Record<WheelState, string> = {
  idle: '#7A7E88',
  offline: '#6A6E78',
  ringing: '#FFC9A0',
  connecting: '#FFC9A0',
  connected: '#A7F3C4',
};
const CAP: Record<WheelState, { fill: string; ring: string; icon: string }> = {
  idle: { fill: '#0F2318', ring: colors.success, icon: '#4ADE80' },
  offline: { fill: '#1E2024', ring: '#5A5E66', icon: '#8C909A' },
  ringing: { fill: colors.accent, ring: '#FFB27A', icon: '#1B0B00' },
  connecting: { fill: colors.accent, ring: '#FFB27A', icon: '#1B0B00' },
  connected: { fill: '#16A34A', ring: '#4ADE80', icon: '#FFFFFF' },
};

interface Props {
  state: WheelState;
  top: string;
  bottom: string;
  size?: number;
  onPress?: () => void;
  accessibilityLabel: string;
  testID?: string;
}

/**
 * The phone line, drawn as a wheel: tyre, alloy rim, a Tyre Rescue orange
 * caliper. The sidewall reads the line's state; the wheel spins while a call
 * rings and the tyre glows orange, then green once the call is on.
 */
export function PhoneWheel({ state, top, bottom, size = 220, onPress, accessibilityLabel, testID }: Props) {
  const reducedMotion = useReducedMotion();
  const [spin] = useState(() => new Animated.Value(0));
  const [pulse] = useState(() => new Animated.Value(0));
  const ids = useId().replace(/[^a-zA-Z0-9]/g, '');
  const accent = ACCENT[state];
  const spinning = (state === 'ringing' || state === 'connecting') && !reducedMotion;

  useEffect(() => {
    if (!spinning) {
      spin.stopAnimation();
      spin.setValue(0);
      return undefined;
    }
    const loop = Animated.loop(Animated.timing(spin, {
      toValue: 1,
      duration: state === 'ringing' ? 900 : 2400,
      easing: Easing.linear,
      useNativeDriver: USE_NATIVE_DRIVER,
    }));
    loop.start();
    return () => loop.stop();
  }, [spinning, state, spin]);

  useEffect(() => {
    if (state !== 'ringing' || reducedMotion) {
      pulse.stopAnimation();
      pulse.setValue(1);
      return undefined;
    }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 1, duration: 520, easing: Easing.inOut(Easing.quad), useNativeDriver: USE_NATIVE_DRIVER }),
      Animated.timing(pulse, { toValue: 0.35, duration: 520, easing: Easing.inOut(Easing.quad), useNativeDriver: USE_NATIVE_DRIVER }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [state, reducedMotion, pulse]);

  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  const layer = { width: size, height: size };
  const cap = CAP[state];
  const alloy = `url(#${ids}al)`;

  const wheel = (
    <View style={layer} pointerEvents="none">
      {accent ? (
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: pulse }]}>
          <Svg width={size} height={size} viewBox={BOX}>
            {[{ r: 122, o: 0.12, w: 6 }, { r: 119.5, o: 0.28, w: 4 }, { r: 117.5, o: 0.6, w: 2.5 }].map((ring) => (
              <Circle key={ring.r} cx={C} cy={C} r={ring.r} fill="none" stroke={accent} strokeOpacity={state === 'connected' ? ring.o * 0.7 : ring.o} strokeWidth={ring.w} />
            ))}
          </Svg>
        </Animated.View>
      ) : null}

      {/* Tyre, sidewall markings and rim: they stay put so the markings stay readable. */}
      <Svg width={size} height={size} viewBox={BOX} style={StyleSheet.absoluteFill}>
        <Defs>
          <RadialGradient id={`${ids}rub`} cx="40%" cy="30%" r="75%">
            <Stop offset="0" stopColor="#2C2D32" />
            <Stop offset="0.55" stopColor="#18191C" />
            <Stop offset="1" stopColor="#0C0C0E" />
          </RadialGradient>
          <LinearGradient id={`${ids}al`} gradientUnits="userSpaceOnUse" x1="40" y1="30" x2="200" y2="210">
            <Stop offset="0" stopColor="#F3F5F8" />
            <Stop offset="0.45" stopColor="#A9AEB7" />
            <Stop offset="1" stopColor="#4C515A" />
          </LinearGradient>
          <Path id={`${ids}top`} d={SIDEWALL_TOP_ARC} />
          <Path id={`${ids}bot`} d={SIDEWALL_BOTTOM_ARC} />
        </Defs>
        <Circle cx={C} cy={C} r={115} fill={`url(#${ids}rub)`} />
        {accent ? <Circle cx={C} cy={C} r={110} fill="none" stroke={accent} strokeWidth={10} strokeOpacity={state === 'connected' ? 0.22 : 0.45} /> : null}
        {GROOVES.map(([x1, y1, x2, y2], i) => (
          <Line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="#060607" strokeWidth={2.4} />
        ))}
        <Circle cx={C} cy={C} r={114.5} fill="none" stroke="rgba(255,255,255,0.07)" />
        <Circle cx={C} cy={C} r={104} fill="none" stroke="rgba(255,255,255,0.06)" />
        <Circle cx={C} cy={C} r={79} fill="none" stroke="rgba(255,255,255,0.05)" />
        {([['top', top], ['bot', bottom]] as const).map(([arc, words]) => (
          <G key={arc}>
            {/* Pressed into the rubber: a dark edge below, a faint light edge above. */}
            {([[1, '#040405'], [-0.8, 'rgba(255,255,255,0.13)'], [0, SIDEWALL_TEXT[state]]] as const).map(([dy, fill]) => (
              <G key={dy} transform={`translate(0 ${dy})`}>
                <SvgText fill={fill} fontFamily={DIN_CONDENSED} fontSize={12} fontWeight="bold" letterSpacing={1.6} textAnchor="middle">
                  <TextPath href={`#${ids}${arc}`} startOffset="50%">{words}</TextPath>
                </SvgText>
              </G>
            ))}
          </G>
        ))}
        <Circle cx={C} cy={C} r={75} fill={alloy} />
        <Circle cx={C} cy={C} r={70} fill="#0A0B0D" />
      </Svg>

      {/* The brake disc turns with the wheel. */}
      <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ rotate }] }]}>
        <Svg width={size} height={size} viewBox={BOX}>
          <Defs>
            <RadialGradient id={`${ids}disc`} cx="45%" cy="40%" r="60%">
              <Stop offset="0" stopColor="#5A5D64" />
              <Stop offset="1" stopColor="#2A2C31" />
            </RadialGradient>
          </Defs>
          <Circle cx={C} cy={C} r={63} fill={`url(#${ids}disc)`} />
          <Circle cx={C} cy={C} r={35} fill="#1E2024" />
          {HOLES.map(([x, y], i) => <Circle key={i} cx={x} cy={y} r={1.8} fill="#17181B" />)}
        </Svg>
      </Animated.View>

      {/* The caliper holds still while the disc and spokes turn past it. */}
      <Svg width={size} height={size} viewBox={BOX} style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient id={`${ids}cal`} x1="0" y1="0" x2="1" y2="1">
            <Stop offset="0" stopColor="#FFA460" />
            <Stop offset="0.5" stopColor={colors.accent} />
            <Stop offset="1" stopColor="#B9500C" />
          </LinearGradient>
        </Defs>
        <Path d={CALIPER} fill={`url(#${ids}cal)`} stroke="#E8650C" strokeWidth={3} strokeLinejoin="round" />
      </Svg>

      <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ rotate }] }]}>
        <Svg width={size} height={size} viewBox={BOX}>
          <Defs>
            <LinearGradient id={`${ids}sp`} gradientUnits="userSpaceOnUse" x1="40" y1="30" x2="200" y2="210">
              <Stop offset="0" stopColor="#F3F5F8" />
              <Stop offset="0.45" stopColor="#A9AEB7" />
              <Stop offset="1" stopColor="#4C515A" />
            </LinearGradient>
          </Defs>
          {spinning ? SPOKE_GHOSTS.map((ghost, g) => (
            <G key={g} opacity={g === 0 ? 0.35 : 0.18}>
              {ghost.map((points, i) => <Polygon key={i} points={points} fill={`url(#${ids}sp)`} />)}
            </G>
          )) : null}
          {SPOKES.map((points, i) => (
            <Polygon key={i} points={points} fill={`url(#${ids}sp)`} stroke="#3B3F46" strokeWidth={0.6} />
          ))}
        </Svg>
      </Animated.View>

      <Svg width={size} height={size} viewBox={BOX} style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient id={`${ids}hub`} gradientUnits="userSpaceOnUse" x1="96" y1="96" x2="144" y2="144">
            <Stop offset="0" stopColor="#F3F5F8" />
            <Stop offset="1" stopColor="#5E636D" />
          </LinearGradient>
        </Defs>
        <Circle cx={C} cy={C} r={24} fill={`url(#${ids}hub)`} />
        <Circle cx={C} cy={C} r={20} fill={cap.fill} stroke={cap.ring} strokeWidth={1.2} />
        <G transform={`translate(${C - 10} ${C - 10}) scale(${20 / 24})`}>
          <Path d={PHONE_PATH} fill={cap.icon} />
        </G>
      </Svg>
    </View>
  );

  if (!onPress) {
    return <View style={layer} accessibilityLabel={accessibilityLabel} testID={testID}>{wheel}</View>;
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      testID={testID}
      style={({ pressed }) => [layer, pressed && styles.pressed]}
    >
      {wheel}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pressed: { transform: [{ scale: 0.97 }] },
});
