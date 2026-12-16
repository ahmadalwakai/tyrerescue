import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { usePriceConfirmations } from '@/hooks/usePriceConfirmations';
import {
  PRICE_NUDGES,
  discountLevelLook,
  discountOff,
  formatPence,
  nudgedTotal,
  parsePoundsInput,
  priceConfirmationDelivery,
  poundsInputFor,
  priceConfirmationJob,
  priceConfirmationWhere,
  totalProblem,
  waitedFor,
} from '@/types/price-confirmations';
import { AppButton, StatusBanner } from '../ui';
import { quickBookingCode } from '@/lib/quick-booking-code';
import { colors, fontSize, radius, space } from '../theme';
import { customerDisplayName } from '@/lib/optional-customer-fields';

/**
 * A customer's price from the location link, for staff to confirm or change
 * before the customer sees it. "Done" sends it to the customer's page (or by
 * text if their page is closed); "Later" puts it away for two minutes; "Don't
 * send, we'll call" puts it aside and the customer's page says we will call.
 *
 * A discount request (the customer was not happy with the price and gave a
 * budget) shows the budget and three prices to pick from, coloured by how much
 * they leave (green high, amber medium, red low), or the price kept as it is.
 * "Don't send, we'll call" then leaves their price as it was.
 */
const TONE_COLOURS = {
  success: { fg: colors.success, bg: colors.successBg, border: colors.successBorder },
  warning: { fg: colors.warning, bg: colors.warningBg, border: colors.warningBorder },
  danger: { fg: colors.danger, bg: colors.dangerBg, border: colors.dangerBorder },
} as const;

