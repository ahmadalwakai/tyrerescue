import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Keyboard, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { colors, radius, spacing } from '@/theme';
import { readTyreSizes, type TyreSizeCandidate } from '@/tyre-size-scan';
import stockTyreScanner from '../../modules/stock-tyre-scanner';
import { Button, Message } from './StockPrimitives';

type PhotoSource = 'camera' | 'library';

type Review =
  | { uri: string; candidates: TyreSizeCandidate[]; partial: TyreSizeCandidate | null; readText: string }
  | { message: string; openSettings?: boolean };

function candidateDescription(candidate: TyreSizeCandidate): string {
  return [
    candidate.label,
    candidate.service ? `load and speed ${candidate.service}` : '',
    candidate.corrected ? 'unclear reading, check carefully' : '',
  ].filter(Boolean).join(', ');
}

export function StockTyreSizeScanner({ onConfirm }: { onConfirm: (size: TyreSizeCandidate) => void }) {
  const [reading, setReading] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [selected, setSelected] = useState<TyreSizeCandidate | null>(null);
  const [showText, setShowText] = useState(false);
  const mounted = useRef(false);
  const busy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (!stockTyreScanner.isSupported()) return null;

  // Retakes start from the open review screen, which stays up (showing progress) until
  // the new photo is read, so the picker is never presented over a closing modal.
  async function scan(source: PhotoSource) {
    if (busy.current) return;
    busy.current = true;
    setReading(true);
    Keyboard.dismiss();
    try {
      const { requestCameraPermissionsAsync, launchCameraAsync, launchImageLibraryAsync } = await import('expo-image-picker');
      if (!mounted.current) return;
      if (source === 'camera') {
        const permission = await requestCameraPermissionsAsync();
        if (!mounted.current) return;
        if (!permission.granted) {
          setSelected(null);
          setReview({ message: 'Allow camera access to scan a tyre size, or choose a photo, or enter the size in search.', openSettings: !permission.canAskAgain });
          return;
        }
      }
      // The system photo picker needs no photo library permission.
      const photo = source === 'camera'
        ? await launchCameraAsync({ mediaTypes: ['images'], quality: 1 })
        : await launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1, selectionLimit: 1 });
      if (!mounted.current || photo.canceled) return;
      const uri = photo.assets[0]?.uri;
      if (!uri) throw new Error('No photo returned');
      const ocr = await stockTyreScanner.recognizeText(uri);
      if (!mounted.current) return;
      const result = readTyreSizes(ocr);
      setShowText(false);
      setReview({ uri, ...result, readText: ocr.text.trim().slice(0, 600) });
      // A single clean reading is preselected; an unclear one must be chosen deliberately.
      const [only] = result.candidates;
      setSelected(result.candidates.length === 1 && !only.corrected ? only : null);
    } catch (error) {
      if (!mounted.current) return;
      setSelected(null);
      const stillReading = (error as { code?: unknown } | null)?.code === 'ERR_TYRE_SCAN_BUSY';
      setReview({ message: stillReading
        ? 'The previous photo is still being read. Wait a moment, then try again.'
        : 'Could not read the photo. Try a clear, close-up photo of the full size marking, or enter the size in search.' });
    } finally {
      busy.current = false;
      if (mounted.current) setReading(false);
    }
  }

  function dismiss() {
    if (busy.current) return;
    setReview(null);
    setSelected(null);
  }

  function confirm(candidate: TyreSizeCandidate) {
    if (busy.current) return;
    setReview(null);
    setSelected(null);
    onConfirm(candidate);
  }

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={reading ? 'Scanning tyre size' : 'Scan tyre size with camera'}
        accessibilityHint="Long press to choose an existing photo instead"
        accessibilityState={{ busy: reading, disabled: reading }}
        accessibilityActions={[{ name: 'longpress', label: 'Choose a photo' }]}
        onAccessibilityAction={({ nativeEvent }) => { if (nativeEvent.actionName === 'longpress') void scan('library'); }}
        disabled={reading}
        onPress={() => { void scan('camera'); }}
        onLongPress={() => { void scan('library'); }}
        style={({ pressed }) => [styles.trigger, pressed && styles.pressed]}
        testID="scan-tyre-size"
      >
        {reading && !review ? <ActivityIndicator color={colors.primary} /> : <MaterialCommunityIcons name="camera-outline" size={23} color={colors.primary} />}
      </Pressable>
      {review ? (
        <Modal visible animationType="fade" presentationStyle="fullScreen" onRequestClose={dismiss}>
          <SafeAreaView style={styles.modal} accessibilityViewIsModal>
            <ScrollView contentContainerStyle={styles.content}>
              <Text accessibilityRole="header" style={styles.title}>Scan tyre size</Text>
              {reading ? (
                <View style={styles.readingRow} accessibilityLiveRegion="polite">
                  <ActivityIndicator color={colors.primary} />
                  <Text style={styles.detail}>Reading the new photo…</Text>
                </View>
              ) : 'message' in review ? (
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
                        {review.candidates.map((candidate) => {
                          const checked = selected?.search === candidate.search;
                          return (
                            <Pressable
                              key={candidate.search}
                              accessibilityRole="radio"
                              accessibilityLabel={candidateDescription(candidate)}
                              accessibilityState={{ checked }}
                              onPress={() => setSelected(candidate)}
                              style={[styles.option, checked && styles.selected]}
                            >
                              <View style={styles.optionText}>
                                <Text style={styles.size}>{candidate.label}</Text>
                                {candidate.service ? <Text style={styles.service}>Load / speed {candidate.service}</Text> : null}
                                {candidate.corrected ? (
                                  <View style={styles.unclear}>
                                    <MaterialCommunityIcons name="alert-outline" size={15} color={colors.warning} />
                                    <Text style={styles.unclearText}>Unclear reading, check every digit</Text>
                                  </View>
                                ) : null}
                              </View>
                              {checked ? <MaterialCommunityIcons name="check" color={colors.primary} size={22} /> : null}
                            </Pressable>
                          );
                        })}
                      </View>
                      <Button title="Search this size" tone="primary" icon="magnify" disabled={!selected} onPress={() => { if (selected) confirm(selected); }} />
                    </>
                  ) : review.partial ? (
                    <>
                      <Message text={`Only part of the size was readable: ${review.partial.label}${review.partial.corrected ? ', and the reading is unclear, so check it against the tyre' : ''}. The rim size is missing, so results may include other rim sizes.`} />
                      <Button title={`Search ${review.partial.label}`} tone="primary" icon="magnify" onPress={() => { if (review.partial) confirm(review.partial); }} />
                    </>
                  ) : <Message text="No complete tyre size found. Try a close-up photo of the full marking, such as 205/55 R16, or enter the size in search." />}
                  {!review.candidates.length ? (
                    <>
                      <Text style={styles.tips}>
                        Tips: fill the frame with the size marking, hold the phone level with the tyre, and angle away from glare.
                        Raised letters read best in side light, so a torch held low helps in the dark.
                      </Text>
                      {review.readText ? (
                        <>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ expanded: showText }}
                            onPress={() => setShowText((open) => !open)}
                            style={styles.disclosure}
                          >
                            <MaterialCommunityIcons name={showText ? 'chevron-up' : 'chevron-down'} size={20} color={colors.muted} />
                            <Text style={styles.disclosureText}>{showText ? 'Hide what the camera read' : 'Show what the camera read'}</Text>
                          </Pressable>
                          {showText ? <Text selectable style={styles.readText}>{review.readText}</Text> : null}
                        </>
                      ) : <Text style={styles.tips}>The camera found no text in this photo.</Text>}
                    </>
                  ) : null}
                </>
              )}
              <View style={styles.retry}>
                <View style={styles.retryButton}><Button title="Retake photo" icon="camera-retake-outline" disabled={reading} onPress={() => { void scan('camera'); }} /></View>
                <View style={styles.retryButton}><Button title="Choose photo" icon="image-outline" disabled={reading} onPress={() => { void scan('library'); }} /></View>
              </View>
              <Button title="Back to search" disabled={reading} onPress={dismiss} />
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
  readingRow: { minHeight: 200, alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  photo: { width: '100%', height: 200, borderRadius: radius.lg, backgroundColor: colors.panel },
  options: { gap: spacing.sm },
  option: { minHeight: 48, padding: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  selected: { borderColor: colors.primary, backgroundColor: colors.primarySoft },
  optionText: { flexShrink: 1, gap: 2 },
  size: { color: colors.text, fontSize: 18, fontWeight: '700' },
  service: { color: colors.muted, fontSize: 14 },
  unclear: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 },
  unclearText: { color: colors.warning, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  tips: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  disclosure: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  disclosureText: { color: colors.muted, fontSize: 15, fontWeight: '600' },
  readText: { color: colors.text, fontSize: 14, lineHeight: 20, fontFamily: 'Menlo', padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.panel },
  retry: { flexDirection: 'row', gap: spacing.sm },
  retryButton: { flex: 1 },
});
