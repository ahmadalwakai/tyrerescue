import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { AppButton, InlineNotice } from './ui';
import { ChatComposerIconButton } from './ChatComposerIconButton';
import { colors, fontSize, radius, space } from './theme';
import type { AssistedChatDraft, AssistedChatQuoteBreakdown } from '@/types/assisted-chat';
import { formatGbp } from '@/lib/money';
import { ASSISTED_CHAT_SERVICE_LABELS } from '@/lib/assisted-chat-workflow';
import { formatBookingSchedule } from '@/lib/booking-schedule';
import { classifyAddressFeature, type MapboxFeature } from '@/lib/mapbox';
import { getQuickEntryResultState } from '@/lib/quick-entry-draft';
import { selectQuickEntryExactPicks } from '@/lib/quick-entry-location';
import {
  getQuickEntryFieldAccessibilityLabel,
  getQuickEntryFieldStatuses,
  type QuickEntryFieldKey,
  type QuickEntryFieldRow,
  type QuickEntryFieldStatus,
} from '@/lib/quick-entry-fields';
import { normalizeQuickEntryText, type QuickEntryParse } from '@/lib/quick-entry-parser';
import type { QuickEntryOutcome, QuickEntryStep } from '@/lib/quick-entry-run';
import { useQuickEntry, type QuickEntryBindings } from '@/hooks/useQuickEntry';

/**
 * Quick entry: the admin types the booking details, the card reads them
 * locally, finds the address with the geocoder and prices the draft with the
 * pricing engine. It never saves, sends, confirms, assigns or dispatches, and
 * never creates a payment link; the admin continues with the steps below.
 */

type IconName = keyof typeof Ionicons.glyphMap;

interface Props {
  draft: AssistedChatDraft;
  bindings: QuickEntryBindings;
  lockedReason: string | null;
  busyReason: string | null;
  priceStageLabel: string | null;
  /** Text to start with, e.g. the booking carried over by 'New draft'. Read on mount only. */
  initialText?: string;
  /** Receives the typed text, so the new draft can start with it. */
  onNewDraft: (text: string) => void;
}

const MAX_CANDIDATES = 6;
const MAX_WARNINGS = 3;
const PLACEHOLDER = 'e.g. John Smith 07700 900123, 2x 205/55R16, G51 2AB, puncture, asap';

const FIELD_ICONS: Record<QuickEntryFieldKey, IconName> = {
  name: 'person-outline',
  phone: 'call-outline',
  email: 'mail-outline',
  tyres: 'disc-outline',
  location: 'location-outline',
  timing: 'time-outline',
};

/** Yellow ('missing', 'warn') means the admin still has to act on that field. */
const STATUS_DOT: Record<QuickEntryFieldStatus, string> = {
  found: colors.success,
  kept: colors.subtle,
  default: colors.subtle,
  warn: colors.warning,
  missing: colors.warning,
};

const isYellow = (status: QuickEntryFieldStatus) => status === 'missing' || status === 'warn';
const isMuted = (status: QuickEntryFieldStatus) => status === 'kept' || status === 'default';

const STEP_LABELS: Record<Exclude<QuickEntryStep, 'pricing'>, string> = {
  reading: 'Reading…',
  locating: 'Finding address…',
  checking_time: 'Checking times…',
};

const PRICE_FAILED_HINTS: Partial<Record<Extract<QuickEntryOutcome, { status: 'price_failed' }>['code'], string>> = {
  manual_quote: 'This job needs a manual quote.',
  conflict: 'Pick another slot under Booking time.',
  invalid: 'Fix it in the steps below, then press Get price & ETA again.',
  server: 'Try again in a moment.',
};

function etaText(outcome: Extract<QuickEntryOutcome, { status: 'priced' }>, short: boolean): string {
  if (outcome.bookingType === 'scheduled') {
    return `${short ? '' : 'Appointment '}${formatBookingSchedule({ bookingType: 'scheduled', scheduledAt: outcome.scheduledAt })}`;
  }
  const origin = outcome.quote.serviceOrigin;
  const eta = origin?.etaMinutes;
  if (eta == null || !Number.isFinite(eta)) return 'ETA unavailable';
  if (short) return `ETA ~${Math.round(eta)} min`;
  return `ETA ~${Math.round(eta)} min drive · ${origin?.source === 'driver' ? 'nearest driver' : 'from garage'}`;
}

