import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Button, Field, Message } from '@/components/StockPrimitives';
import { cleanNewTyreBrand, DEFAULT_NEW_TYRE_BRAND, NEW_TYRE_BRANDS, normalizeNewTyreSize } from '@/new-tyre';
import { colors, radius } from '@/theme';
import type { NewTyreInput, TyreSeason } from '@/types';

const OTHER = 'Other';
const SEASONS: { value: TyreSeason; label: string }[] = [
  { value: 'summer', label: 'Summer' },
  { value: 'winter', label: 'Winter' },
  { value: 'allseason', label: 'All season' },
];

export function AddTyreForm({ initialSize, saving, blockedReason, onSubmit, onCancel }: {
  initialSize: string;
  saving: boolean;
  /** Why adding is not possible right now; what was typed is kept. */
  blockedReason?: string | null;
  onSubmit: (input: NewTyreInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [sizeText, setSizeText] = useState(() => normalizeNewTyreSize(initialSize) ?? initialSize.trim());
  const [brandChoice, setBrandChoice] = useState<string>(DEFAULT_NEW_TYRE_BRAND);
  const [otherBrand, setOtherBrand] = useState('');
  const [season, setSeason] = useState<TyreSeason>('summer');
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);

  const size = normalizeNewTyreSize(sizeText);
  const brand = brandChoice === OTHER ? (otherBrand.trim() ? cleanNewTyreBrand(otherBrand) : null) : brandChoice;
  const problem = !size
    ? 'Enter the full size, like 225/40/R17.'
    : !brand
      ? 'Enter the brand name.'
      : null;

  async function submit() {
    if (saving || submitting.current || blockedReason) return;
    if (problem || !size || !brand) { setError(problem); return; }
    submitting.current = true;
    setError(null);
    try {
      await onSubmit({ size, brand, season });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to add this tyre. Please try again.');
    } finally {
      submitting.current = false;
    }
  }

  return (
    <View style={styles.form}>
      <Text accessibilityRole="header" style={styles.title}>Add new tyre</Text>
      <Text style={styles.caption}>Adds the tyre to this city with no stock. Then receive the quantity you have.</Text>
      <Field label="Size" value={sizeText} onChangeText={(value) => { setSizeText(value); setError(null); }} placeholder="225/40/R17" />

      <Text style={styles.label}>Brand</Text>
      <View style={styles.choices}>
        {[...NEW_TYRE_BRANDS, OTHER].map((entry) => (
          <Pressable
            key={entry}
            accessibilityRole="button"
            accessibilityLabel={`Brand ${entry}`}
            accessibilityState={{ selected: brandChoice === entry, disabled: saving }}
            disabled={saving}
            onPress={() => { setBrandChoice(entry); setError(null); }}
            style={({ pressed }) => [styles.choice, brandChoice === entry && styles.choiceSelected, pressed && styles.pressed]}
          >
            <Text style={[styles.choiceText, brandChoice === entry && styles.choiceTextSelected]}>{entry}</Text>
          </Pressable>
        ))}
      </View>
      {brandChoice === OTHER ? (
        <Field label="Brand name" value={otherBrand} onChangeText={(value) => { setOtherBrand(value); setError(null); }} placeholder="Brand name" />
      ) : null}

      <Text style={styles.label}>Type</Text>
      <View style={styles.choices}>
        {SEASONS.map((entry) => (
          <Pressable
            key={entry.value}
            accessibilityRole="button"
            accessibilityLabel={`Type ${entry.label}`}
            accessibilityState={{ selected: season === entry.value, disabled: saving }}
            disabled={saving}
            onPress={() => setSeason(entry.value)}
            style={({ pressed }) => [styles.choice, season === entry.value && styles.choiceSelected, pressed && styles.pressed]}
          >
            <Text style={[styles.choiceText, season === entry.value && styles.choiceTextSelected]}>{entry.label}</Text>
          </Pressable>
        ))}
      </View>

      {size && brand ? <Text style={styles.preview}>{size} · {brand}</Text> : null}
      {blockedReason ? <Message text={blockedReason} /> : error ? <Message text={error} tone="error" /> : null}
      <Button title={saving ? 'Adding tyre…' : 'Add tyre'} icon="plus" tone="primary" disabled={saving || Boolean(blockedReason)} onPress={() => { void submit(); }} />
      <Button title="Cancel" disabled={saving} onPress={onCancel} />
    </View>
  );
}

const styles = StyleSheet.create({
  form: { gap: 10, padding: 12, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.panelSoft },
  title: { color: colors.text, fontSize: 17, fontWeight: '800' },
  caption: { color: colors.muted, fontSize: 13, lineHeight: 18 },
  label: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 14, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.panel },
  choiceSelected: { backgroundColor: colors.primarySoft, borderColor: colors.primary },
  choiceText: { color: colors.muted, fontSize: 14, fontWeight: '700' },
  choiceTextSelected: { color: colors.primary },
  pressed: { opacity: 0.78 },
  preview: { color: colors.text, fontSize: 15, fontWeight: '700' },
});
