import type { AssistedChatDraft } from '../types/assisted-chat';
import type { OperatorWorkflowStepId } from '../types/operator-workflow';
import {
  ASSISTED_CHAT_SERVICE_LABELS,
  buildBookingTyreLinePayload,
  compactAssistedChatTyreSize,
  hasAssistedChatTyre,
  isAssistedChatServiceOnly,
  normalizeAssistedChatServiceType,
  validateBookingTyreLines,
} from './assisted-chat-workflow';
import { formatBookingSchedule, getBookingScheduleError } from './booking-schedule';
import { isValidCoordinate } from './geo';
import { isUnusableCustomerPhone } from './optional-customer-fields';
import type { QuickEntryMissing } from './quick-entry-draft';
import type { QuickEntryParse } from './quick-entry-parser';
import type { QuickEntryOutcome } from './quick-entry-run';

/**
 * Which booking fields Quick entry found, kept from the draft, or still needs.
 * Pure and local: no network, no LLM. 'missing' and 'warn' are shown in
 * yellow; timing is never 'missing' because an untimed job is ASAP.
 *
 * Owner's rule (6 Dec 2026): only the tyre size and the postcode are required.
 * Name, phone and email are optional, so an absent one is shown as 'Optional'
 * (grey), never as yellow 'Missing'.
 */

export type QuickEntryFieldKey = 'name' | 'phone' | 'email' | 'tyres' | 'location' | 'timing';
export type QuickEntryFieldStatus = 'found' | 'kept' | 'missing' | 'warn' | 'default';

export interface QuickEntryFieldRow {
  key: QuickEntryFieldKey;
  label: string;
  status: QuickEntryFieldStatus;
  /** Display value without any 'kept:' prefix. 'Missing' when nothing usable exists. */
  value: string;
  /** Short reason or next step, or null. */
  hint: string | null;
  /** Postcode centre: the UI adds an 'Approx.' pill. */
  approximate: boolean;
  /** The address lookup is running: the UI adds a spinner. */
  busy: boolean;
}

export interface QuickEntryFieldInput {
  parse: QuickEntryParse;
  /** The CURRENT draft, so a field filled below turns the row back from yellow. */
  draft: AssistedChatDraft;
  /** null while typing (live checklist) or while a run is in flight. */
  outcome: QuickEntryOutcome | null;
  locating?: boolean;
  /** Last 4 digits of a different phone the text replaced. */
  replacedPhone?: string | null;
  /** Clock for the slot check; tests pass a fixed one. */
  now?: Date;
}

export type DraftMissingField = 'location' | 'tyre' | 'lockingNutCharge' | 'slot';
export type QuickEntryAttentionStep = Extract<OperatorWorkflowStepId, 'location' | 'tyre'>;

const MISSING = 'Missing';
const OPTIONAL = 'Optional';
export const QUICK_ENTRY_FILL_HINT = 'Type it above or fill it below';

const LABELS: Record<QuickEntryFieldKey, string> = {
  name: 'Name',
  phone: 'Phone',
  email: 'Email',
  tyres: 'Tyres',
  location: 'Location',
  timing: 'Timing',
};

type RowState = Pick<QuickEntryFieldRow, 'status' | 'value' | 'hint'> & Partial<Pick<QuickEntryFieldRow, 'approximate' | 'busy'>>;

function row(key: QuickEntryFieldKey, state: RowState): QuickEntryFieldRow {
  return { key, label: LABELS[key], approximate: false, busy: false, ...state };
}

function sizeText(size: string): string {
  return compactAssistedChatTyreSize(size);
}

function draftTyreSummary(draft: AssistedChatDraft): string {
  return buildBookingTyreLinePayload(draft.tyreLines)
    .map((line) => `${line.quantity} × ${sizeText(line.size)}`)
    .join(' + ');
}

function draftHasLocation(draft: AssistedChatDraft): boolean {
  return isValidCoordinate(draft.location?.lat, draft.location?.lng);
}

function draftHasSlot(draft: AssistedChatDraft): boolean {
  return draft.bookingType === 'scheduled' && Boolean(draft.scheduledAt);
}

function missingCodes(outcome: QuickEntryOutcome | null): Set<QuickEntryMissing['code']> {
  return new Set(outcome && 'missing' in outcome ? outcome.missing.map((item) => item.code) : []);
}