function sizeText(outcome: Extract<QuickEntryOutcome, { status: 'priced' }>): string {
  return outcome.tyreSummary.length > 0 ? outcome.tyreSummary.join(' + ') : ASSISTED_CHAT_SERVICE_LABELS[outcome.serviceType];
}

function brandText(quote: AssistedChatQuoteBreakdown): string | null {
  const names = (quote.tyreLines ?? [])
    .map((line) => [line.brand, line.pattern].filter((part): part is string => Boolean(part && part.trim())).join(' '))
    .filter(Boolean);
  return names.length > 0 ? Array.from(new Set(names)).join(' + ') : null;
}

function distanceText(quote: AssistedChatQuoteBreakdown): string | null {
  const miles = quote.pricingDistanceMiles ?? quote.distanceMiles;
  return typeof miles === 'number' && Number.isFinite(miles) ? `${miles.toFixed(1)} mi` : null;
}

function UnderstoodBubble({
  parse,
  draft,
  outcome,
  locating,
  replacedPhone,
}: {
  parse: QuickEntryParse;
  draft: AssistedChatDraft;
  outcome: QuickEntryOutcome | null;
  locating: boolean;
  replacedPhone: string | null;
}) {
  const rows = getQuickEntryFieldStatuses({ parse, draft, outcome, locating, replacedPhone });
  const notes = [
    parse.problem ? `Problem: ${parse.problem}` : null,
    parse.registration ? `Reg: ${parse.registration}` : null,
    parse.loadSpeed ? `Load/speed: ${parse.loadSpeed}` : null,
    parse.leftover.length > 0 ? `Extra: ${parse.leftover.join('; ')}` : null,
  ].filter((part): part is string => Boolean(part));

  return (
    <View style={[styles.bubble, styles.understoodBubble]} testID="quick-entry-understood">
      {rows.map((field) => (
        <FieldRow key={field.key} field={field} />
      ))}
      {notes.length > 0 ? (
        <View style={styles.fieldRow} testID="quick-entry-row-notes">
          <Ionicons name="document-text-outline" size={14} color={colors.muted} />
          <Text style={styles.fieldLabel}>Notes</Text>
          <Text style={styles.fieldValue} numberOfLines={2}>{notes.join(' · ')}</Text>
          <View style={[styles.dot, { backgroundColor: colors.success }]} />
        </View>
      ) : null}
    </View>
  );
}

function FieldRow({ field }: { field: QuickEntryFieldRow }) {
  const yellow = isYellow(field.status);
  return (
    <View
      style={[styles.fieldRow, field.status === 'missing' && styles.fieldRowMissing, field.status === 'warn' && styles.fieldRowWarn]}
      testID={`quick-entry-row-${field.key}`}
      accessible
      accessibilityLabel={getQuickEntryFieldAccessibilityLabel(field)}
    >
      <Ionicons name={FIELD_ICONS[field.key]} size={14} color={yellow ? colors.warning : colors.muted} />
      <Text style={[styles.fieldLabel, yellow && styles.yellowText]}>{field.label}</Text>
      <View style={styles.fieldValueColumn}>
        <Text
          style={[styles.fieldValue, isMuted(field.status) && styles.mutedValue, field.status === 'missing' && styles.missingValue]}
          numberOfLines={2}
        >
          {field.status === 'kept' ? `kept: ${field.value}` : field.value}
          {field.approximate ? <Text style={styles.approxPill}> Approx.</Text> : null}
        </Text>
        {field.hint ? (
          <Text style={[styles.fieldHint, yellow && styles.yellowText]} numberOfLines={3}>{field.hint}</Text>
        ) : null}
      </View>
      {field.busy ? <ActivityIndicator size="small" color={colors.muted} /> : null}
      <View style={[styles.dot, { backgroundColor: STATUS_DOT[field.status] }]} />
    </View>
  );
}

