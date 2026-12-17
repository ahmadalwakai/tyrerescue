import { useState, type ReactNode } from 'react';
import { Image, Linking, Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  SLIPVAULT,
  SLIPVAULT_LINKS,
  SLIPVAULT_PRIVACY,
  SLIPVAULT_RELEASE_STEPS,
  slipVaultProgress,
} from '@/lib/slipvault-app';
import { AdminModalHeader, AdminModalShell } from './layout/AdminModalShell';
import { AppIcon } from './icons/AppIcon';
import { AppButton, StatusBanner } from './ui';
import { colors, fontSize, radius, space } from './theme';

interface Props {
  visible: boolean;
  onClose: () => void;
}

function Card({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle} accessibilityRole="header">{title}</Text>
      {note ? <Text style={styles.cardNote}>{note}</Text> : null}
      {children}
    </View>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.fact} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text style={styles.factLabel}>{label}</Text>
      <Text style={styles.factValue} selectable>{value}</Text>
    </View>
  );
}

export function SlipVaultModal({ visible, onClose }: Props) {
  const [linkError, setLinkError] = useState<string | null>(null);

  const open = async (label: string, url: string) => {
    setLinkError(null);
    try {
      await Linking.openURL(url);
    } catch {
      setLinkError(`${label} could not be opened on this device.`);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <AdminModalShell>
        <AdminModalHeader title={SLIPVAULT.name} subtitle="Our receipt scanner app" area="setup" onClose={onClose} />
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.hero}>
            <Image source={require('../../assets/slipvault-icon.png')} style={styles.icon} accessibilityIgnoresInvertColors />
            <View style={styles.heroCopy}>
              <Text style={styles.heroTitle}>{SLIPVAULT.summary}</Text>
              <Text style={styles.heroStage}>{SLIPVAULT.stage}</Text>
              <Text style={styles.heroDate}>Recorded {SLIPVAULT.recordedOn}</Text>
            </View>
          </View>

          <Card title="App">
            <Fact label="Store name" value={SLIPVAULT.storeName} />
            <Fact label="Apple ID" value={SLIPVAULT.appleId} />
            <Fact label="Bundle ID" value={SLIPVAULT.bundleId} />
            <Fact label="Version" value={SLIPVAULT.version} />
            <Fact label="Requires" value={SLIPVAULT.requires} />
          </Card>

          <Card title="Last build" note={SLIPVAULT.lastBuild.result}>
            <Fact label="Built on" value={SLIPVAULT.lastBuild.where} />
            <Fact label="Branch" value={SLIPVAULT.lastBuild.branch} />
            <Fact label="Commit" value={SLIPVAULT.lastBuild.commit} />
          </Card>

          <Card title="Release" note={slipVaultProgress()}>
            {SLIPVAULT_RELEASE_STEPS.map((step) => (
              <View
                key={step.label}
                style={styles.step}
                accessible
                accessibilityLabel={`${step.label}: ${step.done ? 'done' : 'to do'}`}
              >
                <AppIcon name={step.done ? 'check-circle' : 'circle-o'} size={18} color={step.done ? colors.success : colors.subtle} />
                <Text style={[styles.stepText, step.done && styles.stepDone]}>{step.label}</Text>
              </View>
            ))}
          </Card>

          <Card title="Privacy">
            {SLIPVAULT_PRIVACY.map((line) => (
              <Text key={line} style={styles.line}>{line}</Text>
            ))}
          </Card>

          <Card title="Open" note="Each site asks for its own sign-in.">
            {linkError ? <StatusBanner kind="err" message={linkError} /> : null}
            {SLIPVAULT_LINKS.map((link) => (
              <AppButton key={link.url} label={link.label} variant="secondary" fullWidth onPress={() => { void open(link.label, link.url); }} />
            ))}
          </Card>
        </ScrollView>
      </AdminModalShell>
    </Modal>
  );
}

const styles = StyleSheet.create({
  content: { width: '100%', maxWidth: 640, alignSelf: 'center', padding: space.lg, gap: space.md },
  hero: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  icon: { width: 72, height: 72, borderRadius: 16, borderWidth: 1, borderColor: colors.borderStrong },
  heroCopy: { flex: 1, minWidth: 0, gap: 3 },
  heroTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '900' },
  heroStage: { color: colors.warning, fontSize: fontSize.xs, fontWeight: '800' },
  heroDate: { color: colors.subtle, fontSize: fontSize.xs, fontWeight: '600' },
  card: { backgroundColor: colors.card, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, padding: space.md, gap: space.sm },
  cardTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '900' },
  cardNote: { color: colors.muted, fontSize: fontSize.xs, fontWeight: '700' },
  fact: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: space.sm },
  factLabel: { color: colors.subtle, fontSize: fontSize.sm, fontWeight: '700' },
  factValue: { color: colors.text, fontSize: fontSize.sm, fontWeight: '800', flexShrink: 1 },
  step: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  stepText: { flex: 1, color: colors.text, fontSize: fontSize.sm, fontWeight: '700' },
  stepDone: { color: colors.muted },
  line: { color: colors.muted, fontSize: fontSize.sm, fontWeight: '600', lineHeight: 20 },
});