function lockingNutChargeMissing(draft: AssistedChatDraft): boolean {
  if (draft.lockingNut?.answer !== 'no') return false;
  const charge = draft.lockingNut.chargeGbp;
  return charge == null || !Number.isFinite(charge) || charge < 0;
}

function isSureNameSource(source: QuickEntryParse['nameSource']): boolean {
  return source === 'explicit' || source === 'before_phone';
}

function nameRow(parse: QuickEntryParse, draft: AssistedChatDraft): QuickEntryFieldRow {
  if (parse.name) {
    // Only a label/title or the words right before the phone are sure; any
    // other position (typed in random order) is a guess the admin should check.
    return isSureNameSource(parse.nameSource)
      ? row('name', { status: 'found', value: parse.name, hint: null })
      : row('name', { status: 'warn', value: parse.name, hint: 'Check the name' });
  }
  const kept = draft.customer.name.trim();
  if (kept) return row('name', { status: 'kept', value: kept, hint: null });
  // Optional: words that might be a name are only worth a check, never a block.
  const unsure = parse.warnings.some((warning) => /^Could not tell which words are the name/i.test(warning));
  return unsure
    ? row('name', { status: 'warn', value: OPTIONAL, hint: 'Could not tell the name – type “name: …”' })
    : row('name', { status: 'default', value: OPTIONAL, hint: null });
}

function phoneRow(parse: QuickEntryParse, draft: AssistedChatDraft, replacedPhone: string | null): QuickEntryFieldRow {
  if (parse.phone) {
    return row('phone', { status: 'found', value: replacedPhone ? `${parse.phone} (was …${replacedPhone})` : parse.phone, hint: null });
  }
  const kept = draft.customer.phone.trim();
  if (parse.warnings.some((warning) => /^Two phone numbers/i.test(warning))) {
    // The draft already has a phone (or the admin set one in Customer): it is used, but check it.
    return row('phone', { status: 'warn', value: kept || OPTIONAL, hint: 'Two numbers – keep one' });
  }
  if (kept && isUnusableCustomerPhone(kept)) {
    // Optional, but what is there would not be saved: worth a check, never a block.
    return row('phone', { status: 'warn', value: kept, hint: 'Incomplete – won’t be saved' });
  }
  return kept ? row('phone', { status: 'kept', value: kept, hint: null }) : row('phone', { status: 'default', value: OPTIONAL, hint: null });
}

function emailRow(parse: QuickEntryParse): QuickEntryFieldRow | null {
  if (parse.email) return row('email', { status: 'found', value: parse.email, hint: null });
  if (parse.warnings.some((warning) => /^Two email addresses/i.test(warning))) {
    return row('email', { status: 'warn', value: 'Two addresses', hint: 'Keep one' });
  }
  return null;
}