/** Live checklist under the input: what the text gives so far, missing fields in yellow. */
function LiveFieldChecklist({ rows }: { rows: QuickEntryFieldRow[] }) {
  return (
    <View style={styles.liveList} testID="quick-entry-live">
      {rows.map((field) => {
        const yellow = isYellow(field.status);
        const icon: IconName = field.status === 'found'
          ? 'checkmark-circle'
          : field.status === 'missing'
          ? 'alert-circle'
          : field.status === 'warn'
          ? 'alert-circle-outline'
          : FIELD_ICONS[field.key];
        return (
          <View
            key={field.key}
            testID={`quick-entry-live-${field.key}`}
            accessible
            accessibilityLabel={getQuickEntryFieldAccessibilityLabel(field)}
            style={[
              styles.liveChip,
              field.status === 'found' && styles.liveChipFound,
              field.status === 'missing' && styles.liveChipMissing,
              field.status === 'warn' && styles.liveChipWarn,
            ]}
          >
            <Ionicons
              name={icon}
              size={12}
              color={field.status === 'found' ? colors.success : yellow ? colors.warning : colors.subtle}
            />
            <Text style={styles.liveChipText} numberOfLines={1}>
              <Text style={[styles.liveChipLabel, yellow && styles.yellowText]}>{field.label} </Text>
              <Text style={[isMuted(field.status) && styles.mutedValue, field.status === 'missing' && styles.missingValue]}>
                {field.value}
              </Text>
              {field.hint ? <Text style={yellow ? styles.yellowText : styles.mutedValue}>{` · ${field.hint}`}</Text> : null}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

export function QuickEntryComposer({ draft, bindings, lockedReason, busyReason, priceStageLabel, initialText, onNewDraft }: Props) {
  const quick = useQuickEntry(bindings, initialText);
  const [collapsed, setCollapsed] = useState(false);
  const [focused, setFocused] = useState(false);

  const outcome = quick.outcome;
  const priced = outcome?.status === 'priced' ? outcome : null;
  const resultState = getQuickEntryResultState(draft, priced);
  // Priced at the postcode centre: the street addresses found are an optional
  // exact pick, also after a later run that kept that location.
  const exactPicks = priced && resultState === 'current'
    ? selectQuickEntryExactPicks(priced, draft.location.address, quick.exactPicks)
    : [];
  const parse = outcome ? ('parse' in outcome ? outcome.parse : null) : quick.preview;
  const trimmedLength = quick.text.trim().length;
  const canSubmit = trimmedLength >= 3 && !quick.running && !lockedReason && !busyReason;
  const actionsDisabled = quick.running || Boolean(lockedReason) || Boolean(busyReason);

  const statusLine = quick.running
    ? quick.step === 'pricing'
      ? priceStageLabel ?? 'Calculating price'
      : STEP_LABELS[quick.step ?? 'reading']
    : lockedReason ?? busyReason ?? (trimmedLength < 3 ? 'Type at least a size and a postcode.' : null);

  const sizeUnsure = outcome && 'missing' in outcome && outcome.missing.some((item) => item.code === 'size_unsure');
  const missingMessages = outcome && 'missing' in outcome
    ? outcome.missing
        .filter((item) => !(outcome.status === 'needs_location' && item.code === 'address'))
        .map((item) => item.message)
    : [];
  const warnings = parse && !quick.running ? parse.warnings.slice(0, MAX_WARNINGS) : [];
  const collapsedSummary = priced ? `${formatGbp(priced.quote.total)} · ${etaText(priced, true)} · ${sizeText(priced)}` : null;
  // The 'Understood' bubble already shows this exact text, so the live list
  // returns only once the admin edits it.
  const showLive = Boolean(quick.liveParse)
    && !(quick.submittedText && normalizeQuickEntryText(quick.text) === normalizeQuickEntryText(quick.submittedText));
  const liveRows = showLive && quick.liveParse
    ? getQuickEntryFieldStatuses({ parse: quick.liveParse, draft, outcome: null })
    : null;

  const renderCandidate = (feature: MapboxFeature, index: number, testIdPrefix: string) => {
    const isPostcode = classifyAddressFeature(feature) === 'postcode';
    const [first, ...rest] = feature.place_name.split(',');
    return (
      <Pressable
        key={feature.id || `${feature.place_name}-${index}`}
        testID={`${testIdPrefix}-${index}`}
        accessibilityRole="button"
        accessibilityLabel={`Use ${feature.place_name}`}
        disabled={actionsDisabled}
        onPress={() => quick.choose(feature, isPostcode)}
        style={({ pressed }) => [styles.candidate, pressed && styles.pressed, actionsDisabled && styles.disabled]}
      >
        <View style={styles.candidateText}>
          <Text style={styles.candidateTitle} numberOfLines={1}>{first.trim()}</Text>
          {rest.length > 0 ? (
            <Text style={styles.mutedText} numberOfLines={1}>{rest.join(',').trim()}</Text>
          ) : null}
        </View>
        {isPostcode ? <Text style={styles.tag}>Postcode</Text> : null}
      </Pressable>
    );
  };

  return (
    <View style={styles.card} testID="quick-entry-card">
      <View style={styles.header}>
        <Ionicons name="chatbubble-ellipses-outline" size={18} color={colors.accent} />
        <View style={styles.headerText}>
          <Text style={styles.title}>Quick entry</Text>
          <Text style={styles.subtitle}>Type the booking details, then get the engine price and ETA.</Text>
        </View>
        <Pressable
          onPress={() => setCollapsed((value) => !value)}
          accessibilityRole="button"
          accessibilityLabel={collapsed ? 'Expand quick entry' : 'Collapse quick entry'}
          hitSlop={8}
          style={({ pressed }) => [styles.chevron, pressed && styles.pressed]}
        >
          <Ionicons name={collapsed ? 'chevron-down' : 'chevron-up'} size={20} color={colors.muted} />
        </Pressable>
      </View>

      {collapsed ? (
        priced && resultState === 'current' && collapsedSummary ? (
          <Pressable
            onPress={() => setCollapsed(false)}
            accessibilityRole="button"
            accessibilityLabel={`${collapsedSummary}. Expand quick entry`}
            style={({ pressed }) => [styles.collapsedSummary, pressed && styles.pressed]}
          >
            <Text style={styles.collapsedText} numberOfLines={1}>
              {collapsedSummary}
            </Text>
          </Pressable>
        ) : null
      ) : (
        <>
          {quick.submittedText ? (
            <View style={styles.thread}>
              <View style={[styles.bubble, styles.operatorBubble]}>
                <Text style={styles.operatorText}>{quick.submittedText}</Text>
              </View>

              {parse ? (
                <UnderstoodBubble
                  parse={parse}
                  draft={draft}
                  outcome={outcome}
                  locating={quick.step === 'locating'}
                  replacedPhone={quick.replacedPhone}
                />
              ) : null}

              {outcome?.status === 'needs_location' && outcome.location.kind === 'choose' ? (
                <View style={[styles.bubble, styles.understoodBubble]}>
                  <Text style={styles.mutedText}>{outcome.location.message}</Text>
                  {outcome.location.candidates.slice(0, MAX_CANDIDATES).map((feature, index) => renderCandidate(feature, index, 'quick-entry-candidate'))}
                  {outcome.location.postcodeFeature ? (
                    <AppButton
                      label="Use postcode centre (approx.)"
                      variant="secondary"
                      testID="quick-entry-postcode-centre"
                      disabled={actionsDisabled}
                      onPress={() => {
                        if (outcome.location.kind === 'choose' && outcome.location.postcodeFeature) {
                          quick.choose(outcome.location.postcodeFeature, true);
                        }
                      }}
                      fullWidth
                    />
                  ) : null}
                  <AppButton label="Fix the address below" variant="ghost" onPress={quick.dismiss} fullWidth />
                </View>
              ) : null}
              {outcome?.status === 'needs_location' && outcome.location.kind === 'none' ? (
                <InlineNotice kind="warn">{outcome.location.message}</InlineNotice>
              ) : null}
              {outcome?.status === 'needs_location' && outcome.location.kind === 'error' ? (
                <>
                  <InlineNotice kind="err">{outcome.location.message}</InlineNotice>
                  {outcome.location.retryable ? (
                    <AppButton label="Retry" variant="ghost" testID="quick-entry-retry" disabled={actionsDisabled} onPress={quick.retry} fullWidth />
                  ) : null}
                </>
              ) : null}

              {priced ? (
                <View
                  style={[styles.bubble, styles.resultBubble, resultState === 'stale' && styles.staleBubble]}
                  testID="quick-entry-result"
                  accessibilityLiveRegion="polite"
                >
                  <View style={styles.priceRow}>
                    <Text style={[styles.price, resultState === 'stale' && styles.struck]} testID="quick-entry-price">
                      {formatGbp(priced.quote.total)}
                    </Text>
                    <Text style={styles.mutedSmall}>inc VAT</Text>
                  </View>
                  <Text style={styles.sizeLine} testID="quick-entry-size">{sizeText(priced)}</Text>
                  {brandText(priced.quote) ? <Text style={styles.mutedText}>{brandText(priced.quote)}</Text> : null}
                  <Text style={styles.mutedText}>
                    {[ASSISTED_CHAT_SERVICE_LABELS[priced.serviceType], distanceText(priced.quote)].filter(Boolean).join(' · ')}
                  </Text>
                  <View style={styles.etaChip} testID="quick-entry-eta">
                    <Ionicons name={priced.bookingType === 'scheduled' ? 'calendar-outline' : 'navigate-outline'} size={14} color={colors.text} />
                    <Text style={styles.etaText}>{etaText(priced, false)}</Text>
                  </View>
                  {priced.approximate ? (
                    <Text style={styles.warningText}>Approximate location – house number not confirmed.</Text>
                  ) : null}
                  {draft.manualPriceGbp != null ? (
                    <Text style={styles.infoText}>{`A manual price of ${formatGbp(draft.manualPriceGbp)} is applied in the quote below.`}</Text>
                  ) : null}
                  {resultState === 'stale' ? (
                    <Text style={styles.warningText}>Details changed after this price. Press Get price & ETA again.</Text>
                  ) : null}
                  {priced.reused ? <Text style={styles.mutedSmall}>Already priced – nothing changed.</Text> : null}
                  <Text style={styles.mutedSmall}>Not sent to the customer. Save the quote below when they agree.</Text>
                </View>
              ) : null}

              {exactPicks.length > 0 ? (
                <View style={[styles.bubble, styles.understoodBubble]} testID="quick-entry-exact-picks">
                  <Text style={styles.mutedText}>Exact address (optional) – pick one to replace the postcode centre.</Text>
                  {exactPicks.map((feature, index) => renderCandidate(feature, index, 'quick-entry-exact'))}
                </View>
              ) : null}

              {missingMessages.length > 0 ? (
                <InlineNotice kind="warn">{missingMessages.join('\n')}</InlineNotice>
              ) : null}
              {sizeUnsure ? (
                <AppButton
                  label="Size is correct"
                  variant="secondary"
                  testID="quick-entry-size-correct"
                  disabled={actionsDisabled}
                  onPress={quick.confirmSize}
                  fullWidth
                />
              ) : null}
              {outcome?.status === 'price_failed' ? (
                <InlineNotice kind="err">
                  {PRICE_FAILED_HINTS[outcome.code] ? `${outcome.error}\n${PRICE_FAILED_HINTS[outcome.code]}` : outcome.error}
                </InlineNotice>
              ) : null}
              {outcome?.status === 'blocked' ? (
                <>
                  <InlineNotice kind="info">{outcome.message}</InlineNotice>
                  {outcome.action === 'new_draft' ? (
                    <AppButton label="New draft" variant="secondary" testID="quick-entry-new-draft" onPress={() => onNewDraft(quick.text.trim() || quick.submittedText)} fullWidth />
                  ) : null}
                </>
              ) : null}
              {outcome?.status === 'stale' || outcome?.status === 'error' ? (
                <InlineNotice kind="err">{outcome.message}</InlineNotice>
              ) : null}
              {warnings.map((warning) => (
                <InlineNotice key={warning} kind="warn">{warning}</InlineNotice>
              ))}
            </View>
          ) : null}

          <View style={styles.composer}>
            <TextInput
              value={quick.text}
              onChangeText={quick.setText}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder={PLACEHOLDER}
              placeholderTextColor={colors.subtle}
              multiline
              autoCorrect={false}
              autoCapitalize="none"
              spellCheck={false}
              maxLength={2000}
              editable={!quick.running}
              accessibilityLabel="Booking details"
              testID="quick-entry-input"
              style={[styles.input, focused && styles.inputFocused]}
            />
            {liveRows ? <LiveFieldChecklist rows={liveRows} /> : null}
            <View style={styles.inputRow}>
              <ChatComposerIconButton
                icon="close"
                label="Clear text"
                disabled={!quick.text || quick.running}
                onPress={() => quick.setText('')}
              />
              <AppButton
                label="Get price & ETA"
                variant="primary"
                style={styles.submit}
                loading={quick.running}
                disabled={!canSubmit}
                testID="quick-entry-submit"
                onPress={quick.run}
              />
            </View>
            {statusLine ? (
              <Text style={styles.statusLine} numberOfLines={2}>{statusLine}</Text>
            ) : null}
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.glowBorder,
    borderRadius: radius.lg,
    padding: space.md,
    gap: space.sm,
  },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  headerText: { flex: 1, gap: 2 },
  title: { fontSize: fontSize.md, fontWeight: '700', color: colors.text },
  subtitle: { fontSize: fontSize.xs, color: colors.muted },
  chevron: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },
  pressed: { opacity: 0.74 },
  disabled: { opacity: 0.45 },
  collapsedSummary: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: space.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.successBorder,
    backgroundColor: colors.successBg,
  },
  collapsedText: { fontSize: fontSize.sm, fontWeight: '700', color: colors.text },
  thread: { gap: space.sm },
  bubble: { borderWidth: 1, borderRadius: radius.md, padding: space.sm, gap: space.xs },
  operatorBubble: {
    alignSelf: 'flex-end',
    maxWidth: '88%',
    backgroundColor: colors.accentSoft,
    borderColor: colors.accentMuted,
  },
  operatorText: { fontSize: fontSize.sm, color: colors.text, textAlign: 'auto', writingDirection: 'auto' },
  understoodBubble: { alignSelf: 'stretch', backgroundColor: colors.inputBg, borderColor: colors.border },
  fieldRow: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  fieldRowMissing: {
    backgroundColor: colors.warningBg,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    borderRadius: radius.sm,
    paddingHorizontal: space.xs,
    paddingVertical: space.xxs,
  },
  fieldRowWarn: {
    borderWidth: 1,
    borderColor: colors.warningBorder,
    borderRadius: radius.sm,
    paddingHorizontal: space.xs,
    paddingVertical: space.xxs,
  },
  fieldLabel: { width: 64, fontSize: fontSize.xs, color: colors.muted },
  fieldValueColumn: { flex: 1, gap: 2 },
  fieldValue: { fontSize: fontSize.sm, color: colors.text },
  fieldHint: { fontSize: fontSize.xs, color: colors.muted },
  mutedValue: { color: colors.muted },
  missingValue: { color: colors.warning, fontWeight: '700' },
  yellowText: { color: colors.warning },
  liveList: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
  liveChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xxs,
    maxWidth: '100%',
    minHeight: 28,
    paddingHorizontal: space.sm,
    paddingVertical: space.xxs,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: 'transparent',
  },
  liveChipFound: { backgroundColor: colors.successBg, borderColor: colors.successBorder },
  liveChipMissing: { backgroundColor: colors.warningBg, borderColor: colors.warningBorder },
  liveChipWarn: { borderColor: colors.warningBorder },
  liveChipText: { flexShrink: 1, fontSize: fontSize.xs, color: colors.text },
  liveChipLabel: { fontWeight: '700', color: colors.muted },
  approxPill: { fontSize: fontSize.xs, fontWeight: '700', color: colors.warning },
  dot: { width: 8, height: 8, borderRadius: 4 },
  mutedText: { fontSize: fontSize.xs, color: colors.muted },
  mutedSmall: { fontSize: fontSize.xs, color: colors.muted },
  candidate: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border,
    padding: space.sm,
  },
  candidateText: { flex: 1, gap: 2 },
  candidateTitle: { fontSize: fontSize.sm, fontWeight: '700', color: colors.text },
  tag: {
    fontSize: fontSize.xs,
    color: colors.info,
    borderWidth: 1,
    borderColor: colors.infoBorder,
    borderRadius: radius.pill,
    paddingHorizontal: space.xs,
  },
  resultBubble: { alignSelf: 'stretch', backgroundColor: colors.inputBg, borderColor: colors.successBorder },
  staleBubble: { opacity: 0.55 },
  priceRow: { flexDirection: 'row', alignItems: 'baseline', gap: space.xs },
  price: { fontSize: fontSize.xxl, fontWeight: '800', color: colors.text },
  struck: { textDecorationLine: 'line-through' },
  sizeLine: { fontSize: fontSize.md, fontWeight: '700', color: colors.text },
  etaChip: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xxs,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.successBorder,
    backgroundColor: colors.successBg,
    paddingHorizontal: space.sm,
    paddingVertical: space.xxs,
  },
  etaText: { fontSize: fontSize.xs, fontWeight: '700', color: colors.text },
  warningText: { fontSize: fontSize.xs, color: colors.warning },
  infoText: { fontSize: fontSize.xs, color: colors.info },
  composer: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: space.sm, gap: space.sm },
  input: {
    minHeight: 48,
    maxHeight: 140,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.inputBg,
    color: colors.text,
    fontSize: fontSize.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    textAlignVertical: 'top',
    textAlign: 'auto',
    writingDirection: 'auto',
  },
  inputFocused: { borderColor: colors.borderStrong },
  inputRow: { flexDirection: 'row', gap: space.sm, alignItems: 'center' },
  submit: { flex: 1, minHeight: 48 },
  statusLine: { fontSize: fontSize.xs, color: colors.muted },
});
