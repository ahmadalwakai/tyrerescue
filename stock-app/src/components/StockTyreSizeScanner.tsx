import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Keyboard, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { colors, radius, spacing } from '@/theme';
import { findTyreSizeCandidates, type TyreSizeCandidate } from '@/tyre-size-scan';
import stockTyreScanner from '../../modules/stock-tyre-scanner';
import { Button, Message } from './StockPrimitives';

type Review =
  | { uri: string; candidates: TyreSizeCandidate[] }
  | { message: string; openSettings?: boolean };

export function StockTyreSizeScanner({ onConfirm }: { onConfirm: (size: TyreSizeCandidate) => void }) {
  const [reading, setReading] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [selected, setSelected] = useState<TyreSizeCandidate | null>(null);
  const mounted = useRef(false);
  const busy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (!stockTyreScanner.isSupported()) return null;

  async function scan() {
    if (busy.current) return;
    busy.current = true;
    setReading(true);
    setReview(null);
    setSelected(null);
    Keyboard.dismiss();
    try {
      const { requestCameraPermissionsAsync, launchCameraAsync } = await import('expo-image-picker');
      if (!mounted.current) return;
      const permission = await requestCameraPermissionsAsync();
      if (!mounted.current) return;
      if (!permission.granted) {
        setReview({ message: 'Allow camera access to scan a tyre size, or enter the size in search.', openSettings: !permission.canAskAgain });
        return;
      }
      const photo = await launchCameraAsync({ mediaTypes: ['images'], quality: 1 });
      if (!mounted.current || photo.canceled) return;
      const uri = photo.assets[0]?.uri;
      if (!uri) throw new Error('Camera returned no photo');
      const content = await stockTyreScanner.recognizeText(uri);
      if (!mounted.current) return;
      const candidates = findTyreSizeCandidates(content);
      setReview({ uri, candidates });
      setSelected(candidates.length === 1 ? candidates[0] : null);
    } catch {
      if (mounted.current) setReview({ message: 'Could not read the photo. Try a clear, close-up photo of the full size marking, or enter the size in search.' });
    } finally {
      busy.current = false;
      if (mounted.current) setReading(false);
    }
  }

  function dismiss() {
    setReview(null);
    setSelected(null);
  }

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={reading ? 'Scanning tyre size' : 'Scan tyre size with camera'}
        accessibilityState={{ busy: reading, disabled: reading }}
        disabled={reading}
        onPress={() => { void scan(); }}
        style={({ pressed }) => [styles.trigger, pressed && styles.pressed]}
        testID="scan-tyre-size"
      >
        {reading ? <ActivityIndicator color={colors.primary} /> : <MaterialCommunityIcons name="camera-outline" size={23} color={colors.primary} />}
      </Pressable>
      {review ? (
        <Modal visible animationType="fade" presentationStyle="fullScreen" onRequestClose={dismiss}>
          <SafeAreaView style={styles.modal} accessibilityViewIsModal>
            <ScrollView contentContainerStyle={styles.content}>
              <Text accessibilityRole="header" style={styles.title}>Scan tyre size</Text>
              {'message' in review ? (
                <>
                  <Message text={review.message} tone="error" />
                  {review.openSettings ? <Button title="Open camera settings" icon="cog-outline" onPress={() => {
                    void Linking.openSettings().then(() => { if (mounted.current) dismiss(); }).catch(() => {
                      if (mounted.current) setReview({ message: 'Open iPhone Settings to allow camera access, or enter the size in search.' });
                    });
                  }} /> : null}
                </>
              ) : (
                <>
                  <Image source={{ uri: review.uri }} resizeMode="contain" style={styles.photo} accessibilityLabel="Photo of the tyre marking" />
                  {review.candidates.length ? (
                    <>
                      <Text style={styles.detail}>Check the size against the tyre marking before searching stock.</Text>
                      <View accessibilityRole="radiogroup" accessibilityLabel="Sizes found in the photo" style={styles.options}>
                        {review.candidates.map((candidate) => (
                          <Pressable
                            key={candidate.search}
                            accessibilityRole="radio"
                            accessibilityState={{ checked: selected?.search === candidate.search }}
                            onPress={() => setSelected(candidate)}
                            style={[styles.option, selected?.search === candidate.search && styles.selected]}
                          >
                            <Text style={styles.size}>{candidate.label}</Text>
                            {selected?.search === candidate.search ? <MaterialCommunityIcons name="check" color={colors.primary} size={22} /> : null}
                          </Pressable>
                        ))}
                      </View>
                      <Button title="Search this size" tone="primary" icon="magnify" disabled={!selected} onPress={() => {
                        if (!selected) return;
                        dismiss();
                        onConfirm(selected);
                      }} />
                    </>
                  ) : <Message text="No complete tyre size found. Try a close-up photo of the full marking, such as 205/55 R16, or enter the size in search." />}
                </>
              )}
              <Button title="Back to search" onPress={dismiss} />
            </ScrollView>
          </SafeAreaView>
        </Modal>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  trigger: { width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.65 },
  modal: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.md, width: '100%', maxWidth: 560, alignSelf: 'center' },
  title: { color: colors.text, fontSize: 24, fontWeight: '800' },
  detail: { color: colors.muted, fontSize: 15, lineHeight: 22 },
  photo: { width: '100%', height: 200, borderRadius: radius.lg, backgroundColor: colors.panel },
  options: { gap: spacing.sm },
  option: { minHeight: 48, padding: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  selected: { borderColor: colors.primary, backgroundColor: colors.primarySoft },
  size: { color: colors.text, fontSize: 18, fontWeight: '700', flexShrink: 1 },
});