function tyresRow(parse: QuickEntryParse, draft: AssistedChatDraft, outcome: QuickEntryOutcome | null, fillHint: string | null): QuickEntryFieldRow {
  const codes = missingCodes(outcome);
  const serviceType = normalizeAssistedChatServiceType(parse.serviceType ?? draft.serviceType);
  const serviceLabel = ASSISTED_CHAT_SERVICE_LABELS[serviceType];

  if (isAssistedChatServiceOnly(serviceType)) {
    // Assess and locking-nut jobs need no tyre size, and are priced without one,
    // so an unreadable size typed with them is only worth a check.
    if (parse.tyres.length === 0 && parse.unreadableSize) {
      return row('tyres', { status: 'warn', value: serviceLabel, hint: `No tyre size needed – ${parse.unreadableSize} not readable` });
    }
    return parse.serviceType
      ? row('tyres', { status: 'found', value: serviceLabel, hint: 'No tyre size needed' })
      : row('tyres', { status: 'kept', value: serviceLabel, hint: null });
  }

  // Text-level problems first: they block pricing whatever the draft holds.
  if (parse.tyres.length === 0 && parse.alternativeSizes.length > 0) {
    return row('tyres', { status: 'missing', value: `${parse.alternativeSizes.map(sizeText).join(' or ')}?`, hint: 'Keep one size' });
  }
  if (parse.tyres.length === 0 && parse.unreadableSize) {
    return row('tyres', { status: 'missing', value: parse.unreadableSize, hint: 'Size not readable (e.g. 205/55R16)' });
  }
  if (codes.has('too_many_tyres')) return row('tyres', { status: 'warn', value: typedTyres(parse), hint: 'At most 10 tyres' });
  if (codes.has('too_many_sizes')) return row('tyres', { status: 'warn', value: typedTyres(parse), hint: 'At most 4 sizes' });

  if (lockingNutChargeMissing(draft) && codes.has('locking_nut_charge')) {
    return row('tyres', { status: 'warn', value: parse.tyres.length ? typedTyres(parse) : draftTyreSummary(draft) || MISSING, hint: 'Add the nut removal charge in Tyre' });
  }

  if (parse.tyres.length > 0) {
    const value = `${typedTyres(parse)} · ${serviceLabel}`;
    const unsure = parse.tyres.some((tyre) => tyre.uncertain) || codes.has('size_unsure');
    if (unsure && !(hasAssistedChatTyre(draft) && draft.tyreConfirmedFromSidewall)) {
      return row('tyres', { status: 'warn', value, hint: 'Confirm the size on the sidewall' });
    }
    // No quantity in the text: 1 is priced, so the admin must check it (yellow).
    if (parse.tyres.some((tyre) => !tyre.quantityExplicit)) return row('tyres', { status: 'warn', value, hint: 'Check quantity' });
    return row('tyres', { status: 'found', value, hint: null });
  }

  // Nothing typed: the draft decides.
  const ruledOut = parse.rejectedSizes.length > 0
    && buildBookingTyreLinePayload(draft.tyreLines).some((line) => parse.rejectedSizes.includes(line.size));
  if (ruledOut) return row('tyres', { status: 'missing', value: MISSING, hint: 'The size was ruled out' });
  if (!validateBookingTyreLines(draft.tyreLines)) {
    const kept = `${draftTyreSummary(draft)} · ${serviceLabel}`;
    return draft.tyreConfirmedFromSidewall
      ? row('tyres', { status: 'kept', value: kept, hint: null })
      : row('tyres', { status: 'warn', value: kept, hint: 'Confirm the size on the sidewall' });
  }
  return row('tyres', { status: 'missing', value: MISSING, hint: codes.has('tyre_size') ? QUICK_ENTRY_FILL_HINT : fillHint });
}

function typedTyres(parse: QuickEntryParse): string {
  return parse.tyres.map((tyre) => `${tyre.quantity} × ${sizeText(tyre.size)}`).join(' + ');
}

function typedLocation(parse: QuickEntryParse): string | null {
  const parts = [parse.streetText, parse.postcode ? null : parse.townText, parse.postcode].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(', ') : null;
}

function locationRow(parse: QuickEntryParse, draft: AssistedChatDraft, outcome: QuickEntryOutcome | null, fillHint: string | null, locating: boolean): QuickEntryFieldRow {
  const typed = typedLocation(parse);
  const keptAddress = draft.location.address?.trim() || 'Confirmed location';
  const kept = () => row('location', { status: 'kept', value: keptAddress, hint: null });
  const missing = () =>
    parse.outwardPostcode && !parse.postcode
      ? row('location', { status: 'missing', value: parse.outwardPostcode, hint: 'Postcode incomplete' })
      : row('location', { status: 'missing', value: MISSING, hint: fillHint });

  if (locating) return row('location', { status: 'default', value: `Finding ${typed ?? 'the address'}…`, hint: null, busy: true });

  if (outcome?.status === 'priced') {
    return row('location', { status: 'found', value: outcome.address, hint: null, approximate: outcome.approximate });
  }
  const location = outcome && 'location' in outcome ? outcome.location : null;
  if (location) {
    switch (location.kind) {
      case 'confirmed':
        return row('location', { status: 'found', value: location.address, hint: null, approximate: location.approximate });
      case 'error':
        // Nothing was applied, so old coordinates do not answer this text.
        return row('location', { status: 'warn', value: typed ?? MISSING, hint: 'Lookup failed' });
      case 'choose':
        return draftHasLocation(draft) ? kept() : row('location', { status: 'warn', value: location.query, hint: 'Pick the address below' });
      case 'none':
        return draftHasLocation(draft) ? kept() : row('location', { status: 'missing', value: location.query, hint: 'Address not found' });
      case 'keep':
      case 'missing':
        return draftHasLocation(draft) ? kept() : missing();
    }
  }

  // Live (or a run in flight): the text is looked up only when pressed.
  if (typed) return row('location', { status: 'found', value: typed, hint: 'will look up' });
  return draftHasLocation(draft) ? kept() : missing();
}