export function PriceConfirmModal({ prices }: { prices: ReturnType<typeof usePriceConfirmations> }) {
  const item = prices.selected;
  const [text, setText] = useState('');
  const [now, setNow] = useState(Date.now);
  const proposalKey = item ? `${item.quickBookingId}:${item.proposedAt}` : '';
  const workedOut = item?.totalPence ?? 0;

  // A new price (or one worked out again) starts from the worked-out total.
  useEffect(() => {
    if (proposalKey) setText(poundsInputFor(workedOut));
  }, [proposalKey, workedOut]);

  useEffect(() => {
    if (!prices.visible) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [prices.visible]);

  const typed = parsePoundsInput(text);
  // The customer asked to pay less: the answer is never a higher price (the server refuses one too).
  const problem = totalProblem(typed)
    ?? (item?.discount && typed != null && typed > item.discount.fromPence
      ? `A discount can't be more than their price now, ${formatPence(item.discount.fromPence)}.`
      : null);
  const changed = typed != null && typed !== workedOut;
  const done = Boolean(prices.notice);

  return (
    <Modal visible={prices.visible && Boolean(item || done)} transparent animationType="fade" onRequestClose={done ? prices.dismissNotice : prices.later}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.backdrop}>
        <View style={styles.sheet} accessibilityViewIsModal>
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            {done ? (
              <>
                <Text style={styles.kicker}>Price sent</Text>
                <Text style={styles.title}>{prices.notice}</Text>
                <AppButton label="OK" onPress={prices.dismissNotice} />
              </>
            ) : item ? (
              <>
                <Text style={styles.kicker}>{item.discount ? 'Discount request' : 'Confirm the price'} · waiting {waitedFor(item, now)}</Text>
                <Text style={styles.title}>{customerDisplayName(item.customerName, item.customerPhone)}</Text>
                {/* Which booking: the same code as its location card, and the number. */}
                <Text style={styles.meta} testID="price-confirm-booking">
                  {[quickBookingCode(item.quickBookingId) ? `Booking ${quickBookingCode(item.quickBookingId)}` : null, item.customerPhone]
                    .filter(Boolean).join(' · ')}
                </Text>
                <Text style={styles.text}>{priceConfirmationJob(item)}</Text>
                <Text style={styles.meta}>{priceConfirmationWhere(item)}</Text>
                {item.overdue ? (
                  <StatusBanner kind="warn" message="The customer was told we will call. Done still sends them the price." />
                ) : null}
                <Text style={styles.meta}>{priceConfirmationDelivery(item)}</Text>

                {item.discount ? (
                  <View style={styles.discountBox}>
                    <Text style={styles.discountTitle}>
                      The customer requested a discount. Their budget: {formatPence(item.discount.budgetPence)}
                    </Text>
                    <Text style={styles.meta}>Their price now: {formatPence(item.discount.fromPence)}</Text>
                    {item.discount.options.length > 0 ? (
                      <View style={styles.options}>
                        {item.discount.options.map((option) => {
                          const look = discountLevelLook(option.level);
                          const tone = TONE_COLOURS[look.tone];
                          const chosen = typed === option.totalPence;
                          return (
                            <Pressable
                              key={option.level}
                              accessibilityRole="button"
                              accessibilityState={{ selected: chosen }}
                              accessibilityLabel={`${look.label} price, ${formatPence(option.totalPence)}`}
                              disabled={prices.busy}
                              onPress={() => setText(poundsInputFor(option.totalPence))}
                              style={({ pressed }) => [
                                styles.option,
                                { borderColor: tone.border, backgroundColor: chosen ? tone.bg : colors.panel },
                                chosen && { borderColor: tone.fg, borderWidth: 2 },
                                pressed && styles.nudgePressed,
                              ]}
                            >
                              <Text style={[styles.optionLabel, { color: tone.fg }]}>{look.label}</Text>
                              <Text style={styles.optionAmount}>{formatPence(option.totalPence)}</Text>
                              <Text style={styles.optionOff}>{discountOff(item.discount!.fromPence, option.totalPence)}</Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: typed === item.discount.fromPence }}
                      disabled={prices.busy}
                      onPress={() => setText(poundsInputFor(item.discount!.fromPence))}
                      style={({ pressed }) => [
                        styles.keep,
                        typed === item.discount!.fromPence && styles.keepChosen,
                        pressed && styles.nudgePressed,
                      ]}
                    >
                      <Text style={styles.keepText}>Keep the same price · {formatPence(item.discount.fromPence)}</Text>
                    </Pressable>
                  </View>
                ) : null}

                <View style={styles.totalBox}>
                  <Text style={styles.totalLabel}>Total the customer pays</Text>
                  <View style={styles.totalRow}>
                    <Text style={styles.pound}>£</Text>
                    <TextInput
                      value={text}
                      onChangeText={setText}
                      keyboardType="decimal-pad"
                      inputMode="decimal"
                      selectTextOnFocus
                      style={styles.totalInput}
                      accessibilityLabel="Total in pounds"
                      editable={!prices.busy}
                      maxLength={9}
                    />
                  </View>
                  <Text style={styles.meta}>
                    {item.discount
                      ? (changed ? `Their price now: ${formatPence(workedOut)}` : 'The same price')
                      : (changed ? `Worked out: ${formatPence(workedOut)}` : 'As worked out')}
                  </Text>
                  <View style={styles.nudges}>
                    {PRICE_NUDGES.map((pounds) => (
                      <Pressable
                        key={pounds}
                        accessibilityRole="button"
                        accessibilityLabel={`${pounds > 0 ? 'Add' : 'Take off'} ${Math.abs(pounds)} pounds`}
                        disabled={prices.busy}
                        onPress={() => setText(poundsInputFor(nudgedTotal(typed ?? workedOut, pounds)))}
                        style={({ pressed }) => [styles.nudge, pressed && styles.nudgePressed]}
                      >
                        <Text style={styles.nudgeText}>{pounds > 0 ? `+£${pounds}` : `−£${Math.abs(pounds)}`}</Text>
                      </Pressable>
                    ))}
                  </View>
                  {changed ? (
                    <Pressable accessibilityRole="button" onPress={() => setText(poundsInputFor(workedOut))} disabled={prices.busy}>
                      <Text style={styles.reset}>Back to {formatPence(workedOut)}</Text>
                    </Pressable>
                  ) : null}
                </View>

                {problem && text.trim() ? <StatusBanner kind="warn" message={problem} /> : null}
                {prices.error ? <StatusBanner kind="err" message={prices.error} /> : null}
                <AppButton
                  label={typed != null && !problem ? `Done · send ${formatPence(typed)}` : 'Done'}
                  onPress={() => { if (typed != null && !problem) void prices.confirm(typed); }}
                  disabled={Boolean(problem) || prices.busy}
                  loading={prices.busy}
                />
                <View style={styles.row}>
                  {item.customerPhone ? (
                    <View style={styles.half}>
                      <AppButton
                        label="Call"
                        variant="secondary"
                        onPress={() => { void Linking.openURL(`tel:${item.customerPhone!.replace(/\s+/g, '')}`); }}
                        disabled={prices.busy}
                      />
                    </View>
                  ) : null}
                  <View style={styles.half}>
                    <AppButton label="Later" variant="secondary" onPress={prices.later} disabled={prices.busy} />
                  </View>
                </View>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => { void prices.decline(); }}
                  disabled={prices.busy}
                  style={({ pressed }) => [styles.declineButton, pressed && styles.nudgePressed]}
                >
                  <Text style={styles.decline}>
                    {item.discount ? 'No discount now, we\'ll call them' : 'Don\'t send, we\'ll call them'}
                  </Text>
                </Pressable>
                {prices.items.length > 1 ? (
                  <Text style={styles.meta}>{prices.items.length - 1} more waiting after this one.</Text>
                ) : null}
              </>
            ) : null}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(3, 6, 14, 0.78)', justifyContent: 'center', padding: space.lg },
  sheet: {
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.glowBorder,
    maxHeight: '92%',
  },
  content: { padding: space.lg, gap: space.md },
  kicker: { color: colors.accent, fontSize: fontSize.sm, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  title: { color: colors.text, fontSize: fontSize.xl, fontWeight: '700' },
  text: { color: colors.text, fontSize: fontSize.md },
  meta: { color: colors.muted, fontSize: fontSize.sm },
  totalBox: {
    backgroundColor: colors.cardMuted,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    padding: space.md,
    gap: space.sm,
    alignItems: 'center',
  },
  totalLabel: { color: colors.muted, fontSize: fontSize.sm, fontWeight: '600' },
  totalRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  pound: { color: colors.accent, fontSize: 40, fontWeight: '700', marginRight: 2 },
  totalInput: { color: colors.accent, fontSize: 40, fontWeight: '700', minWidth: 140, textAlign: 'center', paddingVertical: 0 },
  nudges: { flexDirection: 'row', gap: space.sm, flexWrap: 'wrap', justifyContent: 'center' },
  nudge: {
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    minWidth: 64,
    alignItems: 'center',
  },
  nudgePressed: { opacity: 0.7 },
  nudgeText: { color: colors.text, fontSize: fontSize.md, fontWeight: '700' },
  reset: { color: colors.accent, fontSize: fontSize.sm, fontWeight: '600' },
  declineButton: { alignItems: 'center', paddingVertical: space.sm },
  decline: { color: colors.muted, fontSize: fontSize.sm, fontWeight: '600', textDecorationLine: 'underline' },
  row: { flexDirection: 'row', gap: space.sm },
  discountBox: {
    gap: space.sm,
    padding: space.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.glowBorder,
    backgroundColor: colors.cardMuted,
  },
  discountTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '700' },
  options: { flexDirection: 'row', gap: space.sm },
  option: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: space.sm,
    paddingHorizontal: 4,
    borderRadius: radius.md,
    borderWidth: 1,
    gap: 2,
  },
  optionLabel: { fontSize: fontSize.sm, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.4 },
  optionAmount: { color: colors.text, fontSize: fontSize.lg, fontWeight: '800' },
  optionOff: { color: colors.muted, fontSize: 11, fontWeight: '600', textAlign: 'center' },
  keep: {
    alignItems: 'center',
    paddingVertical: space.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.panel,
  },
  keepChosen: { borderColor: colors.text, borderWidth: 2 },
  keepText: { color: colors.text, fontSize: fontSize.md, fontWeight: '700' },
  half: { flex: 1 },
});