function timingRow(parse: QuickEntryParse, draft: AssistedChatDraft, outcome: QuickEntryOutcome | null, now: Date): QuickEntryFieldRow {
  const codes = missingCodes(outcome);
  const keptSlot = () => row('timing', { status: 'kept', value: formatBookingSchedule(draft), hint: null });
  const timing = parse.timing;
  // Only while the draft's slot is still invalid: a slot fixed below turns the row back.
  if (codes.has('schedule') && getBookingScheduleError(draft, now)) return row('timing', { status: 'warn', value: formatBookingSchedule(draft), hint: 'Check the booking time' });
  switch (timing.kind) {
    case 'asap':
      return row('timing', { status: 'found', value: 'ASAP (emergency)', hint: null });
    case 'scheduled': {
      const label = formatBookingSchedule({ bookingType: 'scheduled', scheduledAt: timing.iso });
      if (codes.has('timing')) return draftHasSlot(draft) ? keptSlot() : row('timing', { status: 'warn', value: label, hint: 'No free slot – pick one' });
      return row('timing', { status: 'found', value: label, hint: outcome ? null : 'will check the slot' });
    }
    case 'unclear':
      return draftHasSlot(draft) && outcome
        ? keptSlot()
        : row('timing', { status: 'warn', value: `Unclear (“${timing.raw}”)`, hint: 'Pick a slot under Booking time' });
    default:
      return draftHasSlot(draft) ? keptSlot() : row('timing', { status: 'default', value: 'ASAP (default)', hint: null });
  }
}

/** Rows in a fixed order: Name, Phone, (Email), Tyres, Location, Timing. */
export function getQuickEntryFieldStatuses(input: QuickEntryFieldInput): QuickEntryFieldRow[] {
  const { parse, draft, outcome } = input;
  // While typing, 'Missing' alone is enough; after a press the row says what to do.
  const fillHint = outcome ? QUICK_ENTRY_FILL_HINT : null;
  const email = emailRow(parse);
  return [
    nameRow(parse, draft),
    phoneRow(parse, draft, input.replacedPhone ?? null),
    ...(email ? [email] : []),
    tyresRow(parse, draft, outcome, fillHint),
    locationRow(parse, draft, outcome, fillHint, Boolean(input.locating)),
    timingRow(parse, draft, outcome, input.now ?? new Date()),
  ];
}

export function getQuickEntryFieldAccessibilityLabel(field: QuickEntryFieldRow): string {
  const hint = field.hint ? ` ${field.hint}.` : '';
  switch (field.status) {
    case 'missing':
      return `${field.label}: missing${field.value !== MISSING ? `, ${field.value}` : ''}.${hint}`;
    case 'warn':
      return `${field.label}: ${field.value}, check.${hint}`;
    case 'kept':
      return `${field.label}: ${field.value}, kept from the draft.${hint}`;
    default:
      return `${field.label}: ${field.value}${field.approximate ? ', approximate' : ''}.${hint}`;
  }
}

/**
 * Required booking data still missing in the draft. A pending location-share
 * link is waiting on the customer, not missing. Service-only jobs need no tyre
 * and no nut removal charge. A scheduled booking needs a valid slot. Customer
 * name, phone and email are optional (owner's rule), so they are never listed.
 */
export function getDraftMissingFields(draft: AssistedChatDraft, now: Date = new Date()): Set<DraftMissingField> {
  const missing = new Set<DraftMissingField>();
  if (!draftHasLocation(draft) && !draft.location.link) missing.add('location');
  if (!hasAssistedChatTyre(draft)) missing.add('tyre');
  if (!isAssistedChatServiceOnly(draft.serviceType) && lockingNutChargeMissing(draft)) missing.add('lockingNutCharge');
  if (getBookingScheduleError(draft, now)) missing.add('slot');
  return missing;
}

/** Yellow step hints for the stepper; null when nothing is missing. */
export function getQuickEntryStepAttention(
  draft: AssistedChatDraft,
  missing: ReadonlySet<DraftMissingField> = getDraftMissingFields(draft),
): Partial<Record<QuickEntryAttentionStep, string>> | null {
  const attention: Partial<Record<QuickEntryAttentionStep, string>> = {};
  if (missing.has('location')) attention.location = 'Missing postcode';
  if (missing.has('tyre')) attention.tyre = validateBookingTyreLines(draft.tyreLines) ? 'Missing tyre size' : 'Confirm tyre size';
  else if (missing.has('lockingNutCharge')) attention.tyre = 'Missing nut removal charge';
  return Object.keys(attention).length > 0 ? attention : null;
}
